import type { Pool } from 'pg';
import {
  rotateCredentialTable,
  type CredentialCodec,
  type RotationOptions,
} from '../../../platform/crypto/rotation.js';
import { credentialKey, decryptCredential, encryptCredential } from './crypto.js';

export function credentialRotationCodec(
  key: () => Buffer,
  ownerId: string,
  purpose: string,
): CredentialCodec {
  return {
    open: (ciphertext) => decryptCredential(key(), ownerId, purpose, ciphertext),
    seal: (plaintext) => encryptCredential(key(), ownerId, purpose, plaintext),
  };
}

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
