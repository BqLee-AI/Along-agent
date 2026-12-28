import type { Pool, PoolClient } from 'pg';
import { decodeChatMessage } from '@along/contracts';
import { BrowserReadPublicPagePayloadSchema } from '../../platform/harness-contracts';
import { currentSkillAllows } from './skill-scope.js';
import { lockToolRunBinding } from '../../features/conversations/public.js';
import { withRunTransaction } from '../execution/driver/ownership.js';
import type { InvocationInput, ToolContext, ToolResult } from './contracts.js';
import { executeReadOnlyInvocation } from './invocations/invocations.js';
import { TOOL_INPUT_SCHEMAS } from './schemas.js';
import { hasBrowserLink } from './browser-links.js';
import { permitsNewInvocation } from './run-policy.js';
import {
  browserRunnerConfigured,
  postBrowserRunner,
} from '../../platform/browser-runner-client.js';

const toolId = 'browser_read_public_page';
const denied: ToolResult = {
  status: 'denied',
  error: { code: 'TOOL_FORBIDDEN', message: '没有当前公开网页读取权限。' },
};
const unavailable: ToolResult = {
  status: 'failed',
  error: { code: 'BROWSER_READ_UNAVAILABLE', message: '未能读取公开网页。' },
};

export async function readPublicPage(ctx: ToolContext, url: string, signal: AbortSignal) {
  try {
    const response = await postBrowserRunner('/read', { url }, signal, ctx);
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const parsed = BrowserReadPublicPagePayloadSchema.safeParse(await response.json());
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function invokeBrowserRead(pool: Pool, ctx: ToolContext, input: InvocationInput) {
  const args = TOOL_INPUT_SCHEMAS.browser_read_public_page.safeParse(input.args);
  async function authorized(client: PoolClient, dispatch = false): Promise<boolean> {
    return (
      ctx.authorizationRevision === 'delegation/1' &&
      !ctx.feishuDocx &&
      ctx.allowlist.includes(toolId) &&
      !ctx.signal?.aborted &&
      (await lockToolRunBinding(client, ctx)).canExecute &&
      (!dispatch || (await permitsNewInvocation(client, ctx, toolId, input.invocationId))) &&
      (await currentSkillAllows(client, ctx, toolId))
    );
  }
  return executeReadOnlyInvocation(
    pool,
    ctx,
    input,
    async () => {
      const original = ctx.r3Context?.input;
      const content = original?.type === 'user' ? original.content : '';
      if (
        !args.success ||
        !hasBrowserLink(decodeChatMessage(content)?.instruction ?? content, args.data.url)
      ) {
        return {
          status: 'denied',
          error: { code: 'TOOL_INPUT_INVALID', message: '请使用本条消息中的完整 HTTPS 链接。' },
        };
      }
      if (!browserRunnerConfigured()) return unavailable;
      const timeout = AbortSignal.timeout(18_000);
      const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
      // Wrap the promise so the transaction releases its authority locks before I/O completes.
      const dispatch = await withRunTransaction(pool, ctx.ownership, async (client) => {
        if (!(await authorized(client, true))) return null;
        signal.throwIfAborted();
        return { response: readPublicPage(ctx, args.data.url, signal) };
      }).catch((error: unknown) => {
        if (signal.aborted) return { response: Promise.resolve(null) };
        throw error;
      });
      if (!dispatch) return denied;
      const page = await dispatch.response;
      return page ? { status: 'ok', result: page } : unavailable;
    },
    async (client) => {
      if (!(await authorized(client))) return denied;
    },
    (client) => authorized(client),
  );
}
