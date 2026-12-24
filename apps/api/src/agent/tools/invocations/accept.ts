import {
  ATTACHMENT_SLICE_MAX_BYTES,
  attachmentSliceResultBytes,
  httpStatusForError,
} from '@along/contracts';
import type { PoolClient } from 'pg';
import {
  readDocumentApprovalReceipt,
  readExternalActionProposalReceipt,
  readFrozenToolApproval,
} from '../../../features/approvals/public.js';
import { lockOwner } from '../../../features/model-providers/public.js';
import { assertToolRunBinding } from '../../../features/conversations/public.js';
import { isActiveOwner } from '../../../features/identity/public.js';
import {
  loadFeishuBotDocxConfiguration,
  readFeishuBotObservationKey,
  sealFeishuBotObservation,
} from '../../../features/office-connectors/public.js';
import { ApplicationError, forbidden, notFound, stateConflict } from '../../../platform/errors.js';
import {
  EXTERNAL_ACTION_TOOL_IDS,
  type InvocationInput,
  type ToolContext,
  type ToolOutcome,
  type ToolResult,
} from '../contracts.js';
import { parseResult, resultKind } from '../result-schema.js';
import { permitsNewInvocation } from '../run-policy.js';
import { assertAccountMemoryScopeForRun } from '../../../features/memory/public.js';
import { lockLocalEmailFolderGrant } from '../../../features/email-connectors/public.js';
import { ReadRunObservationInputSchema } from '../schemas.js';
import {
  readAcceptedInvocationResult,
  validateAcceptedMemoryObservation,
} from './accepted-result.js';
import {
  audit,
  denied,
  invocationSchema,
  liveBotAllows,
  type LockedInvocation,
  permissionDenied,
  workspaceAuthorized,
  type Invocation,
} from './binding.js';
import { assertContextSourceAuthorized } from './context-source.js';
import { canonicalJson, digestInvocationArgs } from './args.js';
import {
  assertSkillLoadDisclosure,
  readRunSkillScope,
  verifySkillLoadedBody,
} from '../skill-scope.js';
import { lockRunBotScope } from '../../../features/bots/public.js';

export interface InvocationSnapshot {
  invocation_id: string;
  tool_id: string;
  result: ToolResult;
}

// Bootstrap reads accepted facts only. No invocation/attempt/Run locks are
// acquired here: callers may already hold attempt -> Run locks, and historical
// reads remain valid after suspension or completion.
export async function readInvocationSnapshots(
  client: PoolClient,
  ctx: ToolContext,
  invocationIds: readonly string[],
): Promise<InvocationSnapshot[]> {
  await assertToolRunBinding(client, ctx);
  if (invocationIds.length === 0) return [];
  const { rows } = await client.query(
    `SELECT * FROM tool_invocations
     WHERE invocation_id = ANY($1::uuid[]) AND owner_id = $2
       AND conversation_id = $3 AND run_id = $4`,
    [invocationIds, ctx.ownerId, ctx.conversationId, ctx.runId],
  );
  const invocations = new Map(
    rows.map((row) => {
      const parsed = invocationSchema.parse(row);
      return [parsed.invocation_id, parsed] as const;
    }),
  );
  const snapshots: InvocationSnapshot[] = [];
  for (const invocationId of invocationIds) {
    const row = invocations.get(invocationId);
    if (!row) throw notFound('tool invocation not found');
    if (row.state !== 'completed') throw stateConflict('tool invocation has no accepted result');
    if (!(await workspaceAuthorized(client, ctx, row)))
      throw forbidden('workspace authorization revoked');
    const accepted = parseResult(await readAcceptedInvocationResult(client, ctx, row));
    if (row.tool_id === 'load_skill' && accepted.status === 'ok') {
      // Establish users FOR SHARE -> owner lock BEFORE lockRunBotScope even when no account memory is frozen
      // so replay never creates personal_bots -> lockOwner deadlocks against Bot edits.
      if (!(await isActiveOwner(client, ctx.ownerId, { lock: 'share' })))
        throw forbidden('owner authorization revoked');
      await lockOwner(client, ctx.ownerId);
      await assertAccountMemoryScopeForRun(client, ctx);
      await assertSkillLoadDisclosure(
        client,
        ctx,
        await lockRunBotScope(client, ctx),
        invocationId,
      );
    }
    if (row.tool_id === 'email_search_read' && accepted.status === 'ok') {
      if (accepted.result.kind !== 'email_search_read')
        throw stateConflict('invalid accepted email_search_read result');
      const frozenByFolder = ctx.emailReadScope
        ? new Map(ctx.emailReadScope.map((entry) => [entry.folderId.toLowerCase(), entry]))
        : null;
      for (const folder of accepted.result.folders) {
        if (frozenByFolder) {
          const frozen = frozenByFolder.get(folder.folder_id.toLowerCase());
          if (
            !frozen ||
            frozen.connectionId.toLowerCase() !== folder.connection_id.toLowerCase() ||
            frozen.connectionGrantRevision.toLowerCase() !==
              folder.connection_grant_revision.toLowerCase() ||
            frozen.folderGrantRevision.toLowerCase() !==
              folder.folder_grant_revision.toLowerCase() ||
            frozen.folderName !== folder.folder_name
          ) {
            throw forbidden('email observation outside frozen scope');
          }
        }
        const ok = await lockLocalEmailFolderGrant(client, ctx.ownerId, {
          connectionId: folder.connection_id,
          connectionGrantRevision: folder.connection_grant_revision,
          folderId: folder.folder_id,
          folderGrantRevision: folder.folder_grant_revision,
          folderName: folder.folder_name,
        });
        if (!ok) throw forbidden('email observation authorization revoked');
      }
    }
    if (resultKind(accepted) !== row.outcome_kind)
      throw stateConflict('invalid accepted tool result');
    await validateAcceptedMemoryObservation(client, ctx, invocationId, accepted);
    snapshots.push({
      invocation_id: row.invocation_id,
      tool_id: row.tool_id,
      result: ctx.allowlist.includes(row.tool_id) ? accepted : permissionDenied,
    });
  }
  return snapshots;
}

