import type { Pool } from 'pg';
import type { BackgroundUsage } from '@along/contracts';
import { DAILY_CALLS, DAILY_TOKENS, type AccountInferenceBinding } from './account-inference.js';

/** An authorized destination, not the account default and not a health probe. */
export async function readBackgroundModelDestination(
  pool: Pool,
  ownerId: string,
  binding: AccountInferenceBinding,
): Promise<{ provider: string; model: string; origin: string } | null> {
  const {
    rows: [row],
  } = await pool.query<{ name: string; base_url: string }>(
    `SELECT p.name, v.base_url FROM model_providers p
     JOIN model_provider_versions v ON v.id=p.current_version_id AND v.owner_id=p.owner_id
     JOIN model_provider_models m ON m.provider_id=p.id AND m.model_id=$4
     WHERE p.owner_id=$1 AND p.id=$2 AND v.id=$3 AND v.revoked_at IS NULL
       AND p.enabled AND p.deleted_at IS NULL`,
    [ownerId, binding.provider_id, binding.version_id, binding.model_id],
  );
  if (!row?.base_url) return null;
  // Never return the path, query parameters or any auth from provider configuration.
  const url = URL.parse(row.base_url);
  if (url?.protocol !== 'https:' && url?.protocol !== 'http:') return null;
  return { provider: row.name, model: binding.model_id, origin: url.origin };
}

export async function readBackgroundUsage(pool: Pool, ownerId: string): Promise<BackgroundUsage> {
  const {
    rows: [usage],
  } = await pool.query<{
    calls: number;
    missing: number;
    ambiguous: number;
    measured: number;
    tokens: number | null;
  }>(
    `WITH day AS (SELECT date_trunc('day', clock_timestamp(), 'UTC') AS start),
          facts AS (
      SELECT actual_tokens, dispatched=true OR actual_tokens IS NOT NULL AS known
      FROM account_inference_calls, day
      WHERE owner_id=$1 AND purpose IN ('memory','service')
        AND (dispatched=true OR actual_tokens IS NOT NULL
                             OR (dispatched IS NULL AND charged_tokens>0))
        AND coalesce(dispatched_at, started_at) >= day.start
        AND coalesce(dispatched_at, started_at) < day.start + interval '24 hours'
    )
    SELECT count(*) FILTER (WHERE known)::int AS calls,
           count(*) FILTER (WHERE known AND actual_tokens IS NULL)::int AS missing,
           count(*) FILTER (WHERE known IS NULL)::int AS ambiguous,
           count(actual_tokens)::int AS measured,
           sum(actual_tokens)::float8 AS tokens
    FROM facts`,
    [ownerId],
  );
  const { calls, missing, ambiguous, measured, tokens } = usage!;
  // Reservations still count toward admission limits as before; neither an
  // unconfirmed dispatch nor a reserve is evidence of actual model consumption.
  const complete = missing + ambiguous === 0;
  return {
    timezone: 'UTC',
    calls,
    callsComplete: ambiguous === 0,
    callLimit: DAILY_CALLS,
    tokenLimit: DAILY_TOKENS,
    estimatedTokens: complete ? (tokens ?? 0) : tokens,
    measurement: complete ? 'complete' : measured ? 'partial' : 'unknown',
  };
}
