import { httpStatusForError, workspaceGrantSchema } from '@along/contracts';
import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import {
  resolveFrozenWorkspaceGrant,
  validateWorkspaceGrant,
  hashBytes,
  utf8Bytes,
  canonicalWorkspaceFilename,
  getWorkspaceOutputIdentity,
  compileWorkspaceEdit,
} from '../../../features/workspaces/public.js';
import {
  getDocumentApproval,
  listDocumentApprovals,
  readFrozenToolApproval,
  bindDocumentApprovalApply,
  readDocumentApprovalReceipt,
} from '../../../features/approvals/public.js';
import { readRunDocumentEvidence } from '../evidence/run-evidence.js';
import { assertDocumentTargetAvailable } from './document-target.js';
import { isActiveOwner } from '../../../features/identity/public.js';
import {
  feishuBotDocxGrantSchema,
  loadFeishuBotDocxConfiguration,
  readFeishuBotObservationKey,
  sealFeishuBotObservation,
} from '../../../features/office-connectors/public.js';
import { withTransaction } from '../../../db/transaction.js';
import { canonicalJson as serializeCanonicalJson } from '../../../platform/canonical-json.js';
import { forbidden, notFound, stateConflict, ApplicationError } from '../../../platform/errors.js';
import {
  assertToolRunBinding,
  lockToolRunBinding as lockConversationToolBinding,
  lockToolEffectAcceptanceBinding,
} from '../../../features/conversations/public.js';
import { withRunTransaction } from '../../execution/driver/ownership.js';
import type {
  InvocationInput,
  ReservationInput,
  ToolContext,
  ToolOutcome,
  ToolResult,
} from '../contracts.js';
import { parseResult, resultKind } from '../result-schema.js';
import {
  ReadRunObservationInputSchema,
  WorkspaceApplyReplaceInputSchema,
  WorkspaceReplaceInputSchema,
  DELEGATED_WORKSPACE_READ_SCHEMAS,
  DelegatedWorkspaceProposeInputSchema,
  WorkspaceCreateInputSchema,
} from '../schemas.js';
import { assertContextSourceAuthorized } from './context-source.js';
import { botScopeAllows, lockRunBotScope } from '../../../features/bots/public.js';
import {
  readAcceptedInvocationResult,
  validateAcceptedMemoryObservation,
} from './accepted-result.js';

