import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../../../db/transaction.js';
import { lockViewerAccess, readViewerAccess } from '../../identity/public.js';
import { decryptCredential, encryptCredential } from '../../model-providers/public.js';
import { forbidden, notReady } from '../../../platform/errors.js';
import {
  authorizationUrl,
  digest,
  FeishuError,
  type FeishuClient,
  type FeishuConfig,
  type Purpose,
  type TokenGrant,
} from './feishu.js';
import type { Candidate } from './sources.js';

export type Viewer = { ownerId: string; sessionId: string };
export type GrantState = 'disconnected' | 'connected' | 'reconnect' | 'permission_denied';
export type OAuthResult =
  | 'connected'
  | 'denied'
  | 'expired'
  | 'wrong_identity'
  | 'permission_denied'
  | 'temporary_failure';
type Grant = {
  revision: string;
  app_id: string | null;
  open_id: string | null;
  status: GrantState;
  access_ciphertext: string | null;
  refresh_ciphertext: string | null;
  refresh_valid: boolean;
  access_valid: boolean;
};
type AccessToken = { token: string; revision: string; ciphertext: string };
export interface LearningGrants {
  use<T>(
    owner: string,
    purpose: Purpose,
    revision: string | undefined,
    operation: (binding: AccessToken) => Promise<T>,
  ): Promise<T>;
  begin(viewer: Viewer, purpose: Purpose): Promise<{ authorizationUrl: string }>;
  finish(
    viewer: Viewer,
    state: string,
    code: string | null,
    rejected: boolean,
  ): Promise<OAuthResult>;
  disconnect(viewer: Viewer, purpose: Purpose): Promise<{ upstreamRevoked: boolean | null }>;
}
const grantKey = (app: FeishuConfig, purpose: Purpose, name: string) =>
  `office-learning/${app.appId}/${purpose}/${name}/1`;
const disconnected = () => new FeishuError('reconnect');

async function readGrant(client: PoolClient, owner: string, purpose: Purpose) {
  const { rows } = await client.query<Grant>(
    `SELECT revision, app_id, open_id, status, access_ciphertext, refresh_ciphertext,
    access_expires_at > clock_timestamp() + interval '60 seconds' AS access_valid,
    refresh_expires_at > clock_timestamp() AS refresh_valid FROM office_learning_grants
    WHERE owner_id=$1 AND purpose=$2 FOR UPDATE`,
    [owner, purpose],
  );
  return rows[0];
}

async function saveGrant(
  client: PoolClient,
  config: FeishuConfig,
  owner: string,
  purpose: Purpose,
  grant: TokenGrant,
  identity?: { open_id: string; name: string },
) {
  const access = encryptCredential(
    config.key,
    owner,
    grantKey(config, purpose, 'access'),
    grant.access_token,
  );
  const refresh = encryptCredential(
    config.key,
    owner,
    grantKey(config, purpose, 'refresh'),
    grant.refresh_token,
  );
  const {
    rows: [saved],
  } = await client.query<{ revision: string }>(
    `UPDATE office_learning_grants SET
    access_ciphertext=$3, refresh_ciphertext=$4, access_expires_at=clock_timestamp()+$5*interval '1 second',
    refresh_expires_at=clock_timestamp()+$6*interval '1 second', scopes=$7, status='connected', app_id=$8,
    open_id=coalesce($9,open_id), display_name=coalesce($10,display_name), revision=coalesce($11::uuid,revision)
    WHERE owner_id=$1 AND purpose=$2 RETURNING revision`,
    [
      owner,
      purpose,
      access,
      refresh,
      grant.expires_in,
      grant.refresh_token_expires_in,
      grant.scope.split(/\s+/),
      config.appId,
      identity?.open_id ?? null,
      identity?.name ?? null,
      identity ? randomUUID() : null,
    ],
  );
  return { revision: saved!.revision, token: grant.access_token, ciphertext: access };
}

