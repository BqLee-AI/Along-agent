import {
  BrowserResearchPublicWebPayloadSchema,
  type BrowserResearchPublicWebPayload,
} from '@along/contracts';
import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { permitsNewInvocation } from './run-policy.js';
import { botScopeAllows, lockRunBotScope } from '../../features/bots/public.js';
import { consumePlanQuota } from '../../features/entitlements/public.js';
import { isActiveOwner } from '../../features/identity/public.js';
import { lockUsableRunModel } from '../../features/model-providers/public.js';
import { withRunTransaction } from '../execution/driver/ownership.js';
import type { InvocationInput, ToolContext, ToolResult } from './contracts.js';
import { fetchDeepSeekPage, searchDeepSeek } from './deepseek-search.js';
import { executeReadOnlyInvocation, lockToolRunBinding } from './invocations/invocations.js';
import { TOOL_INPUT_SCHEMAS } from './schemas.js';

const toolId = 'browser_research_public_web';
const limits = { search: 3, read: 6 } as const;
type Item = BrowserResearchPublicWebPayload['items'][number];
type Plan =
  | { action: 'search'; query: string; purpose: BrowserResearchPublicWebPayload['purpose'] }
  | { action: 'read'; items: Item[] };
const denied: ToolResult = {
  status: 'denied',
  error: { code: 'TOOL_FORBIDDEN', message: '没有当前公开网页研究权限。' },
};
const invalid: ToolResult = {
  status: 'denied',
  error: { code: 'TOOL_INPUT_INVALID', message: '请输入公开检索词，或选择本次搜索返回的来源。' },
};
const duplicate: ToolResult = {
  status: 'denied',
  error: {
    code: 'WEB_RESEARCH_DUPLICATE',
    message: '此检索词或网页已尝试，请选择其他检索词或网页。',
  },
};
const exhausted: ToolResult = {
  status: 'denied',
  error: { code: 'WEB_RESEARCH_LIMIT', message: '此次研究的剩余搜索或网页读取额度不足。' },
};
const unavailable: ToolResult = {
  status: 'failed',
  error: { code: 'WEB_SEARCH_UNAVAILABLE', message: '公开网页搜索服务暂不可用。' },
};

async function selectSources(client: PoolClient, ctx: ToolContext, sourceIds: string[]) {
  const invocationIds = [...new Set(sourceIds.map((id) => id.split(':', 1)[0]!))];
  const { rows } = await client.query<{
    invocation_id: string;
    accepted_result: { status?: unknown; result?: unknown };
  }>(
    `SELECT invocation_id, accepted_result FROM tool_invocations
     WHERE owner_id=$1 AND conversation_id=$2 AND run_id=$3 AND tool_id=$4
       AND state='completed' AND outcome_kind='success' AND result_version=1
       AND invocation_id=ANY($5::uuid[])`,
    [ctx.ownerId, ctx.conversationId, ctx.runId, toolId, invocationIds],
  );
  const found = new Map<string, Item>();
  for (const row of rows) {
    if (row.accepted_result.status !== 'ok') continue;
    const parsed = BrowserResearchPublicWebPayloadSchema.safeParse(row.accepted_result.result);
    if (!parsed.success || parsed.data.action !== 'search') continue;
    for (const [index, item] of parsed.data.items.entries()) {
      if (item.source_id === `${row.invocation_id}:${index + 1}`) found.set(item.source_id, item);
    }
  }
  const items: Item[] = [];
  for (const id of sourceIds) {
    const item = found.get(id);
    if (!item) return null;
    items.push(item);
  }
  return items;
}

