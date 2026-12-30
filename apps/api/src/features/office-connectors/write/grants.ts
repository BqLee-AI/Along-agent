import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type {
  OfficeWriteGrantStatus,
  OfficeWritePurpose,
  OfficeWritePurposeStatus,
  OfficeWriteStatusResponse,
} from '@along/contracts';
import { withOwnerTransaction, withSessionClient } from '../../../db/transaction.js';
import { recordSecurityAuditEvent } from '../../../platform/audit/security-audit.js';
import { forbidden } from '../../../platform/errors.js';
import { lockViewerAccess } from '../../identity/public.js';
import { decryptCredential, encryptCredential } from '../../model-providers/public.js';
import {
  officeWriteGrantPurpose,
  officeWriteIdentityLockKey,
  officeWriteRefreshLockKey,
} from '../credential-bindings.js';
import type { TokenGrant } from '../feishu/user-oauth.js';
import type { FeishuConfig } from '../learning/feishu.js';
import type { Viewer } from '../learning/grant-store.js';
import { FeishuWriteError, writeScopes, type FeishuWriteClient } from './feishu-write.js';

export class LocalWriteAccessChanged extends Error {
  constructor() {
    super('Office write access changed');
  }
}

export interface OfficeWriteGrantRow {
  owner_id: string;
  purpose: OfficeWritePurpose;
  connection_id: string;
  grant_revision: string;
  authorization_revision: string | null;
  authorization_app_id: string | null;
  app_id: string | null;
  open_id: string | null;
  display_name: string | null;
  scopes: string[];
  access_ciphertext: string | null;
  refresh_ciphertext: string | null;
  access_expires_at: Date | null;
  refresh_expires_at: Date | null;
  status: OfficeWriteGrantStatus;
  updated_at: Date;
  access_valid?: boolean;
  refresh_valid?: boolean;
}

export interface PreparedWriteToken {
  accessToken: string;
  appId: string;
  openId: string;
  connectionId: string;
  grantRevision: string;
}

const grantProjection = `owner_id,purpose,connection_id,grant_revision,authorization_revision,authorization_app_id,
  app_id,open_id,display_name,scopes,access_ciphertext,refresh_ciphertext,access_expires_at,refresh_expires_at,
  status,updated_at,
  access_expires_at > clock_timestamp() + interval '60 seconds' AS access_valid,
  refresh_expires_at > clock_timestamp() AS refresh_valid`;

export async function lockWriteIdentity(client: PoolClient, ownerId: string): Promise<void> {
  await client.query(
    'SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',
    officeWriteIdentityLockKey(ownerId),
  );
}

export async function readWriteGrant(
  client: PoolClient,
  ownerId: string,
  purpose: OfficeWritePurpose,
  forUpdate = false,
): Promise<OfficeWriteGrantRow | undefined> {
  const { rows } = await client.query<OfficeWriteGrantRow>(
    `SELECT ${grantProjection} FROM office_write_grants WHERE owner_id=$1 AND purpose=$2${forUpdate ? ' FOR UPDATE' : ''}`,
    [ownerId, purpose],
  );
  return rows[0];
}

export interface ActiveCalendarWriteGrantOption {
  connectionId: string;
  grantRevision: string;
  displayName: string | null;
}

export async function hasActiveCalendarWriteGrant(
  client: PoolClient,
  ownerId: string,
): Promise<boolean> {
  const { rowCount } = await client.query(
    `SELECT 1 FROM office_write_grants
     WHERE owner_id = $1 AND purpose = 'calendar_write' AND status = 'connected'
       AND access_ciphertext IS NOT NULL AND refresh_ciphertext IS NOT NULL
       AND refresh_expires_at > clock_timestamp() LIMIT 1`,
    [ownerId],
  );
  return Boolean(rowCount);
}

export async function readActiveCalendarWriteGrant(
  client: PoolClient,
  ownerId: string,
): Promise<ActiveCalendarWriteGrantOption | null> {
  const { rows } = await client.query<{
    connection_id: string;
    grant_revision: string;
    display_name: string | null;
  }>(
    `SELECT connection_id, grant_revision, display_name
     FROM office_write_grants
     WHERE owner_id = $1 AND purpose = 'calendar_write' AND status = 'connected'
       AND access_ciphertext IS NOT NULL AND refresh_ciphertext IS NOT NULL
       AND refresh_expires_at > clock_timestamp()
     LIMIT 1`,
    [ownerId],
  );
  const row = rows[0];
  return row
    ? {
        connectionId: row.connection_id,
        grantRevision: row.grant_revision,
        displayName: row.display_name,
      }
    : null;
}

