import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import QRCode from 'qrcode';
import { withOwnerTransaction } from '../../../db/transaction.js';
import { forbidden } from '../../../platform/errors.js';
import { lockViewerAccess } from '../../identity/public.js';
import { decryptCredential, encryptCredential } from '../../model-providers/public.js';
import { deviceCredentialPurpose } from '../credential-bindings.js';
import type { TokenGrant } from '../feishu/user-oauth.js';
import { FeishuError, type FeishuClient, type FeishuConfig, type Purpose } from './feishu.js';
import {
  LocalAccessChanged,
  lockIdentity,
  readGrant,
  reserveAuthorization,
  type Viewer,
} from './grant-store.js';
import { authorizationFailure, type oauth, type OAuthResult } from './oauth.js';

export type DeviceStart = {
  attemptId: string;
  verificationUrl: string;
  qrDataUrl: string;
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
// Exchange, identity and calendar HTTP each have a 10s timeout.
const pollLeaseSeconds = 35;
const maxBackoffSeconds = 60;

export function deviceAuth(
  pool: Pool,
  config: FeishuConfig,
  feishu: FeishuClient,
  admissionFlow: ReturnType<typeof oauth>,
  onConnected?: (ownerId: string, purpose: Purpose) => Promise<void>,
  requireOwnerBotApp = false,
) {
  const { admit, loadAdmission, populateInitialDocumentRoots } = admissionFlow;
  async function claimDevice(viewer: Viewer, attemptId: string) {
    const key = [viewer.ownerId, viewer.sessionId, attemptId];
    return withOwnerTransaction(pool, viewer.ownerId, async (client) => {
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
    async startDevice(viewer: Viewer, purpose: Purpose): Promise<DeviceStart> {
      const attemptId = randomUUID();
      const { started_at } = await withOwnerTransaction(pool, viewer.ownerId, async (client) => {
        if (requireOwnerBotApp) {
          if (!(await lockViewerAccess(client, viewer.ownerId, viewer.sessionId)))
            throw forbidden();
          await lockIdentity(client, viewer.ownerId);
          const paired = await client.query(
            `SELECT 1 FROM feishu_bot_connections
             WHERE owner_id=$1 AND app_id=$2 AND secret_ciphertext IS NOT NULL`,
            [viewer.ownerId, config.appId],
          );
          if (paired.rowCount !== 1) throw forbidden();
        }
        const reservation = await reserveAuthorization(
          client,
          viewer,
          purpose,
          attemptId,
          config.appId,
        );
        await client.query('DELETE FROM office_learning_oauth WHERE owner_id=$1 AND purpose=$2', [
          viewer.ownerId,
          purpose,
        ]);
        await client.query(
          'DELETE FROM office_learning_device_attempts WHERE owner_id=$1 AND purpose=$2',
          [viewer.ownerId, purpose],
        );
        return reservation;
      });
      const { deviceCode, userCode, verificationUrl, expiresIn, intervalSeconds } =
        await feishu.startDevice(purpose);
      const qrDataUrl = await QRCode.toDataURL(verificationUrl, { width: 224, margin: 1 });
      const ciphertext = encryptCredential(
        config.key,
        viewer.ownerId,
        deviceCredentialPurpose(config.appId, purpose, attemptId),
        deviceCode,
      );
      return withOwnerTransaction(pool, viewer.ownerId, async (client) => {
        if (!(await lockViewerAccess(client, viewer.ownerId, viewer.sessionId))) throw forbidden();
        const grant = await readGrant(client, viewer.ownerId, purpose);
        // Fence on the exact authorization reservation owned by this app; if another app's
        // prior committed grant was disconnected in the meantime, grant.revision rotated while
        // this app's authorization_revision & authorization_app_id remain valid.
        if (
          !grant ||
          grant.authorization_revision !== attemptId ||
          grant.authorization_app_id !== config.appId
        )
          throw new LocalAccessChanged();
        const {
          rows: [attempt],
        } = await client.query<{ expires_at: Date; remaining_ms: number }>(
          `INSERT INTO office_learning_device_attempts(
             owner_id,purpose,attempt_id,session_id,grant_revision,device_ciphertext,
             expires_at,next_poll_at,interval_seconds)
           SELECT $1::uuid,$2,$3::uuid,$4::uuid,$5::uuid,$6,expiry,
             clock_timestamp()+$8::int*interval '1 second',$8
           FROM (SELECT $7::timestamptz+$9::int*interval '1 second' AS expiry) AS reservation
           WHERE expiry>clock_timestamp()
           RETURNING expires_at,GREATEST(0,floor(extract(epoch FROM expires_at-clock_timestamp())*1000))::int AS remaining_ms`,
          [
            viewer.ownerId,
            purpose,
            attemptId,
            viewer.sessionId,
            grant.revision,
            ciphertext,
            started_at,
            intervalSeconds,
            expiresIn,
          ],
        );
        if (!attempt) throw new FeishuError('temporary_failure');
        return {
          attemptId,
          verificationUrl,
          qrDataUrl,
          userCode,
          expiresAt: attempt.expires_at.toISOString(),
          remainingMs: attempt.remaining_ms,
          intervalSeconds,
        };
      });
    },

    async checkDevice(viewer: Viewer, attemptId: string): Promise<DeviceCheck> {
      const claimStartedAt = Date.now();
      const claim = await claimDevice(viewer, attemptId);
      if (!claim) return { status: 'expired' };
      if ('wait' in claim) return { status: 'pending', retryAfterSeconds: claim.wait };
      const { attempt, lease } = claim;
      const { purpose } = attempt;
      let status: DeviceCheck['status'];
      let retry: number | undefined;
      let admission:
        | { grant: TokenGrant; verified: Awaited<ReturnType<typeof loadAdmission>> }
        | undefined;
      try {
        const code = decryptCredential(
          config.key,
          viewer.ownerId,
          deviceCredentialPurpose(config.appId, purpose, attemptId),
          attempt.device_ciphertext,
        );
        const result = await feishu.pollDevice(purpose, code);
        if (result.status === 'granted') {
          // Bound pre-commit identity & primary-calendar HTTP retries strictly inside the
          // remaining 35-second device poll lease so slow rate-limit backoffs cannot outlive
          // the lease and discard an already-issued single-use token.
          const remainingMs = pollLeaseSeconds * 1_000 - (Date.now() - claimStartedAt) - 2_000;
          if (remainingMs <= 500) throw new FeishuError('temporary_failure');
          admission = {
            grant: result.grant,
            verified: await loadAdmission(purpose, result.grant, AbortSignal.timeout(remainingMs)),
          };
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
      const outcome = await withOwnerTransaction(pool, viewer.ownerId, async (client) => {
        if (!(await lockViewerAccess(client, viewer.ownerId, viewer.sessionId)))
          return { status: 'expired' as const };
        if (admission) await lockIdentity(client, viewer.ownerId);
        const grant = await readGrant(client, viewer.ownerId, purpose);
        if (!grant || grant.authorization_app_id !== config.appId)
          return { status: 'expired' as const };
        const key = [viewer.ownerId, viewer.sessionId, attemptId, lease];
        if (retry !== undefined) {
          const {
            rows: [updated],
          } = await client.query<{ grant_revision: string }>(
            `UPDATE office_learning_device_attempts SET interval_seconds=$5,
             next_poll_at=clock_timestamp()+$5::int*interval '1 second'
             WHERE owner_id=$1 AND session_id=$2 AND attempt_id=$3
               AND next_poll_at=$4::timestamptz AND expires_at>clock_timestamp()
               AND grant_revision=$6::uuid
             RETURNING grant_revision`,
            [...key, retry, grant.revision],
          );
          return updated ? { status, retryAfterSeconds: retry } : { status: 'expired' as const };
        }
        const {
          rows: [removed],
        } = await client.query<{ live: boolean; grant_revision: string }>(
          `DELETE FROM office_learning_device_attempts
           WHERE owner_id=$1 AND session_id=$2 AND attempt_id=$3 AND next_poll_at=$4::timestamptz
           RETURNING expires_at>clock_timestamp() AS live, grant_revision`,
          key,
        );
        if (!removed?.live || removed.grant_revision !== grant.revision)
          return { status: 'expired' as const };
        const admitted = admission
          ? await admit(client, viewer.ownerId, purpose, grant, admission.grant, admission.verified)
          : { status };
        return admitted;
      });
      if (outcome.status === 'connected') {
        const committedRevision =
          'committedRevision' in outcome && typeof outcome.committedRevision === 'string'
            ? outcome.committedRevision
            : undefined;
        const committedSourceStamp =
          'committedSourceStamp' in outcome && typeof outcome.committedSourceStamp === 'string'
            ? outcome.committedSourceStamp
            : undefined;
        const initialDocuments = 'initialDocuments' in outcome && outcome.initialDocuments === true;
        if (initialDocuments && committedRevision && committedSourceStamp && admission) {
          await populateInitialDocumentRoots(
            viewer.ownerId,
            committedRevision,
            committedSourceStamp,
            admission.grant.access_token,
          ).catch(() => undefined);
        }
        await onConnected?.(viewer.ownerId, purpose).catch(() => undefined);
      }
      return 'retryAfterSeconds' in outcome
        ? { status: outcome.status, retryAfterSeconds: outcome.retryAfterSeconds }
        : { status: outcome.status };
    },
  };
}
