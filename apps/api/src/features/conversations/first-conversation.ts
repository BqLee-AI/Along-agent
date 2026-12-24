import type { Pool, PoolClient } from 'pg';
import { notifyWakeTopic } from '../../db/signal-hub.js';
import { withOwnerTransaction, withSystemClient } from '../../db/transaction.js';
import { ownerRankSql } from '../../platform/scheduling/fairness.js';
import { activeOwnerIds } from '../identity/public.js';

export type OpeningAddress = { ownerId: string; conversationId: string };
export type OpeningClaim = OpeningAddress & { botId: string; claimId: string };

export async function claimBotOpenings(
  pool: Pool,
  claimId: string,
  limit: number,
  address?: OpeningAddress,
) {
  const claim = (client: PoolClient) =>
    client.query<OpeningClaim>(
      `WITH ranked AS (
       SELECT o.conversation_id,o.owner_id,
              ${ownerRankSql('o.owner_id', 'o.available_at,o.conversation_id')} AS owner_rank
       FROM bot_openings o
       WHERE o.owner_id IN (${activeOwnerIds})
         AND o.message_id IS NULL AND o.available_at <= clock_timestamp()
         AND ($2::uuid IS NULL OR (o.conversation_id=$2 AND o.owner_id=$3))
     ), next_job AS (
       SELECT o.conversation_id,o.owner_id FROM bot_openings o
       JOIN ranked r USING (conversation_id,owner_id)
       WHERE o.owner_id IN (${activeOwnerIds})
         AND o.message_id IS NULL AND o.available_at <= clock_timestamp()
       ORDER BY r.owner_rank,o.available_at,o.conversation_id LIMIT $4 FOR UPDATE OF o SKIP LOCKED
     ) UPDATE bot_openings o SET claim_id=$1,available_at=clock_timestamp()+interval '30 seconds'
       FROM next_job WHERE (next_job.conversation_id,next_job.owner_id)=(o.conversation_id,o.owner_id)
       RETURNING o.conversation_id AS "conversationId",o.owner_id AS "ownerId",
                 o.bot_id AS "botId",o.claim_id AS "claimId"`,
      [claimId, address?.conversationId ?? null, address?.ownerId ?? null, limit],
    );
  const { rows } = await (address
    ? withOwnerTransaction(pool, address.ownerId, claim)
    : withSystemClient(pool, claim));
  return rows;
}

export async function releaseBotOpening(pool: Pool, claim: OpeningClaim, retryDelay: number) {
  await withOwnerTransaction(pool, claim.ownerId, async (client) => {
    const updated = await client.query(
      `UPDATE bot_openings SET claim_id=NULL,
         available_at=clock_timestamp()+($3::integer * interval '1 second')
       WHERE conversation_id=$1 AND claim_id=$2`,
      [claim.conversationId, claim.claimId, retryDelay],
    );
    // Notify on any release (including positive retryDelay that shortens a 30s lease)
    // so remote workers recompute their nearest `available_at` timer instead of sleeping 15s.
    if (updated.rowCount) {
      await notifyWakeTopic(client, 'bot_openings');
    }
  });
}

/**
 * Compute milliseconds until the earliest pending bot_opening `available_at`
 * (covering both active 30s claim leases and retry backoffs) using PG clock_timestamp().
 */
export async function readNextBotOpeningDelayMs(pool: Pool): Promise<number | null> {
  const { rows } = await withSystemClient(pool, (client) =>
    client.query<{ delay_ms: number | null }>(
      `SELECT EXTRACT(EPOCH FROM (MIN(o.available_at) - clock_timestamp())) * 1000 AS delay_ms
       FROM bot_openings o
      WHERE o.owner_id IN (${activeOwnerIds})
        AND o.message_id IS NULL`,
    ),
  );
  const raw = rows[0]?.delay_ms;
  if (raw === null || raw === undefined) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Creates the first thread and its durable opening in the Bot creation transaction. */
export async function createFirstBotConversation(
  client: PoolClient,
  ownerId: string,
  botId: string,
  key: string | null,
  hash: Buffer | null,
): Promise<string> {
  const { rows } = await client.query<{ conversation_id: string }>(
    `WITH first_thread AS (
       INSERT INTO conversations (id, owner_id, bot_id) VALUES (gen_random_uuid(), $1, $2)
       RETURNING id
     ) INSERT INTO bot_openings (owner_id, bot_id, conversation_id, creation_key, creation_hash)
       SELECT $1,$2,id,$3,$4 FROM first_thread RETURNING conversation_id`,
    [ownerId, botId, key, hash],
  );
  await notifyWakeTopic(client, 'bot_openings');
  return rows[0]!.conversation_id;
}

/** The caller locks the owner and Bot and records the matter in this same transaction. */
export async function insertProactiveConversation(
  client: PoolClient,
  { ownerId, botId }: { ownerId: string; botId: string },
): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    'INSERT INTO conversations (id, owner_id, bot_id) VALUES (gen_random_uuid(), $1, $2) RETURNING id',
    [ownerId, botId],
  );
  return rows[0]!.id;
}

/**
 * Create a conversation owned by an IM inbound command or first-route admission
 * inside the caller's existing transaction (never opens its own transaction).
 */
export async function insertImConversation(
  client: PoolClient,
  { id, ownerId, botId }: { id?: string; ownerId: string; botId: string },
): Promise<string> {
  const { rows } = id
    ? await client.query<{ id: string }>(
        'INSERT INTO conversations (id, owner_id, bot_id) VALUES ($1, $2, $3) RETURNING id',
        [id, ownerId, botId],
      )
    : await client.query<{ id: string }>(
        'INSERT INTO conversations (id, owner_id, bot_id) VALUES (gen_random_uuid(), $1, $2) RETURNING id',
        [ownerId, botId],
      );
  return rows[0]!.id;
}

export async function publishBotOpening(
  client: PoolClient,
  { ownerId, botId, conversationId, claimId }: OpeningClaim,
  opening: {
    content: string;
    displayContent: string | null;
    status: 'available' | 'partial';
    refs: readonly { id: string; revision: number }[];
  },
) {
  // Same lock used by first message admission. The fencing token rejects a stale worker.
  const { rowCount } = await client.query(
    `SELECT 1 FROM conversations c JOIN bot_openings o ON o.conversation_id=c.id
     WHERE c.id=$1 AND c.owner_id=$2 AND c.bot_id=$3 AND o.claim_id=$4 AND o.message_id IS NULL
     FOR UPDATE OF c,o`,
    [conversationId, ownerId, botId, claimId],
  );
  if (!rowCount) return;
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO messages (id, owner_id, conversation_id, role, content, opening_display_content)
     VALUES (gen_random_uuid(), $1, $2, 'assistant', $3, $4) RETURNING id`,
    [ownerId, conversationId, opening.content, opening.displayContent],
  );
  await client.query(
    `UPDATE bot_openings SET message_id=$2,claim_id=NULL,memory_status=$3,memory_refs=$4
     WHERE conversation_id=$1`,
    [conversationId, rows[0]!.id, opening.status, JSON.stringify(opening.refs)],
  );
}
