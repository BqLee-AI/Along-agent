import { httpStatusForError } from '@along/contracts';
import type { Pool, PoolClient } from 'pg';
import { lockRunBotScope } from '../../../features/bots/public.js';
import { readRunSkillScope } from '../skill-scope.js';
import { assertAccountMemoryScopeForRun } from '../../../features/memory/public.js';
import {
  callManagedMcpTool,
  isFrozenMcpToolAuthorizedInTx,
  readAuthorizedMcpDispatchTarget,
  resolveMcpAuthHeader,
  validateMcpToolArguments,
} from '../../../features/remote-mcp/public.js';
import { ApplicationError } from '../../../platform/errors.js';
import { withRunTransaction } from '../../execution/driver/ownership.js';
import type { InvocationInput, ToolContext, ToolOutcome, ToolResult } from '../contracts.js';
import { findFrozenMcpTool } from '../definitions.js';
import { lockToolRunBinding } from '../invocations/binding.js';
import { executeReadOnlyInvocation } from '../invocations/invocations.js';
import { permitsNewInvocation } from '../run-policy.js';

const denied: ToolResult = {
  status: 'denied',
  error: { code: 'TOOL_FORBIDDEN', message: '没有当前受管远程 MCP 工具的调用资格。' },
};

// Bounded serialized in-flight re-authorization cadence while waiting on a remote
// HTTP MCP response (never holds DB locks across network IO). Fast calls finish
// before the first tick; hanging calls abort promptly on cancel/disable/delete/unbind.
const INFLIGHT_AUTH_POLL_INTERVAL_MS = 100;

/**
 * Single static read-only handler for all per-Run frozen `mcp__*` tools.
 * Never compiles remote schemas, never reads live unverified catalogs, validates
 * arguments with pure-data traversal before any network IO, re-authorizes every
 * HTTP POST under short attempt/Run/Bot/server locks, actively aborts hanging
 * requests upon Run cancellation or server/Bot revocation, and rejects late results.
 */
