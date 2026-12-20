import type { Pool, PoolClient } from 'pg';
import type { BrowserReport } from '@along/contracts';
import { withOwnerTransaction } from '../../db/transaction.js';
import { unauthorized } from '../../platform/errors.js';
import { lockViewerAccess, type Actor } from '../identity/public.js';

export async function readBrowserReportMetadata(
  client: PoolClient,
  ownerId: string,
  conversationId: string,
  runId: string,
): Promise<BrowserReport | undefined> {
  const { rows } = await client.query<{ metadata: BrowserReport }>(
    `SELECT report.metadata FROM browser_reports report
      JOIN agent_runs r ON r.id=report.run_id AND r.owner_id=report.owner_id
        AND r.conversation_id=report.conversation_id
      JOIN conversations c ON c.id=r.conversation_id AND c.owner_id=r.owner_id
      WHERE report.run_id=$1 AND report.conversation_id=$2 AND report.owner_id=$3
        AND report.markdown IS NOT NULL`,
    [runId, conversationId, ownerId],
  );
  return rows[0]?.metadata;
}

export async function readBrowserReportAttachment(pool: Pool, actor: Actor, runId: string) {
  return withOwnerTransaction(pool, actor.ownerId, async (client) => {
    if (!(await lockViewerAccess(client, actor.ownerId, actor.sessionId))) throw unauthorized();
    const { rows } = await client.query<{ markdown: string }>(
      `SELECT report.markdown FROM browser_reports report
        JOIN conversations c ON c.id=report.conversation_id AND c.owner_id=report.owner_id
        JOIN agent_runs r ON r.id=report.run_id AND r.conversation_id=c.id AND r.owner_id=c.owner_id
        WHERE report.run_id=$1 AND report.owner_id=$2 AND report.markdown IS NOT NULL`,
      [runId, actor.ownerId],
    );
    return rows[0]?.markdown;
  });
}
