import type { Pool, PoolClient } from 'pg';
import { withOwnerRead, withOwnerTransaction, withSessionClient } from '../../../db/transaction.js';
import { recordSecurityAuditEvent } from '../../../platform/audit/security-audit.js';
import { activeOwnerIds, lockViewerAccess } from '../../identity/public.js';
import { decryptCredential, encryptCredential } from '../../model-providers/public.js';
import { forbidden } from '../../../platform/errors.js';
import { officeGrantPurpose, officeRefreshLockKey } from '../credential-bindings.js';
import { parseScopes, type TokenGrant } from '../feishu/user-oauth.js';
import {
  FeishuError,
  loadConfig,
  type FeishuClient,
  type FeishuConfig,
  type Purpose,
} from './feishu.js';

export type Viewer = { ownerId: string; sessionId: string };
export type GrantState = 'disconnected' | 'connected' | 'reconnect' | 'permission_denied';
export type Grant = {
  revision: string;
  source_stamp: string;
  authorization_revision: string | null;
  authorization_app_id: string | null;
  app_id: string | null;
  status: GrantState;
  access_ciphertext: string | null;
  refresh_ciphertext: string | null;
  refresh_valid: boolean;
  access_valid: boolean;
};
type AccessToken = { token: string; revision: string; sourceStamp?: string; ciphertext: string };
export interface LearningGrants {
  use<T>(
    owner: string,
    purpose: Purpose,
    revision: string | undefined,
    operation: (binding: AccessToken) => Promise<T>,
    beforeRequest?: () => Promise<void>,
    readOnly?: boolean,
  ): Promise<T>;
  disconnect(viewer: Viewer, purpose: Purpose): Promise<{ upstreamRevoked: boolean | null }>;
}

/** A local authorization fence failed; says nothing about access at Feishu. */
export class LocalAccessChanged extends Error {
  constructor() {
    super('Office learning access changed');
  }
}

const grantProjection = `revision,source_stamp,authorization_revision,authorization_app_id,app_id,status,access_ciphertext,refresh_ciphertext,
    access_expires_at>clock_timestamp()+interval '60 seconds' AS access_valid,
    refresh_expires_at>clock_timestamp() AS refresh_valid`;

export async function readGrant(
  client: PoolClient,
  owner: string,
  purpose: Purpose,
): Promise<Grant | undefined> {
  const { rows } = await client.query<Grant>(
    `SELECT ${grantProjection} FROM office_learning_grants WHERE owner_id=$1 AND purpose=$2 FOR UPDATE`,
    [owner, purpose],
  );
  return rows[0];
}

export async function reserveAuthorization(
  client: PoolClient,
  viewer: Viewer,
  purpose: Purpose,
  id: string,
  appId: string,
) {
  if (!(await lockViewerAccess(client, viewer.ownerId, viewer.sessionId))) throw forbidden();
  const {
    rows: [reservation],
  } = await client.query<{ revision: string; started_at: Date }>(
    `INSERT INTO office_learning_grants(owner_id,purpose,authorization_revision,authorization_app_id)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (owner_id,purpose) DO UPDATE
       SET authorization_revision=EXCLUDED.authorization_revision,
           authorization_app_id=EXCLUDED.authorization_app_id
     RETURNING revision,clock_timestamp() AS started_at`,
    [viewer.ownerId, purpose, id, appId],
  );
  return reservation!;
}

export async function lockIdentity(client: PoolClient, owner: string) {
  // Serialize cross-purpose admissions against each other and local evidence commits.
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', [
    'office-learning/identity',
    owner,
  ]);
}

