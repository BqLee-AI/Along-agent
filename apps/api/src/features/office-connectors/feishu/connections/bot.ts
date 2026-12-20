import { randomUUID } from 'node:crypto';
import { registerApp } from '@larksuiteoapi/node-sdk';
import type { Pool, PoolClient } from 'pg';
import QRCode from 'qrcode';
import { z } from 'zod';
import { withOwnerRead, withOwnerTransaction } from '../../../../db/transaction.js';
import { recordSecurityAuditEvent } from '../../../../platform/audit/security-audit.js';
import { ApplicationError, unauthorized } from '../../../../platform/errors.js';
import { lockViewerAccess } from '../../../identity/public.js';
import { decryptCredential, encryptCredential } from '../../../model-providers/public.js';
import {
  loadConfig,
  loadCredentialKey,
  loadOrigin,
  scopes as learningScopes,
  type FeishuConfig,
} from '../../learning/feishu.js';
import { lockIdentity } from '../../learning/grant-store.js';
import { issueFeishuTenantToken } from './tenant-token.js';
import { botSecretPurpose } from '../../credential-bindings.js';

const unifiedUserScopes = Array.from(
  new Set([...learningScopes.documents, ...learningScopes.calendar]),
);

/**
 * Resolve a per-owner FeishuConfig from the user's own paired Feishu bot app so personal
 * document & calendar learning reuses the exact app_id/app_secret created via QR pairing.
 */
export async function readOwnerFeishuBotConfig(
  db: Pool | PoolClient,
  ownerId: string,
): Promise<FeishuConfig | null> {
  const key = loadCredentialKey();
  const origin = loadOrigin();
  if (!key || !origin) return null;
  const query = (client: PoolClient) =>
    client.query<{ app_id: string; secret_ciphertext: string }>(
      `SELECT app_id, secret_ciphertext FROM feishu_bot_connections
     WHERE owner_id=$1 AND app_id IS NOT NULL AND secret_ciphertext IS NOT NULL`,
      [ownerId],
    );
  const {
    rows: [row],
  } = await ('release' in db ? query(db) : withOwnerRead(db, ownerId, query));
  if (!row) return null;
  try {
    const secret = decryptCredential(
      key,
      ownerId,
      botSecretPurpose(row.app_id),
      row.secret_ciphertext,
    );
    return { appId: row.app_id, secret, key, origin };
  } catch {
    return null;
  }
}

export async function readOwnerFeishuAppId(
  db: Pool | PoolClient,
  ownerId: string,
): Promise<string | null> {
  const query = (client: PoolClient) =>
    client.query<{ app_id: string }>(
      `SELECT app_id FROM feishu_bot_connections WHERE owner_id=$1 AND app_id IS NOT NULL`,
      [ownerId],
    );
  const {
    rows: [row],
  } = await ('release' in db ? query(db) : withOwnerRead(db, ownerId, query));
  return row?.app_id ?? null;
}

type Viewer = { ownerId: string; sessionId: string };
type Row = {
  attempt_id: string;
  session_id: string | null;
  bot_name: string | null;
  live: boolean;
};
type Scan = { url: string; qr: string };
type Status =
  | { state: 'idle' | 'preparing' | 'failed' | 'other_session' }
  | { state: 'waiting'; scan: Scan }
  | { state: 'connected'; name: string };
const scanLifetime = 5 * 60_000;
const botSchema = z.object({
  code: z.literal(0),
  bot: z.object({
    activate_status: z.literal(2),
    open_id: z.string().min(1),
    app_name: z.string().trim().min(1).max(256),
  }),
});

