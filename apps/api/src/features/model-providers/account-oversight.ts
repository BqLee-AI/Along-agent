import type { Pool } from 'pg';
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
