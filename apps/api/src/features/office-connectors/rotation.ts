import type { Pool } from 'pg';
import {
  rotateCredentialTable,
  sumRotationCounts,
  type RotationOptions,
} from '../../platform/crypto/rotation.js';
import {
  credentialKey,
  credentialRotationCodec,
  encryptCredential,
} from '../model-providers/public.js';
import type { OfficeWritePurpose } from '@along/contracts';
import {
  botSecretPurpose,
  deviceCredentialPurpose,
  officeGrantPurpose,
  officeRefreshLockKey,
  officeWriteDevicePurpose,
  officeWriteGrantPurpose,
  officeWriteOAuthVerifierPurpose,
  officeWriteRefreshLockKey,
  oauthVerifierPurpose,
  openOAuthVerifier,
  tencentCredentialPurpose,
} from './credential-bindings.js';
import { loadCredentialKey, type Purpose } from './learning/feishu.js';

function feishuKey(): Buffer {
  const key = loadCredentialKey();
  if (!key) throw new Error('Feishu credential key unavailable');
  return key;
}

function requireApp(appId: string | null | undefined): string {
  if (!appId) throw new Error('credential binding unavailable');
  return appId;
}

type LearningKey = { owner_id: string; purpose: Purpose };

export async function rotateOfficeCredentials(pool: Pool, options: RotationOptions) {
  const tencent = await rotateCredentialTable<{
    owner_id: string;
    revision: string;
    token_ciphertext: string;
  }>(pool, options, {
    table: 'tencent_docs_connections',
    keyColumns: ['owner_id'],
    projection: 'owner_id,revision,token_ciphertext',
    resourceType: 'tencent_docs_connection',
    resourceId: (row) => row.owner_id,
    rewrite(row, field) {
      // Disconnect keeps an empty sentinel solely to preserve the revision fence.
      if (row.token_ciphertext !== '')
        field(
          'token_ciphertext',
          credentialRotationCodec(
            credentialKey,
            row.owner_id,
            tencentCredentialPurpose(row.revision),
          ),
        );
    },
  });
  const bot = await rotateCredentialTable<{
    owner_id: string;
    app_id: string | null;
    secret_ciphertext: string | null;
  }>(pool, options, {
    table: 'feishu_bot_connections',
    keyColumns: ['owner_id'],
    projection: 'owner_id,app_id,secret_ciphertext',
    resourceType: 'feishu_bot_connection',
    resourceId: (row) => row.owner_id,
    rewrite(row, field) {
      if (row.secret_ciphertext !== null)
        field(
          'secret_ciphertext',
          credentialRotationCodec(
            feishuKey,
            row.owner_id,
            botSecretPurpose(requireApp(row.app_id)),
          ),
        );
    },
  });
  const grants = await rotateCredentialTable<
    LearningKey & {
      app_id: string | null;
      access_ciphertext: string | null;
      refresh_ciphertext: string | null;
    }
  >(pool, options, {
    table: 'office_learning_grants',
    keyColumns: ['owner_id', 'purpose'],
    projection: 'owner_id,purpose,app_id,access_ciphertext,refresh_ciphertext',
    resourceType: 'office_learning_grant',
    resourceId: (row) => row.purpose,
    // A refresh holds this session-level lock across Feishu HTTP and compares
    // access_ciphertext when committing. Don't invalidate a single-use refresh
    // that is in flight by changing its ciphertext fence.
    async beforeLock(client, row) {
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',
        officeRefreshLockKey(row.owner_id, row.purpose),
      );
    },
    rewrite(row, field) {
      if (row.access_ciphertext !== null)
        field(
          'access_ciphertext',
          credentialRotationCodec(
            feishuKey,
            row.owner_id,
            officeGrantPurpose(requireApp(row.app_id), row.purpose, 'access'),
          ),
        );
      if (row.refresh_ciphertext !== null)
        field(
          'refresh_ciphertext',
          credentialRotationCodec(
            feishuKey,
            row.owner_id,
            officeGrantPurpose(requireApp(row.app_id), row.purpose, 'refresh'),
          ),
        );
    },
  });
  const oauth = await rotateCredentialTable<
    LearningKey & {
      state_hash: string;
      verifier: string;
    }
  >(pool, options, {
    table: 'office_learning_oauth',
    keyColumns: ['owner_id', 'purpose'],
    projection: 'owner_id,purpose,state_hash,verifier',
    resourceType: 'office_learning_oauth',
    resourceId: (row) => row.purpose,
    rewrite(row, field) {
      field('verifier', {
        open: (ciphertext) =>
          openOAuthVerifier(feishuKey(), row.owner_id, row.purpose, row.state_hash, ciphertext),
        seal: (plaintext) =>
          encryptCredential(
            feishuKey(),
            row.owner_id,
            oauthVerifierPurpose(row.purpose, row.state_hash),
            plaintext,
          ),
      });
    },
  });
  const device = await rotateCredentialTable<
    LearningKey & {
      attempt_id: string;
      device_ciphertext: string;
      authorization_app_id: string | null;
    }
  >(pool, options, {
    table: 'office_learning_device_attempts',
    keyColumns: ['owner_id', 'purpose'],
    projection: `owner_id,purpose,attempt_id,device_ciphertext,
      (SELECT authorization_app_id FROM office_learning_grants g
        WHERE g.owner_id=office_learning_device_attempts.owner_id AND g.purpose=office_learning_device_attempts.purpose) AS authorization_app_id`,
    resourceType: 'office_learning_device_attempt',
    resourceId: (row) => row.attempt_id,
    // Authorization start/admission lock the grant before the device attempt.
    // Read both under that same lock order to retain the initiating app binding.
    async beforeLock(client, row) {
      const { rowCount } = await client.query(
        'SELECT 1 FROM office_learning_grants WHERE owner_id=$1 AND purpose=$2 FOR UPDATE',
        [row.owner_id, row.purpose],
      );
      return rowCount === 1;
    },
    rewrite(row, field) {
      // Before authorization_app_id was introduced, device attempts could only
      // originate from the deployment app. Authentication still verifies its AAD.
      const appId = requireApp(row.authorization_app_id ?? process.env.FEISHU_APP_ID);
      field(
        'device_ciphertext',
        credentialRotationCodec(
          feishuKey,
          row.owner_id,
          deviceCredentialPurpose(appId, row.purpose, row.attempt_id),
        ),
      );
    },
  });
  const writeGrants = await rotateCredentialTable<{
    owner_id: string;
    purpose: OfficeWritePurpose;
    connection_id: string;
    grant_revision: string;
    app_id: string | null;
    open_id: string | null;
    access_ciphertext: string | null;
    refresh_ciphertext: string | null;
  }>(pool, options, {
    table: 'office_write_grants',
    keyColumns: ['owner_id', 'purpose'],
    projection:
      'owner_id,purpose,connection_id,grant_revision,app_id,open_id,access_ciphertext,refresh_ciphertext',
    resourceType: 'office_write_grant',
    resourceId: (row) => row.purpose,
    async beforeLock(client, row) {
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',
        officeWriteRefreshLockKey(row.owner_id, row.purpose),
      );
    },
    rewrite(row, field) {
      if (row.access_ciphertext !== null)
        field(
          'access_ciphertext',
          credentialRotationCodec(
            feishuKey,
            row.owner_id,
            officeWriteGrantPurpose(
              requireApp(row.app_id),
              row.purpose,
              row.connection_id,
              row.grant_revision,
              requireApp(row.open_id),
              'access',
            ),
          ),
        );
      if (row.refresh_ciphertext !== null)
        field(
          'refresh_ciphertext',
          credentialRotationCodec(
            feishuKey,
            row.owner_id,
            officeWriteGrantPurpose(
              requireApp(row.app_id),
              row.purpose,
              row.connection_id,
              row.grant_revision,
              requireApp(row.open_id),
              'refresh',
            ),
          ),
        );
    },
  });
  const writeOauth = await rotateCredentialTable<{
    owner_id: string;
    purpose: OfficeWritePurpose;
    state_hash: string;
    verifier: string;
  }>(pool, options, {
    table: 'office_write_oauth',
    keyColumns: ['owner_id', 'purpose'],
    projection: 'owner_id,purpose,state_hash,verifier',
    resourceType: 'office_write_oauth',
    resourceId: (row) => row.purpose,
    rewrite(row, field) {
      field(
        'verifier',
        credentialRotationCodec(
          feishuKey,
          row.owner_id,
          officeWriteOAuthVerifierPurpose(row.purpose, row.state_hash),
        ),
      );
    },
  });
  const writeDevice = await rotateCredentialTable<{
    owner_id: string;
    purpose: OfficeWritePurpose;
    attempt_id: string;
    device_ciphertext: string;
    authorization_app_id: string | null;
  }>(pool, options, {
    table: 'office_write_device_attempts',
    keyColumns: ['owner_id', 'purpose'],
    projection: `owner_id,purpose,attempt_id,device_ciphertext,
      (SELECT authorization_app_id FROM office_write_grants g
        WHERE g.owner_id=office_write_device_attempts.owner_id AND g.purpose=office_write_device_attempts.purpose) AS authorization_app_id`,
    resourceType: 'office_write_device_attempt',
    resourceId: (row) => row.attempt_id,
    async beforeLock(client, row) {
      const { rowCount } = await client.query(
        'SELECT 1 FROM office_write_grants WHERE owner_id=$1 AND purpose=$2 FOR UPDATE',
        [row.owner_id, row.purpose],
      );
      return rowCount === 1;
    },
    rewrite(row, field) {
      const appId = requireApp(row.authorization_app_id ?? process.env.FEISHU_APP_ID);
      field(
        'device_ciphertext',
        credentialRotationCodec(
          feishuKey,
          row.owner_id,
          officeWriteDevicePurpose(appId, row.purpose, row.attempt_id),
        ),
      );
    },
  });
  return sumRotationCounts([
    tencent,
    bot,
    grants,
    oauth,
    device,
    writeGrants,
    writeOauth,
    writeDevice,
  ]);
}
