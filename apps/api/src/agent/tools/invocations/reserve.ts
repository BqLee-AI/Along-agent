import { SandboxRunInputSchema, type DesktopActionPayload } from '@along/contracts';
import { MAX_PARALLEL_READ_CALLS } from '../../../platform/harness-contracts';
import { DesktopUseActionSchema } from '../../../platform/desktop-tool-contracts';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  bindDocumentApprovalApply,
  getDocumentApproval,
  listDocumentApprovals,
} from '../../../features/approvals/public.js';
import {
  canonicalWorkspaceFilename,
  canOpenWorkspaceFile,
  compileWorkspaceEdit,
  getWorkspaceOutputIdentity,
  hashBytes,
  resolveCurrentFrozenWorkspaceGrant,
  utf8Bytes,
  isCurrentWorkspaceWritablePath,
} from '../../../features/workspaces/public.js';
import { hasRunBoundAttachment } from '../../../features/conversations/public.js';
import { forbidden, stateConflict } from '../../../platform/errors.js';
import { botScopeAllows, lockRunBotScope, type BotScope } from '../../../features/bots/public.js';
import { isFrozenMcpToolAuthorizedInTx } from '../../../features/remote-mcp/public.js';
import { permitsRunTool, readRunPolicy } from '../run-policy.js';
import { isActiveOwner } from '../../../features/identity/public.js';
import { findFrozenMcpTool, isToolId, resolveRunToolPolicy } from '../definitions.js';
import { allowsParallelReads, validParallelRead } from '../parallel-reads.js';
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
import { toDesktopActionPayload } from '../../../features/desktop/public.js';
import {
  freezeContext,
  invocationSchema,
  lockToolRunBinding,
  workspaceAuthorized,
  type Invocation,
} from './binding.js';
import { assertDocumentTargetAvailable } from './document-target.js';
import { canonicalJson, digestInvocationArgs } from './args.js';
import { hasBlockingInvocationFailure } from './run-state.js';
import { classifyLedgerOutcome } from '../outcome-policy.js';
import { readRunSkillScope } from '../skill-scope.js';

type ParallelBatch = NonNullable<Invocation['frozen_context']['parallelBatch']>;
type DigestedReservation = ReservationInput & { argsHash: string; argsBytes: number };
type ReservationResult = { invocationIds: string[] } | { pauseRequested: true };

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
  const result = await reserveInvocations(pool, ctx, [input], options);
  return 'pauseRequested' in result ? result : { invocationId: result.invocationIds[0]! };
}

export function reserveInvocationBatch(
  pool: Pool,
  ctx: ToolContext,
  inputs: readonly ReservationInput[],
  options: { deferOnPause: true },
): Promise<ReservationResult> {
  return reserveInvocations(pool, ctx, inputs, options, true);
}

