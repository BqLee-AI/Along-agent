import { BrowserUsePayloadSchema, BrowserUseUrlSchema } from '@along/contracts';
import type { Pool, PoolClient } from 'pg';
import { currentSkillAllows } from './skill-scope.js';
import { permitsNewInvocation } from './run-policy.js';
import {
  type BrowserActionClaim,
  type BrowserRunnerCommand,
  type BrowserRunnerResult,
  callBrowserRunner,
  claimBrowserAction,
  claimBrowserRelease,
  dispatchBrowserRelease,
  insertBrowserArtifact,
  lockToolRunBinding,
  saveBrowserApproval,
} from '../../features/conversations/public.js';
import { isActiveOwner } from '../../features/identity/public.js';
import { stateConflict } from '../../platform/errors.js';
import { browserRunnerConfigured } from '../../platform/browser-runner-client.js';
import { withRunTransaction } from '../execution/driver/ownership.js';
import type { InvocationInput, ToolContext, ToolResult } from './contracts.js';
import { executeReadOnlyInvocation } from './invocations/invocations.js';
import { TOOL_INPUT_SCHEMAS } from './schemas.js';

const toolId = 'browser_use';
const denied: ToolResult = {
  status: 'denied',
  error: { code: 'TOOL_FORBIDDEN', message: '本轮没有通用浏览器操作权限。' },
};
const unknown = {
  status: 'unknown',
  error: { code: 'TOOL_EFFECT_UNKNOWN', message: '无法核实浏览器动作结果，未重试。' },
} as const;

