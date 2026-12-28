import type { Pool, PoolClient } from 'pg';

export type IdempotencyScope =
  | 'conversation_run'
  | 'bot_conversation'
  | 'memory_manual'
  | 'personal_skill'
  | 'recurring_reminder'
  | 'standing_task'
  | 'identity_invite_create'
  | 'identity_invite_resend'
  | 'approval_revision'
  | 'harness_cancel'
  | 'harness_resume'
  | 'harness_pause_resume';

export type Queryable = Pick<Pool | PoolClient, 'query'>;

export interface StoredIdempotencyRow<TPayload = Record<string, unknown>> {
  request_hash: string | null;
  payload: TPayload;
  created_at: Date;
  expires_at: Date | null;
}

export async function readIdempotencyKey<TPayload = Record<string, unknown>>(
  client: Queryable,
  ownerId: string,
  scope: IdempotencyScope,
  key: string,
  options?: { activeOnly?: boolean; forUpdate?: boolean },
): Promise<StoredIdempotencyRow<TPayload> | null> {
  const activeFilter = options?.activeOnly ? ' AND (expires_at IS NULL OR expires_at > now())' : '';
  const lockClause = options?.forUpdate ? ' FOR UPDATE' : '';
  const { rows } = await client.query<StoredIdempotencyRow<TPayload>>(
    `SELECT request_hash, payload, created_at, expires_at
       FROM idempotency_keys
      WHERE owner_id = $1 AND scope = $2 AND idempotency_key = $3${activeFilter}${lockClause}`,
    [ownerId, scope, key],
  );
  return rows[0] ?? null;
}

export async function deleteExpiredIdempotencyKey(
  client: Queryable,
  ownerId: string,
  scope: 'conversation_run' | 'bot_conversation',
  key: string,
): Promise<void> {
  await client.query(
    `DELETE FROM idempotency_keys
      WHERE owner_id = $1 AND scope = $2 AND idempotency_key = $3
        AND expires_at IS NOT NULL AND expires_at <= clock_timestamp()`,
    [ownerId, scope, key],
  );
}

export async function insertIdempotencyKey(
  client: Queryable,
  args: {
    ownerId: string;
    scope: IdempotencyScope;
    key: string;
    requestHash?: string | null;
    payload: Record<string, unknown>;
    ttl?: '24h' | '7d';
    onConflictDoNothing?: boolean;
  },
): Promise<boolean> {
  const expiresExpr =
    args.ttl === '24h'
      ? "clock_timestamp() + interval '24 hours'"
      : args.ttl === '7d'
        ? "clock_timestamp() + interval '7 days'"
        : 'NULL';
  const conflictClause = args.onConflictDoNothing ? ' ON CONFLICT DO NOTHING' : '';
  const result = await client.query(
    `INSERT INTO idempotency_keys (owner_id, scope, idempotency_key, request_hash, payload, created_at, expires_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, clock_timestamp(), ${expiresExpr})${conflictClause}`,
    [args.ownerId, args.scope, args.key, args.requestHash ?? null, JSON.stringify(args.payload)],
  );
  return (result.rowCount ?? 0) > 0;
}

export async function patchIdempotencyPayload(
  client: Queryable,
  ownerId: string,
  scope: IdempotencyScope,
  key: string,
  patch: Record<string, unknown>,
): Promise<void> {
  await client.query(
    `UPDATE idempotency_keys
        SET payload = payload || $4::jsonb
      WHERE owner_id = $1 AND scope = $2 AND idempotency_key = $3`,
    [ownerId, scope, key, JSON.stringify(patch)],
  );
}
