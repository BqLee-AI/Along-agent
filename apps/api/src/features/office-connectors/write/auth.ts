import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import QRCode from 'qrcode';
import type { OfficeWritePurpose } from '@along/contracts';
import { withOwnerTransaction } from '../../../db/transaction.js';
import { forbidden, notFound, notReady, stateConflict } from '../../../platform/errors.js';
import { lockViewerAccess } from '../../identity/public.js';
import { decryptCredential, encryptCredential } from '../../model-providers/public.js';
import {
  officeWriteDevicePurpose,
  officeWriteOAuthVerifierPurpose,
} from '../credential-bindings.js';
import { authorizationUrl } from '../feishu/user-oauth.js';
import { digest, type FeishuConfig } from '../learning/feishu.js';
import type { Viewer } from '../learning/grant-store.js';
import {
  FeishuWriteError,
  officeWritePath,
  writeScopes,
  type FeishuWriteClient,
} from './feishu-write.js';
import {
  admitWriteGrant,
  lockWriteIdentity,
  readWriteGrant,
  reserveWriteAuthorization,
} from './grants.js';

export type WriteOAuthResult = 'connected' | 'denied' | 'expired' | 'failed';
export type WriteDeviceStart = {
  attemptId: string;
  userCode: string;
  verificationUrl: string;
  qr: string;
  expiresIn: number;
  intervalSeconds: number;
};
export type WriteDeviceCheck = {
  status:
    | 'pending'
    | 'slow_down'
    | 'connected'
    | 'denied'
    | 'expired'
    | 'permission_denied'
    | 'failed';
  retryAfterSeconds?: number;
};

const POLL_LEASE_SECONDS = 35;
const MAX_BACKOFF_SECONDS = 60;

