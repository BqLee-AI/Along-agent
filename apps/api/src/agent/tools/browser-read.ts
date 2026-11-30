import type { Pool, PoolClient } from 'pg';
import { BrowserReadPublicPagePayloadSchema } from '@along/contracts';
import { botScopeAllows, lockRunBotScope } from '../../features/bots/public.js';
import { lockToolRunBinding } from '../../features/conversations/public.js';
import { withRunTransaction } from '../execution/driver/ownership.js';
import type { InvocationInput, ToolContext, ToolResult } from './contracts.js';
import { executeReadOnlyInvocation } from './invocations/invocations.js';
import { TOOL_INPUT_SCHEMAS } from './schemas.js';
import { hasBrowserLink } from './browser-links.js';

const toolId = 'browser_read_public_page';
const denied: ToolResult = {
  status: 'denied',
  error: { code: 'TOOL_FORBIDDEN', message: '没有当前公开网页读取权限。' },
};
const unavailable: ToolResult = {
  status: 'failed',
  error: { code: 'BROWSER_READ_UNAVAILABLE', message: '未能读取公开网页。' },
};

export async function readPublicPage(socket: string, url: string, signal: AbortSignal) {
  try {
    const response = await fetch('http://browser-runner/read', {
      unix: socket,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url }),
      signal,
      redirect: 'error',
    });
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
  const socket = process.env.BROWSER_RUNNER_SOCKET;
  const args = TOOL_INPUT_SCHEMAS.browser_read_public_page.safeParse(input.args);
  async function authorized(client: PoolClient): Promise<boolean> {
    return (
      ctx.authorizationRevision === 'delegation/1' &&
      !ctx.feishuDocx &&
      ctx.allowlist.includes(toolId) &&
      !ctx.signal?.aborted &&
      (await lockToolRunBinding(client, ctx)).canExecute &&
      botScopeAllows(await lockRunBotScope(client, ctx), toolId)
    );
  }
  return executeReadOnlyInvocation(
    pool,
    ctx,
    input,
    async () => {
      if (!args.success || !hasBrowserLink(ctx.browserInputText ?? '', args.data.url)) {
        return {
          status: 'denied',
          error: { code: 'TOOL_INPUT_INVALID', message: '请使用本条消息中的完整 HTTPS 链接。' },
        };
      }
      if (!socket) return unavailable;
      const timeout = AbortSignal.timeout(18_000);
      const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
      // Wrap the promise so the transaction releases its authority locks before I/O completes.
      const dispatch = await withRunTransaction(pool, ctx.ownership, async (client) => {
        if (!(await authorized(client))) return null;
        signal.throwIfAborted();
        return { response: readPublicPage(socket, args.data.url, signal) };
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
    authorized,
  );
}
