import type { Pool, PoolClient } from 'pg';
import { stateConflict } from '../../platform/errors.js';

type Queryable = Pick<Pool | PoolClient, 'query'>;

interface InboxEvent {
  id: string;
  owner_id: string;
  conversation_id: string;
  source_key: string;
  payload_hash: string;
  run_id: string | null;
  rejected_at: Date | null;
  read_only: boolean;
}

export async function readChatEventHash(client: Queryable, ownerId: string, runId: string) {
  const { rows } = await client.query<{ payload_hash: string }>(
    `SELECT payload_hash FROM agent_event_inbox
      WHERE owner_id=$1 AND source='chat' AND run_id=$2`,
    [ownerId, runId],
  );
  return rows[0]?.payload_hash;
}

export async function insertChatEvent(
  client: PoolClient,
  ownerId: string,
  conversationId: string,
  key: string,
  hash: string,
): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO agent_event_inbox(owner_id,conversation_id,source,source_key,payload_hash)
      VALUES ($1,$2,'chat',$3,$4) RETURNING id`,
    [ownerId, conversationId, key, hash],
  );
  return rows[0]!.id;
}

export async function findDueEvent(client: Queryable, eventId: string, lock = false) {
  const { rows } = await client.query<InboxEvent>(
    `SELECT e.id,e.owner_id,e.conversation_id,e.source_key,e.payload_hash,e.run_id,e.rejected_at,
            h.bot_id IS NOT NULL AS read_only
      FROM agent_event_inbox e
      JOIN conversations c ON c.id=e.conversation_id AND c.owner_id=e.owner_id
      LEFT JOIN legacy_history_bots h ON h.owner_id=c.owner_id AND h.bot_id=c.bot_id
      WHERE e.id=$1 AND e.source='followup' ${lock ? 'FOR UPDATE OF e' : ''}`,
    [eventId],
  );
  return rows[0];
}

export async function handOffEvent(client: PoolClient, eventId: string, runId: string) {
  const result = await client.query(
    `UPDATE agent_event_inbox SET run_id=$2,handed_off_at=clock_timestamp()
      WHERE id=$1 AND run_id IS NULL AND rejected_at IS NULL`,
    [eventId, runId],
  );
  if (result.rowCount !== 1) throw stateConflict('event already decided');
}

export async function rejectEvent(client: PoolClient, eventId: string, reason: string) {
  await client.query(
    `UPDATE agent_event_inbox SET rejected_at=clock_timestamp(),rejection_reason=$2
      WHERE id=$1 AND run_id IS NULL AND rejected_at IS NULL`,
    [eventId, reason],
  );
}

/** All admissions hold the conversation row before consulting this gate. */
export async function findBlockingRun(
  client: PoolClient,
  ownerId: string,
  conversationId: string,
  incoming: 'legacy-chat' | 'delegated',
) {
  const { rows } = await client.query<{ status: string }>(
    `SELECT status FROM agent_runs WHERE owner_id=$1 AND conversation_id=$2
      AND status IN ('running','suspended_approval','paused')
      AND ($3 OR status='paused' OR frozen_context->>'authorization_revision'='delegation/1')
      LIMIT 1`,
    [ownerId, conversationId, incoming === 'delegated'],
  );
  return rows[0]?.status;
}
