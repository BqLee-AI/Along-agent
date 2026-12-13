import type { PoolClient } from 'pg';
import type { AccountInferenceBinding } from './account-inference.js';
import { lockOwner } from './run-binding.js';

/** A re-added model has a new grant even if its name and provider version did not change. */
export async function readModelGrantRevision(
  client: PoolClient,
  ownerId: string,
  binding: AccountInferenceBinding,
) {
  await lockOwner(client, ownerId);
  const { rows } = await client.query<{ grant_revision: string }>(
    `SELECT m.grant_revision FROM model_providers p
     JOIN model_provider_versions v ON (v.provider_id,v.owner_id,v.id)=(p.id,p.owner_id,p.current_version_id)
     JOIN model_provider_models m ON m.provider_id=p.id
     WHERE p.owner_id=$1 AND p.id=$2 AND p.enabled AND p.deleted_at IS NULL
       AND v.id=$3 AND v.revoked_at IS NULL AND m.model_id=$4 AND v.base_url<>''`,
    [ownerId, binding.provider_id, binding.version_id, binding.model_id],
  );
  return rows[0]?.grant_revision ?? null;
}
