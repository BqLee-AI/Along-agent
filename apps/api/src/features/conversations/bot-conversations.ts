import type { Pool } from 'pg';
import { deleteExpiredIdempotencyKey, insertIdempotencyKey } from '../../db/idempotency.js';
import { withOwnerTransaction } from '../../db/transaction.js';
import { forbidden, stateConflict } from '../../platform/errors.js';
import { requirePersonalBot } from '../bots/public.js';
import { lockViewerAccess, type Actor } from '../identity/public.js';

export async function createBotConversation(pool: Pool, actor: Actor, botId: string, key: string) {
  const { ownerId, sessionId, authKind } = actor;
  return withOwnerTransaction(pool, ownerId, async (client) => {
    // Re-lock and validate the exact session inside the write transaction
    // so a concurrent revocation fails closed before any conversation row is created.
    if (!(await lockViewerAccess(client, ownerId, sessionId, authKind))) {
      throw forbidden('owner authorization revoked');
    }
    await requirePersonalBot(client, ownerId, botId);

    // The key is owner-wide; serializing it also orders attempts from different Bots.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `bot-conversation:${ownerId}:${key.toLowerCase()}`,
    ]);
    const replay = await client.query<{ conversation_id: string; bot_id: string }>(
      `SELECT c.id AS conversation_id, c.bot_id FROM idempotency_keys r
       JOIN conversations c ON c.id=(r.payload->>'conversation_id')::uuid AND c.owner_id=r.owner_id
       WHERE r.owner_id=$1 AND r.scope='bot_conversation' AND r.idempotency_key=$2 AND r.expires_at > clock_timestamp()`,
      [ownerId, key],
    );
    if (replay.rows[0]) {
      if (replay.rows[0].bot_id !== botId)
        throw stateConflict('idempotency key reused for a different Bot');
      return { conversation_id: replay.rows[0].conversation_id };
    }

    await deleteExpiredIdempotencyKey(client, ownerId, 'bot_conversation', key);
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO conversations (id, owner_id, bot_id)
       VALUES (gen_random_uuid(), $1, $2) RETURNING id`,
      [ownerId, botId],
    );
    const conversationId = rows[0]!.id;
    await insertIdempotencyKey(client, {
      ownerId,
      scope: 'bot_conversation',
      key,
      payload: { conversation_id: conversationId, bot_id: botId },
      ttl: '24h',
    });
    return { conversation_id: conversationId };
  });
}