async function reserveInvocations(
  pool: Pool,
  ctx: ToolContext,
  inputs: readonly ReservationInput[],
  options?: { deferOnPause: true },
  batch = false,
): Promise<ReservationResult> {
  if (batch && (inputs.length < 2 || inputs.length > MAX_PARALLEL_READ_CALLS))
    throw stateConflict('invalid parallel read batch size');
  const reservations = inputs.map((input): DigestedReservation => {
    if (input.callKey.length === 0 || input.callKey.length > 200)
      throw stateConflict('invalid tool call slot');
    return { ...input, ...digestInvocationArgs(input.args) };
  });
  return withRunTransaction(pool, ctx.ownership, async (client) => {
    const binding = await lockToolRunBinding(client, ctx);
    const first = batch ? /^harness\/([1-9]\d*)$/.exec(reservations[0]!.callKey) : null;
    const parallelBatch = batch
      ? { firstCallNo: Number(first?.[1]), size: reservations.length }
      : undefined;
    if (
      parallelBatch &&
      (!Number.isSafeInteger(parallelBatch.firstCallNo) ||
        parallelBatch.firstCallNo + parallelBatch.size - 1 > 64 ||
        reservations.some(
          (input, i) => input.callKey !== `harness/${parallelBatch.firstCallNo + i}`,
        ))
    )
      throw stateConflict('invalid parallel read slots');

    // The Run lock serializes new slots; replay locks existing rows in proposal
    // order, never UUID, timestamp or lexicographic slot order.
    const existing: Invocation[] = [];
    for (const input of reservations) {
      // Key columns are immutable (0014 trigger); FOR NO KEY UPDATE stays compatible
      // with FK KEY SHARE locks from external-action approval revisions.
      const result = await client.query(
        'SELECT * FROM tool_invocations WHERE run_id = $1 AND call_key = $2 FOR NO KEY UPDATE',
        [ctx.runId, input.callKey],
      );
      if (!result.rows[0]) continue;
      const row = invocationSchema.parse(result.rows[0]);
      if (row.owner_id !== ctx.ownerId || row.conversation_id !== ctx.conversationId)
        throw forbidden();
      if (
        row.tool_id !== input.toolId ||
        row.args_hash !== input.argsHash ||
        row.args_bytes !== input.argsBytes ||
        row.execution_kind !== input.executionKind ||
        row.frozen_context.parallelBatch?.firstCallNo !== parallelBatch?.firstCallNo ||
        row.frozen_context.parallelBatch?.size !== parallelBatch?.size
      )
        throw stateConflict('tool call slot content conflict');
      existing.push(row);
    }
    if (existing.length && existing.length !== reservations.length)
      throw stateConflict('partial tool batch replay');
    if (!batch && existing.length) return { invocationIds: [existing[0]!.invocation_id] };
    if (
      (!existing.length || existing.some((row) => row.state !== 'completed')) &&
      !binding.canExecute
    )
      throw stateConflict('Run/attempt cannot reserve new tool execution');

    // Check current owner and all accepted sources before taking Bot scope.
    // Policy may lock memory/model state; never hold Bot FOR SHARE while waiting for it.
    if (batch && !(await isActiveOwner(client, ctx.ownerId, { lock: 'share' }))) throw forbidden();
    const run = await readRunPolicy(client, ctx);
    if (batch && !existing.length) {
      const slots = new Set(run.states.map((row) => row.call_key));
      if (
        run.states.some(
          (row) =>
            row.state !== 'completed' ||
            hasBlockingInvocationFailure(row) ||
            classifyLedgerOutcome(row) === 'denied',
        ) ||
        run.states.length + reservations.length > 64 ||
        parallelBatch!.firstCallNo !== run.states.length + 1 ||
        run.states.some((_row, i) => !slots.has(`harness/${i + 1}`))
      )
        throw stateConflict('parallel reads require a continuous accepted prefix');
      // An accepted approval belongs to an earlier safe point, never to a new
      // batch in the same attempt before the required suspension.
      if (run.states.some((row) => row.outcome_kind === 'approval_pending')) {
        const pending = await client.query(
          `SELECT 1 FROM tool_invocations
           WHERE run_id=$1 AND accepted_attempt_id=$2 AND outcome_kind='approval_pending'`,
          [ctx.runId, ctx.attemptId],
        );
        if (pending.rowCount)
          throw stateConflict('approval requires suspension before further actions');
      }
    } else if (!batch && run.states.some((row) => row.state === 'reserved')) {
      const unresolvedBatch = await client.query(
        `SELECT 1 FROM tool_invocations
         WHERE run_id=$1 AND state='reserved' AND frozen_context ? 'parallelBatch'`,
        [ctx.runId],
      );
      if (unresolvedBatch.rowCount) throw stateConflict('previous parallel batch is unresolved');
    }
    for (const input of reservations) {
      if (!ctx.allowlist.includes(input.toolId))
        throw forbidden('tool outside current Run authority');
      if (batch) {
        const policy = resolveRunToolPolicy(ctx, input.toolId);
        if (
          !isToolId(input.toolId) ||
          policy?.policyClass !== 'L0' ||
          !policy.parallelSafe ||
          policy.freeFormEgress ||
          policy.createsPersistentCopy ||
          policy.executionKind !== 'read_only' ||
          input.executionKind !== policy.executionKind
        )
          throw forbidden('tool cannot execute in a parallel read batch');
        if (!validParallelRead(input.toolId, input.args, ctx.allowlist))
          throw stateConflict('invalid parallel read arguments');
        if (
          ['get_task', 'list_followups'].includes(input.toolId) &&
          ctx.authorizationRevision !== 'delegation/1'
        )
          throw forbidden();
      }
      if (!existing.length && !permitsRunTool(input.toolId, run))
        throw forbidden('tool outside current Run authority');
    }
    const scope = await lockRunBotScope(client, ctx);
    const skill = await readRunSkillScope(client, ctx, scope);
    const allowed = ctx.allowlist.filter(
      (name) => skill.allowedTools.has(name) && permitsRunTool(name, run),
    );
    if (batch && !existing.length && !allowsParallelReads(allowed))
      throw forbidden('parallel read authority unavailable');
    for (let i = 0; i < reservations.length; i++) {
      const input = reservations[i]!;
      if (existing[i]?.state === 'completed') continue;
      if (!skill.allowedTools.has(input.toolId))
        throw forbidden('tool outside current Run authority');
      if (batch && !validParallelRead(input.toolId, input.args, allowed))
        throw stateConflict('invalid narrowed parallel read arguments');
    }
    if (existing.length) {
      for (const row of existing) {
        if (
          !(await workspaceAuthorized(client, ctx, row)) ||
          !botScopeAllows(scope, row.tool_id, row.frozen_context.workspaceGrant?.workspace_id)
        )
          throw forbidden();
      }
      return { invocationIds: existing.map((row) => row.invocation_id) };
    }
    // Pause registration takes the same attempt -> Run locks, so the
    // reservation and pause request have a single ordering.
    if (options?.deferOnPause) {
      const pending = await client.query(
        `SELECT 1 FROM harness_pauses WHERE owner_id=$1 AND run_id=$2 AND attempt_id=$3 AND state='pending'`,
        [ctx.ownerId, ctx.runId, ctx.attemptId],
      );
      if (pending.rowCount) return { pauseRequested: true };
    }
    const invocationIds: string[] = [];
    for (const input of reservations)
      invocationIds.push(await insertReservation(client, ctx, input, scope, parallelBatch));
    return { invocationIds };
  });
}

