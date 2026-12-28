import { isIP } from 'node:net';
import { GoalResultSchema } from '@along/contracts';
import {
  BrowserReadPublicPagePayloadSchema,
  BrowserSearchPublicWebPayloadSchema,
} from '../../../platform/harness-contracts';
import type { PoolClient } from 'pg';
import { listRunResearchReceipts } from '../../../features/conversations/public.js';
import { isPublicAddress } from '../../../platform/public-address.js';

type Binding = { ownerId: string; conversationId: string; runId: string };
type Source = {
  url: string;
  title: string;
  evidence: 'page_read' | 'page_excerpt' | 'search_summary';
};

const maxMessageBytes = 4096;
const maxGapBytes = 450;
const gapsHeading = '\n\n未完成或未核实\n';
const evidenceLabel: Record<Source['evidence'], string> = {
  page_read: '已阅读网页',
  page_excerpt: '已阅读网页节选',
  search_summary: '仅检索摘要',
};
const evidenceRank = { page_read: 0, page_excerpt: 1, search_summary: 2 };

function fit(text: string, bytes: number): string {
  if (Buffer.byteLength(text) <= bytes) return text;
  const prefix = new TextDecoder().decode(Buffer.from(text).subarray(0, bytes - 3), {
    stream: true,
  });
  return `${prefix.trimEnd()}…`;
}