export async function assertCalendarWriteGrant(
  client: PoolClient,
  ownerId: string,
  connectionId: string,
  grantRevision: string,
): Promise<boolean> {
  const { rowCount } = await client.query(
    `SELECT 1 FROM office_write_grants
     WHERE owner_id = $1 AND purpose = 'calendar_write' AND connection_id = $2
       AND grant_revision = $3 AND status = 'connected'
       AND access_ciphertext IS NOT NULL AND refresh_ciphertext IS NOT NULL
       AND refresh_expires_at > clock_timestamp()
     FOR SHARE`,
    [ownerId, connectionId, grantRevision],
  );
  return Boolean(rowCount);
}

export async function reserveWriteAuthorization(
  client: PoolClient,
  viewer: Viewer,
  purpose: OfficeWritePurpose,
  authRevision: string,
  appId: string,
): Promise<{ grantRevision: string; startedAt: Date }> {
  if (!(await lockViewerAccess(client, viewer.ownerId, viewer.sessionId))) throw forbidden();
  const {
    rows: [reservation],
  } = await client.query<{ grant_revision: string; started_at: Date }>(
    `INSERT INTO office_write_grants(owner_id,purpose,authorization_revision,authorization_app_id)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (owner_id,purpose) DO UPDATE
       SET authorization_revision=EXCLUDED.authorization_revision,
           authorization_app_id=EXCLUDED.authorization_app_id,
           updated_at=clock_timestamp()
     RETURNING grant_revision,clock_timestamp() AS started_at`,
    [viewer.ownerId, purpose, authRevision, appId],
  );
  return { grantRevision: reservation!.grant_revision, startedAt: reservation!.started_at };
}

/**
 * Commit a newly authorized Feishu write grant. Always rotates `grant_revision` so
 * the DB trigger permits transitioning from any prior state and prior approvals cannot
 * silently adopt the new credential generation.
 */
export async function admitWriteGrant(
  client: PoolClient,
  config: FeishuConfig,
  viewer: Viewer,
  purpose: OfficeWritePurpose,
  expectedAuthRevision: string,
  expectedAppId: string,
  grant: TokenGrant,
  identity: { open_id: string; name: string },
): Promise<OfficeWriteGrantRow | null> {
  const nextGrantRevision = randomUUID();
  const {
    rows: [target],
  } = await client.query<{ connection_id: string }>(
    `SELECT connection_id FROM office_write_grants
     WHERE owner_id=$1 AND purpose=$2 AND authorization_revision=$3 AND authorization_app_id=$4`,
    [viewer.ownerId, purpose, expectedAuthRevision, expectedAppId],
  );
  if (!target) return null;
  const accessCiphertext = encryptCredential(
    config.key,
    viewer.ownerId,
    officeWriteGrantPurpose(
      config.appId,
      purpose,
      target.connection_id,
      nextGrantRevision,
      identity.open_id,
      'access',
    ),
    grant.access_token,
  );
  const refreshCiphertext = encryptCredential(
    config.key,
    viewer.ownerId,
    officeWriteGrantPurpose(
      config.appId,
      purpose,
      target.connection_id,
      nextGrantRevision,
      identity.open_id,
      'refresh',
    ),
    grant.refresh_token,
  );
  const {
    rows: [saved],
  } = await client.query<OfficeWriteGrantRow>(
    `UPDATE office_write_grants
     SET grant_revision=$4,
         app_id=$5,
         open_id=$6,
         display_name=$7,
         scopes=$8,
         access_ciphertext=$9,
         refresh_ciphertext=$10,
         access_expires_at=clock_timestamp()+make_interval(secs=>$11),
         refresh_expires_at=clock_timestamp()+make_interval(secs=>$12),
         status='connected',
         updated_at=clock_timestamp()
     WHERE owner_id=$1 AND purpose=$2
       AND authorization_revision=$3 AND authorization_app_id=$5
     RETURNING ${grantProjection}`,
    [
      viewer.ownerId,
      purpose,
      expectedAuthRevision,
      nextGrantRevision,
      config.appId,
      identity.open_id,
      identity.name,
      [...writeScopes[purpose]],
      accessCiphertext,
      refreshCiphertext,
      grant.expires_in,
      grant.refresh_token_expires_in,
    ],
  );
  if (saved) {
    await recordSecurityAuditEvent(client, {
      eventType: 'credential.feishu',
      outcome: 'succeeded',
      ownerId: viewer.ownerId,
      actorId: viewer.ownerId,
      resourceType: 'office_write_grant',
      resourceId: saved.connection_id,
      metadata: { purpose, action: 'connect' },
    });
  }
  return saved ?? null;
}

