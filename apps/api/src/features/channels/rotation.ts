import type { Pool } from 'pg';
import { credentialKey } from '../../platform/crypto/index.js';
import {
  credentialRotationCodec,
  rotateCredentialTable,
  sumRotationCounts,
  type RotationOptions,
} from '../../platform/crypto/rotation.js';
import { wechatIlinkCredentialPurpose } from './providers/wechat-ilink.js';

export const channelInboundCredentialPurpose = (inboundMessageId: string) =>
  `channel:inbound:${inboundMessageId}`;

export async function rotateChannelCredentials(pool: Pool, options: RotationOptions) {
  const bindings = await rotateCredentialTable<{
    id: string;
    owner_id: string;
    credential_ciphertext: string;
  }>(pool, options, {
    table: 'channel_bindings',
    keyColumns: ['id'],
    projection: 'id,owner_id,credential_ciphertext',
    resourceType: 'channel_binding',
    resourceId: (row) => row.id,
    rewrite: (row, field) =>
      field(
        'credential_ciphertext',
        credentialRotationCodec(
          credentialKey,
          row.owner_id,
          wechatIlinkCredentialPurpose('binding', row.id),
        ),
      ),
  });
  const pairings = await rotateCredentialTable<{
    owner_id: string;
    channel_kind: string;
    id: string;
    secret_ciphertext: string;
  }>(pool, options, {
    table: 'channel_pairings',
    keyColumns: ['owner_id', 'channel_kind'],
    projection: 'owner_id,channel_kind,id,secret_ciphertext',
    resourceType: 'channel_pairing',
    resourceId: (row) => row.id,
    rewrite: (row, field) =>
      field(
        'secret_ciphertext',
        credentialRotationCodec(
          credentialKey,
          row.owner_id,
          wechatIlinkCredentialPurpose('pairing', row.id),
        ),
      ),
  });
  const inboundMessages = await rotateCredentialTable<{
    id: string;
    owner_id: string;
    payload_ciphertext: string | null;
  }>(pool, options, {
    table: 'channel_inbound_messages',
    keyColumns: ['id'],
    projection: 'id,owner_id,payload_ciphertext',
    resourceType: 'channel_inbound_message',
    resourceId: (row) => row.id,
    rewrite: (row, field) =>
      field(
        'payload_ciphertext',
        credentialRotationCodec(
          credentialKey,
          row.owner_id,
          channelInboundCredentialPurpose(row.id),
        ),
      ),
  });
  return sumRotationCounts([bindings, pairings, inboundMessages]);
}
