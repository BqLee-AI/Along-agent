// Read-only history projections. Every page and its first upper tuple come
// from one SQL statement/snapshot; no Date conversion, ledger cleanup or writes.
import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  BrowserResearchPublicWebPayloadSchema,
  type ConversationListItem,
  type ConversationRunHistoryItem,
  type MessageHistoryItem,
  type PublicWebResearchReceipt,
} from '@along/contracts';
import type { HistoryCursor } from '../schemas.js';

export interface HistoryPageArgs {
  ownerId: string;
  botId?: string;
  conversationId?: string;
  cursor: HistoryCursor | null;
  limit: number;
  runId?: string;
}
export interface HistoryBoundary {
  upper_at: string;
  upper_id: string;
}
export interface ConversationHistoryRow extends HistoryBoundary {
  conversation_id: string;
  status: ConversationListItem['status'];
  created_at: string;
  last_activity_at: string | null;
  title_message_id: string | null;
  title_content: string | null;
}
export interface MessageHistoryRow
  extends
    Omit<MessageHistoryItem, 'source_run_id' | 'reply_run_id' | 'skill' | 'page_context'>,
    HistoryBoundary {
  source_run_id: string | null;
  reply_run_id: string | null;
  skill: MessageHistoryItem['skill'] | null;
  page_context: MessageHistoryItem['page_context'] | null;
}
export interface RunHistoryRow
  extends
    Omit<ConversationRunHistoryItem, 'model_selection' | 'local_browser_lease_id'>,
    HistoryBoundary {
  local_browser_lease_id: string | null;
}