export async function saveGrant(
  db: Pool | PoolClient,
  config: FeishuConfig,
  owner: string,
  purpose: Purpose,
  row: Grant,
  grant: TokenGrant,
  identity?: { open_id: string; name: string },
): Promise<AccessToken | undefined> {
  const access = encryptCredential(
    config.key,
    owner,
    officeGrantPurpose(config.appId, purpose, 'access'),
    grant.access_token,
  );
  const refresh = encryptCredential(
    config.key,
    owner,
    officeGrantPurpose(config.appId, purpose, 'refresh'),
    grant.refresh_token,
  );
  const {
    rows: [saved],
  } = await db.query<{ revision: string; source_stamp: string }>(
    `UPDATE office_learning_grants SET
     access_ciphertext=$3,refresh_ciphertext=$4,access_expires_at=clock_timestamp()+$5*interval '1 second',
     refresh_expires_at=clock_timestamp()+$6*interval '1 second',scopes=$7,status='connected',app_id=$8,
     open_id=coalesce($9,open_id),display_name=coalesce($10,display_name),
     revision=CASE WHEN $9::text IS NOT NULL THEN gen_random_uuid() ELSE revision END,
     authorization_app_id=CASE WHEN $9::text IS NOT NULL THEN NULL ELSE authorization_app_id END
     WHERE owner_id=$1 AND purpose=$2 AND revision=$11
       AND ($9::text IS NOT NULL OR (status='connected' AND app_id=$8 AND access_ciphertext=$12
         AND owner_id IN (${activeOwnerIds})))
     RETURNING revision, source_stamp`,
    [
      owner,
      purpose,
      access,
      refresh,
      grant.expires_in,
      grant.refresh_token_expires_in,
      parseScopes(grant.scope),
      config.appId,
      identity?.open_id ?? null,
      identity?.name ?? null,
      row.revision,
      row.access_ciphertext,
    ],
  );
  return (
    saved && {
      revision: saved.revision,
      sourceStamp: saved.source_stamp,
      token: grant.access_token,
      ciphertext: access,
    }
  );
}

async function invalidateCurrent(
  db: Pool | PoolClient,
  owner: string,
  purpose: Purpose,
  binding: { revision: string; ciphertext: string },
  status: 'reconnect' | 'permission_denied',
) {
  await withOwnerTransaction(db, owner, (client) =>
    client.query(
      `UPDATE office_learning_grants SET status=$5,revision=gen_random_uuid(),
       access_ciphertext=NULL,refresh_ciphertext=NULL,access_expires_at=NULL,refresh_expires_at=NULL
       WHERE owner_id=$1 AND purpose=$2 AND revision=$3 AND access_ciphertext=$4`,
      [owner, purpose, binding.revision, binding.ciphertext, status],
    ),
  );
}

