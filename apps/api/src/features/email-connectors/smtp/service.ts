import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type {
  EmailWriteGrantErrorCode,
  EmailWriteGrantView,
  EmailWriteTlsMode,
} from '@along/contracts';
import { withOwnerTransaction } from '../../../db/transaction.js';
import { recordSecurityAuditEvent } from '../../../platform/audit/security-audit.js';
import {
  ApplicationError,
  isUuid,
  notFound,
  notReady,
  stateConflict,
  unauthorized,
  validationError,
} from '../../../platform/errors.js';
import { lockViewerAccess } from '../../identity/public.js';
import { lockOwner } from '../../model-providers/public.js';
import { normalizeEmailAddressIdentity } from '../crypto.js';
import { EmailProviderError } from '../provider.js';
import {
  emailCredentialKey,
  openEmailWriteCredential,
  sealEmailWriteCredential,
} from './crypto.js';

export interface EmailActor {
  ownerId: string;
  sessionId: string;
}
import { probeSmtpConnection } from './client.js';
import { productionSmtpTransport, type SmtpTransport } from '../transport.js';

export interface EmailWriteGrantRow {
  owner_id: string;
  connection_id: string;
  purpose: 'email_send';
  sender_address: string;
  smtp_host: string;
  smtp_port: number;
  tls_mode: EmailWriteTlsMode;
  credential_ciphertext: string | null;
  status: 'connected' | 'revoked';
  revision: string;
  write_grant_revision: string;
  last_verified_at: Date | null;
  last_error_code: EmailWriteGrantErrorCode | null;
  revoked_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export type ProbeEmailWriteInput =
  | {
      mode: 'credentials';
      senderAddress: string;
      smtpHost: string;
      smtpPort: number;
      tlsMode: EmailWriteTlsMode;
      password: string;
    }
  | {
      mode: 'saved';
      revision: string;
    };

export interface UpsertEmailWriteInput {
  revision?: string;
  senderAddress: string;
  smtpHost: string;
  smtpPort: number;
  tlsMode: EmailWriteTlsMode;
  credential: { action: 'keep' } | { action: 'replace'; password: string };
}

export interface EmailWriteService {
  getByConnectionIds(
    client: PoolClient,
    ownerId: string,
    connectionIds: readonly string[],
  ): Promise<Map<string, EmailWriteGrantView>>;
  probe(
    actor: EmailActor,
    connectionId: string,
    input: ProbeEmailWriteInput,
  ): Promise<{ ok: true }>;
  upsert(
    actor: EmailActor,
    connectionId: string,
    input: UpsertEmailWriteInput,
  ): Promise<EmailWriteGrantView>;
  revoke(
    actor: EmailActor,
    connectionId: string,
    revision: string,
  ): Promise<{ revoked: true; connectionId: string }>;
}

function toView(row: EmailWriteGrantRow): EmailWriteGrantView {
  return {
    connectionId: row.connection_id,
    purpose: 'email_send',
    senderAddress: row.sender_address,
    smtpHost: row.smtp_host,
    smtpPort: row.smtp_port,
    tlsMode: row.tls_mode,
    hasCredential: Boolean(row.credential_ciphertext),
    status: row.status,
    revision: row.revision,
    writeGrantRevision: row.write_grant_revision,
    lastVerifiedAt: row.last_verified_at?.toISOString() ?? null,
    lastErrorCode: row.last_error_code,
    updatedAt: row.updated_at.toISOString(),
  };
}

function requireKey(): Buffer {
  try {
    return emailCredentialKey();
  } catch {
    throw notReady('SMTP 凭据加密密钥暂不可用。');
  }
}

function mapSmtpError(error: unknown): never {
  if (!(error instanceof EmailProviderError)) throw error;
  switch (error.code) {
    case 'invalid_config':
      throw validationError(error.message);
    case 'blocked_address':
      throw new ApplicationError(400, 'VALIDATION_ERROR', error.message, {
        reason: 'EMAIL_BLOCKED_ADDRESS',
      });
    case 'authentication':
      throw stateConflict(error.message, { reason: 'SMTP_AUTH_FAILED' });
    case 'tls':
      throw stateConflict(error.message, { reason: 'SMTP_TLS_FAILED' });
    case 'timeout':
      throw new ApplicationError(503, 'NOT_READY', error.message, { reason: 'SMTP_TIMEOUT' });
    case 'connection':
    case 'protocol':
    default:
      throw new ApplicationError(503, 'NOT_READY', error.message, {
        reason: 'SMTP_CONNECTION_FAILED',
      });
  }
}

function persistedErrorCode(error: unknown): EmailWriteGrantErrorCode | null {
  if (!(error instanceof EmailProviderError)) return null;
  if (
    error.code === 'authentication' ||
    error.code === 'timeout' ||
    error.code === 'tls' ||
    error.code === 'connection' ||
    error.code === 'blocked_address' ||
    error.code === 'protocol'
  ) {
    return error.code;
  }
  return null;
}

/**
 * Shared transaction helper to revoke an email_write_grants row atomically
 * (e.g. full disconnect, identity change, or independent SMTP revoke).
 */
export async function revokeEmailWriteGrantInTx(
  client: PoolClient,
  ownerId: string,
  connectionId: string,
  reason: 'revoke' | 'full_disconnect' | 'identity_changed',
): Promise<boolean> {
  const { rowCount } = await client.query(
    `UPDATE email_write_grants
     SET status = 'revoked',
         credential_ciphertext = NULL,
         revoked_at = clock_timestamp(),
         revision = $3,
         write_grant_revision = $4,
         updated_at = clock_timestamp()
     WHERE owner_id = $1 AND connection_id = $2 AND purpose = 'email_send' AND status = 'connected'`,
    [ownerId, connectionId, randomUUID(), randomUUID()],
  );
  if ((rowCount ?? 0) > 0) {
    await recordSecurityAuditEvent(client, {
      eventType: 'credential.email',
      outcome: 'succeeded',
      ownerId,
      actorId: ownerId,
      resourceType: 'email_write_grant',
      resourceId: connectionId,
      metadata: { action: reason },
    });
    return true;
  }
  return false;
}

export async function loadEmailWriteGrantViews(
  client: PoolClient,
  ownerId: string,
  connectionIds: readonly string[],
): Promise<Map<string, EmailWriteGrantView>> {
  const byConn = new Map<string, EmailWriteGrantView>();
  if (!connectionIds.length) return byConn;
  const { rows } = await client.query<EmailWriteGrantRow>(
    `SELECT * FROM email_write_grants
     WHERE owner_id = $1 AND connection_id = ANY($2::uuid[]) AND purpose = 'email_send'`,
    [ownerId, connectionIds],
  );
  for (const row of rows) {
    byConn.set(row.connection_id, toView(row));
  }
  return byConn;
}

export function createEmailWriteService(
  pool: Pool,
  deps: { transport?: SmtpTransport } = {},
): EmailWriteService {
  const transport = deps.transport ?? productionSmtpTransport;

  async function loadParentConnection(
    client: PoolClient,
    ownerId: string,
    connectionId: string,
    forUpdate = false,
  ): Promise<{
    id: string;
    email_address: string;
    status: 'connected' | 'revoked';
    revision: string;
  }> {
    if (!isUuid(connectionId)) throw notFound('找不到该邮箱连接。');
    const {
      rows: [row],
    } = await client.query<{
      id: string;
      email_address: string;
      status: 'connected' | 'revoked';
      revision: string;
    }>(
      `SELECT id, email_address, status, revision FROM email_connections
       WHERE owner_id = $1 AND id = $2${forUpdate ? ' FOR UPDATE' : ''}`,
      [ownerId, connectionId],
    );
    if (!row) throw notFound('找不到该邮箱连接。');
    return row;
  }

  return {
    getByConnectionIds: loadEmailWriteGrantViews,

    async probe(actor, connectionId, input) {
      if (!isUuid(connectionId)) throw notFound('找不到该邮箱连接。');
      let target: {
        senderAddress: string;
        smtpHost: string;
        smtpPort: number;
        tlsMode: EmailWriteTlsMode;
        password: string;
        savedRevision?: string;
      };
      if (input.mode === 'credentials') {
        const sender = await withOwnerTransaction(pool, actor.ownerId, async (client) => {
          if (!(await lockViewerAccess(client, actor.ownerId, actor.sessionId)))
            throw unauthorized('会话已失效，请重新登录。');
          return loadParentConnection(client, actor.ownerId, connectionId);
        });
        if (
          normalizeEmailAddressIdentity(input.senderAddress) !==
          normalizeEmailAddressIdentity(sender.email_address)
        ) {
          throw new ApplicationError(
            400,
            'VALIDATION_ERROR',
            '发件身份必须与所属邮箱连接的地址一致。',
            {
              reason: 'SMTP_IDENTITY_MISMATCH',
            },
          );
        }
        target = {
          senderAddress: normalizeEmailAddressIdentity(input.senderAddress),
          smtpHost: input.smtpHost.trim().toLowerCase(),
          smtpPort: input.smtpPort,
          tlsMode: input.tlsMode,
          password: input.password,
        };
      } else {
        target = await withOwnerTransaction(pool, actor.ownerId, async (client) => {
          if (!(await lockViewerAccess(client, actor.ownerId, actor.sessionId)))
            throw unauthorized('会话已失效，请重新登录。');
          await loadParentConnection(client, actor.ownerId, connectionId);
          const {
            rows: [row],
          } = await client.query<EmailWriteGrantRow>(
            `SELECT * FROM email_write_grants
             WHERE owner_id = $1 AND connection_id = $2 AND purpose = 'email_send' AND status = 'connected'`,
            [actor.ownerId, connectionId],
          );
          if (!row || !row.credential_ciphertext) throw notFound('未配置有效的 SMTP 发信授权。');
          if (row.revision !== input.revision) {
            throw stateConflict('SMTP 发信配置已变更，请刷新后重试。', {
              reason: 'EMAIL_WRITE_GRANT_CHANGED',
            });
          }
          const key = requireKey();
          let password: string;
          try {
            password = openEmailWriteCredential(
              key,
              {
                ownerId: actor.ownerId,
                connectionId: row.connection_id,
                purpose: 'email_send',
                senderAddress: row.sender_address,
                smtpHost: row.smtp_host,
                smtpPort: row.smtp_port,
                tlsMode: row.tls_mode,
              },
              row.credential_ciphertext,
            );
          } catch {
            throw notReady('SMTP 凭据解密失败，请重新填写授权码。');
          }
          return {
            senderAddress: row.sender_address,
            smtpHost: row.smtp_host,
            smtpPort: row.smtp_port,
            tlsMode: row.tls_mode,
            password,
            savedRevision: row.revision,
          };
        });
      }

      try {
        await probeSmtpConnection(target, { transport });
      } catch (error) {
        if (target.savedRevision) {
          const code = persistedErrorCode(error);
          if (code) {
            await withOwnerTransaction(pool, actor.ownerId, async (client) => {
              await client.query(
                `UPDATE email_write_grants
                 SET last_error_code = $4, updated_at = clock_timestamp()
                 WHERE owner_id = $1 AND connection_id = $2 AND purpose = 'email_send' AND revision = $3`,
                [actor.ownerId, connectionId, target.savedRevision, code],
              );
            });
          }
        }
        mapSmtpError(error);
      }

      if (target.savedRevision) {
        await withOwnerTransaction(pool, actor.ownerId, async (client) => {
          await client.query(
            `UPDATE email_write_grants
             SET last_verified_at = clock_timestamp(), last_error_code = NULL, updated_at = clock_timestamp()
             WHERE owner_id = $1 AND connection_id = $2 AND purpose = 'email_send' AND revision = $3`,
            [actor.ownerId, connectionId, target.savedRevision],
          );
        });
      }
      return { ok: true };
    },

    async upsert(actor, connectionId, input) {
      if (!isUuid(connectionId)) throw notFound('找不到该邮箱连接。');
      const normalizedSender = normalizeEmailAddressIdentity(input.senderAddress);
      const normalizedHost = input.smtpHost.trim().toLowerCase();

      const preflight = await withOwnerTransaction(pool, actor.ownerId, async (client) => {
        if (!(await lockViewerAccess(client, actor.ownerId, actor.sessionId)))
          throw unauthorized('会话已失效，请重新登录。');
        const parent = await loadParentConnection(client, actor.ownerId, connectionId);
        if (normalizedSender !== normalizeEmailAddressIdentity(parent.email_address)) {
          throw new ApplicationError(
            400,
            'VALIDATION_ERROR',
            '发件身份必须与所属邮箱连接的地址一致。',
            {
              reason: 'SMTP_IDENTITY_MISMATCH',
            },
          );
        }
        const {
          rows: [existing],
        } = await client.query<EmailWriteGrantRow>(
          `SELECT * FROM email_write_grants
           WHERE owner_id = $1 AND connection_id = $2 AND purpose = 'email_send'`,
          [actor.ownerId, connectionId],
        );
        // P1-01: allow SMTP upsert only when the parent read connection is connected OR an
        // existing SMTP write row is itself still connected. A revoked write row must never
        // reactivate a fully disconnected connection (bypassing disconnect and quota).
        if (parent.status !== 'connected' && (!existing || existing.status !== 'connected')) {
          throw stateConflict('邮箱连接已断开，无法启用 SMTP 发信授权。', {
            reason: 'EMAIL_CONNECTION_CHANGED',
          });
        }
        if (existing) {
          // When a write grant row already exists (connected or revoked), callers must
          // explicitly supply its matching revision to prevent stale overwrites.
          if (!input.revision || existing.revision !== input.revision) {
            throw stateConflict('SMTP 发信配置已变更，请刷新后重试。', {
              reason: 'EMAIL_WRITE_GRANT_CHANGED',
            });
          }
        }
        const targetChanged =
          !existing ||
          existing.status !== 'connected' ||
          normalizeEmailAddressIdentity(existing.sender_address) !== normalizedSender ||
          existing.smtp_host.trim().toLowerCase() !== normalizedHost ||
          existing.smtp_port !== input.smtpPort ||
          existing.tls_mode !== input.tlsMode;

        if (targetChanged && input.credential.action !== 'replace') {
          throw new ApplicationError(
            400,
            'VALIDATION_ERROR',
            '启用发信或修改发件身份、主机、端口、加密模式时，必须填写新的 SMTP 授权码。',
            { reason: 'EMAIL_TARGET_CHANGE_REQUIRES_CREDENTIAL' },
          );
        }
        const key = input.credential.action === 'replace' ? requireKey() : null;
        return {
          existing,
          parentRevision: parent.revision,
          parentStatus: parent.status,
          targetChanged,
          key,
        };
      });

      let passwordForProbe: string | null = null;
      if (input.credential.action === 'replace') {
        passwordForProbe = input.credential.password;
      } else if (preflight.existing?.credential_ciphertext) {
        const key = requireKey();
        passwordForProbe = openEmailWriteCredential(
          key,
          {
            ownerId: actor.ownerId,
            connectionId,
            purpose: 'email_send',
            senderAddress: preflight.existing.sender_address,
            smtpHost: preflight.existing.smtp_host,
            smtpPort: preflight.existing.smtp_port,
            tlsMode: preflight.existing.tls_mode,
          },
          preflight.existing.credential_ciphertext,
        );
      }
      if (!passwordForProbe) {
        throw validationError('请填写 SMTP 授权码。');
      }

      try {
        await probeSmtpConnection(
          {
            senderAddress: normalizedSender,
            smtpHost: normalizedHost,
            smtpPort: input.smtpPort,
            tlsMode: input.tlsMode,
            password: passwordForProbe,
          },
          { transport },
        );
      } catch (error) {
        mapSmtpError(error);
      }

      return withOwnerTransaction(pool, actor.ownerId, async (client) => {
        if (!(await lockViewerAccess(client, actor.ownerId, actor.sessionId)))
          throw unauthorized('会话已失效，请重新登录。');
        await lockOwner(client, actor.ownerId);
        const parent = await loadParentConnection(client, actor.ownerId, connectionId, true);
        // P1-01: re-verify parent revision & status after probe so a concurrent full disconnect,
        // read disable, or identity update always wins over an in-flight SMTP upsert.
        if (
          parent.revision !== preflight.parentRevision ||
          parent.status !== preflight.parentStatus ||
          normalizedSender !== normalizeEmailAddressIdentity(parent.email_address)
        ) {
          throw stateConflict('所属邮箱连接在保存期间发生变更，请刷新后重试。', {
            reason: 'EMAIL_CONNECTION_CHANGED',
          });
        }
        const {
          rows: [locked],
        } = await client.query<EmailWriteGrantRow>(
          `SELECT * FROM email_write_grants
           WHERE owner_id = $1 AND connection_id = $2 AND purpose = 'email_send' FOR UPDATE`,
          [actor.ownerId, connectionId],
        );
        if (Boolean(locked) !== Boolean(preflight.existing)) {
          throw stateConflict('SMTP 发信配置在保存期间发生变更，请刷新后重试。', {
            reason: 'EMAIL_WRITE_GRANT_CHANGED',
          });
        }
        if (
          locked &&
          preflight.existing &&
          (locked.revision !== preflight.existing.revision ||
            locked.status !== preflight.existing.status)
        ) {
          throw stateConflict('SMTP 发信配置在保存期间发生变更，请刷新后重试。', {
            reason: 'EMAIL_WRITE_GRANT_CHANGED',
          });
        }
        if (parent.status !== 'connected' && (!locked || locked.status !== 'connected')) {
          throw stateConflict('邮箱连接已断开，无法启用 SMTP 发信授权。', {
            reason: 'EMAIL_CONNECTION_CHANGED',
          });
        }

        const rotateWriteGrant = preflight.targetChanged || input.credential.action === 'replace';
        const nextRevision = randomUUID();
        const nextWriteGrantRevision =
          locked && !rotateWriteGrant ? locked.write_grant_revision : randomUUID();
        const nextCiphertext =
          input.credential.action === 'replace'
            ? sealEmailWriteCredential(
                preflight.key ?? requireKey(),
                {
                  ownerId: actor.ownerId,
                  connectionId,
                  purpose: 'email_send',
                  senderAddress: normalizedSender,
                  smtpHost: normalizedHost,
                  smtpPort: input.smtpPort,
                  tlsMode: input.tlsMode,
                },
                input.credential.password,
              )
            : locked!.credential_ciphertext!;

        const {
          rows: [saved],
        } = await client.query<EmailWriteGrantRow>(
          `INSERT INTO email_write_grants(
             owner_id, connection_id, purpose, sender_address, smtp_host, smtp_port, tls_mode,
             credential_ciphertext, status, revision, write_grant_revision,
             last_verified_at, last_error_code, revoked_at, updated_at
           )
           VALUES($1, $2, 'email_send', $3, $4, $5, $6, $7, 'connected', $8, $9, clock_timestamp(), NULL, NULL, clock_timestamp())
           ON CONFLICT (owner_id, connection_id, purpose) DO UPDATE
           SET sender_address = EXCLUDED.sender_address,
               smtp_host = EXCLUDED.smtp_host,
               smtp_port = EXCLUDED.smtp_port,
               tls_mode = EXCLUDED.tls_mode,
               credential_ciphertext = EXCLUDED.credential_ciphertext,
               status = 'connected',
               revision = EXCLUDED.revision,
               write_grant_revision = EXCLUDED.write_grant_revision,
               last_verified_at = clock_timestamp(),
               last_error_code = NULL,
               revoked_at = NULL,
               updated_at = clock_timestamp()
           RETURNING *`,
          [
            actor.ownerId,
            connectionId,
            normalizedSender,
            normalizedHost,
            input.smtpPort,
            input.tlsMode,
            nextCiphertext,
            nextRevision,
            nextWriteGrantRevision,
          ],
        );

        await recordSecurityAuditEvent(client, {
          eventType: 'credential.email',
          outcome: 'succeeded',
          ownerId: actor.ownerId,
          actorId: actor.ownerId,
          resourceType: 'email_write_grant',
          resourceId: connectionId,
          metadata: { action: locked ? 'update' : 'create' },
        });
        return toView(saved!);
      });
    },

    async revoke(actor, connectionId, revision) {
      if (!isUuid(connectionId)) throw notFound('找不到该邮箱连接。');
      return withOwnerTransaction(pool, actor.ownerId, async (client) => {
        if (!(await lockViewerAccess(client, actor.ownerId, actor.sessionId)))
          throw unauthorized('会话已失效，请重新登录。');
        await lockOwner(client, actor.ownerId);
        await loadParentConnection(client, actor.ownerId, connectionId, true);
        const {
          rows: [locked],
        } = await client.query<EmailWriteGrantRow>(
          `SELECT * FROM email_write_grants
           WHERE owner_id = $1 AND connection_id = $2 AND purpose = 'email_send' AND status = 'connected' FOR UPDATE`,
          [actor.ownerId, connectionId],
        );
        if (!locked) throw notFound('未配置有效的 SMTP 发信授权。');
        if (locked.revision !== revision) {
          throw stateConflict('SMTP 发信配置已变更，请刷新后重试。', {
            reason: 'EMAIL_WRITE_GRANT_CHANGED',
          });
        }
        await revokeEmailWriteGrantInTx(client, actor.ownerId, connectionId, 'revoke');
        return { revoked: true as const, connectionId };
      });
    },
  };
}

export interface ActiveEmailWriteGrantOption {
  connectionId: string;
  grantRevision: string;
  senderAddress: string;
}

export async function hasActiveEmailWriteGrant(
  client: PoolClient,
  ownerId: string,
): Promise<boolean> {
  const { rowCount } = await client.query(
    `SELECT 1 FROM email_write_grants
     WHERE owner_id = $1 AND purpose = 'email_send' AND status = 'connected'
       AND credential_ciphertext IS NOT NULL LIMIT 1`,
    [ownerId],
  );
  return Boolean(rowCount);
}

export async function listActiveEmailWriteGrants(
  client: PoolClient,
  ownerId: string,
): Promise<ActiveEmailWriteGrantOption[]> {
  const { rows } = await client.query<{
    connection_id: string;
    write_grant_revision: string;
    sender_address: string;
  }>(
    `SELECT connection_id, write_grant_revision, sender_address
     FROM email_write_grants
     WHERE owner_id = $1 AND purpose = 'email_send' AND status = 'connected'
       AND credential_ciphertext IS NOT NULL
     ORDER BY connection_id`,
    [ownerId],
  );
  return rows.map((row) => ({
    connectionId: row.connection_id,
    grantRevision: row.write_grant_revision,
    senderAddress: row.sender_address,
  }));
}

export async function assertEmailWriteGrant(
  client: PoolClient,
  ownerId: string,
  connectionId: string,
  writeGrantRevision: string,
): Promise<boolean> {
  const { rowCount } = await client.query(
    `SELECT 1 FROM email_write_grants
     WHERE owner_id = $1 AND connection_id = $2 AND purpose = 'email_send'
       AND write_grant_revision = $3 AND status = 'connected'
       AND credential_ciphertext IS NOT NULL
     FOR SHARE`,
    [ownerId, connectionId, writeGrantRevision],
  );
  return Boolean(rowCount);
}
