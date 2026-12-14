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

/** Rechecks a batch of exact chat references without reading the message bodies. */
export async function eligibleAccountLearningSources<
  T extends { conversationId: string; messageId: string },
>(client: PoolClient, ownerId: string, refs: readonly T[]) {
  const { rows } = await client.query<{ ordinal: number }>(
    `SELECT indexes.ordinal::integer FROM
       unnest($2::uuid[], $3::uuid[]) WITH ORDINALITY indexes(conversation_id,message_id,ordinal)
     JOIN conversations c ON c.owner_id=$1 AND c.id=indexes.conversation_id
     JOIN messages m ON m.owner_id=c.owner_id AND m.conversation_id=c.id AND m.id=indexes.message_id
     WHERE m.role='user' AND m.source_run_id IS NULL
       AND NOT EXISTS (SELECT FROM legacy_history_bots h WHERE (h.owner_id,h.bot_id)=(c.owner_id,c.bot_id))
     ORDER BY c.id,m.id FOR SHARE OF c,m`,
    [ownerId, refs.map((ref) => ref.conversationId), refs.map((ref) => ref.messageId)],
  );
  return rows.map(({ ordinal }) => refs[ordinal - 1]!);
}

/** Verifies an explicit user-saved chat message reference (user or assistant reply) owned by the caller. */
export async function readOwnedChatMemorySource(
  client: PoolClient,
  {
    ownerId,
    conversationId,
    messageId,
  }: { ownerId: string; conversationId: string; messageId: string },
) {
  const { rows } = await client.query<{ bot_id: string; role: string }>(
    `SELECT c.bot_id, m.role FROM conversations c
     JOIN messages m ON m.owner_id=c.owner_id AND m.conversation_id=c.id
     WHERE c.owner_id=$1 AND c.id=$2 AND m.id=$3 AND m.role IN ('user', 'assistant')
       AND NOT EXISTS (SELECT FROM legacy_history_bots h WHERE (h.owner_id,h.bot_id)=(c.owner_id,c.bot_id))
     FOR SHARE OF c,m`,
    [ownerId, conversationId, messageId],
  );
  if (!rows[0]) throw notFound('memory source unavailable');
  return rows[0];
}

/** Rechecks a batch of explicitly saved chat memory references (user or assistant messages). */
export async function eligibleManualChatSources<
  T extends { conversationId: string; messageId: string },
>(client: PoolClient, ownerId: string, refs: readonly T[]) {
  const { rows } = await client.query<{ ordinal: number }>(
    `SELECT indexes.ordinal::integer FROM
       unnest($2::uuid[], $3::uuid[]) WITH ORDINALITY indexes(conversation_id,message_id,ordinal)
     JOIN conversations c ON c.owner_id=$1 AND c.id=indexes.conversation_id
     JOIN messages m ON m.owner_id=c.owner_id AND m.conversation_id=c.id AND m.id=indexes.message_id
     WHERE m.role IN ('user', 'assistant')
       AND NOT EXISTS (SELECT FROM legacy_history_bots h WHERE (h.owner_id,h.bot_id)=(c.owner_id,c.bot_id))
     ORDER BY c.id,m.id FOR SHARE OF c,m`,
    [ownerId, refs.map((ref) => ref.conversationId), refs.map((ref) => ref.messageId)],
  );
  return rows.map(({ ordinal }) => refs[ordinal - 1]!);
}
