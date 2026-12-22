import type { Pool } from 'pg';
import {
  credentialRotationCodec,
  rotateCredentialTable,
  type RotationOptions,
} from '../../../platform/crypto/rotation.js';
import { credentialKey } from './crypto.js';

export { credentialRotationCodec };

export function rotateModelProviderCredentials(pool: Pool, options: RotationOptions) {
  return rotateCredentialTable<{
    id: string;
    owner_id: string;
    provider_id: string;
    credential_ciphertext: string | null;
  }>(pool, options, {
    // Run bindings refer to immutable historical versions, not merely the current one.
    table: 'model_provider_versions',
    keyColumns: ['id'],
    projection: 'id,owner_id,provider_id,credential_ciphertext',
    resourceType: 'model_provider_version',
    resourceId: (row) => row.id,
    rewrite: (row, field) =>
      field(
        'credential_ciphertext',
        credentialRotationCodec(credentialKey, row.owner_id, row.provider_id),
      ),
  });
}