export function grantStore(pool: Pool, config: FeishuConfig, feishu: FeishuClient): LearningGrants {
  async function usable(
    db: Pool | PoolClient,
    owner: string,
    purpose: Purpose,
    revision?: string,
    readOnly = false,
  ) {
    const {
      rows: [row],
    } = await withOwnerRead(db, owner, (client) =>
      client.query<Grant>(
        `SELECT ${grantProjection} FROM office_learning_grants
         WHERE owner_id=$1 AND purpose=$2 AND owner_id IN (${activeOwnerIds})`,
        [owner, purpose],
      ),
    );
    if (revision && (row?.revision !== revision || row.app_id !== config.appId))
      throw new LocalAccessChanged();
    if (!row || row.app_id !== config.appId) throw new FeishuError('reconnect');
    if (row.status === 'permission_denied') throw new FeishuError('permission_denied');
    if (row.status !== 'connected' || !row.access_ciphertext || !row.refresh_ciphertext)
      throw new FeishuError('reconnect');
    const binding = { revision: row.revision, ciphertext: row.access_ciphertext };
    if (!row.refresh_valid) {
      if (!readOnly) await invalidateCurrent(db, owner, purpose, binding, 'reconnect');
      throw new FeishuError('reconnect');
    }
    return { row, binding, refresh: row.refresh_ciphertext };
  }

  const decode = (
    owner: string,
    purpose: Purpose,
    binding: { revision: string; ciphertext: string },
  ) => ({
    ...binding,
    token: decryptCredential(
      config.key,
      owner,
      officeGrantPurpose(config.appId, purpose, 'access'),
      binding.ciphertext,
    ),
  });

  async function token(
    owner: string,
    purpose: Purpose,
    revision?: string,
    rejected?: string,
    beforeRequest?: () => Promise<void>,
  ): Promise<AccessToken> {
    const initial = await usable(pool, owner, purpose, revision);
    if (initial.row.access_valid) {
      // Re-encryption changes the envelope, not the token rejected by Feishu.
      const decoded = decode(owner, purpose, initial.binding);
      if (rejected !== decoded.token) return decoded;
    }

    // A session advisory lock serializes single-use refresh credentials. It holds
    // no row locks or open transaction across HTTP; disconnect can commit first.
    return withSessionClient(pool, async (client, markClean) => {
      const key = officeRefreshLockKey(owner, purpose);
      await client.query('SELECT pg_advisory_lock(hashtext($1),hashtext($2))', key);
      try {
        const { row, binding, refresh } = await usable(
          client,
          owner,
          purpose,
          initial.row.revision,
        );
        if (row.access_valid) {
          const decoded = decode(owner, purpose, binding);
          if (rejected !== decoded.token) return decoded;
        }
        let next: TokenGrant;
        await beforeRequest?.();
        try {
          next = await feishu.refresh(
            purpose,
            decryptCredential(
              config.key,
              owner,
              officeGrantPurpose(config.appId, purpose, 'refresh'),
              refresh,
            ),
          );
        } catch (error) {
          if (
            error instanceof FeishuError &&
            ['reconnect', 'permission_denied', 'missing_scope'].includes(error.reason)
          )
            await invalidateCurrent(
              client,
              owner,
              purpose,
              binding,
              error.reason === 'reconnect' ? 'reconnect' : 'permission_denied',
            );
          throw error;
        }
        const saved = await withOwnerTransaction(client, owner, (tx) =>
          saveGrant(tx, config, owner, purpose, row, next),
        );
        if (!saved) throw new LocalAccessChanged();
        return saved;
      } finally {
        const { rows } = await client.query<{ unlocked: boolean }>(
          'SELECT pg_advisory_unlock(hashtext($1),hashtext($2)) AS unlocked',
          key,
        );
        if (rows[0]?.unlocked === true) markClean();
      }
    });
  }

  async function use<T>(
    owner: string,
    purpose: Purpose,
    revision: string | undefined,
    operation: (binding: AccessToken) => Promise<T>,
    beforeRequest?: () => Promise<void>,
    readOnly = false,
  ) {
    if (readOnly) {
      const { row, binding } = await usable(pool, owner, purpose, revision, true);
      if (!row.access_valid) throw new FeishuError('temporary_failure');
      return operation(decode(owner, purpose, binding));
    }
    await beforeRequest?.();
    const binding = await token(owner, purpose, revision, undefined, beforeRequest);
    try {
      return await operation(binding);
    } catch (error) {
      if (!(error instanceof FeishuError)) throw error;
      if (error.reason === 'missing_scope')
        await invalidateCurrent(pool, owner, purpose, binding, 'permission_denied');
      if (error.reason !== 'reconnect') throw error;
      await beforeRequest?.();
      const rotated = await token(owner, purpose, binding.revision, binding.token, beforeRequest);
      try {
        return await operation(rotated);
      } catch (retry) {
        if (
          retry instanceof FeishuError &&
          (retry.reason === 'reconnect' || retry.reason === 'missing_scope')
        )
          await invalidateCurrent(
            pool,
            owner,
            purpose,
            rotated,
            retry.reason === 'reconnect' ? 'reconnect' : 'permission_denied',
          );
        throw retry;
      }
    }
  }

  return {
    use,
    async disconnect(viewer: Viewer, purpose: Purpose) {
      const removed = await withOwnerTransaction(pool, viewer.ownerId, async (client) => {
        if (!(await lockViewerAccess(client, viewer.ownerId, viewer.sessionId))) throw forbidden();
        const row = await readGrant(client, viewer.ownerId, purpose);
        if (!row) return null;
        await client.query('DELETE FROM office_learning_oauth WHERE owner_id=$1 AND purpose=$2', [
          viewer.ownerId,
          purpose,
        ]);
        await client.query(
          `DELETE FROM office_learning_device_attempts WHERE owner_id=$1 AND purpose=$2`,
          [viewer.ownerId, purpose],
        );
        await client.query('DELETE FROM office_learning_roots WHERE owner_id=$1 AND purpose=$2', [
          viewer.ownerId,
          purpose,
        ]);
        await client.query(
          `UPDATE office_learning_grants SET status='disconnected', revision=gen_random_uuid(),
          authorization_revision=gen_random_uuid(), authorization_app_id=NULL,
          app_id=NULL, open_id=NULL, display_name=NULL, scopes='{}', access_ciphertext=NULL, refresh_ciphertext=NULL,
          access_expires_at=NULL, refresh_expires_at=NULL WHERE owner_id=$1 AND purpose=$2`,
          [viewer.ownerId, purpose],
        );
        // Record local revocation at commit, irrespective of subsequent upstream revocation.
        // An already-disconnected grant without an active reservation is a no-op.
        if (row.status !== 'disconnected' || row.authorization_app_id !== null)
          await recordSecurityAuditEvent(client, {
            eventType: 'credential.feishu',
            outcome: 'succeeded',
            ownerId: viewer.ownerId,
            actorId: viewer.ownerId,
            resourceType: 'office_learning_grant',
            resourceId: purpose,
            metadata: { action: 'disconnect' },
          });
        return row;
      });
      if (!removed?.refresh_ciphertext && !removed?.access_ciphertext)
        return { upstreamRevoked: null };
      if (removed.app_id !== config.appId) return { upstreamRevoked: false };
      try {
        const both = await Promise.allSettled([
          removed.refresh_ciphertext
            ? feishu.revoke(
                decryptCredential(
                  config.key,
                  viewer.ownerId,
                  officeGrantPurpose(config.appId, purpose, 'refresh'),
                  removed.refresh_ciphertext,
                ),
              )
            : null,
          removed.access_ciphertext
            ? feishu.revoke(
                decryptCredential(
                  config.key,
                  viewer.ownerId,
                  officeGrantPurpose(config.appId, purpose, 'access'),
                  removed.access_ciphertext,
                ),
              )
            : null,
        ]);
        return { upstreamRevoked: both.every((result) => result.status === 'fulfilled') };
      } catch {
        return { upstreamRevoked: false };
      }
    },
  };
}