export async function invokeBrowserUse(pool: Pool, ctx: ToolContext, input: InvocationInput) {
  const action = TOOL_INPUT_SCHEMAS.browser_use.safeParse(input.args);
  const binding = { ...ctx, invocationId: input.invocationId };
  let reply: Exclude<BrowserRunnerResult, { error: string }> | undefined;
  let command: BrowserRunnerCommand | undefined;
  let permit: BrowserActionClaim | undefined;
  async function authorized(client: PoolClient) {
    return (
      browserRunnerConfigured() &&
      !!ctx.ownership &&
      !ctx.ownership.signal.aborted &&
      !ctx.signal?.aborted &&
      ctx.authorizationRevision === 'delegation/1' &&
      ctx.allowlist.length === 1 &&
      ctx.allowlist.includes(toolId) &&
      (await lockToolRunBinding(client, ctx)).canExecute &&
      (await isActiveOwner(client, ctx.ownerId, { lock: 'share' })) &&
      (await permitsNewInvocation(client, ctx, toolId, input.invocationId)) &&
      (await currentSkillAllows(client, ctx, toolId))
    );
  }
  return executeReadOnlyInvocation(
    pool,
    ctx,
    input,
    async () => {
      if (!action.success)
        return {
          status: 'denied',
          error: { code: 'TOOL_INPUT_INVALID', message: '无效的浏览器动作。' },
        };
      if (permit === 'busy')
        return {
          status: 'failed',
          error: { code: 'BROWSER_ACTION_FAILED', message: 'browser_owner_busy' },
        };
      if (!command || permit !== 'claimed') return denied;
      const signal = AbortSignal.any([
        AbortSignal.timeout(action.data.type === 'wait_for_user' ? 300_000 : 28_000),
        ctx.ownership!.signal,
        ...(ctx.signal ? [ctx.signal] : []),
      ]);
      // Start the socket request under the final live authority check. Wait for the
      // page without holding PG locks; cancellation can invalidate in-flight work.
      const dispatch = await withRunTransaction(pool, ctx.ownership, async (client) => {
        if (!(await authorized(client)) || signal.aborted) return null;
        if (command?.op === 'release') return dispatchBrowserRelease(client, ctx, command, signal);
        return { response: callBrowserRunner(ctx, command!, signal) };
      });
      if (!dispatch) return denied;
      const observed = await dispatch.response;
      if ('error' in observed) {
        if (command.op === 'act' && observed.error === 'private_view_active')
          return { status: 'ok', result: { kind: toolId, result: { kind: 'private_document' } } };
        if (command.op === 'act' && observed.error === 'human_control_active') {
          // The owner took control between model steps. The rejected action
          // did not run. Wait outside PG locks and require a fresh observation;
          // never replay the old click after the private document changes.
          const waiting = await withRunTransaction(pool, ctx.ownership, async (client) => {
            if (!(await authorized(client))) return null;
            const waitSignal = AbortSignal.any([
              AbortSignal.timeout(300_000),
              ctx.ownership!.signal,
              ...(ctx.signal ? [ctx.signal] : []),
            ]);
            return {
              response: callBrowserRunner(
                ctx,
                { op: 'act', action: { type: 'wait_for_user' } },
                waitSignal,
              ),
            };
          });
          if (!waiting) return denied;
          const returned = await waiting.response;
          if (!('error' in returned) && returned.state === 'model')
            return { status: 'ok', result: { kind: toolId, result: { kind: 'stale' } } };
          return {
            status: 'failed',
            error: { code: 'BROWSER_ACTION_FAILED', message: 'private handback unavailable' },
          };
        }
        if (observed.error === 'stale_element' || observed.error === 'tab_not_found')
          return { status: 'ok', result: { kind: toolId, result: { kind: 'stale' } } };
        if (action.data.type === 'release')
          throw stateConflict('browser release outcome unavailable');
        return {
          status: 'failed',
          error: { code: 'BROWSER_ACTION_FAILED', message: observed.error },
        };
      }
      if (observed.state !== 'model') return denied;
      reply = observed;
      if (reply.pending)
        return {
          status: 'ok',
          result: {
            kind: 'browser_approval',
            approval: {
              approval_id: reply.pending.requestId,
              presentation_hash: reply.pending.digest,
            },
          },
        };
      const result = BrowserUsePayloadSchema.parse({
        kind: toolId,
        result: reply.result ?? { kind: 'action' },
        ...(reply.blockedOrigin ? { blocked_origin: reply.blockedOrigin } : {}),
      });
      if (action.data.type === 'release') {
        if (result.result.kind !== 'released' || !ctx.browserApproval)
          throw stateConflict('original browser release has no bound receipt');
        result.released_approval_id = ctx.browserApproval.approval_id;
      }
      return { status: 'ok', result };
    },
    async (client, observed) => {
      if (!(await authorized(client))) return denied;
      if (observed.status !== 'ok') return;
      if (observed.result.kind === 'browser_approval') {
        if (!reply?.pending) throw stateConflict('held browser request missing');
        await saveBrowserApproval(client, binding, reply.pending);
      } else if (observed.result.kind === toolId && reply?.artifact) {
        const file = await insertBrowserArtifact(pool, client, binding, reply.artifact);
        return {
          status: 'ok',
          result: BrowserUsePayloadSchema.parse({ ...observed.result, file }),
        };
      }
    },
    authorized,
    async (client) => {
      if (!action.success || !(await authorized(client))) return;
      const { data } = action;
      if (data.type === 'start') {
        const source = await client.query<{ url: unknown }>(
          `SELECT frozen_context->'browserUse'->>'url' AS url FROM agent_runs
            WHERE id=$1 AND owner_id=$2 AND conversation_id=$3 AND input_message_id IS NOT NULL`,
          [ctx.runId, ctx.ownerId, ctx.conversationId],
        );
        const url = BrowserUseUrlSchema.safeParse(source.rows[0]?.url);
        if (!url.success) return;
        command = { op: 'start', url: url.data };
      } else if (data.type === 'release') {
        if (ctx.browserApproval?.status !== 'approved') return;
        const release = await claimBrowserRelease(client, binding, ctx.browserApproval.approval_id);
        if (!release) return;
        command = { op: 'release', ...release };
      } else {
        command = { op: 'act', action: data };
      }
      permit = await claimBrowserAction(client, binding, data.type === 'start');
      if (permit === 'unknown') return 'unknown';
    },
  ).catch((error: unknown) => {
    // Acceptance or COMMIT may fail after an upstream effect. Its durable
    // permit prevents another dispatch even if no receipt was accepted.
    if (permit !== 'claimed') throw error;
    return { ...unknown, invocationId: input.invocationId, replayed: false };
  });
}