async function insertReservation(
  client: PoolClient,
  ctx: ToolContext,
  input: DigestedReservation,
  scope: BotScope,
  parallelBatch?: ParallelBatch,
): Promise<string> {
  if (input.toolId === 'workspace_create' && ctx.authorizationRevision !== 'delegation/1')
    throw forbidden();
  if (
    input.toolId === 'feishu_docx_read' &&
    (ctx.authorizationRevision !== 'delegation/1' || !ctx.feishuDocx || !('kind' in ctx.feishuDocx))
  )
    throw forbidden();
  if (
    input.toolId === 'learn_docs_search' &&
    (ctx.authorizationRevision !== 'delegation/1' || !!ctx.feishuDocx)
  )
    throw forbidden();
  if (input.toolId.startsWith('mcp__')) {
    const frozenTool = findFrozenMcpTool(ctx.mcpTools, input.toolId);
    if (
      ctx.authorizationRevision !== 'delegation/1' ||
      Boolean(ctx.feishuDocx) ||
      !frozenTool ||
      input.executionKind !== 'read_only' ||
      !(await isFrozenMcpToolAuthorizedInTx(client, ctx.ownerId, frozenTool))
    ) {
      throw forbidden('managed mcp tool outside current Run authority');
    }
  }
  let selected: ToolContext['workspaceGrant'] = null;
  let documentEdit: ToolContext['documentEdit'];
  let documentCreate: ToolContext['documentCreate'];
  let documentApprovalId: string | undefined;
  let sandboxMounts:
    | Array<
        | { source: 'attachment'; attachment_id: string; mount_name?: string }
        | {
            source: 'workspace';
            workspace_grant: NonNullable<ToolContext['workspaceGrant']>;
            relative_path: string;
            mount_name?: string;
          }
      >
    | undefined;
  let sandboxInputSources: Array<'private_local' | 'external_untrusted'> | undefined;
  let desktopAction: DesktopActionPayload | undefined;
  if (input.toolId === 'desktop_use') {
    const parsedDesktop = DesktopUseActionSchema.safeParse(input.args);
    if (parsedDesktop.success) {
      desktopAction = toDesktopActionPayload(parsedDesktop.data) ?? undefined;
    }
  }
  if (input.toolId === 'sandbox_run') {
    if (ctx.authorizationRevision !== 'delegation/1' || input.executionKind !== 'non_transactional')
      throw forbidden();
    if (!botScopeAllows(scope, 'sandbox_run')) throw forbidden();
    const args = SandboxRunInputSchema.parse(input.args);
    const grants = ctx.workspaceGrants ?? [];
    const mounts: NonNullable<typeof sandboxMounts> = [];
    const sources = new Set<'private_local' | 'external_untrusted'>();
    for (const file of args.input_files ?? []) {
      if (file.source === 'attachment') {
        const ok = await hasRunBoundAttachment(client, {
          ownerId: ctx.ownerId,
          conversationId: ctx.conversationId,
          runId: ctx.runId,
          attachmentId: file.attachment_id,
        });
        if (!ok) throw forbidden('attachment outside current Run authority');
        sources.add('external_untrusted');
        sources.add('private_local');
        mounts.push({
          source: 'attachment',
          attachment_id: file.attachment_id,
          ...(file.mount_name ? { mount_name: file.mount_name } : {}),
        });
      } else {
        const grant = await resolveCurrentFrozenWorkspaceGrant(
          client,
          ctx.ownerId,
          grants,
          file.workspace_id,
        );
        if (!botScopeAllows(scope, 'sandbox_run', grant.workspace_id)) throw forbidden();
        const readable = await canOpenWorkspaceFile(ctx.ownerId, grant, file.relative_path, client);
        if (!readable) throw forbidden('workspace file outside current Run authority');
        sources.add('private_local');
        mounts.push({
          source: 'workspace',
          workspace_grant: grant,
          relative_path: file.relative_path,
          ...(file.mount_name ? { mount_name: file.mount_name } : {}),
        });
      }
    }
    sandboxMounts = mounts;
    sandboxInputSources = [...sources];
  }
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
      input.argsHash,
      input.argsBytes,
      input.executionKind,
      JSON.stringify({
        ...freezeContext({ ...ctx, workspaceGrant: selected }),
        ...(parallelBatch ? { parallelBatch } : {}),
        ...(documentEdit ? { documentEdit } : {}),
        ...(documentCreate ? { documentCreate } : {}),
        ...(documentApprovalId === undefined ? {} : { documentApprovalId }),
        ...(sandboxMounts !== undefined ? { sandboxMounts } : {}),
        ...(sandboxInputSources !== undefined ? { sandboxInputSources } : {}),
        ...(desktopAction !== undefined ? { desktopAction } : {}),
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
  return invocationId;
}