export async function invokeManagedMcpTool(
  pool: Pool,
  ctx: ToolContext,
  input: InvocationInput,
): Promise<ToolOutcome> {
  const frozenTool = findFrozenMcpTool(ctx.mcpTools, input.toolId);
  if (!frozenTool) {
    return { ...denied, invocationId: input.invocationId, replayed: false };
  }

  // Global lock order: attempt -> Run -> (invocation) -> memory owner -> Bot FOR SHARE -> mcp_servers FOR SHARE.
  async function authorized(client: PoolClient, dispatch = false): Promise<boolean> {
    if (
      ctx.authorizationRevision !== 'delegation/1' ||
      Boolean(ctx.feishuDocx) ||
      !ctx.allowlist.includes(input.toolId) ||
      ctx.signal?.aborted
    ) {
      return false;
    }
    if (!(await lockToolRunBinding(client, ctx)).canExecute) return false;
    if (dispatch && !(await permitsNewInvocation(client, ctx, input.toolId, input.invocationId))) {
      return false;
    }
    if (!dispatch) await assertAccountMemoryScopeForRun(client, ctx);
    const scope = await lockRunBotScope(client, ctx);
    if (!(await readRunSkillScope(client, ctx, scope)).allowedTools.has(input.toolId)) return false;
    return isFrozenMcpToolAuthorizedInTx(client, ctx.ownerId, frozenTool!);
  }

  return executeReadOnlyInvocation(
    pool,
    ctx,
    input,
    async (frozen) => {
      // Pure-data schema validation runs BEFORE any server lookup, credential decryption, or network IO.
      const validated = validateMcpToolArguments(frozenTool.input_schema, input.args);
      if (!validated.ok) {
        return {
          status: 'denied',
          error: {
            code: 'TOOL_INPUT_INVALID',
            message: `远程 MCP 工具参数不符合冻结 Schema：${validated.reason}。`,
          },
        };
      }

      // Short read transaction: confirm live authority and read destination + sealed credential.
      const target = await withRunTransaction(pool, ctx.ownership, async (client) => {
        if (
          ctx.authorizationRevision !== 'delegation/1' ||
          Boolean(ctx.feishuDocx) ||
          !ctx.allowlist.includes(input.toolId) ||
          frozen.signal?.aborted
        ) {
          return null;
        }
        if (!(await lockToolRunBinding(client, ctx)).canExecute) return null;
        if (!(await permitsNewInvocation(client, ctx, input.toolId, input.invocationId))) {
          return null;
        }
        const scope = await lockRunBotScope(client, ctx);
        if (!(await readRunSkillScope(client, ctx, scope)).allowedTools.has(input.toolId))
          return null;
        return readAuthorizedMcpDispatchTarget(client, ctx.ownerId, frozenTool);
      });
      if (!target) return denied;

      // Decrypt outside any DB transaction; fail closed with zero outbound IO if unavailable.
      const auth = resolveMcpAuthHeader(ctx.ownerId, frozenTool.server_id, target);
      if (!auth.ok) {
        return {
          status: 'failed',
          error: {
            code: 'REMOTE_MCP_SERVICE_FAILED',
            message: '受管远程 MCP 凭据当前不可用，未发送外部请求。',
          },
        };
      }

      // Propagate in-flight cancellation, server disable/delete, grant rotation, or Bot unbind
      // into the live HTTP request signal without holding any DB connection across network IO.
      const inFlightRevocation = new AbortController();
      const callSignal = frozen.signal
        ? AbortSignal.any([frozen.signal, inFlightRevocation.signal])
        : inFlightRevocation.signal;
      let monitorActive = true;
      let monitorTimer: ReturnType<typeof setTimeout> | undefined;
      let pendingMonitorCheck: Promise<void> | undefined;
      let monitorError: { error: unknown } | undefined;

      const scheduleMonitor = () => {
        if (!monitorActive || callSignal.aborted) return;
        monitorTimer = setTimeout(() => {
          monitorTimer = undefined;
          if (!monitorActive || callSignal.aborted) return;
          pendingMonitorCheck = withRunTransaction(pool, ctx.ownership, (client) =>
            authorized(client, true),
          )
            .then((stillAuthorized) => {
              if (!stillAuthorized && !inFlightRevocation.signal.aborted) {
                inFlightRevocation.abort(new Error('in-flight MCP authority revoked'));
              }
            })
            .catch((error: unknown) => {
              // Preserve unexpected DB/infrastructure errors instead of disguising them as
              // business revocation (`denied`), while still aborting the hanging HTTP call.
              if (monitorActive && !monitorError) {
                monitorError = { error };
              }
              if (monitorActive && !inFlightRevocation.signal.aborted) {
                inFlightRevocation.abort(error);
              }
            })
            .finally(() => {
              pendingMonitorCheck = undefined;
              scheduleMonitor();
            });
        }, INFLIGHT_AUTH_POLL_INTERVAL_MS);
        monitorTimer.unref();
      };
      scheduleMonitor();

      let callResult: Awaited<ReturnType<typeof callManagedMcpTool>>;
      try {
        callResult = await callManagedMcpTool(
          {
            serverId: frozenTool.server_id,
            serverSlug: frozenTool.server_slug,
            catalogRevision: frozenTool.catalog_revision,
            originalName: frozenTool.original_name,
            modelName: frozenTool.model_name,
            endpointUrl: target.endpointUrl,
            authHeader: auth.authHeader,
            args: validated.value,
            signal: callSignal,
            authorizeDispatch: (enqueue) =>
              withRunTransaction(pool, ctx.ownership, async (client) => {
                if (!(await authorized(client, true))) return false;
                enqueue();
                return true;
              }),
          },
          {
            ...(ctx.remoteMcpOptions?.outboundPolicy
              ? { outboundPolicy: ctx.remoteMcpOptions.outboundPolicy }
              : {}),
            ...(ctx.remoteMcpOptions?.outboundTransport
              ? { outboundTransport: ctx.remoteMcpOptions.outboundTransport }
              : {}),
            ...(ctx.remoteMcpOptions?.syncDeadlineMs
              ? { deadlineMs: ctx.remoteMcpOptions.syncDeadlineMs }
              : {}),
          },
        );
      } finally {
        monitorActive = false;
        if (monitorTimer !== undefined) clearTimeout(monitorTimer);
        if (pendingMonitorCheck) await pendingMonitorCheck;
      }

      if (monitorError) throw monitorError.error;
      if (callResult.status === 'denied') return denied;
      if (callResult.status === 'failed') {
        return {
          status: 'failed',
          error: {
            code: callResult.code,
            message: `受管远程 MCP 调用未完成：${callResult.code}。`,
          },
        };
      }
      return { status: 'ok', result: callResult.result };
    },
    async (client) => {
      if (!(await authorized(client))) return denied;
    },
    (client) => authorized(client),
  ).catch((error: unknown) => {
    if (error instanceof ApplicationError && httpStatusForError(error.code) === 403) {
      return { ...denied, invocationId: input.invocationId, replayed: false };
    }
    throw error;
  });
}