export interface OfficeWriteGrantStore {
  status(viewer: Viewer): Promise<OfficeWriteStatusResponse>;
  /**
   * Called strictly BEFORE permit commit, OUTSIDE any PG write transaction.
   * Refreshes access token under `officeWriteRefreshLockKey` if nearing expiry,
   * preserving `grant_revision`, and clears credentials if upstream revokes/denies.
   */
  preRefreshForExecution(
    ownerId: string,
    purpose: OfficeWritePurpose,
    expectedConnectionId: string,
    expectedGrantRevision: string,
  ): Promise<PreparedWriteToken>;
  /**
   * Best-effort invalidation AFTER a single dispatched write returns `reconnect` or
   * `permission_denied`. Clears ciphertexts and transitions `connected -> status`.
   * NEVER refreshes or retries the write operation.
   */
  invalidateAfterDispatch(
    ownerId: string,
    purpose: OfficeWritePurpose,
    expectedGrantRevision: string,
    reason: 'reconnect' | 'permission_denied',
  ): Promise<void>;
  disconnect(
    viewer: Viewer,
    purpose: OfficeWritePurpose,
  ): Promise<{ upstreamRevoked: boolean | null }>;
}

export function createOfficeWriteGrantStore(
  pool: Pool,
  config: FeishuConfig | null,
  client: FeishuWriteClient | null,
): OfficeWriteGrantStore {
  async function status(viewer: Viewer): Promise<OfficeWriteStatusResponse> {
    const rows = await withOwnerTransaction(pool, viewer.ownerId, async (db) => {
      if (!(await lockViewerAccess(db, viewer.ownerId, viewer.sessionId))) throw forbidden();
      const { rows } = await db.query<OfficeWriteGrantRow>(
        `SELECT ${grantProjection} FROM office_write_grants WHERE owner_id=$1`,
        [viewer.ownerId],
      );
      return rows;
    });
    const byPurpose = new Map(rows.map((r) => [r.purpose, r]));
    const purposes: OfficeWritePurposeStatus[] = (
      ['calendar_write', 'document_write'] as const
    ).map((purpose) => {
      const row = byPurpose.get(purpose);
      if (!row) {
        return {
          purpose,
          status: 'disconnected',
          connectionId: null,
          grantRevision: null,
          displayName: null,
          scopes: [],
          updatedAt: null,
        };
      }
      return {
        purpose,
        status: row.status === 'connected' && !row.refresh_valid ? 'reconnect' : row.status,
        connectionId: row.connection_id,
        grantRevision: row.grant_revision,
        displayName: row.display_name,
        scopes: row.scopes,
        updatedAt: row.updated_at.toISOString(),
      };
    });
    return { ownerId: viewer.ownerId, configured: Boolean(config && client), purposes };
  }

  async function invalidateRowWithDb(
    db: Pool | PoolClient,
    ownerId: string,
    purpose: OfficeWritePurpose,
    expectedGrantRevision: string,
    reason: 'reconnect' | 'permission_denied',
  ): Promise<void> {
    // Transition connected -> reconnect | permission_denied and clear credentials (B3 trigger invariant).
    await withOwnerTransaction(db, ownerId, async (tx) => {
      await tx.query(
        `UPDATE office_write_grants
         SET status=$4,
             access_ciphertext=NULL,
             refresh_ciphertext=NULL,
             access_expires_at=NULL,
             refresh_expires_at=NULL,
             updated_at=clock_timestamp()
         WHERE owner_id=$1 AND purpose=$2 AND grant_revision=$3 AND status='connected'`,
        [ownerId, purpose, expectedGrantRevision, reason],
      );
    }).catch(() => undefined);
  }

  async function invalidateRow(
    ownerId: string,
    purpose: OfficeWritePurpose,
    expectedGrantRevision: string,
    reason: 'reconnect' | 'permission_denied',
  ): Promise<void> {
    await invalidateRowWithDb(pool, ownerId, purpose, expectedGrantRevision, reason);
  }

  async function preRefreshForExecution(
    ownerId: string,
    purpose: OfficeWritePurpose,
    expectedConnectionId: string,
    expectedGrantRevision: string,
  ): Promise<PreparedWriteToken> {
    if (!config || !client) throw new LocalWriteAccessChanged();
    const lockKey = officeWriteRefreshLockKey(ownerId.toLowerCase(), purpose);
    return withSessionClient(pool, async (sessionDb, markClean) => {
      await sessionDb.query('SELECT pg_advisory_lock(hashtext($1),hashtext($2))', lockKey);
      try {
        // P2-01: reuse `sessionDb` for all short transactions while holding the advisory lock
        // so a saturated pool can never deadlock or lose a rotated single-use refresh token.
        const row = await withOwnerTransaction(sessionDb, ownerId, async (tx) => {
          const {
            rows: [found],
          } = await tx.query<OfficeWriteGrantRow>(
            `SELECT ${grantProjection} FROM office_write_grants WHERE owner_id=$1 AND purpose=$2`,
            [ownerId, purpose],
          );
          return found;
        });
        if (
          !row ||
          row.status !== 'connected' ||
          row.connection_id.toLowerCase() !== expectedConnectionId.toLowerCase() ||
          row.grant_revision.toLowerCase() !== expectedGrantRevision.toLowerCase() ||
          row.app_id !== config.appId ||
          !row.open_id ||
          !row.access_ciphertext ||
          !row.refresh_ciphertext ||
          !row.refresh_valid
        ) {
          throw new LocalWriteAccessChanged();
        }
        const openId = row.open_id;
        if (row.access_valid) {
          const accessToken = decryptCredential(
            config.key,
            ownerId,
            officeWriteGrantPurpose(
              config.appId,
              purpose,
              row.connection_id,
              row.grant_revision,
              openId,
              'access',
            ),
            row.access_ciphertext,
          );
          return {
            accessToken,
            appId: row.app_id,
            openId,
            connectionId: row.connection_id,
            grantRevision: row.grant_revision,
          };
        }

        // Refresh OUTSIDE any PG write transaction while holding only the dedicated advisory lock.
        const refreshToken = decryptCredential(
          config.key,
          ownerId,
          officeWriteGrantPurpose(
            config.appId,
            purpose,
            row.connection_id,
            row.grant_revision,
            openId,
            'refresh',
          ),
          row.refresh_ciphertext,
        );
        let refreshed: TokenGrant;
        try {
          refreshed = await client.refresh(purpose, refreshToken);
        } catch (error) {
          if (error instanceof FeishuWriteError) {
            if (error.reason === 'reconnect') {
              await invalidateRowWithDb(
                sessionDb,
                ownerId,
                purpose,
                expectedGrantRevision,
                'reconnect',
              );
            } else if (error.reason === 'missing_scope' || error.reason === 'permission_denied') {
              await invalidateRowWithDb(
                sessionDb,
                ownerId,
                purpose,
                expectedGrantRevision,
                'permission_denied',
              );
            }
          }
          throw error;
        }

        const nextAccess = encryptCredential(
          config.key,
          ownerId,
          officeWriteGrantPurpose(
            config.appId,
            purpose,
            row.connection_id,
            row.grant_revision,
            openId,
            'access',
          ),
          refreshed.access_token,
        );
        const nextRefresh = encryptCredential(
          config.key,
          ownerId,
          officeWriteGrantPurpose(
            config.appId,
            purpose,
            row.connection_id,
            row.grant_revision,
            openId,
            'refresh',
          ),
          refreshed.refresh_token,
        );
        // Preserve `grant_revision` on pure token refresh; fence on old access_ciphertext and status='connected'.
        const updated = await withOwnerTransaction(sessionDb, ownerId, async (tx) => {
          const {
            rows: [saved],
          } = await tx.query<OfficeWriteGrantRow>(
            `UPDATE office_write_grants
             SET access_ciphertext=$5,
                 refresh_ciphertext=$6,
                 access_expires_at=clock_timestamp()+make_interval(secs=>$7),
                 refresh_expires_at=clock_timestamp()+make_interval(secs=>$8),
                 updated_at=clock_timestamp()
             WHERE owner_id=$1 AND purpose=$2 AND grant_revision=$3
               AND status='connected' AND app_id=$4 AND access_ciphertext=$9
             RETURNING ${grantProjection}`,
            [
              ownerId,
              purpose,
              expectedGrantRevision,
              config.appId,
              nextAccess,
              nextRefresh,
              refreshed.expires_in,
              refreshed.refresh_token_expires_in,
              row.access_ciphertext,
            ],
          );
          return saved;
        });
        if (!updated) throw new LocalWriteAccessChanged();
        return {
          accessToken: refreshed.access_token,
          appId: updated.app_id!,
          openId: updated.open_id!,
          connectionId: updated.connection_id,
          grantRevision: updated.grant_revision,
        };
      } finally {
        const unlocked = await sessionDb
          .query<{ pg_advisory_unlock: boolean }>(
            'SELECT pg_advisory_unlock(hashtext($1),hashtext($2))',
            lockKey,
          )
          .then((r) => r.rows[0]?.pg_advisory_unlock === true)
          .catch(() => false);
        if (unlocked) markClean();
      }
    });
  }

  async function disconnect(
    viewer: Viewer,
    purpose: OfficeWritePurpose,
  ): Promise<{ upstreamRevoked: boolean | null }> {
    const revokedToken = await withOwnerTransaction(pool, viewer.ownerId, async (db) => {
      if (!(await lockViewerAccess(db, viewer.ownerId, viewer.sessionId))) throw forbidden();
      await lockWriteIdentity(db, viewer.ownerId);
      const row = await readWriteGrant(db, viewer.ownerId, purpose, true);
      await db.query('DELETE FROM office_write_oauth WHERE owner_id=$1 AND purpose=$2', [
        viewer.ownerId,
        purpose,
      ]);
      await db.query('DELETE FROM office_write_device_attempts WHERE owner_id=$1 AND purpose=$2', [
        viewer.ownerId,
        purpose,
      ]);
      if (!row) return null;
      const tokenToRevoke =
        config && row.app_id === config.appId && row.open_id && row.access_ciphertext
          ? (() => {
              try {
                return decryptCredential(
                  config.key,
                  viewer.ownerId,
                  officeWriteGrantPurpose(
                    config.appId,
                    purpose,
                    row.connection_id,
                    row.grant_revision,
                    row.open_id,
                    'access',
                  ),
                  row.access_ciphertext,
                );
              } catch {
                return null;
              }
            })()
          : null;
      // Rotate grant_revision and clear both ciphertexts so no worker or old approval can revive it.
      await db.query(
        `UPDATE office_write_grants
         SET status='disconnected',
             grant_revision=$3,
             authorization_revision=NULL,
             authorization_app_id=NULL,
             app_id=NULL,
             open_id=NULL,
             display_name=NULL,
             scopes='{}',
             access_ciphertext=NULL,
             refresh_ciphertext=NULL,
             access_expires_at=NULL,
             refresh_expires_at=NULL,
             updated_at=clock_timestamp()
         WHERE owner_id=$1 AND purpose=$2`,
        [viewer.ownerId, purpose, randomUUID()],
      );
      await recordSecurityAuditEvent(db, {
        eventType: 'credential.feishu',
        outcome: 'succeeded',
        ownerId: viewer.ownerId,
        actorId: viewer.ownerId,
        resourceType: 'office_write_grant',
        resourceId: row.connection_id,
        metadata: { purpose, action: 'disconnect' },
      });
      return tokenToRevoke;
    });
    if (!revokedToken || !client) return { upstreamRevoked: null };
    try {
      await client.revoke(revokedToken);
      return { upstreamRevoked: true };
    } catch {
      return { upstreamRevoked: false };
    }
  }

  return {
    status,
    preRefreshForExecution,
    invalidateAfterDispatch: invalidateRow,
    disconnect,
  };
}