export function createOfficeWriteAuth(
  pool: Pool,
  config: FeishuConfig | null,
  client: FeishuWriteClient | null,
) {
  function requireConfigured(): { config: FeishuConfig; client: FeishuWriteClient } {
    if (!config || !client) throw notReady('飞书写授权暂未配置。');
    return { config, client };
  }

  return {
    async beginOAuth(viewer: Viewer, purpose: OfficeWritePurpose): Promise<{ url: string }> {
      const { config } = requireConfigured();
      const state = randomBytes(32).toString('base64url');
      const verifier = randomBytes(32).toString('base64url');
      const stateHash = digest(state);
      const authRevision = randomUUID();
      const encryptedVerifier = encryptCredential(
        config.key,
        viewer.ownerId,
        officeWriteOAuthVerifierPurpose(purpose, stateHash),
        verifier,
      );
      await withOwnerTransaction(pool, viewer.ownerId, async (db) => {
        await lockWriteIdentity(db, viewer.ownerId);
        const reservation = await reserveWriteAuthorization(
          db,
          viewer,
          purpose,
          authRevision,
          config.appId,
        );
        await db.query(
          'DELETE FROM office_write_device_attempts WHERE owner_id=$1 AND purpose=$2',
          [viewer.ownerId, purpose],
        );
        await db.query(
          `INSERT INTO office_write_oauth(owner_id,purpose,session_id,grant_revision,state_hash,verifier,consumed,expires_at)
           VALUES($1,$2,$3,$4,$5,$6,false,clock_timestamp()+interval '10 minutes')
           ON CONFLICT (owner_id,purpose) DO UPDATE
             SET session_id=EXCLUDED.session_id,
                 grant_revision=EXCLUDED.grant_revision,
                 state_hash=EXCLUDED.state_hash,
                 verifier=EXCLUDED.verifier,
                 consumed=false,
                 expires_at=EXCLUDED.expires_at`,
          [viewer.ownerId, purpose, viewer.sessionId, authRevision, stateHash, encryptedVerifier],
        );
        return reservation;
      });
      return {
        url: authorizationUrl(
          config,
          officeWritePath,
          writeScopes[purpose],
          state,
          digest(verifier),
        ),
      };
    },

    async finishOAuth(
      viewer: Viewer,
      state: string,
      code: string | null,
      hasError: boolean,
    ): Promise<WriteOAuthResult> {
      if (!config || !client) return 'failed';
      const stateHash = digest(state);
      const consumed = await withOwnerTransaction(pool, viewer.ownerId, async (db) => {
        if (!(await lockViewerAccess(db, viewer.ownerId, viewer.sessionId))) return null;
        await lockWriteIdentity(db, viewer.ownerId);
        const {
          rows: [row],
        } = await db.query<{
          purpose: OfficeWritePurpose;
          grant_revision: string;
          verifier: string;
          consumed: boolean;
          valid: boolean;
        }>(
          `SELECT purpose,grant_revision,verifier,consumed,expires_at>clock_timestamp() AS valid
           FROM office_write_oauth
           WHERE owner_id=$1 AND session_id=$2 AND state_hash=$3 FOR UPDATE`,
          [viewer.ownerId, viewer.sessionId, stateHash],
        );
        if (!row || row.consumed || !row.valid) return null;
        await db.query(
          'UPDATE office_write_oauth SET consumed=true WHERE owner_id=$1 AND purpose=$2 AND state_hash=$3',
          [viewer.ownerId, row.purpose, stateHash],
        );
        return row;
      });
      if (!consumed) return 'expired';
      if (hasError || !code) return 'denied';
      try {
        const verifier = decryptCredential(
          config.key,
          viewer.ownerId,
          officeWriteOAuthVerifierPurpose(consumed.purpose, stateHash),
          consumed.verifier,
        );
        const grant = await client.exchange(consumed.purpose, code, verifier);
        const identity = await client.identity(grant.access_token);
        const saved = await withOwnerTransaction(pool, viewer.ownerId, async (db) => {
          if (!(await lockViewerAccess(db, viewer.ownerId, viewer.sessionId))) return null;
          await lockWriteIdentity(db, viewer.ownerId);
          return admitWriteGrant(
            db,
            config,
            viewer,
            consumed.purpose,
            consumed.grant_revision,
            config.appId,
            grant,
            identity,
          );
        });
        return saved ? 'connected' : 'expired';
      } catch (error) {
        if (
          error instanceof FeishuWriteError &&
          (error.reason === 'permission_denied' || error.reason === 'missing_scope')
        ) {
          return 'denied';
        }
        return 'failed';
      }
    },

    async startDevice(viewer: Viewer, purpose: OfficeWritePurpose): Promise<WriteDeviceStart> {
      const { config, client } = requireConfigured();
      const attemptId = randomUUID();
      await withOwnerTransaction(pool, viewer.ownerId, async (db) => {
        await lockWriteIdentity(db, viewer.ownerId);
        await reserveWriteAuthorization(db, viewer, purpose, attemptId, config.appId);
        await db.query('DELETE FROM office_write_oauth WHERE owner_id=$1 AND purpose=$2', [
          viewer.ownerId,
          purpose,
        ]);
        await db.query(
          'DELETE FROM office_write_device_attempts WHERE owner_id=$1 AND purpose=$2',
          [viewer.ownerId, purpose],
        );
      });
      const started = await client.startDevice(purpose);
      const qr = await QRCode.toDataURL(started.verificationUrl, {
        errorCorrectionLevel: 'M',
        margin: 1,
        width: 240,
      });
      const deviceCiphertext = encryptCredential(
        config.key,
        viewer.ownerId,
        officeWriteDevicePurpose(config.appId, purpose, attemptId),
        started.deviceCode,
      );
      const interval = Math.max(1, started.intervalSeconds);
      const saved = await withOwnerTransaction(pool, viewer.ownerId, async (db) => {
        if (!(await lockViewerAccess(db, viewer.ownerId, viewer.sessionId))) throw forbidden();
        await lockWriteIdentity(db, viewer.ownerId);
        const grant = await readWriteGrant(db, viewer.ownerId, purpose, true);
        if (
          !grant ||
          grant.authorization_revision !== attemptId ||
          grant.authorization_app_id !== config.appId
        ) {
          return false;
        }
        await db.query(
          `INSERT INTO office_write_device_attempts(
             owner_id,purpose,attempt_id,session_id,grant_revision,device_ciphertext,expires_at,next_poll_at,interval_seconds
           )
           VALUES($1,$2,$3,$4,$5,$6,clock_timestamp()+make_interval(secs=>$7),clock_timestamp(),$8)
           ON CONFLICT (owner_id,purpose) DO UPDATE
             SET attempt_id=EXCLUDED.attempt_id,
                 session_id=EXCLUDED.session_id,
                 grant_revision=EXCLUDED.grant_revision,
                 device_ciphertext=EXCLUDED.device_ciphertext,
                 expires_at=EXCLUDED.expires_at,
                 next_poll_at=EXCLUDED.next_poll_at,
                 interval_seconds=EXCLUDED.interval_seconds`,
          [
            viewer.ownerId,
            purpose,
            attemptId,
            viewer.sessionId,
            attemptId,
            deviceCiphertext,
            started.expiresIn,
            interval,
          ],
        );
        return true;
      });
      if (!saved) throw stateConflict('飞书写授权状态已变更，请重新发起。');
      return {
        attemptId,
        userCode: started.userCode,
        verificationUrl: started.verificationUrl,
        qr,
        expiresIn: started.expiresIn,
        intervalSeconds: interval,
      };
    },

    async checkDevice(viewer: Viewer, attemptId: string): Promise<WriteDeviceCheck> {
      const { config, client } = requireConfigured();
      const leased = await withOwnerTransaction(pool, viewer.ownerId, async (db) => {
        if (!(await lockViewerAccess(db, viewer.ownerId, viewer.sessionId))) throw forbidden();
        await lockWriteIdentity(db, viewer.ownerId);
        const {
          rows: [ref],
        } = await db.query<{ purpose: OfficeWritePurpose }>(
          `SELECT purpose FROM office_write_device_attempts
           WHERE owner_id=$1 AND session_id=$2 AND attempt_id=$3`,
          [viewer.ownerId, viewer.sessionId, attemptId],
        );
        if (!ref) throw notFound('找不到该飞书写授权请求。');
        // P2-02: lock grant BEFORE attempt, matching rotation.ts and startDevice.
        await readWriteGrant(db, viewer.ownerId, ref.purpose, true);
        const {
          rows: [row],
        } = await db.query<{
          purpose: OfficeWritePurpose;
          grant_revision: string;
          device_ciphertext: string;
          interval_seconds: number;
          expired: boolean;
          wait_seconds: number;
        }>(
          `SELECT purpose,grant_revision,device_ciphertext,interval_seconds,
                  expires_at<=clock_timestamp() AS expired,
                  GREATEST(0,CEIL(EXTRACT(EPOCH FROM next_poll_at-clock_timestamp())))::int AS wait_seconds
           FROM office_write_device_attempts
           WHERE owner_id=$1 AND session_id=$2 AND attempt_id=$3 FOR UPDATE`,
          [viewer.ownerId, viewer.sessionId, attemptId],
        );
        if (!row) throw notFound('找不到该飞书写授权请求。');
        if (row.expired) {
          await db.query(
            'DELETE FROM office_write_device_attempts WHERE owner_id=$1 AND attempt_id=$2',
            [viewer.ownerId, attemptId],
          );
          return { kind: 'expired' as const };
        }
        if (row.wait_seconds > 0) {
          return { kind: 'pending' as const, retryAfterSeconds: row.wait_seconds };
        }
        const leaseSeconds = Math.max(row.interval_seconds, POLL_LEASE_SECONDS);
        // P1-04: return `next_poll_at::text` so PostgreSQL microsecond precision is preserved losslessly.
        const {
          rows: [updated],
        } = await db.query<{ lease: string }>(
          `UPDATE office_write_device_attempts
           SET next_poll_at=clock_timestamp()+make_interval(secs=>$3)
           WHERE owner_id=$1 AND attempt_id=$2
           RETURNING next_poll_at::text AS lease`,
          [viewer.ownerId, attemptId, leaseSeconds],
        );
        return { kind: 'leased' as const, row, lease: updated!.lease };
      });
      if (leased.kind === 'expired') return { status: 'expired' };
      if (leased.kind === 'pending') {
        return { status: 'pending', retryAfterSeconds: leased.retryAfterSeconds };
      }

      const deviceCode = decryptCredential(
        config.key,
        viewer.ownerId,
        officeWriteDevicePurpose(config.appId, leased.row.purpose, attemptId),
        leased.row.device_ciphertext,
      );
      const polled = await client.pollDevice(leased.row.purpose, deviceCode);
      if (polled.status === 'pending') {
        return { status: 'pending', retryAfterSeconds: leased.row.interval_seconds };
      }
      if (polled.status === 'slow_down') {
        const nextInterval = Math.min(leased.row.interval_seconds + 5, MAX_BACKOFF_SECONDS);
        await withOwnerTransaction(pool, viewer.ownerId, async (db) => {
          await db.query(
            `UPDATE office_write_device_attempts
             SET interval_seconds=$3, next_poll_at=clock_timestamp()+make_interval(secs=>$3)
             WHERE owner_id=$1 AND attempt_id=$2`,
            [viewer.ownerId, attemptId, nextInterval],
          );
        });
        return { status: 'slow_down', retryAfterSeconds: nextInterval };
      }
      if (
        polled.status === 'denied' ||
        polled.status === 'expired' ||
        polled.status === 'permission_denied'
      ) {
        await withOwnerTransaction(pool, viewer.ownerId, async (db) => {
          await db.query(
            'DELETE FROM office_write_device_attempts WHERE owner_id=$1 AND attempt_id=$2',
            [viewer.ownerId, attemptId],
          );
        });
        return { status: polled.status };
      }
      if (polled.status !== 'granted') {
        return { status: 'failed' };
      }

      let identity: { open_id: string; name: string };
      try {
        identity = await client.identity(polled.grant.access_token);
      } catch {
        return { status: 'failed' };
      }

      const committed = await withOwnerTransaction(pool, viewer.ownerId, async (db) => {
        if (!(await lockViewerAccess(db, viewer.ownerId, viewer.sessionId))) throw forbidden();
        await lockWriteIdentity(db, viewer.ownerId);
        // P2-02: lock grant BEFORE deleting attempt, matching rotation.ts and startDevice.
        const grant = await readWriteGrant(db, viewer.ownerId, leased.row.purpose, true);
        if (
          !grant ||
          grant.authorization_revision !== leased.row.grant_revision ||
          grant.authorization_app_id !== config.appId
        ) {
          return null;
        }
        // P1-04: compare lossless microsecond `::timestamptz` lease, session, auth revision, and expiry.
        const { rowCount } = await db.query(
          `DELETE FROM office_write_device_attempts
           WHERE owner_id=$1 AND session_id=$2 AND attempt_id=$3
             AND next_poll_at=$4::timestamptz AND expires_at>clock_timestamp()
             AND grant_revision=$5::uuid`,
          [viewer.ownerId, viewer.sessionId, attemptId, leased.lease, leased.row.grant_revision],
        );
        if (!rowCount) return null;
        return admitWriteGrant(
          db,
          config,
          viewer,
          leased.row.purpose,
          leased.row.grant_revision,
          config.appId,
          polled.grant,
          identity,
        );
      });
      return committed ? { status: 'connected' } : { status: 'expired' };
    },
  };
}
