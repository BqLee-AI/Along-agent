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
export type DeviceStart = {
  attemptId: string;
  verificationUrl: string;
  userCode: string;
  expiresAt: string;
  remainingMs: number;
  intervalSeconds: number;
};
export type DeviceCheck = { status: OAuthResult | 'pending'; retryAfterSeconds?: number };
type DeviceAttempt = {
  purpose: Purpose;
  grant_revision: string;
  device_ciphertext: string;
  interval_seconds: number;
  ttl: number;
  wait: number;
};
type Admission = {
  identity: { open_id: string; name: string };
  calendar: Candidate | null;
};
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
  startDevice(viewer: Viewer, purpose: Purpose): Promise<DeviceStart>;
  checkDevice(viewer: Viewer, attemptId: string): Promise<DeviceCheck>;
  disconnect(viewer: Viewer, purpose: Purpose): Promise<{ upstreamRevoked: boolean | null }>;
}
const grantKey = (app: FeishuConfig, purpose: Purpose, name: string) =>
  `office-learning/${app.appId}/${purpose}/${name}/1`;
const disconnected = () => new FeishuError('reconnect');
const deviceKey = (app: FeishuConfig, purpose: Purpose, attemptId: string) =>
  grantKey(app, purpose, `device/${attemptId}`);