export function grants(
  pool: Pool,
  config: FeishuConfig,
  feishu: FeishuClient,
  primary: (token: string) => Promise<Candidate>,
): LearningGrants {
  async function invalidate(
    client: PoolClient,
    owner: string,
    purpose: Purpose,
    status: 'reconnect' | 'permission_denied',
  ) {
    await client.query(
      `UPDATE office_learning_grants SET status=$3, revision=gen_random_uuid(),
      access_ciphertext=NULL, refresh_ciphertext=NULL, access_expires_at=NULL, refresh_expires_at=NULL
      WHERE owner_id=$1 AND purpose=$2`,
      [owner, purpose, status],
    );
  }

  async function token(
    owner: string,
    purpose: Purpose,
    revision?: string,
    rejected?: string,
  ): Promise<AccessToken> {
    const result = await withTransaction(pool, async (client) => {
      if (!(await readViewerAccess(client, owner, null))) return disconnected();
      const row = await readGrant(client, owner, purpose);
      if (!row || (revision && revision !== row.revision) || row.app_id !== config.appId)
        return disconnected();
      if (row.status === 'permission_denied') return new FeishuError('permission_denied');
      if (row.status !== 'connected' || !row.access_ciphertext || !row.refresh_ciphertext)
        return disconnected();
      if (!row.refresh_valid) {
        await invalidate(client, owner, purpose, 'reconnect');
        return disconnected();
      }
      if (row.access_valid && rejected !== row.access_ciphertext) {
        return {
          revision: row.revision,
          ciphertext: row.access_ciphertext,
          token: decryptCredential(
            config.key,
            owner,
            grantKey(config, purpose, 'access'),
            row.access_ciphertext,
          ),
        };
      }
      // Feishu refresh tokens are single-use. Only the transaction holding this
      // grant row may rotate it. Disconnect and another process see its new value.
      try {
        const refresh = decryptCredential(
          config.key,
          owner,
          grantKey(config, purpose, 'refresh'),
          row.refresh_ciphertext,
        );
        const next = await feishu.refresh(purpose, refresh);
        return await saveGrant(client, config, owner, purpose, next);
      } catch (error) {
        if (
          error instanceof FeishuError &&
          (error.reason === 'reconnect' ||
            error.reason === 'permission_denied' ||
            error.reason === 'missing_scope')
        ) {
          await invalidate(
            client,
            owner,
            purpose,
            error.reason === 'reconnect' ? 'reconnect' : 'permission_denied',
          );
          return error;
        }
        throw error;
      }
    });
    if (result instanceof FeishuError) throw result;
    return result;
  }

  async function invalidateCurrent(
    owner: string,
    purpose: Purpose,
    binding: AccessToken,
    status: 'reconnect' | 'permission_denied',
  ) {
    await withTransaction(pool, async (client) => {
      const row = await readGrant(client, owner, purpose);
      if (row?.revision === binding.revision && row.access_ciphertext === binding.ciphertext)
        await invalidate(client, owner, purpose, status);
    });
  }

  async function use<T>(
    owner: string,
    purpose: Purpose,
    revision: string | undefined,
    operation: (binding: AccessToken) => Promise<T>,
  ) {
    const binding = await token(owner, purpose, revision);
    try {
      return await operation(binding);
    } catch (error) {
      if (!(error instanceof FeishuError)) throw error;
      if (error.reason === 'missing_scope')
        await invalidateCurrent(owner, purpose, binding, 'permission_denied');
      if (error.reason !== 'reconnect') throw error;
      const rotated = await token(owner, purpose, binding.revision, binding.ciphertext);
      try {
        return await operation(rotated);
      } catch (retry) {
        if (
          retry instanceof FeishuError &&
          (retry.reason === 'reconnect' || retry.reason === 'missing_scope')
        )
          await invalidateCurrent(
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
    async begin(viewer: Viewer, purpose: Purpose) {
      const state = randomBytes(32).toString('base64url');
      const verifier = randomBytes(32).toString('base64url');
      await withTransaction(pool, async (client) => {
        if (!(await lockViewerAccess(client, viewer.ownerId, viewer.sessionId))) throw forbidden();
        await client.query(
          `INSERT INTO office_learning_grants(owner_id,purpose) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
          [viewer.ownerId, purpose],
        );
        const row = await readGrant(client, viewer.ownerId, purpose);
        await client.query(
          `INSERT INTO office_learning_oauth(owner_id,purpose,session_id,grant_revision,state_hash,verifier,expires_at)
          VALUES ($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '10 minutes')
          ON CONFLICT (owner_id,purpose) DO UPDATE SET session_id=excluded.session_id, grant_revision=excluded.grant_revision,
            state_hash=excluded.state_hash, verifier=excluded.verifier, expires_at=excluded.expires_at, consumed=false`,
          [viewer.ownerId, purpose, viewer.sessionId, row!.revision, digest(state), verifier],
        );
      });
      return { authorizationUrl: authorizationUrl(config, purpose, state, verifier) };
    },

    async finish(
      viewer: Viewer,
      state: string,
      code: string | null,
      rejected: boolean,
    ): Promise<OAuthResult> {
      const hash = digest(state);
      const attempt = await withTransaction(pool, async (client) => {
        if (!(await lockViewerAccess(client, viewer.ownerId, viewer.sessionId))) return null;
        const {
          rows: [row],
        } = await client.query<{ purpose: Purpose; verifier: string; grant_revision: string }>(
          `UPDATE office_learning_oauth
          SET consumed=true WHERE owner_id=$1 AND session_id=$2 AND state_hash=$3 AND NOT consumed
          AND expires_at>clock_timestamp() RETURNING purpose, verifier, grant_revision`,
          [viewer.ownerId, viewer.sessionId, hash],
        );
        return row ?? null;
      });
      if (!attempt) return 'expired';
      if (rejected || !code) return rejected ? 'denied' : 'expired';
      try {
        const { purpose } = attempt;
        const grant = await feishu.exchange(purpose, code, attempt.verifier);
        const identity = await feishu.identity(grant.access_token);
        const calendar = purpose === 'calendar' ? await primary(grant.access_token) : null;
        return await withTransaction(pool, async (client) => {
          if (!(await lockViewerAccess(client, viewer.ownerId, viewer.sessionId))) return 'expired';
          // Serialize cross-purpose identity admission to prevent two concurrent
          // callbacks from attaching different Feishu users to one Along account.
          await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [
            'office-learning/identity',
            viewer.ownerId,
          ]);
          const row = await readGrant(client, viewer.ownerId, purpose);
          const current = await client.query(
            `DELETE FROM office_learning_oauth WHERE owner_id=$1 AND purpose=$2
             AND session_id=$3 AND state_hash=$4 AND consumed`,
            [viewer.ownerId, purpose, viewer.sessionId, hash],
          );
          if (current.rowCount !== 1 || row?.revision !== attempt.grant_revision) return 'expired';
          const mismatch = await client.query(
            `SELECT 1 FROM office_learning_grants WHERE owner_id=$1
             AND app_id=$2 AND open_id IS NOT NULL AND open_id<>$3 LIMIT 1`,
            [viewer.ownerId, config.appId, identity.open_id],
          );
          if (mismatch.rowCount) return 'wrong_identity';
          if (row.app_id !== null && row.app_id !== config.appId)
            await client.query(
              'DELETE FROM office_learning_roots WHERE owner_id=$1 AND purpose=$2',
              [viewer.ownerId, purpose],
            );
          if (calendar) {
            await client.query(
              `DELETE FROM office_learning_roots WHERE owner_id=$1 AND kind='calendar' AND remote_id<>$2`,
              [viewer.ownerId, calendar.id],
            );
            await client.query(
              `INSERT INTO office_learning_roots(owner_id,purpose,kind,remote_id,title) VALUES ($1,'calendar','calendar',$2,$3)
              ON CONFLICT (owner_id,kind,remote_id) DO UPDATE SET title=excluded.title`,
              [viewer.ownerId, calendar.id, calendar.title],
            );
          }
          await saveGrant(client, config, viewer.ownerId, purpose, grant, identity);
          await client.query(
            `UPDATE office_learning_roots SET status='pending', due_at=clock_timestamp(),
            lease_id=NULL, lease_until=NULL, scan_id=NULL, scan_cursor=NULL WHERE owner_id=$1 AND purpose=$2`,
            [viewer.ownerId, purpose],
          );
          await client.query(
            `DELETE FROM office_learning_evidence USING office_learning_roots r
            WHERE root_id=r.id AND r.owner_id=$1 AND r.purpose=$2`,
            [viewer.ownerId, purpose],
          );
          return 'connected';
        });
      } catch (error) {
        return error instanceof FeishuError
          ? error.reason === 'permission_denied' || error.reason === 'missing_scope'
            ? 'permission_denied'
            : error.reason === 'reconnect'
              ? 'expired'
              : 'temporary_failure'
          : 'temporary_failure';
      }
    },

    async disconnect(viewer: Viewer, purpose: Purpose) {
      const removed = await withTransaction(pool, async (client) => {
        if (!(await lockViewerAccess(client, viewer.ownerId, viewer.sessionId))) throw forbidden();
        const row = await readGrant(client, viewer.ownerId, purpose);
        if (!row) return null;
        await client.query('DELETE FROM office_learning_oauth WHERE owner_id=$1 AND purpose=$2', [
          viewer.ownerId,
          purpose,
        ]);
        await client.query('DELETE FROM office_learning_roots WHERE owner_id=$1 AND purpose=$2', [
          viewer.ownerId,
          purpose,
        ]);
        await client.query(
          `UPDATE office_learning_grants SET status='disconnected', revision=gen_random_uuid(),
          app_id=NULL, open_id=NULL, display_name=NULL, scopes='{}', access_ciphertext=NULL, refresh_ciphertext=NULL,
          access_expires_at=NULL, refresh_expires_at=NULL WHERE owner_id=$1 AND purpose=$2`,
          [viewer.ownerId, purpose],
        );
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
                  grantKey(config, purpose, 'refresh'),
                  removed.refresh_ciphertext,
                ),
              )
            : null,
          removed.access_ciphertext
            ? feishu.revoke(
                decryptCredential(
                  config.key,
                  viewer.ownerId,
                  grantKey(config, purpose, 'access'),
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

export function requireConfig(config: FeishuConfig | null) {
  if (!config) throw notReady('Feishu learning is not configured');
  return config;
}
