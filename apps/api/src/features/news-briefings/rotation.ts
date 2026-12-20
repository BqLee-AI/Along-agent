import type { Pool } from 'pg';
import {
  rotateCredentialTable,
  sumRotationCounts,
  type RotationOptions,
} from '../../platform/crypto/rotation.js';
import { credentialKey, credentialRotationCodec } from '../model-providers/public.js';
import { wechatCredentialPurpose } from './wechat-provider.js';

export async function rotateWechatCredentials(pool: Pool, options: RotationOptions) {
  const bindings = await rotateCredentialTable<{
    id: string;
    owner_id: string;
    credential_ciphertext: string;
  }>(pool, options, {
    table: 'news_wechat_bindings',
    keyColumns: ['id'],
    projection: 'id,owner_id,credential_ciphertext',
    resourceType: 'wechat_binding',
    resourceId: (row) => row.id,
    rewrite: (row, field) =>
      field(
        'credential_ciphertext',
        credentialRotationCodec(
          credentialKey,
          row.owner_id,
          wechatCredentialPurpose('binding', row.id),
        ),
      ),
  });
  const pairings = await rotateCredentialTable<{
    id: string;
    owner_id: string;
    secret_ciphertext: string;
  }>(pool, options, {
    table: 'news_wechat_pairings',
    keyColumns: ['owner_id'],
    projection: 'owner_id,id,secret_ciphertext',
    resourceType: 'wechat_pairing',
    resourceId: (row) => row.id,
    rewrite: (row, field) =>
      field(
        'secret_ciphertext',
        credentialRotationCodec(
          credentialKey,
          row.owner_id,
          wechatCredentialPurpose('pairing', row.id),
        ),
      ),
  });
  return sumRotationCounts([bindings, pairings]);
}