export async function accept(
  client: PoolClient,
  ctx: ToolContext,
  row: Invocation,
  value: ToolResult,
  recordKind: string,
  evidenceRef: string | null = null,
  fileIdentity?: string,
): Promise<ToolResult> {
  const result = parseResult(value);
  if (result.status === 'unknown') throw stateConflict('unknown is not a completed tool result');
  if (
    result.status === 'ok' &&
    (result.result.kind === 'skill_loaded') !== (row.tool_id === 'load_skill')
  )
    throw stateConflict('invalid skill loader observation tool');
  if (result.status === 'ok' && result.result.kind === 'skill_loaded') {
    const { skill } = result.result;
    const digest = digestInvocationArgs({ name: skill.name });
    const scope = await readRunSkillScope(client, ctx, await lockRunBotScope(client, ctx));
    if (
      row.execution_kind !== 'local' ||
      row.args_hash !== digest.argsHash ||
      row.args_bytes !== digest.argsBytes ||
      !scope.allowedTools.has('load_skill') ||
      !scope.catalog.some(
        (candidate) =>
          candidate.id === skill.id &&
          candidate.revision === skill.revision &&
          candidate.name === skill.name,
      ) ||
      (scope.active.length >= 3 &&
        !scope.active.some(
          (candidate) => candidate.id === skill.id && candidate.revision === skill.revision,
        ))
    )
      throw stateConflict('skill receipt does not bind reserved call');
    await verifySkillLoadedBody(client, ctx, result);
  }
  if (
    result.status === 'ok' &&
    (result.result.kind === 'create_applied' ||
      result.result.kind === 'create_conflict' ||
      result.result.kind === 'create_failed')
  ) {
    const target = row.frozen_context.documentCreate;
    const grant = row.frozen_context.workspaceGrant;
    const payload = result.result;
    if (
      row.tool_id !== 'workspace_create' ||
      row.frozen_context.authorizationRevision !== 'delegation/1' ||
      !target ||
      !grant ||
      payload.workspace_id !== grant.workspace_id ||
      payload.path !== target.relative_path ||
      payload.invocation_id !== row.invocation_id ||
      payload.args_hash !== row.args_hash ||
      (payload.kind === 'create_applied' &&
        (!fileIdentity ||
          payload.version !== target.new_version ||
          payload.byte_length !== Buffer.from(target.content_base64, 'base64').length ||
          payload.evidence_ref !== `workspace-create:${row.invocation_id}:${target.new_version}` ||
          evidenceRef !== payload.evidence_ref))
    )
      throw stateConflict('invalid create effect evidence');
  }
  let stored: unknown = result;
  let approvalId: string | null = null;
  if (result.status === 'ok' && result.result.kind === 'create_applied')
    stored = { ...result, file_identity: fileIdentity };
  if (result.status === 'ok' && result.result.kind === 'approval') {
    const approval = result.result.approval;
    const receipt = {
      approvalId: approval.approvalId,
      fireAtUtc: approval.fireAtUtc,
      presentationHash: approval.presentationHash,
      presentationVersion: approval.presentationVersion,
    };
    const frozen = await readFrozenToolApproval(client, { ownerId: ctx.ownerId, ...receipt });
    if (canonicalJson(frozen) !== canonicalJson(result.result))
      throw stateConflict('tool approval differs from frozen receipt');
    stored = receipt;
    approvalId = approval.approvalId;
  }
  if (result.status === 'ok' && result.result.kind === 'document_approval') {
    if (row.tool_id !== 'workspace_propose_replace')
      throw stateConflict('invalid document proposal tool');
    const approval = await readDocumentApprovalReceipt(
      client,
      ctx.ownerId,
      result.result.approval.approval_id,
    );
    if (
      canonicalJson(approval) !== canonicalJson(result.result.approval) ||
      approval.run_id !== ctx.runId
    )
      throw stateConflict('document approval differs from frozen receipt');
    approvalId = approval.approval_id;
    stored = {
      kind: 'document_approval_receipt',
      approval_id: approvalId,
      presentation_hash: approval.presentation_hash,
    };
  }
  if (result.status === 'ok' && result.result.kind === 'browser_approval') {
    if (row.tool_id !== 'browser_use') throw stateConflict('invalid browser approval tool');
    // The held request was persisted atomically by the acceptance callback.
    // Only its reference belongs in the model receipt, not the submitted payload.
    approvalId = result.result.approval.approval_id;
  }
  if (result.status === 'ok' && result.result.kind === 'external_action_proposal') {
    const expectedActionKind =
      row.tool_id === 'propose_email_send'
        ? 'email_send'
        : row.tool_id === 'propose_feishu_calendar_event'
          ? 'feishu_calendar_upsert'
          : null;
    if (!expectedActionKind) throw stateConflict('invalid external action proposal tool');
    // Verify receipt against persisted proposal via approvals public use-case (zero direct SQL).
    const persisted = await readExternalActionProposalReceipt(
      client,
      ctx.ownerId,
      result.result.approval_id,
    );
    if (
      !persisted ||
      persisted.owner_id.toLowerCase() !== ctx.ownerId.toLowerCase() ||
      persisted.source_kind !== 'conversation' ||
      persisted.source_invocation_id?.toLowerCase() !== row.invocation_id.toLowerCase() ||
      persisted.action_kind !== expectedActionKind ||
      persisted.action_kind !== result.result.action_kind ||
      persisted.presentation_hash !== result.result.presentation_hash ||
      persisted.expires_at !== result.result.expires_at
    ) {
      throw stateConflict('external action proposal receipt mismatch');
    }
    // External action proposals NEVER suspend the Run or set approval_id/approval_ref.
    approvalId = null;
  }
  if (result.status === 'ok' && result.result.kind === 'desktop_approval') {
    if (row.tool_id !== 'desktop_use') throw stateConflict('invalid desktop approval tool');
    // The pending approval event was appended atomically by the acceptance callback.
    approvalId = result.result.approval.approval_id;
  }
  if (
    result.status === 'ok' &&
    (result.result.kind === 'context_slice' ||
      (result.result.kind === 'operation_error' &&
        result.result.reason === 'unsupported_source')) &&
    row.tool_id !== 'read_run_observation'
  )
    throw stateConflict('context result requires observation reader');
  const logical = JSON.stringify(stored);
  const logicalBytes = Buffer.byteLength(logical, 'utf8');
  const docx =
    result.status === 'ok' && result.result.kind === 'feishu_docx_read' ? result.result : undefined;
  if (result.status === 'ok' && Boolean(docx) !== (row.tool_id === 'feishu_docx_read'))
    throw stateConflict('invalid Feishu observation tool');
  if (
    result.status === 'ok' &&
    (result.result.kind === 'browser_research_public_web') !==
      (row.tool_id === 'browser_research_public_web')
  )
    throw stateConflict('invalid public web research tool');
  if (
    result.status === 'ok' &&
    ((result.result.kind === 'remote_mcp_result') !== row.tool_id.startsWith('mcp__') ||
      (result.result.kind === 'remote_mcp_result' &&
        result.result.source.model_name !== row.tool_id))
  )
    throw stateConflict('invalid remote mcp observation tool');
  if (
    result.status === 'ok' &&
    (result.result.kind === 'attachment_slice') !== (row.tool_id === 'read_attachment_slice')
  )
    throw stateConflict('invalid attachment slice tool');
  if (
    result.status === 'ok' &&
    (result.result.kind === 'sandbox_run') !== (row.tool_id === 'sandbox_run')
  )
    throw stateConflict('invalid sandbox run tool');
  // Research normalizes NULs at the provider boundary. Keep its receipts
  // queryable even when ordinary page text contains the literal "\u0000".
  let serialized = logical;
  if (docx) {
    const grant = row.frozen_context.feishuDocx;
    const config = loadFeishuBotDocxConfiguration();
    const key = config && readFeishuBotObservationKey(config);
    if (
      !grant ||
      !('kind' in grant) ||
      !config ||
      !key ||
      docx.source.identity !== 'bot' ||
      docx.source.url !== grant.url
    )
      throw forbidden('Feishu receipt has no matching frozen bot grant');
    serialized = JSON.stringify({
      encoding: 'feishu-aead/2',
      keyId: config.observationKeyEnv,
      ciphertext: sealFeishuBotObservation(
        key,
        {
          ownerId: ctx.ownerId,
          runId: ctx.runId,
          invocationId: row.invocation_id,
          grant,
        },
        logical,
      ),
    });
  } else if (
    row.tool_id !== 'browser_research_public_web' &&
    // Only an odd run of backslashes followed by u0000 encodes an actual NUL.
    // Literal text (e.g. code in a skill body) must remain queryable as JSONB.
    /(?:^|[^\\])(?:\\\\)*\\u0000/.test(logical)
  ) {
    serialized = JSON.stringify({
      encoding: 'json-base64/1',
      data: Buffer.from(logical, 'utf8').toString('base64'),
    });
  }
  if (logicalBytes > 240000) throw stateConflict('tool result exceeds safe snapshot bound');
  if (result.status === 'ok' && result.result.kind === 'context_slice' && logicalBytes > 16384)
    throw stateConflict('context page exceeds safe snapshot bound');
  if (
    result.status === 'ok' &&
    result.result.kind === 'attachment_slice' &&
    (logicalBytes > ATTACHMENT_SLICE_MAX_BYTES ||
      attachmentSliceResultBytes(result.result) > ATTACHMENT_SLICE_MAX_BYTES)
  )
    throw stateConflict('attachment slice exceeds safe snapshot bound');
  await client.query(
    `UPDATE tool_invocations SET state = 'completed', outcome_kind = $2, result_version = 1,
       accepted_result = $3::jsonb, approval_id = $4, accepted_attempt_id = $5,
       accepted_request_id = $6, accepted_at = clock_timestamp(), evidence_ref = $7 WHERE invocation_id = $1`,
    [
      row.invocation_id,
      resultKind(result),
      serialized,
      approvalId,
      ctx.attemptId,
      ctx.requestId,
      evidenceRef,
    ],
  );
  await audit(client, ctx, row, recordKind, result);
  return result;
}

