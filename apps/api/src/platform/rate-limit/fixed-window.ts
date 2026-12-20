import type { PoolClient } from 'pg';

export interface FixedWindow {
  action: string;
  dimension: 'ip' | 'actor' | 'identifier' | 'address' | 'token';
  digest: Buffer;
  seconds: number;
  limit: number;
}

/** Return zero on admission, otherwise seconds until reset. The caller must commit rejected charges. */
export async function chargeFixedWindow(
  client: PoolClient,
  { action, dimension, digest, seconds, limit }: FixedWindow,
  keyId: string,
  retentionSeconds = 0,
): Promise<number> {
  // now() anchors every dimension in the transaction to the same database time.
  // Retention affects cleanup only, never the retry deadline.
  const { rows } = await client.query<{ count: number; retry_after_seconds: number }>(
    `WITH quota AS (SELECT date_bin($3::int * interval '1 second', now(), timestamptz 'epoch') AS start_at)
     INSERT INTO identity_rate_limits
       (action, subject_digest, window_seconds, dimension, subject_key_id, window_started_at, count, expires_at)
     SELECT $1, $2, $3, $4, $5, start_at, 1, start_at + ($3 + $6::int) * interval '1 second' FROM quota
     ON CONFLICT (action, dimension, subject_digest, window_started_at, window_seconds)
     DO UPDATE SET count = CASE WHEN identity_rate_limits.count <= $7::int
       THEN identity_rate_limits.count + 1 ELSE identity_rate_limits.count END
     RETURNING count, ceil(extract(epoch FROM window_started_at + window_seconds * interval '1 second' - now()))::int AS retry_after_seconds`,
    [action, digest, seconds, dimension, keyId, retentionSeconds, limit],
  );
  const row = rows[0]!;
  return row.count > limit ? row.retry_after_seconds : 0;
}
