import {
  BrowserSearchPublicWebPayloadSchema,
  PublicWebSearchQuerySchema,
  type BrowserSearchPublicWebPayload,
} from '@along/contracts';
import type { Pool, PoolClient } from 'pg';
import { botScopeAllows, lockRunBotScope } from '../../features/bots/public.js';
import { lockToolRunBinding } from '../../features/conversations/public.js';
import {
  lockUsableRunModel,
  resolveRunSelection,
  searchDeepSeekWeb,
} from '../../features/model-providers/public.js';
import { withRunTransaction } from '../execution/driver/ownership.js';
import { readPublicPage } from './browser-read.js';
import type { InvocationInput, ToolContext, ToolResult } from './contracts.js';
import { executeReadOnlyInvocation } from './invocations/invocations.js';
import { TOOL_INPUT_SCHEMAS } from './schemas.js';

const toolId = 'browser_search_public_web';
const maxSources = 3;
const denied: ToolResult = {
  status: 'denied',
  error: { code: 'TOOL_FORBIDDEN', message: '没有当前网页搜索权限，或本轮已进行过搜索。' },
};
const unavailable: ToolResult = {
  status: 'failed',
  error: { code: 'WEB_SEARCH_UNAVAILABLE', message: '未能获取网页搜索结果。' },
};

function fitUtf8(value: string, limit: number): string {
  return new TextDecoder().decode(Buffer.from(value).subarray(0, limit), { stream: true });
}

export function invokeBrowserSearch(pool: Pool, ctx: ToolContext, input: InvocationInput) {
  async function authorized(client: PoolClient): Promise<boolean> {
    return (
      ctx.authorizationRevision === 'delegation/1' &&
      !ctx.feishuDocx &&
      ctx.allowlist.length === 1 &&
      ctx.allowlist[0] === toolId &&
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
      const query = PublicWebSearchQuerySchema.safeParse(ctx.browserInputText);
      if (!query.success || !TOOL_INPUT_SCHEMAS[toolId].safeParse(input.args).success) {
        return {
          status: 'denied',
          error: {
            code: 'TOOL_INPUT_INVALID',
            message: '网页搜索只使用本轮提交的查询，不接收工具参数。',
          },
        };
      }
      const socket = process.env.BROWSER_RUNNER_SOCKET;
      if (!socket) return unavailable;
      const dispatch = await withRunTransaction(pool, ctx.ownership, async (client) => {
        if (!(await authorized(client))) return null;
        const prior = await client.query(
          `SELECT 1 FROM tool_invocations WHERE run_id = $1 AND tool_id = $2 AND invocation_id <> $3 AND state = 'completed' LIMIT 1`,
          [ctx.runId, toolId, input.invocationId],
        );
        if (prior.rowCount) return null;
        const selected = await resolveRunSelection(client, ctx.ownerId, ctx.runId);
        return {
          result: selected
            ? searchDeepSeekWeb(selected.base_url, selected.api_key, query.data, ctx.signal)
            : null,
        };
      });
      if (!dispatch) return denied;
      const rows = await dispatch.result;
      if (!rows) return unavailable;
      // The existing runner handles one page at a time. Keep the search Run bounded
      // while allowing the next page to use time left by an early result.
      const readTimeout = AbortSignal.timeout(24_000);
      const items: BrowserSearchPublicWebPayload['items'] = [];
      for (const candidate of rows) {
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
      const result = BrowserSearchPublicWebPayloadSchema.safeParse({ kind: toolId, items });
      return result.success ? { status: 'ok', result: result.data } : unavailable;
    },
    async (client) => ((await authorized(client)) ? undefined : denied),
    authorized,
  );
}