export async function denyInvocation(
  client: PoolClient,
  ctx: ToolContext,
  row: Invocation,
  result: ToolResult = denied,
  mode: 'audit' | 'complete-reservation' = 'audit',
): Promise<ToolOutcome> {
  if (mode === 'complete-reservation' && row.state === 'reserved')
    await accept(client, ctx, row, result, 'denied');
  else await audit(client, ctx, row, 'denied', result);
  return { ...result, invocationId: row.invocation_id, replayed: false };
}

export async function gate(
  client: PoolClient,
  ctx: ToolContext,
  { row, canExecute, permissionStopped }: LockedInvocation,
  input: InvocationInput,
  validateReplay?: (client: PoolClient, result: ToolResult) => Promise<boolean>,
  denialMode: 'audit' | 'complete-reservation' = 'complete-reservation',
): Promise<ToolOutcome | null> {
  const digest = digestInvocationArgs(input.args);
  const requiresOwnerFence =
    (EXTERNAL_ACTION_TOOL_IDS as readonly string[]).includes(row.tool_id) ||
    row.tool_id === 'read_run_observation';
  if (
    !(await isActiveOwner(
      client,
      ctx.ownerId,
      requiresOwnerFence ||
        row.frozen_context.parallelBatch ||
        [
          'create_reminder',
          'cancel_reminder',
          'create_recurring_reminder',
          'update_recurring_reminder',
          'cancel_recurring_reminder',
          'register_followup',
          'cancel_followup',
          'browser_download_public_csv',
          'browser_use',
          'desktop_use',
        ].includes(row.tool_id)
        ? { lock: 'share' }
        : {},
    ))
  )
    return denyInvocation(client, ctx, row);
  // Establish owner serialization BEFORE any memory/model/Bot/source qualification lock
  // (including Runs without frozen account memory) to prevent personal_bots <-> lockOwner cycles.
  if (requiresOwnerFence) {
    await lockOwner(client, ctx.ownerId);
  }
  if (
    row.tool_id !== input.toolId ||
    row.args_hash !== digest.argsHash ||
    row.args_bytes !== digest.argsBytes
  ) {
    const conflict: ToolResult = {
      status: 'denied',
      error: { code: 'STATE_CONFLICT', message: '调用引用的工具或内容不一致。' },
    };
    await audit(client, ctx, row, 'denied', conflict, digest.argsHash);
    return { ...conflict, invocationId: row.invocation_id, replayed: false };
  }
  if (ctx.signal?.aborted) return denyInvocation(client, ctx, row);
  // Never turn a late result into a receipt after stop. A live batch, however,
  // must account for every reserved slot even when a peer lost permission.
  const batch = row.state === 'reserved' && row.frozen_context.parallelBatch;
  if (batch && !canExecute)
    return denyInvocation(
      client,
      ctx,
      row,
      denied,
      permissionStopped ? 'complete-reservation' : 'audit',
    );
  const authorized = await workspaceAuthorized(client, ctx, row);
  if (ctx.signal?.aborted) return denyInvocation(client, ctx, row);
  if (!authorized)
    return denyInvocation(client, ctx, row, denied, batch ? 'complete-reservation' : 'audit');
  if (!ctx.allowlist.includes(row.tool_id))
    return denyInvocation(client, ctx, row, permissionDenied, denialMode);
  // Both fresh policy and replay disclosure can take the owner lock. Do this before
  // liveBotAllows or source validation locks the Bot, matching configuration writers.
  if (row.state === 'completed') await assertAccountMemoryScopeForRun(client, ctx);
  if (row.state === 'reserved') {
    if (!canExecute) return denyInvocation(client, ctx, row);
    if (!(await permitsNewInvocation(client, ctx, row.tool_id, row.invocation_id)))
      return denyInvocation(client, ctx, row, denied, denialMode);
  }
  // An unknown effect may only be reconciled, never dispatched again.
  if (row.state !== 'unknown' && !(await liveBotAllows(client, ctx, row)))
    return denyInvocation(client, ctx, row, permissionDenied, denialMode);
  if (
    [
      'set_user_timezone',
      'create_reminder',
      'get_task',
      'cancel_reminder',
      'list_recurring_reminders',
      'create_recurring_reminder',
      'update_recurring_reminder',
      'cancel_recurring_reminder',
      'register_followup',
      'list_followups',
      'cancel_followup',
    ].includes(row.tool_id) &&
    (ctx.authorizationRevision !== 'delegation/1' ||
      row.frozen_context.authorizationRevision !== 'delegation/1')
  )
    return denyInvocation(client, ctx, row, denied, denialMode);
  if (row.tool_id === 'read_run_observation') {
    if (!canExecute || ctx.signal?.aborted) return denyInvocation(client, ctx, row);
    const parsed = ReadRunObservationInputSchema.safeParse(input.args);
    let authorized = parsed.success;
    if (parsed.success) {
      try {
        await assertContextSourceAuthorized(client, ctx, parsed.data.source_invocation_id);
      } catch (error) {
        if (!(error instanceof ApplicationError) || httpStatusForError(error.code) !== 403)
          throw error;
        authorized = false;
      }
    }
    if (!authorized) return denyInvocation(client, ctx, row, denied, denialMode);
  }
  if (row.state === 'completed') {
    if (row.tool_id === 'feishu_docx_read' && !canExecute) return denyInvocation(client, ctx, row);
    const result = await readAcceptedInvocationResult(client, ctx, row);
    if (validateReplay && (!canExecute || !(await validateReplay(client, result))))
      return denyInvocation(client, ctx, row);
    await audit(client, ctx, row, 'replayed', result);
    return { ...result, invocationId: row.invocation_id, replayed: true };
  }
  return null;
}
