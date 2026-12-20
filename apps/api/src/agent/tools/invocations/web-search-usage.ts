import type { Pool, PoolClient } from 'pg';
import type { SearchBudgetView } from '@along/contracts';
import { hydrateWorkspaceReadResult } from './accepted-result.js';
import { withOwnerRead } from '../../../db/transaction.js';

type Day = SearchBudgetView['dailyUsage'][number];

export async function readWebSearchUsage(db: Pool | PoolClient, ownerId: string): Promise<Day[]> {
  if (!('release' in db))
    return withOwnerRead(db, ownerId, (client) => readWebSearchUsage(client, ownerId));
  const { rows } = await db.query<Day & { encoded: unknown[] | null }>(
    `WITH calendar AS (
       SELECT (statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date AS today
     ), daily AS (
       SELECT (t.accepted_at AT TIME ZONE 'Asia/Shanghai')::date AS day,
         count(*) FILTER (WHERE t.tool_id = 'browser_search_public_web'
           OR (t.tool_id = 'browser_research_public_web'
             AND t.accepted_result->'result'->>'action' = 'search'))::int AS searches,
         sum(CASE WHEN t.tool_id = 'browser_read_public_page' THEN 1 ELSE (
           SELECT count(*) FROM jsonb_array_elements(
             CASE WHEN jsonb_typeof(t.accepted_result->'result'->'items') = 'array'
               THEN t.accepted_result->'result'->'items' ELSE '[]'::jsonb END
           ) AS item WHERE jsonb_typeof(item->'page') = 'object'
         ) END)::int AS pages,
         jsonb_agg(t.accepted_result) FILTER (
           WHERE t.tool_id = 'browser_search_public_web' AND t.accepted_result->>'encoding' = 'json-base64/1'
         ) AS encoded
       FROM tool_invocations t CROSS JOIN calendar
       WHERE t.owner_id = $1 AND t.state = 'completed' AND t.outcome_kind = 'success'
         AND t.tool_id IN ('browser_search_public_web', 'browser_read_public_page', 'browser_research_public_web')
         AND t.accepted_at >= ((today - 6)::timestamp AT TIME ZONE 'Asia/Shanghai')
         AND t.accepted_at < ((today + 1)::timestamp AT TIME ZONE 'Asia/Shanghai')
       GROUP BY 1
     )
     SELECT to_char(today - days.ago, 'YYYY-MM-DD') AS date,
       coalesce(searches, 0) AS searches, coalesce(pages, 0) AS pages, encoded
     FROM calendar CROSS JOIN generate_series(0, 6) AS days(ago)
     LEFT JOIN daily ON day = today - days.ago
     ORDER BY days.ago`,
    [ownerId],
  );
  return rows.map(({ date, searches, pages, encoded }) => {
    for (const receipt of encoded ?? []) {
      const result = hydrateWorkspaceReadResult(receipt);
      if (result.status === 'ok' && result.result.kind === 'browser_search_public_web') {
        for (const item of result.result.items) if (item.page) pages++;
      }
    }
    return { date, searches, pages };
  });
}