export function invokeBrowserResearch(pool: Pool, ctx: ToolContext, input: InvocationInput) {
  const args = TOOL_INPUT_SCHEMAS[toolId].safeParse(input.args);
  const key = process.env.DEEPSEEK_SEARCH_API_KEY?.trim();
  let prepared: { plan: Plan; key: string } | ToolResult = denied;

  // Preparation, acceptance and replay already passed gate() under these locks.
  // Only dispatch opens a new transaction and needs a fresh Run decision.
  async function authorized(client: PoolClient, stage: 'gated' | 'dispatch'): Promise<boolean> {
    return (
      ctx.authorizationRevision === 'delegation/1' &&
      !ctx.feishuDocx &&
      ctx.allowlist.includes(toolId) &&
      !ctx.signal?.aborted &&
      (await lockToolRunBinding(client, ctx)).canExecute &&
      (await isActiveOwner(client, ctx.ownerId, { lock: 'share' })) &&
      (stage === 'gated' ||
        (await permitsNewInvocation(client, ctx, toolId, input.invocationId))) &&
      (await lockUsableRunModel(client, ctx.ownerId, ctx.runId)) !== null &&
      botScopeAllows(await lockRunBotScope(client, ctx), toolId)
    );
  }

  async function dispatch(plan: Plan, apiKey: string): Promise<ToolResult> {
    // The permit transaction has committed. Recheck revocation and start each
    // request while holding authority locks, releasing them before awaiting I/O.
    const pending = await withRunTransaction(pool, ctx.ownership, async (client) => {
      if (!(await authorized(client, 'dispatch')) || ctx.signal?.aborted) return null;
      if (plan.action === 'search') {
        return {
          action: plan.action,
          response: searchDeepSeek(apiKey, plan.query, ctx.signal, 10),
        };
      }
      const signal = ctx.signal ?? AbortSignal.timeout(18_000);
      return {
        action: plan.action,
        response: Promise.all(
          plan.items.map(async (item) => ({
            ...item,
            page: await fetchDeepSeekPage(apiKey, item.url, signal, 6000),
          })),
        ),
      };
    });
    if (!pending) return denied;
    let items: Item[];
    if (pending.action === 'search') {
      const response = await pending.response;
      if (response.status === 'blocked')
        return {
          status: 'failed',
          error: { code: 'WEB_SEARCH_UNAVAILABLE', message: 'DeepSeek 搜索暂时限制了请求。' },
        };
      if (response.status !== 'ok') return unavailable;
      items = response.results.map((candidate, index) => ({
        ...candidate,
        source_id: `${input.invocationId}:${index + 1}`,
        page: null,
      }));
    } else {
      items = await pending.response;
    }
    const result = BrowserResearchPublicWebPayloadSchema.safeParse({
      kind: toolId,
      provider: 'deepseek',
      action: pending.action,
      ...(plan.action === 'search' && plan.purpose ? { purpose: plan.purpose } : {}),
      items,
    });
    return result.success ? { status: 'ok', result: result.data } : unavailable;
  }

  return executeReadOnlyInvocation(
    pool,
    ctx,
    input,
    async () => ('plan' in prepared ? dispatch(prepared.plan, prepared.key) : prepared),
    async (client) => ((await authorized(client, 'gated')) ? undefined : denied),
    (client) => authorized(client, 'gated'),
    async (client) => {
      const { rows: recorded } = await client.query<{
        invocation_id: string;
        action: Plan['action'];
        target_hash: string;
      }>(`SELECT invocation_id, action, target_hash FROM web_research_dispatches WHERE run_id=$1`, [
        ctx.runId,
      ]);
      if (recorded.some((row) => row.invocation_id === input.invocationId)) return 'unknown';
      if (!(await authorized(client, 'gated'))) return;
      if (!key) {
        prepared = unavailable;
        return;
      }
      if (!args.success) {
        prepared = invalid;
        return;
      }
      let plan: Plan;
      let targets: string[];
      if ('query' in args.data) {
        const query = args.data.query;
        if (query.includes(key)) {
          prepared = invalid;
          return;
        }
        plan = { action: 'search', query, purpose: args.data.purpose };
        targets = [query.normalize('NFC').replace(/\p{Zs}+/gu, ' ')];
      } else {
        const items = await selectSources(client, ctx, args.data.sources);
        if (!items) {
          prepared = invalid;
          return;
        }
        plan = { action: 'read', items };
        targets = items.map(({ url }) => url);
      }
      const prior = recorded.filter((row) => row.action === plan.action);
      const hashes = new Set(
        targets.map((target) => createHash('sha256').update(target).digest('hex')),
      );
      if (hashes.size !== targets.length || prior.some((row) => hashes.has(row.target_hash))) {
        prepared = duplicate;
        return;
      }
      if (prior.length + hashes.size > limits[plan.action]) {
        prepared = exhausted;
        return;
      }
      // Durability is mandatory even when PostgreSQL is configured for async commit.
      await client.query('SET LOCAL synchronous_commit = on');
      if (plan.action === 'search') await consumePlanQuota(client, ctx.ownerId, 'web_search_daily');
      await client.query(
        `INSERT INTO web_research_dispatches (run_id, invocation_id, action, target_hash)
         SELECT $1, $2, $3, target_hash FROM unnest($4::text[]) AS permit(target_hash)`,
        [ctx.runId, input.invocationId, plan.action, [...hashes]],
      );
      prepared = { plan, key };
    },
  );
}
