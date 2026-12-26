import { createHash, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  DESKTOP_TOKEN_PATTERN,
  DESKTOP_TOKEN_PREFIX,
  DesktopDeviceCreateSchema,
  type DesktopDeviceCreated,
  type DesktopDeviceList,
  type DesktopDeviceRevoked,
  type DesktopDeviceView,
  type DesktopPlatform,
} from '@along/contracts';
import { notifyDesktopDeviceRevoked } from '../../db/signal-hub.js';
import { withOwnerRead, withOwnerTransaction, withSystemClient } from '../../db/transaction.js';
import { recordSecurityAuditEvent } from '../../platform/audit/security-audit.js';
import {
  ApplicationError,
  isUuid,
  notFound,
  notReady,
  unauthorized,
  validationError,
} from '../../platform/errors.js';
import { lockViewerAccess, readViewerAccess, type Actor } from '../identity/public.js';
import type { DesktopAgentHub } from './hub.js';

interface DeviceRow {
  id: string;
  name: string;
  platform: DesktopPlatform;
  app_version: string | null;
  created_at: Date;
  last_seen_at: Date | null;
  revoked_at: Date | null;
}

export interface AuthenticatedDesktopDevice {
  deviceId: string;
  ownerId: string;
  name: string;
}

export type DesktopTokenAuthenticator = (
  rawToken: string,
) => Promise<AuthenticatedDesktopDevice | null>;

export function hashDesktopToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export function isDesktopTokenFormat(rawToken: string): boolean {
  return DESKTOP_TOKEN_PATTERN.test(rawToken);
}

