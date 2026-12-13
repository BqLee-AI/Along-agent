import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../../../db/transaction.js';
import { lockViewerAccess } from '../../identity/public.js';
import {
  authorizationUrl,
  digest,
  FeishuError,
  type FeishuClient,
  type FeishuConfig,
  type Purpose,
  type TokenGrant,
} from './feishu.js';
import {
  lockIdentity,
  readGrant,
  reserveAuthorization,
  saveGrant,
  type Grant,
  type Viewer,
} from './grant-store.js';
import type { Candidate } from './sources.js';

export type OAuthResult =
  | 'connected'
  | 'denied'
  | 'expired'
  | 'wrong_identity'
  | 'permission_denied'
  | 'temporary_failure';
type Admission = {
  identity: { open_id: string; name: string };
  calendar: Candidate | null;
};
export const authorizationFailure = (error: unknown): OAuthResult =>
  error instanceof FeishuError
    ? error.reason === 'permission_denied' || error.reason === 'missing_scope'
      ? 'permission_denied'
      : error.reason === 'reconnect'
        ? 'expired'
        : 'temporary_failure'
    : 'temporary_failure';

export function oauth(
  pool: Pool,
  config: FeishuConfig,
  feishu: FeishuClient,
  primary: (token: string) => Promise<Candidate>,
) {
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
    await saveGrant(client, config, owner, purpose, row, grant, identity);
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

  return {
    loadAdmission,
    admit,
    async begin(viewer: Viewer, purpose: Purpose) {
      const state = randomBytes(32).toString('base64url');
      const verifier = randomBytes(32).toString('base64url');
      await withTransaction(pool, async (client) => {
        const { revision } = await reserveAuthorization(client, viewer, purpose, randomUUID());
        await client.query(
          `DELETE FROM office_learning_device_attempts WHERE owner_id=$1 AND purpose=$2`,
          [viewer.ownerId, purpose],
        );
        await client.query(
          `INSERT INTO office_learning_oauth(owner_id,purpose,session_id,grant_revision,state_hash,verifier,expires_at)
          VALUES ($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '10 minutes')
          ON CONFLICT (owner_id,purpose) DO UPDATE SET session_id=excluded.session_id, grant_revision=excluded.grant_revision,
            state_hash=excluded.state_hash, verifier=excluded.verifier, expires_at=excluded.expires_at, consumed=false`,
          [viewer.ownerId, purpose, viewer.sessionId, revision, digest(state), verifier],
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
  };
}
