import type { Pool } from 'pg';
import type { UsageSummary } from '@along/contracts';
import { withOwnerRead } from '../../db/transaction.js';
import type { AccountInferenceBinding } from './account-inference.js';

/** An authorized destination, not the account default and not a health probe. */
export async function readBackgroundModelDestination(
  pool: Pool,
  ownerId: string,
  binding: AccountInferenceBinding,
): Promise<{ provider: string; model: string; origin: string } | null> {
  const {
    rows: [row],
  } = await withOwnerRead(pool, ownerId, (client) =>
    client.query<{ name: string; base_url: string }>(
      `SELECT p.name, v.base_url FROM model_providers p
       JOIN model_provider_versions v ON v.id=p.current_version_id AND v.owner_id=p.owner_id
       JOIN model_provider_models m ON m.provider_id=p.id AND m.model_id=$4
       WHERE p.owner_id=$1 AND p.id=$2 AND v.id=$3 AND v.revoked_at IS NULL
         AND p.enabled AND p.deleted_at IS NULL`,
      [ownerId, binding.provider_id, binding.version_id, binding.model_id],
    ),
  );
  if (!row?.base_url) return null;
  // Never return the path, query parameters or any auth from provider configuration.
  const url = URL.parse(row.base_url);
  if (url?.protocol !== 'https:' && url?.protocol !== 'http:') return null;
  return { provider: row.name, model: binding.model_id, origin: url.origin };
}

/** Account inference only; never a billing ledger or a provider invoice. */
export async function readUsageSummary(pool: Pool, ownerId: string): Promise<UsageSummary> {
  const { rows } = await withOwnerRead(pool, ownerId, (client) =>
    client.query<UsageSummary['groups'][number]>(
      `SELECT model_id AS "modelId",feature_source AS "featureSource",purpose,
              count(*) FILTER (WHERE dispatched IS TRUE)::float8 AS "dispatchedCalls",
              count(*) FILTER (WHERE dispatched IS NULL)::float8 AS "unknownDispatchCalls",
              json_build_object(
                'promptTokens',sum(prompt_tokens),
                'completionTokens',sum(completion_tokens),
                'totalTokens',sum(actual_tokens),
                'promptReportedCalls',count(prompt_tokens),
                'completionReportedCalls',count(completion_tokens),
                'totalReportedCalls',count(actual_tokens)
              ) AS reported,
              sum(charged_tokens) FILTER (WHERE dispatched IS TRUE AND actual_tokens IS NULL)::float8
                AS "estimatedReserveTokens",
              count(*) FILTER (WHERE dispatched IS TRUE AND actual_tokens IS NULL)::float8
                AS "estimatedCalls"
       FROM account_inference_calls
       WHERE owner_id=$1 AND dispatched IS DISTINCT FROM false
       GROUP BY model_id,feature_source,purpose
       ORDER BY feature_source,model_id,purpose`,
      [ownerId],
    ),
  );
  return { scope: 'account_inference', period: 'all_time', isBillingLedger: false, groups: rows };
}
