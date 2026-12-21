import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import {
  bindDocumentApprovalApply,
  getDocumentApproval,
  listDocumentApprovals,
} from '../../../features/approvals/public.js';
import {
  canonicalWorkspaceFilename,
  compileWorkspaceEdit,
  getWorkspaceOutputIdentity,
  hashBytes,
  resolveCurrentFrozenWorkspaceGrant,
  utf8Bytes,
  isCurrentWorkspaceWritablePath,
} from '../../../features/workspaces/public.js';
import { forbidden, stateConflict } from '../../../platform/errors.js';
import { botScopeAllows, lockRunBotScope } from '../../../features/bots/public.js';
import { permitsNewInvocation } from '../run-policy.js';
import { withRunTransaction } from '../../execution/driver/ownership.js';
import type { ReservationInput, ToolContext } from '../contracts.js';
import { readRunDocumentEvidence } from '../evidence/run-evidence.js';
import {
  DELEGATED_WORKSPACE_READ_SCHEMAS,
  DelegatedWorkspaceProposeInputSchema,
  WorkspaceApplyReplaceInputSchema,
  WorkspaceCreateInputSchema,
  WorkspaceReplaceInputSchema,
} from '../schemas.js';
import {
  canonicalJson,
  digestInvocationArgs,
  freezeContext,
  invocationSchema,
  lockToolRunBinding,
} from './binding.js';
import { assertDocumentTargetAvailable } from './document-target.js';