// An exchange, identity lookup and optional calendar lookup each time out after
// 10s. Reserve the attempt before releasing its lock and doing network I/O.
const pollLeaseSeconds = 35;
const maxBackoffSeconds = 60;
const authorizationFailure = (error: unknown): OAuthResult =>
  error instanceof FeishuError
    ? error.reason === 'permission_denied' || error.reason === 'missing_scope'
      ? 'permission_denied'
      : error.reason === 'reconnect'
        ? 'expired'
        : 'temporary_failure'
    : 'temporary_failure';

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

  async function lockOrCreateGrant(client: PoolClient, viewer: Viewer, purpose: Purpose) {
    if (!(await lockViewerAccess(client, viewer.ownerId, viewer.sessionId))) throw forbidden();
    await client.query(
      `INSERT INTO office_learning_grants(owner_id,purpose) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
      [viewer.ownerId, purpose],
    );
    return (await readGrant(client, viewer.ownerId, purpose))!;
  }

  async function lockIdentity(client: PoolClient, owner: string) {
    // Serialize cross-purpose admission so concurrent connections cannot attach
    // different Feishu users to the same Along account.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [
      'office-learning/identity',
      owner,
    ]);
  }

  async function loadAdmission(purpose: Purpose, grant: TokenGrant): Promise<Admission> {
    const identity = await feishu.identity(grant.access_token);
    const calendar = purpose === 'calendar' ? await primary(grant.access_token) : null;
    return { identity, calendar };
  }

  async function admit(
    client: PoolClient,
    owner: string,
    purpose: Purpose,
    row: Grant,
    grant: TokenGrant,
    { identity, calendar }: Admission,
  ): Promise<OAuthResult> {
    const mismatch = await client.query(
      `SELECT 1 FROM office_learning_grants WHERE owner_id=$1
       AND app_id=$2 AND open_id IS NOT NULL AND open_id<>$3 LIMIT 1`,
      [owner, config.appId, identity.open_id],
    );
    if (mismatch.rowCount) return 'wrong_identity';
    if (row.app_id !== null && row.app_id !== config.appId)
      await client.query('DELETE FROM office_learning_roots WHERE owner_id=$1 AND purpose=$2', [
        owner,
        purpose,
      ]);
    if (calendar) {
      await client.query(
        `DELETE FROM office_learning_roots WHERE owner_id=$1 AND kind='calendar' AND remote_id<>$2`,
        [owner, calendar.id],
      );
      await client.query(
        `INSERT INTO office_learning_roots(owner_id,purpose,kind,remote_id,title) VALUES ($1,'calendar','calendar',$2,$3)
        ON CONFLICT (owner_id,kind,remote_id) DO UPDATE SET title=excluded.title`,
        [owner, calendar.id, calendar.title],
      );
    }
    await saveGrant(client, config, owner, purpose, grant, identity);
    await client.query(
      `UPDATE office_learning_roots SET status='pending', due_at=clock_timestamp(),
      lease_id=NULL, lease_until=NULL, scan_id=NULL, scan_cursor=NULL WHERE owner_id=$1 AND purpose=$2`,
      [owner, purpose],
    );
    await client.query(
      `DELETE FROM office_learning_evidence USING office_learning_roots r
      WHERE root_id=r.id AND r.owner_id=$1 AND r.purpose=$2`,
      [owner, purpose],
    );
    return 'connected';
  }

  async function claimDevice(viewer: Viewer, attemptId: string) {
    const key = [viewer.ownerId, viewer.sessionId, attemptId];
    return withTransaction(pool, async (client) => {
      if (!(await lockViewerAccess(client, viewer.ownerId, viewer.sessionId))) return null;
      const current = await client.query<{ purpose: Purpose }>(
        `SELECT purpose FROM office_learning_device_attempts
         WHERE owner_id=$1 AND session_id=$2 AND attempt_id=$3`,
        key,
      );
      const purpose = current.rows[0]?.purpose;
      if (!purpose) return null;
      const grant = await readGrant(client, viewer.ownerId, purpose);
      const {
        rows: [attempt],
      } = await client.query<DeviceAttempt>(
        `SELECT purpose, grant_revision, device_ciphertext, interval_seconds,
         ceil(extract(epoch FROM expires_at-clock_timestamp()))::int AS ttl,
         ceil(extract(epoch FROM next_poll_at-clock_timestamp()))::int AS wait
         FROM office_learning_device_attempts WHERE owner_id=$1 AND session_id=$2 AND attempt_id=$3`,
        key,
      );
      if (!attempt) return null;
      if (attempt.ttl <= 0 || attempt.grant_revision !== grant?.revision) {
        await client.query(
          `DELETE FROM office_learning_device_attempts WHERE owner_id=$1 AND session_id=$2 AND attempt_id=$3`,
          key,
        );
        return null;
      }
      if (attempt.wait > 0) return { wait: Math.min(attempt.wait, attempt.ttl) };
      const {
        rows: [lease],
      } = await client.query<{ until: string }>(
        `UPDATE office_learning_device_attempts
         SET next_poll_at=clock_timestamp()+greatest(interval_seconds,$4::int)*interval '1 second'
         WHERE owner_id=$1 AND session_id=$2 AND attempt_id=$3 AND expires_at>clock_timestamp()
         RETURNING next_poll_at::text AS until`,
        [...key, pollLeaseSeconds],
      );
      return lease ? { attempt, lease: lease.until } : null;
    });
  }

  return {
    use,
    async begin(viewer: Viewer, purpose: Purpose) {
      const state = randomBytes(32).toString('base64url');
      const verifier = randomBytes(32).toString('base64url');
      await withTransaction(pool, async (client) => {
        const row = await lockOrCreateGrant(client, viewer, purpose);
        await client.query(
          `DELETE FROM office_learning_device_attempts WHERE owner_id=$1 AND purpose=$2`,
          [viewer.ownerId, purpose],
        );
        await client.query(
          `INSERT INTO office_learning_oauth(owner_id,purpose,session_id,grant_revision,state_hash,verifier,expires_at)
          VALUES ($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '10 minutes')
          ON CONFLICT (owner_id,purpose) DO UPDATE SET session_id=excluded.session_id, grant_revision=excluded.grant_revision,
            state_hash=excluded.state_hash, verifier=excluded.verifier, expires_at=excluded.expires_at, consumed=false`,
          [viewer.ownerId, purpose, viewer.sessionId, row.revision, digest(state), verifier],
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
        const admission = await loadAdmission(purpose, grant);
        return await withTransaction(pool, async (client) => {
          if (!(await lockViewerAccess(client, viewer.ownerId, viewer.sessionId))) return 'expired';
          await lockIdentity(client, viewer.ownerId);
          const row = await readGrant(client, viewer.ownerId, purpose);
          const current = await client.query(
            `DELETE FROM office_learning_oauth WHERE owner_id=$1 AND purpose=$2
             AND session_id=$3 AND state_hash=$4 AND consumed AND expires_at>clock_timestamp()`,
            [viewer.ownerId, purpose, viewer.sessionId, hash],
          );
          if (current.rowCount !== 1 || row?.revision !== attempt.grant_revision) return 'expired';
          return admit(client, viewer.ownerId, purpose, row, grant, admission);
        });
      } catch (error) {
        return authorizationFailure(error);
      }
    },

    async startDevice(viewer, purpose) {
      const attemptId = randomUUID();
      return withTransaction(pool, async (client) => {
        const grant = await lockOrCreateGrant(client, viewer, purpose);
        const { deviceCode, userCode, verificationUrl, expiresIn, intervalSeconds } =
          await feishu.startDevice(purpose);
        const ciphertext = encryptCredential(
          config.key,
          viewer.ownerId,
          deviceKey(config, purpose, attemptId),
          deviceCode,
        );
        await client.query('DELETE FROM office_learning_oauth WHERE owner_id=$1 AND purpose=$2', [
          viewer.ownerId,
          purpose,
        ]);
        const {
          rows: [attempt],
        } = await client.query<{ expires_at: Date; remaining_ms: number }>(
          `INSERT INTO office_learning_device_attempts(
             owner_id,purpose,attempt_id,session_id,grant_revision,device_ciphertext,
             expires_at,next_poll_at,interval_seconds)
           VALUES ($1,$2,$3,$4,$5,$6,transaction_timestamp()+$7::int*interval '1 second',
             clock_timestamp()+$8::int*interval '1 second',$8)
           ON CONFLICT (owner_id,purpose) DO UPDATE SET attempt_id=excluded.attempt_id,
             session_id=excluded.session_id,grant_revision=excluded.grant_revision,
             device_ciphertext=excluded.device_ciphertext,expires_at=excluded.expires_at,
             next_poll_at=excluded.next_poll_at,interval_seconds=excluded.interval_seconds
           RETURNING expires_at,GREATEST(0,floor(extract(epoch FROM expires_at-clock_timestamp())*1000))::int AS remaining_ms`,
          [
            viewer.ownerId,
            purpose,
            attemptId,
            viewer.sessionId,
            grant.revision,
            ciphertext,
            expiresIn,
            intervalSeconds,
          ],
        );
        return {
          attemptId,
          verificationUrl,
          userCode,
          expiresAt: attempt!.expires_at.toISOString(),
          remainingMs: attempt!.remaining_ms,
          intervalSeconds,
        };
      });
    },

    async checkDevice(viewer, attemptId): Promise<DeviceCheck> {
      const claim = await claimDevice(viewer, attemptId);
      if (!claim) return { status: 'expired' };
      if ('wait' in claim) return { status: 'pending', retryAfterSeconds: claim.wait };
      const { attempt, lease } = claim;
      const { purpose } = attempt;
      let status: DeviceCheck['status'];
      let retry: number | undefined;
      let admission: { grant: TokenGrant; verified: Admission } | undefined;
      try {
        const code = decryptCredential(
          config.key,
          viewer.ownerId,
          deviceKey(config, purpose, attemptId),
          attempt.device_ciphertext,
        );
        const result = await feishu.pollDevice(purpose, code);
        if (result.status === 'granted') {
          admission = { grant: result.grant, verified: await loadAdmission(purpose, result.grant) };
          status = 'connected';
        } else {
          status = result.status === 'slow_down' ? 'pending' : result.status;
          const interval = attempt.interval_seconds;
          if (result.status === 'pending') retry = interval;
          if (result.status === 'slow_down') retry = interval + 5;
          if (result.status === 'temporary_failure')
            retry = Math.max(interval, Math.min(maxBackoffSeconds, interval * 2));
        }
      } catch (error) {
        // If Feishu already issued a token, the device code cannot be reused,
        // including when live identity or calendar lookup failed.
        status = authorizationFailure(error);
      }
      return withTransaction(pool, async (client) => {
        if (!(await lockViewerAccess(client, viewer.ownerId, viewer.sessionId)))
          return { status: 'expired' };
        if (admission) await lockIdentity(client, viewer.ownerId);
        const grant = await readGrant(client, viewer.ownerId, purpose);
        if (grant?.revision !== attempt.grant_revision) return { status: 'expired' };
        const key = [viewer.ownerId, viewer.sessionId, attemptId, lease];
        if (retry !== undefined) {
          const { rowCount } = await client.query(
            `UPDATE office_learning_device_attempts SET interval_seconds=$5,
             next_poll_at=clock_timestamp()+$5::int*interval '1 second'
             WHERE owner_id=$1 AND session_id=$2 AND attempt_id=$3
               AND next_poll_at=$4::timestamptz AND expires_at>clock_timestamp()`,
            [...key, retry],
          );
          return rowCount === 1 ? { status, retryAfterSeconds: retry } : { status: 'expired' };
        }
        const {
          rows: [removed],
        } = await client.query<{ live: boolean }>(
          `DELETE FROM office_learning_device_attempts
           WHERE owner_id=$1 AND session_id=$2 AND attempt_id=$3 AND next_poll_at=$4::timestamptz
           RETURNING expires_at>clock_timestamp() AS live`,
          key,
        );
        if (!removed?.live) return { status: 'expired' };
        return {
          status: admission
            ? await admit(
                client,
                viewer.ownerId,
                purpose,
                grant,
                admission.grant,
                admission.verified,
              )
            : status,
        };
      });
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
