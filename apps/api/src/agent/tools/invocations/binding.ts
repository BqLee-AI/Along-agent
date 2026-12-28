import { DesktopActionPayloadSchema, workspaceGrantSchema } from '@along/contracts';
import { MAX_PARALLEL_READ_CALLS } from '../../../platform/harness-contracts';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { botScopeAllows, lockRunBotScope } from '../../../features/bots/public.js';
import {
  lockToolEffectAcceptanceBinding,
  lockToolRunBinding as lockConversationToolBinding,
} from '../../../features/conversations/public.js';
import { feishuBotDocxGrantSchema } from '../../../features/office-connectors/public.js';
import {
  assertCurrentWorkspaceGrant,
  canOpenWorkspaceFile,
} from '../../../features/workspaces/public.js';
import { hasRunBoundAttachment } from '../../../features/conversations/public.js';
import { canonicalJson } from './args.js';
import { ApplicationError, forbidden, notFound } from '../../../platform/errors.js';
import type { InvocationInput, ToolContext, ToolResult } from '../contracts.js';
import { resultKind } from '../result-schema.js';
import { assertSkillLoadDisclosure, readRunSkillScope } from '../skill-scope.js';

export const frozenSchema = z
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
    // Batch boundaries survive completed receipts and subsequent adjacent batches.
    parallelBatch: z
      .object({
        firstCallNo: z.number().int().positive(),
        size: z.number().int().min(2).max(MAX_PARALLEL_READ_CALLS),
      })
      .strict()
      .optional(),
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
    sandboxMounts: z
      .array(
        z.discriminatedUnion('source', [
          z
            .object({
              source: z.literal('attachment'),
              attachment_id: z.string().uuid(),
              mount_name: z.string().min(1).max(128).optional(),
            })
            .strict(),
          z
            .object({
              source: z.literal('workspace'),
              workspace_grant: workspaceGrantSchema,
              relative_path: z.string().min(1).max(1024),
              mount_name: z.string().min(1).max(128).optional(),
            })
            .strict(),
        ]),
      )
      .max(16)
      .optional(),
    sandboxInputSources: z
      .array(z.enum(['private_local', 'external_untrusted']))
      .max(2)
      .optional(),
    /** Exact validated desktop action frozen at reservation for one-shot release after approval. */
    desktopAction: DesktopActionPayloadSchema.optional(),
  })
  .strict();