export function reserveInvocation(
  pool: Pool,
  ctx: ToolContext,
  input: ReservationInput,
): Promise<{ invocationId: string }>;
export function reserveInvocation(
  pool: Pool,
  ctx: ToolContext,
  input: ReservationInput,
  options: { deferOnPause: true },
): Promise<{ invocationId: string } | { pauseRequested: true }>;
export async function reserveInvocation(
  pool: Pool,
  ctx: ToolContext,
  input: ReservationInput,
  options?: { deferOnPause: true },
): Promise<{ invocationId: string } | { pauseRequested: true }> {
  const digest = digestInvocationArgs(input.args);
  if (input.callKey.length === 0 || input.callKey.length > 200)
    throw stateConflict('invalid tool call slot');
  return withRunTransaction(pool, ctx.ownership, async (client) => {
    const binding = await lockToolRunBinding(client, ctx);
    const existing = await client.query(
      'SELECT * FROM tool_invocations WHERE run_id = $1 AND call_key = $2 FOR UPDATE',
      [ctx.runId, input.callKey],
    );
    if (existing.rows[0]) {
      const row = invocationSchema.parse(existing.rows[0]);
      if (row.owner_id !== ctx.ownerId || row.conversation_id !== ctx.conversationId)
        throw forbidden();
      if (
        row.tool_id !== input.toolId ||
        row.args_hash !== digest.argsHash ||
        row.args_bytes !== digest.argsBytes ||
        row.execution_kind !== input.executionKind
      )
        throw stateConflict('tool call slot content conflict');
      return { invocationId: row.invocation_id };
    }
    if (!binding.canExecute) throw stateConflict('Run/attempt cannot reserve new tool execution');
    // Check the frozen ceiling, current authority and all accepted sources before
    // reading targets, freezing any write content or binding an approval.
    // Policy may lock the memory owner; never hold Bot FOR SHARE while waiting for it.
    if (
      !ctx.allowlist.includes(input.toolId) ||
      !(await permitsNewInvocation(client, ctx, input.toolId))
    )
      throw forbidden('tool outside current Run authority');
    const scope = await lockRunBotScope(client, ctx);
    if (!botScopeAllows(scope, input.toolId)) throw forbidden('tool outside current Run authority');
    // Pause registration takes the same attempt -> Run locks, so the
    // reservation and pause request have a single ordering.
    if (options?.deferOnPause) {
      const pending = await client.query(
        `SELECT 1 FROM harness_pauses WHERE owner_id=$1 AND run_id=$2 AND attempt_id=$3 AND state='pending'`,
        [ctx.ownerId, ctx.runId, ctx.attemptId],
      );
      if (pending.rowCount) return { pauseRequested: true };
    }
    if (input.toolId === 'workspace_create' && ctx.authorizationRevision !== 'delegation/1')
      throw forbidden();
    if (
      input.toolId === 'feishu_docx_read' &&
      (ctx.authorizationRevision !== 'delegation/1' ||
        !ctx.feishuDocx ||
        !('kind' in ctx.feishuDocx))
    )
      throw forbidden();
    if (
      input.toolId === 'learn_docs_search' &&
      (ctx.authorizationRevision !== 'delegation/1' || !!ctx.feishuDocx)
    )
      throw forbidden();
    let selected: ToolContext['workspaceGrant'] = null;
    let documentEdit: ToolContext['documentEdit'];
    let documentCreate: ToolContext['documentCreate'];
    let documentApprovalId: string | undefined;
    if (input.toolId.startsWith('workspace_')) {
      if (ctx.authorizationRevision !== 'delegation/1') throw forbidden();
      const grants = ctx.workspaceGrants ?? [];
      if (
        input.toolId === 'workspace_list' ||
        input.toolId === 'workspace_grep' ||
        input.toolId === 'workspace_read'
      ) {
        const args = DELEGATED_WORKSPACE_READ_SCHEMAS[input.toolId].parse(input.args);
        selected = await resolveCurrentFrozenWorkspaceGrant(
          client,
          ctx.ownerId,
          grants,
          args.workspace_id,
        );
      } else if (input.toolId === 'workspace_apply_replace') {
        documentApprovalId = WorkspaceApplyReplaceInputSchema.parse(input.args).approval_id;
        const approval = await getDocumentApproval(client, ctx.ownerId, documentApprovalId);
        if (approval.conversation_id !== ctx.conversationId || approval.run_id !== ctx.runId)
          throw forbidden();
        selected = await resolveCurrentFrozenWorkspaceGrant(
          client,
          ctx.ownerId,
          grants,
          approval.workspace_id,
        );
        if (canonicalJson(selected) !== canonicalJson(approval.workspace_grant)) throw forbidden();
      } else if (input.toolId === 'workspace_create') {
        if (input.executionKind !== 'non_transactional') throw forbidden();
        const args = WorkspaceCreateInputSchema.parse(input.args);
        selected = await resolveCurrentFrozenWorkspaceGrant(
          client,
          ctx.ownerId,
          grants,
          args.workspace_id,
        );
        const directoryIdentity = await getWorkspaceOutputIdentity(
          ctx.ownerId,
          selected,
          args.output_directory,
          client,
        );
        const filename = canonicalWorkspaceFilename(args.filename);
        const relativePath = args.output_directory
          ? `${args.output_directory}/${filename}`
          : filename;
        const bytes = utf8Bytes(args.content);
        const contentBase64 = bytes.toString('base64');
        const approvals = (
          await listDocumentApprovals(client, ctx.ownerId, ctx.conversationId, ctx.runId)
        ).filter(
          (item) => item.workspace_id === args.workspace_id && item.relative_path === relativePath,
        );
        const actions = await client.query(
          `SELECT 1 FROM tool_invocations WHERE owner_id=$1 AND conversation_id=$2 AND run_id=$3
           AND frozen_context->'workspaceGrant'->>'workspace_id'=$4
           AND ((tool_id IN ('workspace_replace','workspace_propose_replace')
             AND frozen_context->'documentEdit'->>'relative_path'=$5)
             OR (tool_id='workspace_create' AND frozen_context->'documentCreate'->>'relative_path'=$5))
           AND (state<>'completed' OR coalesce(accepted_result->'result'->>'kind','') NOT IN ('create_conflict','create_failed','operation_error'))`,
          [ctx.ownerId, ctx.conversationId, ctx.runId, args.workspace_id, relativePath],
        );
        if (approvals.length || actions.rowCount) {
          const evidence = await readRunDocumentEvidence(client, ctx);
          const read = evidence.reads
            .filter(
              (item) =>
                item.workspace_id === args.workspace_id &&
                item.relative_path === relativePath &&
                item.registration_digest === selected!.registration_digest,
            )
            .at(-1);
          if (!read) throw stateConflict('same-target action requires a fresh verified read');
          await assertDocumentTargetAvailable(client, ctx, read);
        }
        documentCreate = {
          output_directory: args.output_directory,
          directory_identity: directoryIdentity,
          relative_path: relativePath,
          content_base64: contentBase64,
          new_version: hashBytes(bytes),
        };
      } else if (
        input.toolId === 'workspace_replace' ||
        input.toolId === 'workspace_propose_replace'
      ) {
        const args = (
          input.toolId === 'workspace_replace'
            ? WorkspaceReplaceInputSchema
            : DelegatedWorkspaceProposeInputSchema
        ).parse(input.args);
        const evidence = await readRunDocumentEvidence(client, ctx);
        const read = evidence.reads.find((item) => item.invocation_id === args.read_invocation_id);
        if (!read) throw forbidden('edit requires accepted same-Run full read');
        selected = await resolveCurrentFrozenWorkspaceGrant(
          client,
          ctx.ownerId,
          grants,
          read.workspace_id,
        );
        if (
          read.registration_digest !== selected.registration_digest ||
          !(await isCurrentWorkspaceWritablePath(client, ctx.ownerId, selected, read.relative_path))
        )
          throw forbidden();
        const baseBytes = utf8Bytes(read.result.content);
        if (
          hashBytes(baseBytes) !== read.result.version ||
          baseBytes.length !== read.result.byte_length
        )
          throw forbidden();
        const replaces = await assertDocumentTargetAvailable(client, ctx, read, {
          proposal: input.toolId === 'workspace_propose_replace',
        });
        const compiled = compileWorkspaceEdit(read.result.content, args.change);
        documentEdit = {
          base_read_invocation_id: read.invocation_id,
          relative_path: read.relative_path,
          base_version: read.result.version,
          ...(compiled.ok
            ? { exact_new_content: compiled.exact_new_content, new_version: compiled.new_version }
            : { operation_error: compiled.reason }),
          ...(replaces ? { replaces_invocation_id: replaces } : {}),
        };
      } else throw forbidden();
      if (!botScopeAllows(scope, input.toolId, selected.workspace_id)) throw forbidden();
    }
    const invocationId = randomUUID();
    if (input.toolId === 'workspace_apply_replace')
      documentApprovalId ??= WorkspaceApplyReplaceInputSchema.parse(input.args).approval_id;
    await client.query(
      `INSERT INTO tool_invocations (invocation_id, owner_id, conversation_id, run_id, call_key,
        first_attempt_id, first_request_id, tool_id, args_hash, args_bytes, execution_kind, frozen_context)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)`,
      [
        invocationId,
        ctx.ownerId,
        ctx.conversationId,
        ctx.runId,
        input.callKey,
        ctx.attemptId,
        ctx.requestId,
        input.toolId,
        digest.argsHash,
        digest.argsBytes,
        input.executionKind,
        JSON.stringify({
          ...freezeContext({ ...ctx, workspaceGrant: selected }),
          ...(documentEdit ? { documentEdit } : {}),
          ...(documentCreate ? { documentCreate } : {}),
          ...(documentApprovalId === undefined ? {} : { documentApprovalId }),
        }),
      ],
    );
    if (documentApprovalId !== undefined) {
      if (!selected || input.executionKind !== 'non_transactional') throw forbidden();
      await bindDocumentApprovalApply(client, {
        ownerId: ctx.ownerId,
        conversationId: ctx.conversationId,
        runId: ctx.runId,
        workspaceGrant: selected,
        approvalId: documentApprovalId,
        invocationId,
      });
    }
    return { invocationId };
  });
}
