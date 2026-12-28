import type { Pool, PoolClient } from 'pg';
import {
  deleteExpiredIdempotencyKey,
  insertIdempotencyKey,
  readIdempotencyKey,
} from '../../../db/idempotency.js';

export interface IdempotencyRow {
  request_hash: string;
  conversation_id: string;
  run_id: string;
}

export async function findIdempotency(
  client: Pick<Pool | PoolClient, 'query'>,
  ownerId: string,
  idempotencyKey: string,
): Promise<IdempotencyRow | null> {
  const row = await readIdempotencyKey<{ conversation_id: string; run_id: string }>(
    client,
    ownerId,
    'conversation_run',
    idempotencyKey,
    { activeOnly: true },
  );
  if (!row || !row.request_hash) return null;
  return {
    request_hash: row.request_hash,
    conversation_id: row.payload.conversation_id,
    run_id: row.payload.run_id,
  };
}

export async function deleteExpiredIdempotency(
  client: Pick<Pool | PoolClient, 'query'>,
  ownerId: string,
  idempotencyKey: string,
): Promise<void> {
  await deleteExpiredIdempotencyKey(client, ownerId, 'conversation_run', idempotencyKey);
}

export async function insertIdempotency(
  client: Pick<Pool | PoolClient, 'query'>,
  args: {
    ownerId: string;
    idempotencyKey: string;
    requestHash: string;
    conversationId: string;
    runId: string;
    userMessageId: string;
  },
): Promise<void> {
  await insertIdempotencyKey(client, {
    ownerId: args.ownerId,
    scope: 'conversation_run',
    key: args.idempotencyKey,
    requestHash: args.requestHash,
    payload: {
      conversation_id: args.conversationId,
      run_id: args.runId,
      user_message_id: args.userMessageId,
    },
    ttl: '24h',
  });
}
