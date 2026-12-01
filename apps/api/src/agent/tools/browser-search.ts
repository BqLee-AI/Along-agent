import {
  BrowserSearchPublicWebPayloadSchema,
  type BrowserSearchPublicWebPayload,
} from '@along/contracts';
import type { Pool, PoolClient } from 'pg';
import { botScopeAllows, lockRunBotScope } from '../../features/bots/public.js';
import { lockToolRunBinding } from '../../features/conversations/public.js';
import { lockUsableRunModel } from '../../features/model-providers/public.js';
import { reserveBaiduSearch } from '../../features/search-budget/public.js';
import { stateConflict } from '../../platform/errors.js';
import { withRunTransaction } from '../execution/driver/ownership.js';
import { readPublicPage } from './browser-read.js';
import type { InvocationInput, ToolContext, ToolResult } from './contracts.js';
import { executeReadOnlyInvocation } from './invocations/invocations.js';
import { TOOL_INPUT_SCHEMAS } from './schemas.js';
import { searchPublicWeb, webSearchEndpoints } from './web-search-client.js';

const toolId = 'browser_search_public_web';
const maxSources = 3;
const activeSearches = new Set<string>();
const denied: ToolResult = {
  status: 'denied',
  error: { code: 'TOOL_FORBIDDEN', message: '没有当前网页搜索权限，或本轮已进行过搜索。' },
};
const unavailable: ToolResult = {
  status: 'failed',
  error: { code: 'WEB_SEARCH_UNAVAILABLE', message: '公开网页搜索服务暂不可用。' },
};
const blocked: ToolResult = {
  status: 'failed',
  error: {
    code: 'WEB_SEARCH_UNAVAILABLE',
    message: '上游搜索来源要求验证或限制访问，此次未能检索。',
  },
};
const quotaUnavailable = {
  personal_limit: {
    status: 'failed',
    error: {
      code: 'WEB_SEARCH_PERSONAL_LIMIT',
      message: '今天的个人百度搜索额度已用完，免费搜索服务不可用。',
    },
  },
  platform_limit: {
    status: 'failed',
    error: {
      code: 'WEB_SEARCH_PLATFORM_LIMIT',
      message: '今天的平台百度搜索额度已用完，免费搜索服务不可用。',
    },
  },
} as const satisfies Record<'personal_limit' | 'platform_limit', ToolResult>;

function fitUtf8(value: string, limit: number): string {
  return new TextDecoder().decode(Buffer.from(value).subarray(0, limit), { stream: true });
}

export function invokeBrowserSearch(pool: Pool, ctx: ToolContext, input: InvocationInput) {
  const args = TOOL_INPUT_SCHEMAS[toolId].safeParse(input.args);
  const socket = process.env.BROWSER_RUNNER_SOCKET;
  const { all, free } = webSearchEndpoints();
  let endpoint: URL | null = null;
  let quota: 'personal_limit' | 'platform_limit' | undefined;
  let mayDispatch = false;
  let claimed = false;
  async function authorized(client: PoolClient): Promise<boolean> {
    return (
      ctx.authorizationRevision === 'delegation/1' &&
      !ctx.feishuDocx &&
      ctx.allowlist.includes(toolId) &&
      !ctx.signal?.aborted &&
      (await lockToolRunBinding(client, ctx)).canExecute &&
      botScopeAllows(await lockRunBotScope(client, ctx), toolId) &&
      (await lockUsableRunModel(client, ctx.ownerId, ctx.runId)) !== null
    );
  }
  return executeReadOnlyInvocation(
    pool,
    ctx,
    input,
    async () => {
      if (!args.success) {
        return {
          status: 'denied',
          error: {
            code: 'TOOL_INPUT_INVALID',
            message: '网页搜索只接收 1–128 个字符的公开搜索词，不接受链接或其他参数。',
          },
        };
      }
      if (!socket || (!all && !free)) return unavailable;
      if (!mayDispatch) return denied;
      // Recheck live authorization after the reservation COMMIT. Start the
      // request while the authorization locks hold, then await it outside.
      const dispatch = await withRunTransaction(pool, ctx.ownership, async (client) => {
        if (!(await authorized(client)) || ctx.signal?.aborted) return null;
        return { result: endpoint && searchPublicWeb(endpoint, args.data.query, ctx.signal) };
      });
      if (!dispatch) return denied;
      if (!dispatch.result) return quota ? quotaUnavailable[quota] : unavailable;
      const response = await dispatch.result;
      if (response.status === 'blocked') return blocked;
      if (response.status === 'unavailable') return unavailable;
      // The existing runner handles one page at a time. Keep the search Run bounded
      // while allowing the next page to use time left by an early result.
      const readTimeout = AbortSignal.timeout(24_000);
      const items: BrowserSearchPublicWebPayload['items'] = [];
      for (const candidate of response.results) {
        const pageTimeout = AbortSignal.timeout(18_000);
        const signal = AbortSignal.any(
          ctx.signal ? [ctx.signal, readTimeout, pageTimeout] : [readTimeout, pageTimeout],
        );
        const read = await withRunTransaction(pool, ctx.ownership, async (client) => {
          if (!(await authorized(client))) return null;
          return {
            result: signal.aborted ? null : readPublicPage(socket, candidate.url, signal),
          };
        });
        if (!read) return denied;
        const page = await read.result;
        items.push({
          url: candidate.url,
          title: fitUtf8(candidate.title, 512),
          snippet: fitUtf8(candidate.snippet, 1024),
          page: page && {
            url: page.url,
            title: page.title,
            text: page.text,
            truncated: page.truncated,
          },
        });
        if (items.length === maxSources) break;
      }
      const result = BrowserSearchPublicWebPayloadSchema.safeParse({
        kind: toolId,
        items,
        ...(quota ? { baidu_quota: quota } : {}),
      });
      return result.success ? { status: 'ok', result: result.data } : unavailable;
    },
    async (client) => ((await authorized(client)) ? undefined : denied),
    authorized,
    async (client) => {
      mayDispatch = Boolean((all || free) && socket && args.success && (await authorized(client)));
      // The once-only permit (and any charge) must survive a database crash
      // after dispatch. This transaction commits before outbound requests.
      await client.query('SET LOCAL synchronous_commit = on');
      const route = await reserveBaiduSearch(
        client,
        ctx.ownerId,
        input.invocationId,
        mayDispatch && all !== null,
      );
      if (route === 'duplicate') {
        if (activeSearches.has(input.invocationId))
          throw stateConflict('web search invocation is still in flight');
        return 'unknown';
      }
      endpoint = route === 'all' ? (all ?? free) : free;
      quota = route === 'all' ? undefined : route;
      activeSearches.add(input.invocationId);
      claimed = true;
    },
  ).finally(() => {
    if (claimed) activeSearches.delete(input.invocationId);
  });
}