function utc(column: string): string {
  return `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

// Only these three fixed projections may choose a table/order. Bind all
// client values. The parent EXISTS remains in SQL even after service auth.
function pageSql(kind: HistoryCursor['kind']): string {
  const table =
    kind === 'conversations' ? 'conversations' : kind === 'messages' ? 'messages' : 'agent_runs';
  const scope = `x.owner_id=$1 ${
    kind === 'conversations'
      ? 'AND ($2::uuid IS NULL OR x.bot_id=$2)'
      : `AND x.conversation_id=$2 AND EXISTS (
    SELECT 1 FROM conversations parent WHERE parent.id=x.conversation_id AND parent.owner_id=$1)`
  }
    ${
      kind === 'messages'
        ? `AND x.role IN ('user','assistant') AND NOT EXISTS (
            SELECT 1 FROM feishu_pending_disclosures p WHERE p.run_id=x.source_run_id AND p.is_terminal
          )`
        : ''
    }
    ${kind === 'runs' ? 'AND ($8::uuid IS NULL OR x.id=$8::uuid)' : ''}`;
  const order = kind === 'conversations' ? 'DESC' : 'ASC';
  const comparison = kind === 'conversations' ? '<' : '>';
  return `WITH upper_bound AS (
    SELECT x.created_at,x.id FROM ${table} x WHERE ${scope}
    ORDER BY x.created_at DESC,x.id DESC LIMIT 1
  ), boundary AS (
    SELECT COALESCE($3::timestamptz,(SELECT created_at FROM upper_bound)) AS at,
      COALESCE($4::uuid,(SELECT id FROM upper_bound)) AS id
  ), page AS (
    SELECT x.* FROM ${table} x CROSS JOIN boundary b WHERE ${scope}
      AND (x.created_at,x.id)<=(b.at,b.id)
      AND ($5::timestamptz IS NULL OR (x.created_at,x.id)${comparison}($5::timestamptz,$6::uuid))
    ORDER BY x.created_at ${order},x.id ${order} LIMIT $7
  )`;
}
function values(args: HistoryPageArgs): unknown[] {
  return [
    args.ownerId,
    args.conversationId ?? args.botId ?? null,
    args.cursor?.upper_at ?? null,
    args.cursor?.upper_id ?? null,
    args.cursor?.last_at ?? null,
    args.cursor?.last_id ?? null,
    args.limit + 1,
  ];
}
const boundaryColumns = `${utc('b.at')} AS upper_at,b.id AS upper_id`;

export async function listConversationHistory(
  db: Pick<PoolClient, 'query'>,
  args: HistoryPageArgs,
): Promise<ConversationHistoryRow[]> {
  const result = await db.query<ConversationHistoryRow>(
    `${pageSql('conversations')}
    SELECT p.id AS conversation_id,p.status,${utc('p.created_at')} AS created_at,
      first_message.id AS title_message_id,first_message.content AS title_content,
      ${utc('activity.at')} AS last_activity_at,${boundaryColumns}
    FROM page p CROSS JOIN boundary b
    LEFT JOIN LATERAL (
      SELECT m.id,m.content FROM messages m WHERE m.owner_id=$1 AND m.conversation_id=p.id AND m.role='user'
      ORDER BY m.created_at ASC,m.id ASC LIMIT 1
    ) first_message ON true
    LEFT JOIN LATERAL (
      SELECT max(fact.at) AS at FROM (
        SELECT max(m.created_at) AS at FROM messages m
          WHERE m.owner_id=$1 AND m.conversation_id=p.id AND m.role IN ('user','assistant')
        UNION ALL SELECT max(GREATEST(r.created_at,r.ended_at)) AS at FROM agent_runs r
          WHERE r.owner_id=$1 AND r.conversation_id=p.id
      ) fact
    ) activity ON true
    ORDER BY p.created_at DESC,p.id DESC`,
    values(args),
  );
  return result.rows;
}

export async function listMessageHistory(
  db: Pick<PoolClient, 'query'>,
  args: HistoryPageArgs,
): Promise<MessageHistoryRow[]> {
  const result = await db.query<MessageHistoryRow>(
    `${pageSql('messages')}
    SELECT p.id AS message_id,p.role,COALESCE(p.opening_display_content,p.content) AS content,
      p.source_run_id,p.reply_run_id,p.skill,
      CASE WHEN pc.message_id IS NOT NULL THEN
        jsonb_build_object('mode', pc.mode, 'title', pc.title, 'url', pc.url, 'truncated', pc.truncated)
      END AS page_context,
      ${utc('p.created_at')} AS created_at,${boundaryColumns}
    FROM page p CROSS JOIN boundary b
    LEFT JOIN message_page_contexts pc
      ON pc.message_id=p.id AND pc.owner_id=p.owner_id AND pc.conversation_id=p.conversation_id
    ORDER BY p.created_at ASC,p.id ASC`,
    values(args),
  );
  return result.rows;
}

export async function listRunHistory(
  db: PoolClient,
  args: HistoryPageArgs,
): Promise<RunHistoryRow[]> {
  const result = await db.query<RunHistoryRow>(
    `${pageSql('runs')}
    SELECT p.id AS run_id,p.conversation_id,p.execution,p.status,
      ${utc('p.created_at')} AS created_at,${utc('p.ended_at')} AS ended_at,${boundaryColumns},
      report.metadata AS browser_report,
      p.frozen_context ? 'browserUse' AS browser_use,
      p.frozen_context->>'localBrowserLeaseId' AS local_browser_lease_id,
      CASE
        WHEN original_message.id IS NOT NULL THEN jsonb_build_object(
          'state','available','source',CASE WHEN p.input_message_id IS NOT NULL THEN 'input_message' ELSE 'idempotency_reference' END,
          'message',jsonb_build_object('message_id',original_message.id,'content',original_message.content,'created_at',${utc('original_message.created_at')}))
        WHEN p.input_message_id IS NULL AND (ledger.reference_count=0 OR (ledger.valid_scope AND ledger.message_count=0))
          THEN jsonb_build_object('state','legacy_unavailable')
        ELSE jsonb_build_object('state','invalid_reference')
      END AS original
    FROM page p CROSS JOIN boundary b
    LEFT JOIN browser_reports report ON report.run_id=p.id AND report.owner_id=p.owner_id
      AND report.conversation_id=p.conversation_id AND report.markdown IS NOT NULL
    LEFT JOIN LATERAL (
      SELECT count(*) AS reference_count,
        bool_and(i.owner_id=$1 AND i.conversation_id=p.conversation_id) AS valid_scope,
        count(DISTINCT i.user_message_id) AS message_count,min(i.user_message_id::text)::uuid AS message_id
      FROM conversation_idempotency i WHERE i.run_id=p.id AND p.input_message_id IS NULL
    ) ledger ON true
    LEFT JOIN messages original_message ON original_message.id=CASE
      WHEN p.input_message_id IS NOT NULL THEN p.input_message_id
      WHEN ledger.valid_scope AND ledger.message_count=1 THEN ledger.message_id ELSE NULL END
      AND original_message.owner_id=$1 AND original_message.conversation_id=p.conversation_id AND original_message.role='user'
    ORDER BY p.created_at ASC,p.id ASC`,
    [...values(args), args.runId ?? null],
  );
  return result.rows;
}

type ToolUsage = NonNullable<ConversationRunHistoryItem['tool_usage']>;

/** A history receipt describes an accepted call, not a currently available tool.
 * Only narrow metadata leaves PostgreSQL; editing or disconnecting the source
 * cannot reinterpret an immutable receipt or trigger any external request.
 */
export async function listRunToolUsage(
  client: PoolClient,
  ownerId: string,
  conversationId: string,
  runIds: readonly string[],
): Promise<Map<string, ToolUsage>> {
  const usage = new Map<string, ToolUsage>();
  if (!runIds.length) return usage;
  const { rows } = await client.query<{ run_id: string; usage: ToolUsage[number] }>(
    `SELECT i.run_id,
        CASE
          WHEN i.tool_id='load_skill' THEN jsonb_build_object(
            'kind','skill_loaded','invocation_id',i.invocation_id,
            'name',i.accepted_result->'result'->'skill'->'name',
            'revision',i.accepted_result->'result'->'skill'->'revision'
          )
          WHEN i.accepted_result->'result'->>'kind'='external_action_proposal' THEN jsonb_build_object(
            'kind','external_action_proposal','invocation_id',i.invocation_id,
            'approval_kind','external_action',
            'approval_id',i.accepted_result->'result'->>'approval_id',
            'action_kind',i.accepted_result->'result'->>'action_kind',
            'presentation_hash',i.accepted_result->'result'->>'presentation_hash',
            'expires_at',i.accepted_result->'result'->>'expires_at'
          )
          ELSE jsonb_build_object(
            'kind','remote_mcp','invocation_id',i.invocation_id,
            'model_name',i.tool_id,'outcome',i.outcome_kind
          )
        END AS usage
      FROM tool_invocations i
      JOIN agent_runs r ON r.id=i.run_id AND r.owner_id=i.owner_id AND r.conversation_id=i.conversation_id
      WHERE i.owner_id=$1 AND i.conversation_id=$2 AND i.run_id=ANY($3::uuid[])
        AND r.execution='harness' AND i.state='completed' AND i.result_version=1
        AND r.tools_allowlist @> jsonb_build_array(i.tool_id)
        AND (
          (i.tool_id='load_skill' AND i.execution_kind='local'
           AND i.outcome_kind='success' AND i.accepted_result->>'status'='ok'
           AND i.accepted_result->'result'->>'kind'='skill_loaded'
           AND EXISTS (
             SELECT 1 FROM jsonb_array_elements(CASE
               WHEN jsonb_typeof(r.frozen_context->'skillCatalog')='array'
               THEN r.frozen_context->'skillCatalog' ELSE '[]'::jsonb END) s
             WHERE s->'id'=i.accepted_result->'result'->'skill'->'id'
               AND s->'revision'=i.accepted_result->'result'->'skill'->'revision'
               AND s->'name'=i.accepted_result->'result'->'skill'->'name'
           ))
          OR (i.execution_kind='local'
           AND i.tool_id IN ('propose_email_send','propose_feishu_calendar_event')
           AND i.outcome_kind='success' AND i.accepted_result->>'status'='ok'
           AND i.accepted_result->'result'->>'kind'='external_action_proposal')
          OR (i.execution_kind='read_only' AND left(i.tool_id,5)='mcp__'
            AND EXISTS (
              SELECT 1 FROM jsonb_array_elements(CASE
                WHEN jsonb_typeof(r.frozen_context->'mcpTools')='array'
                THEN r.frozen_context->'mcpTools' ELSE '[]'::jsonb END) m
              WHERE m->>'model_name'=i.tool_id AND m->>'classification'='read_only'
                AND (
                  (i.outcome_kind IN ('failed','denied') AND i.accepted_result->>'status'=i.outcome_kind)
                  OR (i.outcome_kind='success' AND i.accepted_result->>'status'='ok'
                    AND i.accepted_result->'result'->>'kind'='remote_mcp_result'
                    AND i.accepted_result->'result'->'source'->'server_id'=m->'server_id'
                    AND i.accepted_result->'result'->'source'->'server_slug'=m->'server_slug'
                    AND i.accepted_result->'result'->'source'->'catalog_revision'=m->'catalog_revision'
                    AND i.accepted_result->'result'->'source'->'tool_name'=m->'original_name'
                    AND i.accepted_result->'result'->'source'->'model_name'=m->'model_name')
                )
            ))
        )
      ORDER BY i.accepted_at,i.invocation_id`,
    [ownerId, conversationId, runIds],
  );
  for (const row of rows) {
    let facts = usage.get(row.run_id);
    if (!facts) usage.set(row.run_id, (facts = []));
    facts.push(row.usage);
  }
  return usage;
}

type ResearchObservation = {
  source: PublicWebResearchReceipt['sources'][number];
  included: boolean;
};

export async function listRunResearchReceipts(
  db: Pool | PoolClient,
  ownerId: string,
  conversationId: string,
  runIds: readonly string[],
  achievedReceiptRefs?: ReadonlySet<string>,
): Promise<Map<string, PublicWebResearchReceipt>> {
  const receipts = new Map<string, PublicWebResearchReceipt>();
  if (!runIds.length || achievedReceiptRefs?.size === 0) return receipts;
  const { rows } = await db.query<{
    run_id: string;
    invocation_id: string;
    action: 'search' | 'read';
    target_hashes: string[];
    result_status: string | null;
    result: unknown;
  }>(
    `SELECT d.run_id,d.invocation_id,d.action,d.target_hashes,
       CASE WHEN i.state='completed' AND i.result_version=1 THEN
         CASE
           WHEN i.outcome_kind='success' AND i.accepted_result->>'status'='ok' THEN 'ok'
           WHEN i.outcome_kind='failed' AND i.accepted_result->>'status'='failed' THEN 'failed'
         END
       END AS result_status,
       CASE WHEN i.state='completed' AND i.result_version=1 AND i.outcome_kind='success'
         AND i.accepted_result->>'status'='ok' THEN i.accepted_result->'result'
       END AS result
     FROM (
       SELECT run_id,invocation_id,action,array_agg(target_hash) AS target_hashes
       FROM web_research_dispatches WHERE run_id=ANY($3::uuid[])
       GROUP BY run_id,invocation_id,action
     ) d
     JOIN tool_invocations i USING (run_id,invocation_id)
     JOIN agent_runs r ON r.id=d.run_id AND r.owner_id=i.owner_id AND r.conversation_id=i.conversation_id
     JOIN conversations c ON c.id=r.conversation_id AND c.owner_id=r.owner_id
     WHERE i.owner_id=$1 AND i.conversation_id=$2 AND i.tool_id='browser_research_public_web'
       AND i.execution_kind='read_only'
     ORDER BY (d.action='read'),i.created_at,i.invocation_id`,
    [ownerId, conversationId, runIds],
  );
  const observationsByRun = new Map<string, Map<string, ResearchObservation>>();
  for (const row of rows) {
    // Only cited invocations contribute to a filtered receipt. Uncited searches
    // may still establish the provenance of the specific pages read by a cited invocation.
    const included = !achievedReceiptRefs || achievedReceiptRefs.has(row.invocation_id);
    if (!included && row.action === 'read') continue;
    let receipt = receipts.get(row.run_id);
    if (included && !receipt) {
      receipt = {
        provider: 'deepseek',
        search_attempts: 0,
        searches_completed: 0,
        searches_failed: 0,
        read_attempts: 0,
        pages_read: 0,
        page_reads_failed: 0,
        sources: [],
      };
      receipts.set(row.run_id, receipt);
    }
    const attempts = row.target_hashes.length;
    if (included && receipt) {
      if (row.action === 'search') {
        receipt.search_attempts += attempts;
        if (row.result_status === 'failed') receipt.searches_failed += attempts;
      } else {
        receipt.read_attempts += attempts;
        if (row.result_status === 'failed') receipt.page_reads_failed += attempts;
      }
    }
    if (row.result_status !== 'ok') continue;
    const parsed = BrowserResearchPublicWebPayloadSchema.safeParse(row.result);
    if (!parsed.success || parsed.data.action !== row.action) continue;
    const { items } = parsed.data;
    if (row.action === 'search') {
      if (attempts !== 1) continue;
      if (included && receipt) receipt.searches_completed++;
      let observations = observationsByRun.get(row.run_id);
      if (!observations) {
        observations = new Map();
        observationsByRun.set(row.run_id, observations);
      }
      for (const [index, item] of items.entries()) {
        if (item.source_id !== `${row.invocation_id}:${index + 1}`) continue;
        observations.set(item.source_id, {
          source: {
            url: item.url,
            title: item.title,
            snippet: item.snippet,
            evidence: 'search_summary',
          },
          included,
        });
      }
      continue;
    }
    const observations = observationsByRun.get(row.run_id);
    if (!receipt || !observations || items.length !== attempts) continue;
    // Page evidence needs both the same-Run search observation and its own dispatch permit.
    const permits = new Set(row.target_hashes);
    for (const item of items) {
      const observation = observations.get(item.source_id);
      if (
        !observation ||
        observation.source.evidence !== 'search_summary' ||
        observation.source.url !== item.url ||
        !permits.delete(createHash('sha256').update(item.url).digest('hex'))
      )
        continue;
      if (!item.page) {
        receipt.page_reads_failed++;
        continue;
      }
      receipt.pages_read++;
      observation.included = true;
      observation.source.url = item.page.url;
      observation.source.title = item.page.title || item.title;
      observation.source.evidence = item.page.truncated ? 'page_excerpt' : 'page_read';
    }
  }
  for (const [runId, observations] of observationsByRun) {
    const receipt = receipts.get(runId);
    if (!receipt) continue;
    for (const { source, included } of observations.values()) {
      if (included) receipt.sources.push(source);
    }
  }
  return receipts;
}

export async function requireHistoryRun(
  db: Pick<PoolClient, 'query'>,
  ownerId: string,
  conversationId: string,
  runId: string,
): Promise<boolean> {
  const result = await db.query<{ id: string }>(
    `SELECT r.id FROM agent_runs r
    WHERE r.id=$1 AND r.owner_id=$2 AND r.conversation_id=$3
      AND EXISTS (SELECT 1 FROM conversations c WHERE c.id=r.conversation_id AND c.owner_id=$2)`,
    [runId, ownerId, conversationId],
  );
  return result.rows.length === 1;
}