export function issueDesktopToken(): { raw: string; hash: string; prefix: string } {
  const raw = `${DESKTOP_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  return {
    raw,
    hash: hashDesktopToken(raw),
    prefix: raw.slice(0, DESKTOP_TOKEN_PREFIX.length + 4),
  };
}

function toView(row: DeviceRow, hub?: DesktopAgentHub): DesktopDeviceView {
  return {
    id: row.id,
    name: row.name,
    platform: row.platform,
    app_version: row.app_version,
    status: row.revoked_at ? 'revoked' : 'active',
    online: row.revoked_at ? false : (hub?.isOnline(row.id) ?? false),
    created_at: new Date(row.created_at).toISOString(),
    last_seen_at: row.last_seen_at ? new Date(row.last_seen_at).toISOString() : null,
    revoked_at: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
  };
}

async function requireSignedWebViewer(
  client: PoolClient,
  actor: Actor,
  lock: boolean,
): Promise<string> {
  if (!actor.sessionId) {
    throw new ApplicationError(403, 'FORBIDDEN', 'signed session required', {
      reason: 'SIGNED_SESSION_REQUIRED',
    });
  }
  const ok = lock
    ? await lockViewerAccess(client, actor.ownerId, actor.sessionId)
    : await readViewerAccess(client, actor.ownerId, actor.sessionId);
  if (!ok) throw unauthorized();
  return actor.sessionId;
}

export async function createDesktopDevice(
  pool: Pool | null,
  actor: Actor,
  input: unknown,
  hub?: DesktopAgentHub,
  requestId?: string,
): Promise<DesktopDeviceCreated> {
  if (!pool) throw notReady('desktop pairing unavailable');
  const parsed = DesktopDeviceCreateSchema.safeParse(input);
  if (!parsed.success) throw validationError('请输入有效的桌面设备名称（1–80 个字符）。');
  const { raw, hash, prefix } = issueDesktopToken();
  return withOwnerTransaction(pool, actor.ownerId, async (client) => {
    await requireSignedWebViewer(client, actor, true);
    const { rows } = await client.query<DeviceRow>(
      `INSERT INTO desktop_devices (owner_id, name, token_hash, token_prefix, platform)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, name, platform, app_version, created_at, last_seen_at, revoked_at`,
      [actor.ownerId, parsed.data.name, hash, prefix, parsed.data.platform],
    );
    const row = rows[0]!;
    await recordSecurityAuditEvent(client, {
      eventType: 'auth.desktop_device',
      outcome: 'succeeded',
      ownerId: actor.ownerId,
      actorId: actor.ownerId,
      resourceType: 'desktop_device',
      resourceId: row.id,
      requestId,
      metadata: { action: 'create', platform: row.platform },
    });
    return { token: raw, item: toView(row, hub) };
  });
}

export async function listDesktopDevices(
  pool: Pool | null,
  actor: Actor,
  hub?: DesktopAgentHub,
): Promise<DesktopDeviceList> {
  if (!pool) throw notReady('desktop pairing unavailable');
  return withOwnerRead(pool, actor.ownerId, async (client) => {
    await requireSignedWebViewer(client, actor, false);
    const { rows } = await client.query<DeviceRow>(
      `SELECT id, name, platform, app_version, created_at, last_seen_at, revoked_at
         FROM desktop_devices
        WHERE owner_id = $1
        ORDER BY created_at DESC, id DESC
        LIMIT 100`,
      [actor.ownerId],
    );
    return { items: rows.map((row) => toView(row, hub)) };
  });
}

/**
 * Finds the most recently active online Windows desktop device owned by `ownerId`
 * inside an existing owner-scoped transaction. Returns `null` when no device is online.
 */
export async function findOnlineDesktopDeviceId(
  client: PoolClient,
  ownerId: string,
  hub?: DesktopAgentHub,
): Promise<string | null> {
  if (!hub) return null;
  const { rows } = await client.query<{ id: string }>(
    `SELECT id
       FROM desktop_devices
      WHERE owner_id = $1
        AND revoked_at IS NULL
      ORDER BY last_seen_at DESC NULLS LAST, created_at DESC, id DESC
      LIMIT 10`,
    [ownerId],
  );
  for (const row of rows) {
    if (hub.isOnline(row.id)) return row.id;
  }
  return null;
}

export async function revokeDesktopDevice(
  pool: Pool | null,
  actor: Actor,
  deviceId: string,
  hub?: DesktopAgentHub,
  requestId?: string,
): Promise<DesktopDeviceRevoked> {
  if (!pool) throw notReady('desktop pairing unavailable');
  if (!isUuid(deviceId)) throw validationError('无效的桌面设备标识。');
  const revoked = await withOwnerTransaction(pool, actor.ownerId, async (client) => {
    await requireSignedWebViewer(client, actor, true);
    const { rows } = await client.query<DeviceRow>(
      `UPDATE desktop_devices
          SET revoked_at = COALESCE(revoked_at, clock_timestamp())
        WHERE id = $1 AND owner_id = $2
        RETURNING id, name, platform, app_version, created_at, last_seen_at, revoked_at`,
      [deviceId, actor.ownerId],
    );
    if (rows.length === 0) throw notFound('未找到该桌面设备。');
    const row = rows[0]!;
    // Immediately revoke any active or human-paused sessions owned by this device.
    await client.query(
      `UPDATE desktop_sessions
          SET status = 'revoked', ended_at = COALESCE(ended_at, clock_timestamp())
        WHERE device_id = $1 AND owner_id = $2 AND status IN ('active', 'paused_by_human')`,
      [deviceId, actor.ownerId],
    );
    // Notify remote API replicas via PostgreSQL LISTEN/NOTIFY so live WS sockets drop everywhere.
    await notifyDesktopDeviceRevoked(client, actor.ownerId, row.id);
    await recordSecurityAuditEvent(client, {
      eventType: 'auth.desktop_device',
      outcome: 'succeeded',
      ownerId: actor.ownerId,
      actorId: actor.ownerId,
      resourceType: 'desktop_device',
      resourceId: row.id,
      requestId,
      metadata: { action: 'revoke' },
    });
    return row;
  });
  // Tear down any live WebSocket on this replica immediately after commit.
  hub?.disconnectDevice(deviceId, 'revoked');
  return { revoked: true, item: toView(revoked, hub) };
}

/**
 * Re-check durable PostgreSQL state for a connected desktop companion device.
 * Used when `SignalHub` notifies of device revocation, owner deactivation, or
 * LISTEN reconnect so healthy connections are never spuriously dropped.
 */
export async function isDesktopDeviceActive(
  pool: Pool | null,
  ownerId: string,
  deviceId: string,
): Promise<boolean> {
  if (!pool) return true;
  return withSystemClient(pool, async (client) => {
    const { rows } = await client.query<{ active: boolean }>(
      `SELECT EXISTS (
         SELECT 1
           FROM desktop_devices d
           JOIN users u ON u.id = d.owner_id
          WHERE d.id = $1
            AND d.owner_id = $2
            AND d.revoked_at IS NULL
            AND u.status = 'active'
       ) AS active`,
      [deviceId, ownerId],
    );
    return rows[0]?.active === true;
  });
}

/**
 * Resolve an `along_dsk_` token on WebSocket upgrade. Uses system client because
 * the owner ID is only discovered once the SHA-256 hash matches an active device
 * belonging to an active (non-disabled) user account.
 */
export async function authenticateDesktopToken(
  pool: Pool | null,
  rawToken: string,
): Promise<AuthenticatedDesktopDevice | null> {
  if (!pool || !isDesktopTokenFormat(rawToken)) return null;
  const hash = hashDesktopToken(rawToken);
  return withSystemClient(pool, async (client) => {
    const { rows } = await client.query<{
      id: string;
      owner_id: string;
      name: string;
    }>(
      `SELECT d.id, d.owner_id, d.name
         FROM desktop_devices d
         JOIN users u ON u.id = d.owner_id
        WHERE d.token_hash = $1
          AND d.revoked_at IS NULL
          AND u.status = 'active'
        LIMIT 1`,
      [hash],
    );
    const row = rows[0];
    if (!row) return null;
    return { deviceId: row.id, ownerId: row.owner_id, name: row.name };
  });
}

export async function updateDesktopDeviceSeen(
  pool: Pool | null,
  ownerId: string,
  deviceId: string,
  meta?: { appVersion?: string; capabilities?: readonly string[] },
): Promise<void> {
  if (!pool) return;
  await withOwnerTransaction(pool, ownerId, async (client) => {
    await client.query(
      `UPDATE desktop_devices
          SET last_seen_at = clock_timestamp(),
              app_version = COALESCE($3, app_version),
              capabilities_json = COALESCE($4::jsonb, capabilities_json)
        WHERE id = $1 AND owner_id = $2 AND revoked_at IS NULL`,
      [
        deviceId,
        ownerId,
        meta?.appVersion ?? null,
        meta?.capabilities ? JSON.stringify(meta.capabilities) : null,
      ],
    );
  });
}