export const invocationSchema = z.object({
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

export type Invocation = z.infer<typeof invocationSchema>;

// Only explicit, trusted domain failures become durable failed results. In
// particular pg errors and unknown exceptions must abort the whole transaction.
export class ToolExecutionError extends Error {
  constructor() {
    super('tool execution failed');
  }
}

export const failed: ToolResult = {
  status: 'failed',
  error: { code: 'TOOL_ERROR', message: '工具执行失败；本次调用不会自动重试。' },
};
export const unknown: ToolResult = {
  status: 'unknown',
  error: { code: 'TOOL_EFFECT_UNKNOWN', message: '工具效果尚未确认；不会自动再次执行。' },
};
export const denied: ToolResult = {
  status: 'denied',
  error: { code: 'TOOL_FORBIDDEN', message: '当前无权访问此工具调用。' },
};
export const permissionDenied: ToolResult = {
  status: 'denied',
  error: { code: 'TOOL_DENIED', message: 'tool not in allowlist' },
};

// Conversations owns execution qualification; tools owns the immutable result
// ledger. Keep the permission-stop check under the same Run lock as acceptance.
export async function lockToolRunBinding(
  client: PoolClient,
  ctx: ToolContext,
  options?: { excludeUnknownInvocationId?: string },
) {
  const binding = await lockConversationToolBinding(client, ctx);
  if (!binding.canExecute || ctx.authorizationRevision !== 'delegation/1') return binding;
  // Unknown effects and inactive attempts are audit-only. Only a live permission
  // stop can settle outstanding batch slots without executing their tools.
  // Live-authority acceptance for sandbox_run may exclude ONLY its own committed
  // unknown dispatch permit; every other unknown invocation in the Run still blocks.
  const excludeId = options?.excludeUnknownInvocationId ?? null;
  const result = await client.query<{ state: string }>(
    `SELECT state FROM tool_invocations
       WHERE owner_id=$1 AND conversation_id=$2 AND run_id=$3
         AND ((state='unknown' AND ($4::uuid IS NULL OR invocation_id <> $4::uuid))
           OR (state='completed'
             AND accepted_result->>'status'='denied'
             AND accepted_result->'error'->>'code' IN ('TOOL_FORBIDDEN','TOOL_DENIED')))
       ORDER BY (state='unknown') DESC LIMIT 1`,
    [ctx.ownerId, ctx.conversationId, ctx.runId, excludeId],
  );
  return {
    canExecute: !result.rows.length,
    permissionStopped: result.rows[0]?.state === 'completed',
  };
}

export function freezeContext(ctx: ToolContext): z.infer<typeof frozenSchema> {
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

export async function workspaceAuthorized(
  client: PoolClient,
  ctx: ToolContext,
  row: Invocation,
): Promise<boolean> {
  if (row.tool_id === 'sandbox_run') return sandboxInputsAuthorized(client, ctx, row);
  if (!row.tool_id.startsWith('workspace_')) return true;
  const grant = row.frozen_context.workspaceGrant;
  if (!grant || !ctx.workspaceGrants?.some((item) => canonicalJson(item) === canonicalJson(grant)))
    return false;
  try {
    await assertCurrentWorkspaceGrant(client, ctx.ownerId, grant);
    return true;
  } catch {
    return false;
  }
}

/** Re-verify every frozen attachment or workspace input mount for `sandbox_run`. */
export async function sandboxInputsAuthorized(
  client: PoolClient,
  ctx: ToolContext,
  row: Invocation,
): Promise<boolean> {
  if (row.tool_id !== 'sandbox_run') return true;
  const mounts = row.frozen_context.sandboxMounts ?? [];
  for (const mount of mounts) {
    if (mount.source === 'attachment') {
      const ok = await hasRunBoundAttachment(client, {
        ownerId: ctx.ownerId,
        conversationId: ctx.conversationId,
        runId: ctx.runId,
        attachmentId: mount.attachment_id,
      });
      if (!ok) return false;
    } else {
      if (
        !ctx.workspaceGrants?.some(
          (item) => canonicalJson(item) === canonicalJson(mount.workspace_grant),
        )
      ) {
        return false;
      }
      try {
        await assertCurrentWorkspaceGrant(client, ctx.ownerId, mount.workspace_grant);
        const readable = await canOpenWorkspaceFile(
          ctx.ownerId,
          mount.workspace_grant,
          mount.relative_path,
          client,
        );
        if (!readable) return false;
      } catch {
        return false;
      }
    }
  }
  return true;
}

export async function liveBotAllows(
  client: PoolClient,
  ctx: ToolContext,
  row: Invocation,
): Promise<boolean> {
  try {
    const scope = await lockRunBotScope(client, ctx);
    // Historical content retains its source permission, not the narrowed new-call
    // capability. Revoked activated skills invalidate every subsequent disclosure.
    if (
      row.tool_id === 'load_skill' &&
      row.state === 'completed' &&
      row.outcome_kind === 'success'
    ) {
      await assertSkillLoadDisclosure(client, ctx, scope, row.invocation_id);
      return true;
    }
    const skill = await readRunSkillScope(client, ctx, scope);
    if (row.tool_id === 'load_skill')
      return row.state === 'completed' || skill.allowedTools.has('load_skill');
    if (row.tool_id === 'sandbox_run') {
      if (row.state !== 'completed' && !skill.allowedTools.has('sandbox_run')) return false;
      if (!botScopeAllows(scope, 'sandbox_run')) return false;
      // Check EVERY workspace mount in frozen sandboxMounts so revoking one workspace
      // while keeping sandbox_run enabled blocks dispatch, in-flight execution, and acceptance.
      for (const mount of row.frozen_context.sandboxMounts ?? []) {
        if (
          mount.source === 'workspace' &&
          !botScopeAllows(scope, 'sandbox_run', mount.workspace_grant.workspace_id)
        ) {
          return false;
        }
      }
      return true;
    }
    return (
      (row.state === 'completed' || skill.allowedTools.has(row.tool_id)) &&
      botScopeAllows(scope, row.tool_id, row.frozen_context.workspaceGrant?.workspace_id)
    );
  } catch (error) {
    // An external fact may still require accounting after permission is lost.
    if (error instanceof ApplicationError && error.errorCode === 'FORBIDDEN') return false;
    throw error;
  }
}

export async function executionContext(
  client: PoolClient,
  ctx: ToolContext,
  row: Invocation,
): Promise<ToolContext> {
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
    !ctx.workspaceGrants?.some(
      (item) => canonicalJson(item) === canonicalJson(frozen.workspaceGrant),
    )
  )
    throw forbidden('workspace grant differs from frozen invocation');
  if (frozen.workspaceGrant)
    await assertCurrentWorkspaceGrant(client, ctx.ownerId, frozen.workspaceGrant);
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

export interface LockedInvocation {
  row: Invocation;
  canExecute: boolean;
  permissionStopped?: boolean;
}

export async function loadInvocation(
  client: PoolClient,
  ctx: ToolContext,
  input: InvocationInput,
  acceptingExternalFact = false,
  options?: { allowSelfUnknown?: boolean },
): Promise<LockedInvocation> {
  // Always lock Run/attempt binding BEFORE locking tool_invocations to preserve global lock order.
  const binding = acceptingExternalFact
    ? await lockToolEffectAcceptanceBinding(client, ctx)
    : await lockToolRunBinding(
        client,
        ctx,
        options?.allowSelfUnknown ? { excludeUnknownInvocationId: input.invocationId } : undefined,
      );
  // Use FOR NO KEY UPDATE: trigger 0014 forbids mutating (owner_id, invocation_id),
  // so FK KEY SHARE locks taken when external-action approvals insert successors
  // cannot deadlock with Runtime while waiting for lockOwner.
  const result = await client.query(
    `SELECT * FROM tool_invocations WHERE invocation_id = $1 AND owner_id = $2 AND run_id = $3 AND conversation_id = $4 FOR NO KEY UPDATE`,
    [input.invocationId, ctx.ownerId, ctx.runId, ctx.conversationId],
  );
  if (!result.rows[0]) throw notFound('tool invocation not found');
  return { row: invocationSchema.parse(result.rows[0]), ...binding };
}

export async function audit(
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
