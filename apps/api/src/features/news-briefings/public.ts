import type { Pool, PoolClient } from 'pg';
import { withOwnerRead } from '../../db/transaction.js';
import { notFound } from '../../platform/errors.js';
import type { collectNews } from './content.js';

type Items = Awaited<ReturnType<typeof collectNews>>['items'];

export async function readEdition(db: Pool | PoolClient, owner: string, id: string) {
  const query = (client: PoolClient) =>
    client.query<{
      id: string;
      local_date: string;
      coverage: 'complete' | 'partial' | 'failed';
      delivery: 'pending' | 'sending' | 'accepted' | 'failed' | 'unknown' | 'skipped';
      items: Items;
    }>(
      `SELECT e.id,
              e.local_date::text,
              e.coverage,
              e.items,
              COALESCE(
                d.status,
                cd.status,
                CASE WHEN e.coverage = 'failed' THEN 'skipped' ELSE 'pending' END
              ) AS delivery
         FROM news_editions e
         LEFT JOIN news_deliveries d ON d.edition_id = e.id
         LEFT JOIN channel_deliveries cd
           ON cd.owner_id = e.owner_id
          AND cd.channel_kind = 'wechat_ilink'
          AND cd.source_kind = 'news'
          AND cd.source_id = e.id::text
        WHERE e.owner_id = $1 AND e.id = $2 AND e.coverage IS NOT NULL`,
      [owner, id],
    );
  const {
    rows: [row],
  } = await ('release' in db ? query(db) : withOwnerRead(db, owner, query));
  if (!row) throw notFound('news edition not found');
  return row;
}