// Source links come from accepted receipts, separately from the model's text.
function plain(text: string): string {
  return text
    .replace(/!?\[([^\]\r\n]*)\]\((?:[a-z][a-z\d+.-]*:|www\.)[^\r\n]*?\)/giu, '$1')
    .replace(/<?(?:https?:\/\/|www\.)[^\s<>，。；、）】]+>?/giu, '')
    .replace(/^\s{0,3}#{1,6}[ \t]+/gm, '')
    .replace(/\*\*([^*]+)\*\*/gu, '$1')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

function formatSources(sources: Source[]): string {
  let list = '';
  const seen = new Set<string>();
  sources.sort((a, b) => evidenceRank[a.evidence] - evidenceRank[b.evidence]);
  for (const { url, title, evidence } of sources) {
    const link = URL.parse(url);
    if (!link || link.protocol !== 'https:' || link.username || link.password || link.port)
      continue;
    const host = link.hostname.replace(/\.$/u, '');
    const address = host.startsWith('[') ? host.slice(1, -1) : host;
    if (
      isIP(address)
        ? !isPublicAddress(address)
        : !host.includes('.') || /\.(?:localhost|local|internal|test|invalid)$/u.test(host)
    )
      continue;
    link.hash = '';
    if (seen.has(link.href)) continue;
    const name = fit(plain(title).replace(/\s+/gu, ' '), 96);
    const entry = `\n- ${name ? `${name}（${evidenceLabel[evidence]}）` : evidenceLabel[evidence]}\n  ${link.href}`;
    if (Buffer.byteLength(list) + Buffer.byteLength(entry) > 2300) continue;
    list += entry;
    seen.add(link.href);
    if (seen.size === 3) break;
  }
  return list ? `\n\n关键来源${list}` : '';
}

async function readPublicEvidence(
  client: PoolClient,
  { ownerId, conversationId, runId }: Binding,
  receiptRefs: ReadonlySet<string>,
) {
  const { rows } = await client.query<{ tool_id: string; cited: boolean; payload: unknown }>(
    `SELECT tool_id,invocation_id=ANY($4::uuid[]) AS cited,
       CASE WHEN state='completed' AND outcome_kind='success' AND accepted_result->>'status'='ok'
         THEN accepted_result->'result' END AS payload
       FROM tool_invocations
       WHERE owner_id=$1 AND conversation_id=$2 AND run_id=$3
         AND tool_id IN ('browser_search_public_web','browser_read_public_page')
       ORDER BY created_at,invocation_id`,
    [ownerId, conversationId, runId, [...receiptRefs]],
  );
  const sources: Source[] = [];
  let searchIncomplete = false;
  let pageIncomplete = false;
  for (const { tool_id: toolId, cited, payload } of rows) {
    if (toolId === 'browser_read_public_page') {
      const page = BrowserReadPublicPagePayloadSchema.safeParse(payload);
      if (!page.success) {
        pageIncomplete = true;
      } else if (cited) {
        const { url, title, truncated } = page.data;
        sources.push({ url, title, evidence: truncated ? 'page_excerpt' : 'page_read' });
      }
      continue;
    }
    const search = BrowserSearchPublicWebPayloadSchema.safeParse(payload);
    if (!search.success || search.data.items.length === 0) {
      searchIncomplete = true;
      continue;
    }
    if (!cited) continue;
    for (const { page, url, title } of search.data.items) {
      if (page) {
        sources.push({
          url: page.url,
          title: page.title,
          evidence: page.truncated ? 'page_excerpt' : 'page_read',
        });
      } else {
        sources.push({ url, title, evidence: 'search_summary' });
        pageIncomplete = true;
      }
    }
  }
  return {
    attempted: rows.length > 0,
    sources,
    searchIncomplete,
    pageIncomplete,
  };
}

/**
 * Owner-side external reply projection contract.
 * Keeps disclosure/sanitization decisions inside agent/data owners so features/channels
 * never inspects or maintains tool-name blacklists.
 */
export type ExternalReplyProjection = (
  client: PoolClient,
  binding: Binding,
  botName: string,
) => Promise<string | null>;

/** Only the accepted delegated terminal answer is eligible for the external sink. */
export async function prepareRunWechatResult(
  client: PoolClient,
  binding: Binding,
  botName: string,
): Promise<string | null> {
  const { ownerId, conversationId, runId } = binding;
  const {
    rows: [run],
  } = await client.query<{ goal_result: unknown }>(
    `SELECT r.goal_result
       FROM agent_runs r
       JOIN conversations c ON c.id=r.conversation_id AND c.owner_id=r.owner_id
       JOIN messages m ON m.id=r.input_message_id AND m.owner_id=r.owner_id
         AND m.conversation_id=r.conversation_id AND m.role='user'
       WHERE r.owner_id=$1 AND r.conversation_id=$2 AND r.id=$3
         AND r.status='done' AND r.mode='chat' AND r.execution='harness'
         AND r.frozen_context->>'authorization_revision'='delegation/1'
         AND NOT EXISTS (SELECT 1 FROM messages restricted
           WHERE restricted.owner_id=r.owner_id AND restricted.conversation_id=r.conversation_id
             AND restricted.source_run_id=r.id)
         AND NOT EXISTS (SELECT 1 FROM feishu_pending_disclosures p WHERE p.run_id=r.id)
         AND NOT EXISTS (SELECT 1 FROM message_attachments ma
           WHERE ma.owner_id=r.owner_id AND ma.conversation_id=r.conversation_id
             AND ma.message_id=r.input_message_id)
         AND NOT EXISTS (SELECT 1 FROM run_artifacts ra
           WHERE ra.owner_id=r.owner_id AND ra.conversation_id=r.conversation_id
             AND ra.run_id=r.id)
         AND NOT EXISTS (SELECT 1 FROM tool_invocations i
           WHERE i.owner_id=r.owner_id AND i.conversation_id=r.conversation_id AND i.run_id=r.id
             AND i.state='completed'
             AND (i.tool_id='sandbox_run'
               OR (i.outcome_kind='success'
                 AND (i.tool_id IN ('feishu_docx_read','email_search_read','propose_email_send','propose_feishu_calendar_event')
                   OR starts_with(i.tool_id, 'workspace_')
                   OR (i.tool_id='read_run_observation'
                     AND (starts_with(i.accepted_result->'result'->>'source_tool_id', 'workspace_')
                       OR i.accepted_result->'result'->>'source_tool_id' IN (
                         'feishu_docx_read',
                         'email_search_read',
                         'propose_email_send',
                         'propose_feishu_calendar_event'
                       )))))))`,
    [ownerId, conversationId, runId],
  );
  if (!run) return null;
  const parsed = GoalResultSchema.safeParse(run.goal_result);
  if (!parsed.success) return null;
  const goal = parsed.data;
  if (goal.status !== 'completed' && goal.status !== 'partial') return null;
  const answer = plain(goal.answer);
  if (!answer) return null;

  const receiptRefs = new Set<string>();
  for (const item of goal.outcomes) {
    if (item.status !== 'achieved') continue;
    for (const ref of item.receipt_refs) receiptRefs.add(ref);
  }
  const legacy = await readPublicEvidence(client, binding, receiptRefs);
  const research = (
    await listRunResearchReceipts(client, ownerId, conversationId, [runId], receiptRefs)
  ).get(runId);
  const sources = formatSources([...legacy.sources, ...(research?.sources ?? [])]);
  const gaps = new Set<string>();
  if (goal.status === 'partial') {
    for (const item of goal.outcomes) {
      if (item.status === 'achieved') continue;
      const gap = plain(item.description).replace(/\s+/gu, ' ');
      if (gap) gaps.add(gap);
    }
  }
  if (
    legacy.searchIncomplete ||
    (goal.status === 'partial' &&
      research &&
      research.search_attempts > research.searches_completed)
  )
    gaps.add('部分检索未取得可用结果。');
  if (
    legacy.pageIncomplete ||
    (goal.status === 'partial' && research && research.read_attempts > research.pages_read)
  )
    gaps.add('部分来源未取得网页正文。');
  if ((legacy.attempted || research) && !sources) gaps.add('没有可引用的公开来源。');
  const partial = goal.status === 'partial' || gaps.size > 0;
  const header = `${fit(botName.replace(/\s+/gu, ' ').trim(), 160)} · ${partial ? '部分结果' : '任务结果'}\n\n`;
  // Reserve every distinct gap before truncating. Only suppress gaps whose text
  // survives in the final answer; do not expand it again after deduping.
  const gapLines = [...gaps].map((gap) => `- ${gap}`);
  const gapBytes = gapLines.length
    ? Buffer.byteLength(gapsHeading) + Math.min(maxGapBytes, Buffer.byteLength(gapLines.join('\n')))
    : 0;
  const answerBytes = maxMessageBytes - Buffer.byteLength(header + sources) - gapBytes;
  const visibleAnswer = fit(answer, answerBytes);
  const visibleText = visibleAnswer === answer ? visibleAnswer : visibleAnswer.slice(0, -1);
  const missingLines = gapLines.filter((line) => !visibleText.includes(line.slice(2)));
  const gapText = missingLines.length
    ? gapsHeading + fit(missingLines.join('\n'), maxGapBytes)
    : '';
  return header + visibleAnswer + gapText + sources;
}

const IM_DISCLOSED_BLOCKED_FALLBACK = '需要补充信息，请说明具体时间或目标后重试。';
const IM_FAILED_TEXT = '本次任务未完成，请稍后重试或在网页端查看详情。';
const IM_CANCELLED_TEXT = '本次任务已停止。';
const IM_UNKNOWN_TEXT = '本次任务结果暂未确认，请前往网页端查看详情。';
const IM_NON_DISCLOSABLE_TEXT = '该结果包含受限内容，暂无法通过微信展示，请前往网页端查看。';

/**
 * Owner-side external reply projection specifically for WeChat iLink IM Runs (im_run_reply).
 * Hard-excludes non-IM Runs, private tool invocations (including MCP/workspace/feishu/memory/
 * sandbox/browser/skills/attachments/observations), and any disclosure-restricted facts.
 * Safely projects blocked/clarification questions without exposing raw goal_result.
 */
export async function prepareImRunWechatReply(
  client: PoolClient,
  binding: Binding,
  botName: string,
): Promise<string | null> {
  const { ownerId, conversationId, runId } = binding;
  const {
    rows: [run],
  } = await client.query<{
    status: string;
    goal_result: unknown;
    is_im_origin: boolean;
    has_private_context: boolean;
  }>(
    `SELECT r.status,
            r.goal_result,
            (r.frozen_context->'channelOrigin'->>'authKind' = 'channel_im'
              AND r.frozen_context->'channelOrigin'->>'channelKind' = 'wechat_ilink') AS is_im_origin,
            (
              COALESCE(jsonb_array_length(COALESCE(r.frozen_context->'workspaceGrants', '[]'::jsonb)), 0) > 0
              OR COALESCE(jsonb_array_length(COALESCE(r.frozen_context->'mcpTools', '[]'::jsonb)), 0) > 0
              OR (r.frozen_context ? 'feishuDocx')
              OR (r.frozen_context ? 'browserUse')
              OR (r.frozen_context ? 'browserDownload')
              OR COALESCE((r.frozen_context->>'hasDocumentAttachments')::boolean, false)
              OR COALESCE((r.frozen_context->>'sandboxEnabled')::boolean, false)
              OR EXISTS (SELECT 1 FROM messages restricted
                WHERE restricted.owner_id=r.owner_id AND restricted.conversation_id=r.conversation_id
                  AND restricted.source_run_id=r.id)
              OR EXISTS (SELECT 1 FROM feishu_pending_disclosures p WHERE p.run_id=r.id)
              OR EXISTS (SELECT 1 FROM message_attachments ma
                WHERE ma.owner_id=r.owner_id AND ma.conversation_id=r.conversation_id
                  AND ma.message_id=r.input_message_id)
              OR EXISTS (SELECT 1 FROM run_artifacts ra
                WHERE ra.owner_id=r.owner_id AND ra.conversation_id=r.conversation_id
                  AND ra.run_id=r.id)
              OR EXISTS (SELECT 1 FROM tool_invocations i
                WHERE i.owner_id=r.owner_id AND i.conversation_id=r.conversation_id AND i.run_id=r.id
                  AND i.state='completed'
                  AND (i.tool_id='sandbox_run'
                    OR (i.outcome_kind='success'
                      AND (i.tool_id IN ('feishu_docx_read','email_search_read','propose_email_send','propose_feishu_calendar_event')
                        OR starts_with(i.tool_id, 'workspace_')
                        OR starts_with(i.tool_id, 'mcp__')
                        OR i.tool_id IN ('remember_memory', 'recall_memories', 'read_memory_source', 'read_brief_cards', 'read_run_observation', 'browser_use', 'browser_read_public_page', 'browser_download_public_csv', 'load_skill', 'read_attachment_slice')))))
            ) AS has_private_context
       FROM agent_runs r
       JOIN conversations c ON c.id=r.conversation_id AND c.owner_id=r.owner_id
      WHERE r.owner_id=$1 AND r.conversation_id=$2 AND r.id=$3`,
    [ownerId, conversationId, runId],
  );
  if (!run || !run.is_im_origin) return null;
  if (run.has_private_context) return IM_NON_DISCLOSABLE_TEXT;
  if (run.status === 'cancelled') return IM_CANCELLED_TEXT;
  if (run.status === 'failed') return IM_FAILED_TEXT;
  if (run.status !== 'done') return IM_UNKNOWN_TEXT;

  const parsed = GoalResultSchema.safeParse(run.goal_result);
  if (!parsed.success) return IM_UNKNOWN_TEXT;
  const goal = parsed.data;
  if (goal.status === 'cancelled') return IM_CANCELLED_TEXT;
  if (goal.status === 'unknown') return IM_UNKNOWN_TEXT;
  if (goal.status === 'blocked') {
    if (goal.clarification) {
      const label = fit(botName.replace(/\s+/gu, ' ').trim(), 160) || '助手';
      const question = fit(plain(goal.clarification.question), 1024);
      return `${label} · 需要补充信息\n\n${question || IM_DISCLOSED_BLOCKED_FALLBACK}`;
    }
    const label = fit(botName.replace(/\s+/gu, ' ').trim(), 160) || '助手';
    const summary = fit(plain(goal.answer), 1024);
    return summary ? `${label} · 暂无法完成\n\n${summary}` : IM_FAILED_TEXT;
  }
  const full = await prepareRunWechatResult(client, binding, botName);
  return full ?? IM_NON_DISCLOSABLE_TEXT;
}