const HASH_DOMAIN = 'along/tool-args/v1\0';
const frozenSchema = z
  .object({
    confirmedTimezone: z.string().nullable(),
    anchorReceivedAtUtc: z.string(),
    receivedAtUtc: z.string(),
    foldChoice: z.enum(['first', 'second', 'none']),
    rulesetId: z.string(),
    tzdbVersion: z.string(),
    aliasVersion: z.string(),
    available: z.boolean(),
    workspaceGrant: workspaceGrantSchema.nullable().optional(),
    documentApprovalId: z.string().uuid().optional(),
    authorizationRevision: z.literal('delegation/1').optional(),
    feishuDocx: z
      .union([
        z
          .object({
            connectionId: z.string().uuid(),
            sessionId: z.string().uuid(),
            url: z.string(),
          })
          .strict(),
        feishuBotDocxGrantSchema,
      ])
      .optional(),
    documentEdit: z
      .object({
        base_read_invocation_id: z.string().uuid(),
        relative_path: z.string(),
        base_version: z.string(),
        exact_new_content: z.string().optional(),
        new_version: z.string().optional(),
        operation_error: z
          .enum(['literal_not_found', 'literal_not_unique', 'unchanged'])
          .optional(),
        replaces_invocation_id: z.string().uuid().optional(),
      })
      .strict()
      .optional(),
    documentCreate: z
      .object({
        output_directory: z.string(),
        directory_identity: z.string(),
        relative_path: z.string(),
        content_base64: z
          .string()
          .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/),
        new_version: z.string(),
        replaces_invocation_id: z.string().uuid().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
const invocationSchema = z.object({
  invocation_id: z.string().uuid(),
  owner_id: z.string().uuid(),
  conversation_id: z.string().uuid(),
  run_id: z.string().uuid(),
  tool_id: z.string(),
  args_hash: z.string(),
  args_bytes: z.number().int(),
  execution_kind: z.enum(['local', 'read_only', 'non_transactional']),
  frozen_context: frozenSchema,
  state: z.enum(['reserved', 'unknown', 'completed']),
  outcome_kind: z.string().nullable(),
  accepted_result: z.unknown(),
  result_version: z.number().nullable(),
  approval_id: z.string().uuid().nullable(),
});
type Invocation = z.infer<typeof invocationSchema>;
const canonicalJson = (value: unknown) =>
  serializeCanonicalJson(value, 'tool arguments must be JSON');

// JSON identity is computed before tool schemas supply defaults. Nothing here
// trims strings, normalizes Unicode, or persists the original arguments.
export function digestInvocationArgs(args: unknown): { argsHash: string; argsBytes: number } {
  const canonical = canonicalJson(args);
  return {
    argsHash: createHash('sha256').update(HASH_DOMAIN).update(canonical).digest('hex'),
    argsBytes: Buffer.byteLength(canonical, 'utf8'),
  };
}

// Only explicit, trusted domain failures become durable failed results. In
// particular pg errors and unknown exceptions must abort the whole transaction.
export class ToolExecutionError extends Error {
  constructor() {
    super('tool execution failed');
  }
}
const failed: ToolResult = {
  status: 'failed',
  error: { code: 'TOOL_ERROR', message: '工具执行失败；本次调用不会自动重试。' },
};
const unknown: ToolResult = {
  status: 'unknown',
  error: { code: 'TOOL_EFFECT_UNKNOWN', message: '工具效果尚未确认；不会自动再次执行。' },
};
const denied: ToolResult = {
  status: 'denied',
  error: { code: 'TOOL_FORBIDDEN', message: '当前无权访问此工具调用。' },
};
const permissionDenied: ToolResult = {
  status: 'denied',
  error: { code: 'TOOL_DENIED', message: 'tool not in allowlist' },
};

// Conversations owns execution qualification; tools owns the immutable result
// ledger. Keep the permission-stop check under the same Run lock as acceptance.
export async function lockToolRunBinding(client: PoolClient, ctx: ToolContext) {
  const binding = await lockConversationToolBinding(client, ctx);
  if (!binding.canExecute || ctx.authorizationRevision !== 'delegation/1') return binding;
  const result = await client.query<{ denied: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM tool_invocations
       WHERE owner_id=$1 AND conversation_id=$2 AND run_id=$3
         AND (state='unknown' OR (state='completed'
           AND accepted_result->>'status'='denied'
           AND accepted_result->'error'->>'code' IN ('TOOL_FORBIDDEN','TOOL_DENIED')))
     ) AS denied`,
    [ctx.ownerId, ctx.conversationId, ctx.runId],
  );
  return { canExecute: !result.rows[0]!.denied };
}

function freezeContext(ctx: ToolContext): z.infer<typeof frozenSchema> {
  return {
    confirmedTimezone: ctx.confirmedTimezone,
    anchorReceivedAtUtc: ctx.anchorReceivedAtUtc,
    receivedAtUtc: ctx.receivedAtUtc,
    foldChoice: ctx.foldChoice,
    rulesetId: ctx.timeContext.ruleset_id,
    tzdbVersion: ctx.timeContext.tzdb_version,
    aliasVersion: ctx.timeContext.available ? ctx.timeContext.aliases.version : 'unavailable',
    available: ctx.timeContext.available,
    workspaceGrant: ctx.workspaceGrant ?? null,
    ...(ctx.authorizationRevision ? { authorizationRevision: ctx.authorizationRevision } : {}),
    ...(ctx.feishuDocx ? { feishuDocx: ctx.feishuDocx } : {}),
  };
}
function workspaceAuthorized(ctx: ToolContext, row: Invocation): boolean {
  if (!row.tool_id.startsWith('workspace_')) return true;
  const grant = row.frozen_context.workspaceGrant;
  if (
    !grant ||
    (ctx.authorizationRevision === 'delegation/1'
      ? !ctx.workspaceGrants?.some((item) => canonicalJson(item) === canonicalJson(grant))
      : canonicalJson(grant) !== canonicalJson(ctx.workspaceGrant ?? null))
  )
    return false;
  try {
    validateWorkspaceGrant(ctx.ownerId, grant);
    return true;
  } catch {
    return false;
  }
}

async function liveBotAllows(
  client: PoolClient,
  ctx: ToolContext,
  row: Invocation,
): Promise<boolean> {
  return botScopeAllows(
    await lockRunBotScope(client, ctx),
    row.tool_id,
    row.frozen_context.workspaceGrant?.workspace_id,
  );
}

function executionContext(ctx: ToolContext, row: Invocation): ToolContext {
  const frozen = row.frozen_context;
  if (ctx.authorizationRevision !== frozen.authorizationRevision)
    throw forbidden('authorization revision differs from frozen invocation');
  if (
    row.tool_id === 'feishu_docx_read' &&
    (!ctx.feishuDocx ||
      !frozen.feishuDocx ||
      canonicalJson(ctx.feishuDocx) !== canonicalJson(frozen.feishuDocx))
  )
    throw forbidden('Feishu grant differs from frozen invocation');
  if (
    frozen.workspaceGrant &&
    (ctx.authorizationRevision === 'delegation/1'
      ? !ctx.workspaceGrants?.some(
          (item) => canonicalJson(item) === canonicalJson(frozen.workspaceGrant),
        )
      : canonicalJson(frozen.workspaceGrant) !== canonicalJson(ctx.workspaceGrant ?? null))
  )
    throw forbidden('workspace grant differs from frozen invocation');
  if (frozen.workspaceGrant) validateWorkspaceGrant(ctx.ownerId, frozen.workspaceGrant);
  if (
    frozen.available &&
    (!ctx.timeContext.available ||
      ctx.timeContext.ruleset_id !== frozen.rulesetId ||
      ctx.timeContext.tzdb_version !== frozen.tzdbVersion ||
      ctx.timeContext.aliases.version !== frozen.aliasVersion)
  ) {
    throw new ApplicationError(400006, 'TZDB_UNAVAILABLE', '预约的时间规则版本暂不可用。');
  }
  return {
    ...ctx,
    workspaceGrant: frozen.workspaceGrant ?? null,
    documentEdit: frozen.documentEdit,
    documentCreate: frozen.documentCreate,
    confirmedTimezone: frozen.confirmedTimezone,
    anchorReceivedAtUtc: frozen.anchorReceivedAtUtc,
    receivedAtUtc: frozen.receivedAtUtc,
    foldChoice: frozen.foldChoice,
    timeContext: frozen.available
      ? ctx.timeContext
      : {
          available: false,
          ruleset_id: frozen.rulesetId,
          tzdb_version: frozen.tzdbVersion,
          missing: [],
        },
  };
}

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
    if (
      ctx.allowlist.includes('browser_search_public_web') ||
      ctx.allowlist.includes('browser_research_public_web')
    ) {
      // Under the Run lock, an existing slot fixes which branch may execute.
      // Exact slot replays above are not new reservations.
      const prior = await client.query(
        `SELECT 1 FROM tool_invocations WHERE run_id=$1 AND (
           $2='browser_search_public_web' OR tool_id='browser_search_public_web'
           OR (($2='browser_research_public_web') <> (tool_id='browser_research_public_web'))
         ) LIMIT 1`,
        [ctx.runId, input.toolId],
      );
      if (prior.rowCount) throw forbidden('public web research cannot mix with other tools');
    }
    // Pause registration takes the same attempt → Run locks, so the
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
    let selected = ctx.workspaceGrant ?? null;
    let documentEdit: ToolContext['documentEdit'];
    let documentCreate: ToolContext['documentCreate'];
    let documentApprovalId: string | undefined;
    if (ctx.authorizationRevision === 'delegation/1' && input.toolId.startsWith('workspace_')) {
      const grants = ctx.workspaceGrants ?? [];
      if (
        input.toolId === 'workspace_list' ||
        input.toolId === 'workspace_grep' ||
        input.toolId === 'workspace_read'
      ) {
        const args = DELEGATED_WORKSPACE_READ_SCHEMAS[input.toolId].parse(input.args);
        selected = resolveFrozenWorkspaceGrant(ctx.ownerId, grants, args.workspace_id);
      } else if (input.toolId === 'workspace_apply_replace') {
        documentApprovalId = WorkspaceApplyReplaceInputSchema.parse(input.args).approval_id;
        const approval = await getDocumentApproval(client, ctx.ownerId, documentApprovalId);
        if (approval.conversation_id !== ctx.conversationId || approval.run_id !== ctx.runId)
          throw forbidden();
        selected = resolveFrozenWorkspaceGrant(ctx.ownerId, grants, approval.workspace_id);
        if (canonicalJson(selected) !== canonicalJson(approval.workspace_grant)) throw forbidden();
      } else if (input.toolId === 'workspace_create') {
        if (!ctx.allowlist.includes(input.toolId) || input.executionKind !== 'non_transactional')
          throw forbidden();
        const args = WorkspaceCreateInputSchema.parse(input.args);
        selected = resolveFrozenWorkspaceGrant(ctx.ownerId, grants, args.workspace_id);
        const directoryIdentity = await getWorkspaceOutputIdentity(
          ctx.ownerId,
          selected,
          args.output_directory,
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
        selected = resolveFrozenWorkspaceGrant(ctx.ownerId, grants, read.workspace_id);
        const summary = validateWorkspaceGrant(ctx.ownerId, selected);
        if (
          read.registration_digest !== selected.registration_digest ||
          !summary.writable_paths.includes(read.relative_path)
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
    }
    if (selected) validateWorkspaceGrant(ctx.ownerId, selected);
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

async function loadInvocation(
  client: PoolClient,
  ctx: ToolContext,
  input: InvocationInput,
  acceptingExternalFact = false,
): Promise<{ row: Invocation; canExecute: boolean }> {
  const binding = await (
    acceptingExternalFact ? lockToolEffectAcceptanceBinding : lockToolRunBinding
  )(client, ctx);
  const result = await client.query(
    `SELECT * FROM tool_invocations WHERE invocation_id = $1 AND owner_id = $2 AND run_id = $3 AND conversation_id = $4 FOR UPDATE`,
    [input.invocationId, ctx.ownerId, ctx.runId, ctx.conversationId],
  );
  if (!result.rows[0]) throw notFound('tool invocation not found');
  return { row: invocationSchema.parse(result.rows[0]), canExecute: binding.canExecute };
}
async function audit(
  client: PoolClient,
  ctx: ToolContext,
  row: Invocation,
  kind: string,
  result: ToolResult,
  hash = row.args_hash,
): Promise<void> {
  const approvalId =
    result.status === 'ok' && result.result.kind === 'approval'
      ? result.result.approval.approvalId
      : null;
  await client.query(
    `INSERT INTO tool_calls (id,owner_id,run_id,attempt_id,tool_id,args_hash,decision,approval_id,error_code,invocation_id,request_id,record_kind,outcome_kind)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      randomUUID(),
      ctx.ownerId,
      ctx.runId,
      ctx.attemptId,
      row.tool_id,
      hash,
      result.status === 'denied' ? 'deny' : 'allow',
      approvalId,
      result.status === 'ok'
        ? result.result.kind === 'time_error'
          ? result.result.error.code
          : null
        : result.error.code,
      row.invocation_id,
      ctx.requestId,
      kind,
      resultKind(result),
    ],
  );
}

export interface InvocationSnapshot {
  invocation_id: string;
  tool_id: string;
  result: ToolResult;
}

// Bootstrap reads accepted facts only. No invocation/attempt/Run locks are
// acquired here: callers may already hold attempt → Run locks, and historical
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
    if (!workspaceAuthorized(ctx, row)) throw forbidden('workspace authorization revoked');
    const accepted = parseResult(await readAcceptedInvocationResult(client, ctx, row));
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

async function accept(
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
  } else if (row.tool_id !== 'browser_research_public_web' && logical.includes('\\u0000')) {
    serialized = JSON.stringify({
      encoding: 'json-base64/1',
      data: Buffer.from(logical, 'utf8').toString('base64'),
    });
  }
  if (logicalBytes > 240000) throw stateConflict('tool result exceeds safe snapshot bound');
  if (result.status === 'ok' && result.result.kind === 'context_slice' && logicalBytes > 16384)
    throw stateConflict('context page exceeds safe snapshot bound');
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
async function denyInvocation(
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

async function gate(
  client: PoolClient,
  ctx: ToolContext,
  row: Invocation,
  input: InvocationInput,
  canExecute: boolean,
  validateReplay?: (client: PoolClient, result: ToolResult) => Promise<boolean>,
  denialMode: 'audit' | 'complete-reservation' = 'complete-reservation',
): Promise<ToolOutcome | null> {
  const digest = digestInvocationArgs(input.args);
  if (
    !(await isActiveOwner(
      client,
      ctx.ownerId,
      [
        'create_reminder',
        'cancel_reminder',
        'register_followup',
        'cancel_followup',
        'browser_download_public_csv',
        'browser_use',
      ].includes(row.tool_id)
        ? { lock: 'share' }
        : {},
    ))
  )
    return denyInvocation(client, ctx, row);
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
  if (!workspaceAuthorized(ctx, row) || ctx.signal?.aborted)
    return denyInvocation(client, ctx, row);
  if (!ctx.allowlist.includes(row.tool_id))
    return denyInvocation(client, ctx, row, permissionDenied, denialMode);
  // A previously issued permit may still be reconciled without granting another effect.
  if (row.state !== 'unknown' && !(await liveBotAllows(client, ctx, row)))
    return denyInvocation(client, ctx, row, permissionDenied, denialMode);
  if (
    [
      'set_user_timezone',
      'create_reminder',
      'get_task',
      'cancel_reminder',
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
  if (row.state === 'reserved' && !canExecute) return denyInvocation(client, ctx, row);
  return null;
}

export async function executeLocalInvocation(
  pool: Pool,
  ctx: ToolContext,
  input: InvocationInput,
  execute: (client: PoolClient, frozenContext: ToolContext) => Promise<ToolResult>,
  validateBeforeReplay?: (client: PoolClient, accepted: ToolResult) => Promise<boolean>,
): Promise<ToolOutcome> {
  return withRunTransaction(pool, ctx.ownership, async (client) => {
    const { row, canExecute } = await loadInvocation(client, ctx, input);
    const gated = await gate(client, ctx, row, input, canExecute, validateBeforeReplay);
    if (gated) return gated;
    if (row.execution_kind === 'non_transactional' || row.state !== 'reserved')
      throw stateConflict('invocation requires non-transactional coordinator');
    const frozenContext = executionContext(ctx, row);
    await client.query('SAVEPOINT tool_business');
    let result: ToolResult;
    try {
      result = await execute(client, frozenContext);
    } catch (error) {
      if (!(error instanceof ToolExecutionError)) throw error;
      result = failed;
    }
    if (result.status === 'failed') {
      await client.query('ROLLBACK TO SAVEPOINT tool_business');
      result = failed;
    }
    await client.query('RELEASE SAVEPOINT tool_business');
    const accepted = await accept(
      client,
      ctx,
      row,
      result,
      result.status === 'failed' ? 'failed' : 'accepted',
    );
    return { ...accepted, invocationId: row.invocation_id, replayed: false };
  });
}

// External reads hold no attempt, Run or invocation locks while waiting for IO.
// Concurrent reads may observe different versions; only the first acceptance is
// authoritative, and later readers return that immutable snapshot.
export async function executeReadOnlyInvocation(
  pool: Pool,
  ctx: ToolContext,
  input: InvocationInput,
  execute: (frozenContext: ToolContext) => Promise<ToolResult>,
  validateBeforeAccept?: (client: PoolClient, observed: ToolResult) => Promise<void | ToolResult>,
  validateBeforeReplay?: (client: PoolClient, accepted: ToolResult) => Promise<boolean>,
  prepareRead?: (client: PoolClient) => Promise<'unknown' | void>,
): Promise<ToolOutcome> {
  const qualified = await withRunTransaction(pool, ctx.ownership, async (client) => {
    const { row, canExecute } = await loadInvocation(client, ctx, input);
    const gated = await gate(
      client,
      ctx,
      row,
      input,
      canExecute,
      validateBeforeReplay,
      prepareRead ? 'audit' : 'complete-reservation',
    );
    if (gated) return { outcome: gated, frozen: null };
    if (row.execution_kind !== 'read_only' || row.state !== 'reserved')
      throw stateConflict('invocation is not a reserved read');
    const frozen = executionContext(ctx, row);
    // Reads with a durable dispatch permit must acquire it in the same
    // transaction that checks for a completed receipt.
    if ((await prepareRead?.(client)) === 'unknown') {
      await audit(client, ctx, row, 'unknown', unknown);
      return {
        outcome: { ...unknown, invocationId: row.invocation_id, replayed: true },
        frozen: null,
      };
    }
    return { outcome: null, frozen };
  });
  if (qualified.outcome) return qualified.outcome;
  let observed: ToolResult;
  try {
    ctx.signal?.throwIfAborted();
    observed = await execute(qualified.frozen!);
  } catch (error) {
    if (!(error instanceof ToolExecutionError) && !ctx.signal?.aborted) throw error;
    observed = failed;
  }
  return withRunTransaction(pool, ctx.ownership, async (client) => {
    const { row, canExecute } = await loadInvocation(client, ctx, input);
    // Revalidate before replay, too: a read which was already in flight must
    // not disclose its peer's accepted content after cancellation/revocation.
    if (!canExecute || ctx.signal?.aborted) return denyInvocation(client, ctx, row);
    const gated = await gate(client, ctx, row, input, canExecute, validateBeforeReplay);
    if (gated) return gated;
    executionContext(ctx, row);
    const replacement = await validateBeforeAccept?.(client, observed);
    const accepted = await accept(client, ctx, row, replacement ?? observed, 'accepted');
    return { ...accepted, invocationId: row.invocation_id, replayed: false };
  }).catch((error: unknown) => {
    if (error instanceof ApplicationError && httpStatusForError(error.code) === 403)
      return { ...denied, invocationId: input.invocationId, replayed: false };
    throw error;
  });
}

export interface EffectBinding {
  invocationId: string;
  argsHash: string;
}
export interface EffectEvidence extends EffectBinding {
  evidenceRef: string;
  result: ToolResult;
  fileIdentity?: string;
}
export interface NotAppliedEvidence extends EffectBinding {
  evidenceRef: string;
  notApplied: true;
}
export interface NonTransactionalCapabilities {
  validateDispatch?: (
    client: PoolClient,
    context: ToolContext,
    binding: EffectBinding,
  ) => Promise<void>;
  execute: (binding: EffectBinding) => Promise<EffectEvidence | NotAppliedEvidence>;
  reconcile?: (binding: EffectBinding) => Promise<EffectEvidence | NotAppliedEvidence | null>;
}
const effectEvidenceBase = z.object({
  invocationId: z.string().uuid(),
  argsHash: z.string().regex(/^[a-f0-9]{64}$/),
  evidenceRef: z.string().min(1).max(512),
});
const evidenceSchema = z.union([
  effectEvidenceBase
    .extend({ result: z.unknown(), fileIdentity: z.string().min(1).optional() })
    .strict(),
  effectEvidenceBase.extend({ notApplied: z.literal(true) }).strict(),
]);

// Only the stack receiving a successful reserved->unknown COMMIT may execute.
// Never retry a COMMIT, dispatch, or external action after an uncertain answer.
export async function executeNonTransactionalInvocation(
  pool: Pool,
  ctx: ToolContext,
  input: InvocationInput,
  capabilities: NonTransactionalCapabilities,
): Promise<ToolOutcome> {
  let permitPrepared = false;
  const dispatch = await withRunTransaction(pool, ctx.ownership, async (client) => {
    const { row, canExecute } = await loadInvocation(client, ctx, input);
    const gated = await gate(client, ctx, row, input, canExecute);
    if (gated) return { outcome: gated };
    if (row.execution_kind !== 'non_transactional')
      throw stateConflict('invocation is not non-transactional');
    const binding = { invocationId: row.invocation_id, argsHash: row.args_hash };
    if (row.state === 'unknown') {
      await audit(client, ctx, row, 'unknown', unknown);
      return { outcome: null, permission: false, binding };
    }
    const frozen = executionContext(ctx, row);
    await capabilities.validateDispatch?.(client, frozen, binding);
    await client.query("UPDATE tool_invocations SET state = 'unknown' WHERE invocation_id = $1", [
      row.invocation_id,
    ]);
    await audit(client, ctx, row, 'dispatch', unknown);
    permitPrepared = true;
    return { outcome: null, permission: true, binding };
  }).catch((error: unknown) => {
    if (!permitPrepared) throw error;
    return { outcome: { ...unknown, invocationId: input.invocationId, replayed: false } };
  });
  if (dispatch.outcome) return dispatch.outcome;
  let observed: EffectEvidence | NotAppliedEvidence | null;
  if (dispatch.permission) {
    if (ctx.ownership) {
      await withRunTransaction(pool, ctx.ownership, async (client) => {
        const binding = await lockConversationToolBinding(client, ctx);
        if (!binding.canExecute) throw stateConflict('Run cannot dispatch tool execution');
      });
      ctx.signal?.throwIfAborted();
      ctx.ownership.signal.throwIfAborted();
    }
    try {
      observed = await capabilities.execute(dispatch.binding);
    } catch {
      observed = null;
    }
  } else if (capabilities.reconcile) {
    // Reconciliation capability is read-only, and cannot grant execution.
    observed = await capabilities.reconcile(dispatch.binding);
  } else observed = null;
  if (!observed)
    return { ...unknown, invocationId: input.invocationId, replayed: !dispatch.permission };
  const evidence = evidenceSchema.parse(observed);
  if (
    evidence.invocationId !== dispatch.binding.invocationId ||
    evidence.argsHash !== dispatch.binding.argsHash
  )
    throw stateConflict('effect evidence does not bind invocation/content');
  const result = 'notApplied' in evidence ? failed : parseResult(evidence.result);
  if (
    result.status === 'unknown' ||
    (result.status === 'ok' &&
      (result.result.kind === 'approval' ||
        result.result.kind === 'document_approval' ||
        result.result.kind === 'browser_approval'))
  )
    throw stateConflict('invalid external effect evidence');
  if (
    result.status === 'ok' &&
    (result.result.kind === 'applied' ||
      result.result.kind === 'conflict' ||
      result.result.kind === 'edit_applied' ||
      result.result.kind === 'edit_conflict' ||
      result.result.kind === 'create_applied' ||
      result.result.kind === 'create_conflict' ||
      result.result.kind === 'create_failed')
  ) {
    if (
      result.result.invocation_id !== dispatch.binding.invocationId ||
      result.result.args_hash !== dispatch.binding.argsHash
    )
      throw stateConflict('workspace effect payload does not bind invocation/content');
  }
  const accounted = await withTransaction(pool, async (client) => {
    const { row, canExecute } = await loadInvocation(client, ctx, input, true);
    const disclose =
      !ctx.ownership &&
      (await isActiveOwner(client, ctx.ownerId)) &&
      ctx.allowlist.includes(row.tool_id) &&
      workspaceAuthorized(ctx, row) &&
      (await liveBotAllows(client, ctx, row)) &&
      (!row.tool_id.startsWith('workspace_') || (canExecute && !ctx.signal?.aborted));
    // Record external facts even after cancellation, but never disclose them
    // through a currently revoked allowlist.
    if (row.state === 'completed') {
      if (!disclose) return denyInvocation(client, ctx, row, permissionDenied);
      const accepted = await readAcceptedInvocationResult(client, ctx, row);
      if (canonicalJson(accepted) !== canonicalJson(result))
        throw stateConflict('conflicting external effect evidence');
      await audit(client, ctx, row, 'replayed', accepted);
      return { ...accepted, invocationId: row.invocation_id, replayed: true };
    }
    if (row.state !== 'unknown') throw stateConflict('external effect was not dispatched');
    const accepted = await accept(
      client,
      ctx,
      row,
      result,
      dispatch.permission ? 'accepted' : 'reconciled',
      evidence.evidenceRef,
      'result' in evidence ? evidence.fileIdentity : undefined,
    );
    if (!disclose) return denyInvocation(client, ctx, row, permissionDenied);
    return { ...accepted, invocationId: row.invocation_id, replayed: false };
  }).catch((error: unknown) => {
    if (
      error instanceof ApplicationError &&
      input.toolId !== 'workspace_replace' &&
      input.toolId !== 'workspace_create'
    )
      throw error;
    // A durable once-permit already committed. Acceptance/COMMIT failure does
    // not permit redispatch, nor can it turn external evidence into success.
    return { ...unknown, invocationId: input.invocationId, replayed: false };
  });
  if (!ctx.ownership || accounted.status === 'unknown') return accounted;
  try {
    return await withRunTransaction(pool, ctx.ownership, async (client) => {
      ctx.signal?.throwIfAborted();
      const { row, canExecute } = await loadInvocation(client, ctx, input);
      if (
        !canExecute ||
        row.state !== 'completed' ||
        !ctx.allowlist.includes(row.tool_id) ||
        !workspaceAuthorized(ctx, row) ||
        !(await liveBotAllows(client, ctx, row))
      )
        return { ...permissionDenied, invocationId: row.invocation_id, replayed: false };
      const accepted = await readAcceptedInvocationResult(client, ctx, row);
      if (canonicalJson(accepted) !== canonicalJson(result))
        throw stateConflict('conflicting external effect evidence');
      return { ...accepted, invocationId: row.invocation_id, replayed: !dispatch.permission };
    });
  } catch {
    return { ...permissionDenied, invocationId: input.invocationId, replayed: false };
  }
}