export async function deleteUnconfiguredGrant(pool: Pool, viewer: Viewer, purpose: Purpose) {
  // Local revocation must still work when the operator removes configuration.
  return withOwnerTransaction(pool, viewer.ownerId, async (client) => {
    if (!(await lockViewerAccess(client, viewer.ownerId, viewer.sessionId))) throw forbidden();
    const removed = await client.query<{ status: GrantState; authorization_app_id: string | null }>(
      'DELETE FROM office_learning_grants WHERE owner_id=$1 AND purpose=$2 RETURNING status, authorization_app_id',
      [viewer.ownerId, purpose],
    );
    const row = removed.rows[0];
    if (row && (row.status !== 'disconnected' || row.authorization_app_id !== null))
      await recordSecurityAuditEvent(client, {
        eventType: 'credential.feishu',
        outcome: 'succeeded',
        ownerId: viewer.ownerId,
        actorId: viewer.ownerId,
        resourceType: 'office_learning_grant',
        resourceId: purpose,
        metadata: { action: 'disconnect' },
      });
    return { upstreamRevoked: removed.rowCount ? false : null };
  });
}

/**
 * Read currently connected Feishu learning purposes for an owner (valid against either the
 * deployment app ID or the owner's paired bot app) so automatic proactive source enablement
 * produces identical coverage regardless of whether Feishu or the default model was set first.
 */
export async function readConnectedOfficePurposes(
  client: PoolClient,
  ownerId: string,
): Promise<ReadonlySet<Purpose>> {
  // Use the exact same effective deployment config resolution as createOfficeLearning()
  // so installations with only legacy FEISHU_APP_ID still recognize paired-bot learning.
  const deploymentAppId = loadConfig()?.appId ?? null;
  const { rows } = await client.query<{ purpose: Purpose }>(
    `SELECT g.purpose FROM office_learning_grants g
     WHERE g.owner_id=$1 AND g.status='connected' AND g.refresh_expires_at>clock_timestamp()
       AND (
         ($2::text IS NOT NULL AND g.app_id=$2)
         OR ($2::text IS NULL AND EXISTS (
           SELECT 1 FROM feishu_bot_connections c
           WHERE c.owner_id=$1 AND c.app_id=g.app_id AND c.secret_ciphertext IS NOT NULL
         ))
       )`,
    [ownerId, deploymentAppId],
  );
  return new Set(rows.map((row) => row.purpose));
}
