import type { PoolClient } from 'pg';
import { notFound } from '../../platform/errors.js';

/** Keep ownership, original authorship and legacy read-only status tied to the same source. */
export async function readAccountLearningSource(
  client: PoolClient,
  {
    ownerId,
    conversationId,
    messageId,
  }: { ownerId: string; conversationId: string; messageId: string },
) {
  const { rows } = await client.query<{ bot_id: string; content: string }>(
    `SELECT c.bot_id,m.content FROM conversations c
     JOIN messages m ON m.owner_id=c.owner_id AND m.conversation_id=c.id
     WHERE c.owner_id=$1 AND c.id=$2 AND m.id=$3 AND m.role='user' AND m.source_run_id IS NULL
       AND NOT EXISTS (SELECT FROM legacy_history_bots h WHERE (h.owner_id,h.bot_id)=(c.owner_id,c.bot_id))
     FOR SHARE OF c,m`,
    [ownerId, conversationId, messageId],
  );
  if (!rows[0]) throw notFound('memory source unavailable');
  return rows[0];
}