export function createFeishuBotConnections(pool: Pool, register = registerApp, request = fetch) {
  const pending = new Map<string, { abort: AbortController; scan?: Scan }>();

  async function signed<T>(viewer: Viewer, fn: (client: PoolClient) => Promise<T>) {
    return withOwnerTransaction(pool, viewer.ownerId, async (client) => {
      if (!(await lockViewerAccess(client, viewer.ownerId, viewer.sessionId))) throw unauthorized();
      return fn(client);
    });
  }

  async function enroll(
    viewer: Viewer,
    id: string,
    entry: { abort: AbortController; scan?: Scan },
  ) {
    const { abort } = entry;
    const timer = setTimeout(() => abort.abort(), scanLifetime);
    let qrReady: Promise<void> | undefined;
    try {
      const credentials = await register({
        source: 'along',
        signal: abort.signal,
        // Pre-request the read-only personal Wiki/Docx/Drive/Calendar user scopes on the
        // paired Feishu app so the same app powers personal memory learning right after pairing.
        addons: {
          preset: false,
          scopes: { user: unifiedUserScopes },
        },
        onQRCodeReady({ url }) {
          const target = URL.parse(url);
          if (
            target?.origin !== 'https://open.feishu.cn' ||
            target.pathname !== '/page/launcher' ||
            target.username ||
            target.password ||
            url.length > 4096
          ) {
            abort.abort();
            return;
          }
          qrReady = QRCode.toDataURL(url, { width: 256 }).then(
            (qr) => {
              entry.scan = { url, qr };
            },
            () => abort.abort(),
          );
        },
      });
      await qrReady;
      abort.signal.throwIfAborted();
      const appId = credentials.client_id;
      if (!entry.scan || !/^cli_[a-z0-9]{12,64}$/i.test(appId) || !credentials.client_secret)
        return;
      const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(8_000)]);
      const token = await issueFeishuTenantToken(
        {
          appId,
          appSecret: credentials.client_secret,
          signal,
        },
        request,
      );
      if (!token) return;
      const botResponse = await request('https://open.feishu.cn/open-apis/bot/v3/info', {
        redirect: 'error',
        signal,
        headers: { authorization: `Bearer ${token.token}` },
      });
      if (!botResponse.ok) return;
      const bot = botSchema.safeParse(await botResponse.json());
      if (!bot.success || abort.signal.aborted) return;
      const key = loadCredentialKey();
      const secretCiphertext = key
        ? encryptCredential(key, viewer.ownerId, botSecretPurpose(appId), credentials.client_secret)
        : null;
      await signed(viewer, async (client) => {
        const saved = await client.query(
          `UPDATE feishu_bot_connections SET app_id=$4, bot_name=$5, secret_ciphertext=$6, session_id=NULL
         WHERE owner_id=$1 AND session_id=$2 AND attempt_id=$3 AND expires_at > clock_timestamp()`,
          [viewer.ownerId, viewer.sessionId, id, appId, bot.data.bot.app_name, secretCiphertext],
        );
        if (saved.rowCount)
          await recordSecurityAuditEvent(client, {
            eventType: 'credential.feishu',
            outcome: 'succeeded',
            ownerId: viewer.ownerId,
            actorId: viewer.ownerId,
            resourceType: 'feishu_bot',
            resourceId: id,
            metadata: { action: 'connect' },
          });
      });
    } catch {
      // Raw provider errors can carry credential material; status exposes only failure.
    } finally {
      clearTimeout(timer);
      await withOwnerTransaction(pool, viewer.ownerId, (client) =>
        client.query(
          'UPDATE feishu_bot_connections SET expires_at=clock_timestamp() WHERE attempt_id=$1 AND app_id IS NULL',
          [id],
        ),
      ).catch(() => {});
      pending.delete(id);
    }
  }

  async function status(viewer: Viewer): Promise<Status> {
    const {
      rows: [row],
    } = await signed(viewer, (client) =>
      client.query<Row>(
        `SELECT attempt_id, session_id, bot_name, expires_at > clock_timestamp() AS live
         FROM feishu_bot_connections WHERE owner_id=$1`,
        [viewer.ownerId],
      ),
    );
    if (!row) return { state: 'idle' };
    if (row.bot_name) return { state: 'connected', name: row.bot_name };
    if (row.session_id !== viewer.sessionId) return { state: row.live ? 'other_session' : 'idle' };
    const entry = row.live ? pending.get(row.attempt_id) : undefined;
    if (!entry || entry.abort.signal.aborted) return { state: 'failed' };
    return entry.scan ? { state: 'waiting', scan: entry.scan } : { state: 'preparing' };
  }

  return {
    status,
    async begin(viewer: Viewer): Promise<{ status: Status; completion?: Promise<void> }> {
      if (pending.size >= 16)
        throw new ApplicationError(429, 'BUDGET_EXCEEDED', 'Too many Feishu scans');
      const id = randomUUID();
      const entry = { abort: new AbortController() };
      pending.set(id, entry);
      let claimed;
      try {
        claimed = await signed(viewer, (client) =>
          client.query(
            `INSERT INTO feishu_bot_connections (owner_id, session_id, attempt_id, expires_at)
           VALUES ($1, $2, $3, clock_timestamp() + $4::integer * interval '1 millisecond')
           ON CONFLICT (owner_id) DO UPDATE SET session_id=EXCLUDED.session_id,
             attempt_id=EXCLUDED.attempt_id, expires_at=EXCLUDED.expires_at
           WHERE feishu_bot_connections.app_id IS NULL AND
             feishu_bot_connections.expires_at <= clock_timestamp() RETURNING attempt_id`,
            [viewer.ownerId, viewer.sessionId, id, scanLifetime],
          ),
        );
      } finally {
        if (!claimed?.rowCount) pending.delete(id);
      }
      if (!claimed.rowCount) return { status: await status(viewer) };
      return { status: { state: 'preparing' }, completion: enroll(viewer, id, entry) };
    },
    async remove(viewer: Viewer, kind: 'pending' | 'connected') {
      const deploymentAppId = loadConfig()?.appId ?? null;
      const {
        rows: [row],
      } = await signed(viewer, async (client) => {
        // Serialize connected bot removal against OAuth/device admission, root population,
        // and evidence commits using the same identity fence and deterministic grant locks.
        if (kind === 'connected') {
          await lockIdentity(client, viewer.ownerId);
          await client.query(
            `SELECT purpose FROM office_learning_grants
             WHERE owner_id=$1 ORDER BY purpose ASC FOR UPDATE`,
            [viewer.ownerId],
          );
        }
        const removed = await client.query<{ attempt_id: string; app_id: string | null }>(
          `DELETE FROM feishu_bot_connections WHERE owner_id=$1 AND (app_id IS NULL)=$2
         RETURNING attempt_id, app_id`,
          [viewer.ownerId, kind === 'pending'],
        );
        const appId = removed.rows[0]?.app_id;
        // Atomically revoke only learning grants, roots, and in-flight OAuth/device
        // reservations belonging to this removed user-owned app. Never delete or invalidate
        // another app's replacement authorization attempt (e.g. deployment app B replacing A).
        if (kind === 'connected' && appId && appId !== deploymentAppId) {
          await client.query(
            `DELETE FROM office_learning_oauth o
             USING office_learning_grants g
             WHERE o.owner_id=$1 AND g.owner_id=$1 AND o.purpose=g.purpose
               AND g.authorization_app_id=$2`,
            [viewer.ownerId, appId],
          );
          await client.query(
            `DELETE FROM office_learning_device_attempts d
             USING office_learning_grants g
             WHERE d.owner_id=$1 AND g.owner_id=$1 AND d.purpose=g.purpose
               AND g.authorization_app_id=$2`,
            [viewer.ownerId, appId],
          );
          await client.query(
            `DELETE FROM office_learning_roots r
             USING office_learning_grants g
             WHERE r.owner_id=$1 AND g.owner_id=$1 AND r.purpose=g.purpose AND g.app_id=$2`,
            [viewer.ownerId, appId],
          );
          // Rotate authorization_revision on any in-flight first-time reservation for this
          // removed app so a returning startDevice HTTP call cannot insert an attempt later.
          await client.query(
            `UPDATE office_learning_grants
             SET authorization_revision=gen_random_uuid(), authorization_app_id=NULL
             WHERE owner_id=$1 AND authorization_app_id=$2 AND app_id IS DISTINCT FROM $2`,
            [viewer.ownerId, appId],
          );
          // Disconnect committed grants belonging to the removed app while preserving any
          // replacement reservation belonging to a different app (syncing its pending attempt
          // grant_revision so the replacement flow can still complete cleanly).
          const disconnected = await client.query<{
            purpose: string;
            revision: string;
            authorization_app_id: string | null;
          }>(
            `UPDATE office_learning_grants
             SET status='disconnected', revision=gen_random_uuid(),
                 authorization_revision=CASE WHEN authorization_app_id=$2 THEN gen_random_uuid() ELSE authorization_revision END,
                 authorization_app_id=CASE WHEN authorization_app_id=$2 THEN NULL ELSE authorization_app_id END,
                 source_stamp=gen_random_uuid(), app_id=NULL, open_id=NULL,
                 display_name=NULL, scopes='{}', access_ciphertext=NULL, refresh_ciphertext=NULL,
                 access_expires_at=NULL, refresh_expires_at=NULL
             WHERE owner_id=$1 AND app_id=$2
             RETURNING purpose, revision, authorization_app_id`,
            [viewer.ownerId, appId],
          );
          for (const updated of disconnected.rows) {
            await recordSecurityAuditEvent(client, {
              eventType: 'credential.feishu',
              outcome: 'succeeded',
              ownerId: viewer.ownerId,
              actorId: viewer.ownerId,
              resourceType: 'office_learning_grant',
              resourceId: updated.purpose,
              metadata: { action: 'disconnect' },
            });
            if (updated.authorization_app_id && updated.authorization_app_id !== appId) {
              await client.query(
                `UPDATE office_learning_oauth SET grant_revision=$3
                 WHERE owner_id=$1 AND purpose=$2`,
                [viewer.ownerId, updated.purpose, updated.revision],
              );
              await client.query(
                `UPDATE office_learning_device_attempts SET grant_revision=$3
                 WHERE owner_id=$1 AND purpose=$2`,
                [viewer.ownerId, updated.purpose, updated.revision],
              );
            }
          }
        }
        if (kind === 'connected' && removed.rows[0])
          await recordSecurityAuditEvent(client, {
            eventType: 'credential.feishu',
            outcome: 'succeeded',
            ownerId: viewer.ownerId,
            actorId: viewer.ownerId,
            resourceType: 'feishu_bot',
            resourceId: removed.rows[0].attempt_id,
            metadata: { action: 'disconnect' },
          });
        return removed;
      });
      if (row) pending.get(row.attempt_id)?.abort.abort();
      return status(viewer);
    },
  };
}
