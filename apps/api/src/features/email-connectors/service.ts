import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withOwnerTransaction } from '../../db/transaction.js';
import { recordSecurityAuditEvent } from '../../platform/audit/security-audit.js';
import {
  ApplicationError,
  forbidden,
  isUuid,
  notFound,
  notReady,
  stateConflict,
  unauthorized,
  validationError,
} from '../../platform/errors.js';
import { assertWithinResourceQuota } from '../entitlements/public.js';
import { lockViewerAccess } from '../identity/public.js';
import { lockOwner } from '../model-providers/public.js';
import {
  emailCredentialKey,
  normalizeEmailAddressIdentity,
  openEmailCredential,
  sealEmailCredential,
} from './crypto.js';
import { createImapReadProvider } from './imap/client.js';
import {
  EmailProviderError,
  type EmailConnectionTarget,
  type EmailFailureCode,
  type EmailFolderInfo,
  type EmailProviderKind,
  type EmailReadProvider,
  type EmailTlsMode,
} from './provider.js';
import type { EmailWriteGrantView } from '@along/contracts';
import { createStandingEmailAccess, type StandingEmailAccess } from './standing.js';
import {
  createEmailWriteService,
  loadEmailWriteGrantViews,
  revokeEmailWriteGrantInTx,
  type EmailWriteService,
} from './smtp/service.js';
import type { SmtpTransport } from './smtp/transport.js';

export interface EmailActor {
  ownerId: string;
  sessionId: string;
}

export interface EmailFolderView {
  id: string;
  name: string;
  displayName: string;
}

export interface EmailConnectionView {
  id: string;
  providerKind: EmailProviderKind;
  label: string;
  emailAddress: string;
  imapHost: string;
  imapPort: number;
  tlsMode: EmailTlsMode;
  hasCredential: boolean;
  folders: EmailFolderView[];
  lookbackDays: number;
  maxMessagesPerRead: number;
  status: 'connected' | 'revoked';
  writeGrant: EmailWriteGrantView | null;
  revision: string;
  lastVerifiedAt: string | null;
  lastErrorCode: string | null;
  updatedAt: string;
}

export type ProbeEmailInput =
  | {
      mode: 'credentials';
      emailAddress: string;
      imapHost: string;
      imapPort: number;
      tlsMode: EmailTlsMode;
      password: string;
    }
  | {
      mode: 'saved';
      connectionId: string;
      revision: string;
    };

export interface CreateEmailConnectionInput {
  label?: string;
  emailAddress: string;
  imapHost: string;
  imapPort: number;
  tlsMode: EmailTlsMode;
  password: string;
  folders: readonly { name: string; displayName?: string }[];
  lookbackDays: number;
  maxMessagesPerRead: number;
}

export interface UpdateEmailConnectionInput {
  revision: string;
  label?: string;
  emailAddress?: string;
  imapHost?: string;
  imapPort?: number;
  tlsMode?: EmailTlsMode;
  credential: { action: 'keep' } | { action: 'replace'; password: string };
  folders?: readonly { name: string; displayName?: string }[];
  lookbackDays?: number;
  maxMessagesPerRead?: number;
}

interface ConnectionRow {
  id: string;
  owner_id: string;
  provider_kind: EmailProviderKind;
  label: string;
  email_address: string;
  imap_host: string;
  imap_port: number;
  tls_mode: EmailTlsMode;
  credential_ciphertext: string | null;
  lookback_days: number;
  max_messages_per_read: number;
  status: 'connected' | 'revoked';
  revision: string;
  grant_revision: string;
  last_verified_at: Date | null;
  last_error_code: string | null;
  updated_at: Date;
}

interface FolderRow {
  id: string;
  connection_id: string;
  folder_name: string;
  display_name: string;
}

const PERSISTABLE_ERROR_CODES = new Set<string>([
  'authentication',
  'timeout',
  'tls',
  'folder_unavailable',
  'connection',
  'blocked_address',
  'protocol',
]);

export function mapEmailProviderError(error: unknown): never {
  if (!(error instanceof EmailProviderError)) throw error;
  const reasonByCode: Record<EmailFailureCode, string> = {
    invalid_config: 'EMAIL_INVALID_CONFIG',
    blocked_address: 'EMAIL_BLOCKED_ADDRESS',
    timeout: 'EMAIL_TIMEOUT',
    tls: 'EMAIL_TLS_FAILED',
    authentication: 'EMAIL_AUTH_FAILED',
    folder_unavailable: 'EMAIL_FOLDER_UNAVAILABLE',
    connection: 'EMAIL_CONNECTION_FAILED',
    protocol: 'EMAIL_PROTOCOL_ERROR',
    write_forbidden: 'EMAIL_WRITE_FORBIDDEN',
  };
  const reason = reasonByCode[error.code];
  if (error.code === 'blocked_address' || error.code === 'folder_unavailable') {
    throw new ApplicationError(422, 'VALIDATION_ERROR', error.message, { reason });
  }
  if (error.code === 'invalid_config') {
    throw new ApplicationError(400, 'VALIDATION_ERROR', error.message, { reason });
  }
  if (error.code === 'authentication' || error.code === 'write_forbidden') {
    throw new ApplicationError(403, 'FORBIDDEN', error.message, { reason });
  }
  throw new ApplicationError(502, 'BAD_GATEWAY', error.message, { reason });
}

function normalizeEmailAddress(value: string): string {
  const normalized = normalizeEmailAddressIdentity(value);
  if (
    !normalized ||
    normalized.length > 320 ||
    /[\s\r\n\0]/.test(normalized) ||
    !normalized.includes('@')
  ) {
    throw validationError('请输入有效的邮箱地址。');
  }
  return normalized;
}

/**
 * Preserve the exact IMAP mailbox name returned by the server (never `.trim()`
 * mailbox identity), while trimming only display labels.
 */
function normalizeFolders(
  input: readonly { name: string; displayName?: string }[],
): { name: string; displayName: string }[] {
  const seen = new Set<string>();
  const out: { name: string; displayName: string }[] = [];
  for (const item of input) {
    const name = item.name;
    if (!name || name.length > 255 || /[\r\n\0]/.test(name) || !name.trim()) {
      throw validationError('包含无效的文件夹名称。');
    }
    if (seen.has(name)) continue;
    seen.add(name);
    const displayName = (item.displayName?.trim() || name).slice(0, 255);
    out.push({ name, displayName });
  }
  if (!out.length || out.length > 20) {
    throw validationError('请至少选择 1 个且不超过 20 个允许读取的文件夹。');
  }
  return out;
}

function toView(
  row: ConnectionRow,
  folders: readonly FolderRow[],
  writeGrant: EmailWriteGrantView | null = null,
): EmailConnectionView {
  return {
    id: row.id,
    providerKind: row.provider_kind,
    label: row.label,
    emailAddress: row.email_address,
    imapHost: row.imap_host,
    imapPort: row.imap_port,
    tlsMode: row.tls_mode,
    hasCredential: row.credential_ciphertext !== null && row.credential_ciphertext.length > 0,
    folders: folders.map((f) => ({
      id: f.id,
      name: f.folder_name,
      displayName: f.display_name,
    })),
    lookbackDays: row.lookback_days,
    maxMessagesPerRead: row.max_messages_per_read,
    status: row.status,
    writeGrant,
    revision: row.revision,
    lastVerifiedAt: row.last_verified_at?.toISOString() ?? null,
    lastErrorCode: row.last_error_code,
    updatedAt: row.updated_at.toISOString(),
  };
}

function getKeyOrNotReady(): Buffer {
  try {
    return emailCredentialKey();
  } catch {
    throw notReady('邮箱凭据加密密钥暂不可用。');
  }
}

async function requireSignedViewer(
  client: PoolClient,
  actor: EmailActor,
  write = false,
  recheckUnauthorized = false,
) {
  if (!(await lockViewerAccess(client, actor.ownerId, actor.sessionId))) {
    throw recheckUnauthorized
      ? unauthorized('会话已失效，请重新登录。')
      : forbidden('当前会话无权访问该资源。');
  }
  if (write) await lockOwner(client, actor.ownerId);
}

async function loadOwnedConnection(
  client: PoolClient,
  ownerId: string,
  id: string,
  forUpdate = false,
): Promise<ConnectionRow> {
  if (!isUuid(id)) throw notFound('找不到该邮箱连接。');
  const {
    rows: [row],
  } = await client.query<ConnectionRow>(
    `SELECT * FROM email_connections
     WHERE owner_id = $1 AND id = $2 AND status = 'connected'
     ${forUpdate ? 'FOR UPDATE' : ''}`,
    [ownerId, id],
  );
  // Never disclose existence across owners or revoked connections.
  if (!row) throw notFound('找不到该邮箱连接。');
  return row;
}

async function loadActiveFolders(
  client: PoolClient,
  ownerId: string,
  connectionIds: readonly string[],
): Promise<Map<string, FolderRow[]>> {
  const byConn = new Map<string, FolderRow[]>();
  if (!connectionIds.length) return byConn;
  const { rows } = await client.query<FolderRow>(
    `SELECT id, connection_id, folder_name, display_name
     FROM email_connection_folders
     WHERE owner_id = $1 AND connection_id = ANY($2::uuid[]) AND status = 'active'
     ORDER BY (CASE WHEN upper(folder_name) = 'INBOX' THEN 0 ELSE 1 END), display_name, id`,
    [ownerId, connectionIds],
  );
  for (const row of rows) {
    const list = byConn.get(row.connection_id);
    if (list) list.push(row);
    else byConn.set(row.connection_id, [row]);
  }
  return byConn;
}

export interface EmailConnectorService {
  list(actor: EmailActor): Promise<{ ownerId: string; items: EmailConnectionView[] }>;
  probe(
    actor: EmailActor,
    input: ProbeEmailInput,
  ): Promise<{ ok: true; folders: EmailFolderInfo[] }>;
  create(actor: EmailActor, input: CreateEmailConnectionInput): Promise<EmailConnectionView>;
  update(
    actor: EmailActor,
    id: string,
    input: UpdateEmailConnectionInput,
  ): Promise<EmailConnectionView>;
  disableRead(
    actor: EmailActor,
    id: string,
    revision: string,
  ): Promise<{ disabled: true; id: string }>;
  disconnect(
    actor: EmailActor,
    id: string,
    revision: string,
  ): Promise<{ disconnected: true; id: string }>;
  readonly standing: StandingEmailAccess;
  readonly write: EmailWriteService;
}

export async function countEmailConnections(client: PoolClient, ownerId: string): Promise<number> {
  // P2-04: count every mailbox that remains live for EITHER read (IMAP) OR write (SMTP),
  // matching list() so disabling read on an active SMTP connection never frees quota.
  const { rows } = await client.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM email_connections c
     WHERE c.owner_id=$1
       AND (c.status='connected' OR EXISTS (
         SELECT 1 FROM email_write_grants w
         WHERE w.owner_id = c.owner_id
           AND w.connection_id = c.id
           AND w.purpose = 'email_send'
           AND w.status = 'connected'
       ))`,
    [ownerId],
  );
  return rows[0]!.count;
}

export function createEmailConnectorService(
  pool: Pool,
  deps: { provider?: EmailReadProvider; smtpTransport?: SmtpTransport; clock?: () => Date } = {},
): EmailConnectorService {
  const provider = deps.provider ?? createImapReadProvider();
  const write = createEmailWriteService(pool, { transport: deps.smtpTransport });

  async function recordProbeFailure(
    ownerId: string,
    connectionId: string,
    revision: string,
    errorCode: string,
  ) {
    await withOwnerTransaction(pool, ownerId, (client) =>
      client.query(
        `UPDATE email_connections
           SET last_error_code = $4,
               updated_at = clock_timestamp()
           WHERE owner_id = $1 AND id = $2 AND revision = $3 AND status = 'connected'`,
        [ownerId, connectionId, revision, errorCode],
      ),
    ).catch(() => undefined);
  }

  return {
    async list(actor) {
      return withOwnerTransaction(pool, actor.ownerId, async (client) => {
        await requireSignedViewer(client, actor);
        const { rows } = await client.query<ConnectionRow>(
          `SELECT * FROM email_connections
           WHERE owner_id = $1
             AND (status = 'connected' OR EXISTS (
               SELECT 1 FROM email_write_grants w
               WHERE w.owner_id = email_connections.owner_id
                 AND w.connection_id = email_connections.id
                 AND w.purpose = 'email_send'
                 AND w.status = 'connected'
             ))
           ORDER BY created_at ASC, id ASC`,
          [actor.ownerId],
        );
        const ids = rows.map((r) => r.id);
        const folders = await loadActiveFolders(client, actor.ownerId, ids);
        const writeGrants = await loadEmailWriteGrantViews(client, actor.ownerId, ids);
        return {
          ownerId: actor.ownerId,
          items: rows.map((row) =>
            toView(row, folders.get(row.id) ?? [], writeGrants.get(row.id) ?? null),
          ),
        };
      });
    },

    async probe(actor, input) {
      let target: EmailConnectionTarget;
      let savedRef: { connectionId: string; revision: string } | null = null;
      if (input.mode === 'credentials') {
        await withOwnerTransaction(pool, actor.ownerId, (client) =>
          requireSignedViewer(client, actor),
        );
        target = {
          providerKind: 'imap',
          emailAddress: normalizeEmailAddress(input.emailAddress),
          imapHost: input.imapHost.trim(),
          imapPort: input.imapPort,
          tlsMode: input.tlsMode,
          password: input.password,
        };
      } else {
        const row = await withOwnerTransaction(pool, actor.ownerId, async (client) => {
          await requireSignedViewer(client, actor);
          const current = await loadOwnedConnection(client, actor.ownerId, input.connectionId);
          if (current.revision !== input.revision) {
            throw stateConflict('邮箱连接配置已变更，请刷新后重试。', {
              reason: 'EMAIL_CONNECTION_CHANGED',
            });
          }
          return current;
        });
        const key = getKeyOrNotReady();
        let password: string;
        try {
          password = openEmailCredential(
            key,
            {
              ownerId: actor.ownerId,
              connectionId: row.id,
              emailAddress: row.email_address,
              imapHost: row.imap_host,
              imapPort: row.imap_port,
              tlsMode: row.tls_mode,
            },
            row.credential_ciphertext!,
          );
        } catch {
          throw notReady('无法解封已保存的邮箱凭据，请替换授权码或重新连接。');
        }
        target = {
          providerKind: row.provider_kind,
          emailAddress: row.email_address,
          imapHost: row.imap_host,
          imapPort: row.imap_port,
          tlsMode: row.tls_mode,
          password,
        };
        savedRef = { connectionId: row.id, revision: row.revision };
      }

      const verifyStillAuthorized = async (updateVerified: boolean) => {
        await withOwnerTransaction(pool, actor.ownerId, async (client) => {
          await requireSignedViewer(client, actor, false, true);
          if (!savedRef) return;
          // Lock the connection row with FOR UPDATE during final confirmation so a concurrent
          // disconnect/update cannot interleave between SELECT and UPDATE.
          const current = await loadOwnedConnection(
            client,
            actor.ownerId,
            savedRef.connectionId,
            updateVerified,
          );
          if (current.revision !== savedRef.revision) {
            throw stateConflict('邮箱连接配置已变更，请刷新后重试。', {
              reason: 'EMAIL_CONNECTION_CHANGED',
            });
          }
          if (updateVerified) {
            const updated = await client.query(
              `UPDATE email_connections
               SET last_verified_at = clock_timestamp(),
                   last_error_code = NULL,
                   updated_at = clock_timestamp()
               WHERE owner_id = $1 AND id = $2 AND revision = $3 AND status = 'connected'`,
              [actor.ownerId, savedRef.connectionId, savedRef.revision],
            );
            if ((updated.rowCount ?? 0) === 0) {
              throw stateConflict('邮箱连接状态已变更，请刷新后重试。', {
                reason: 'EMAIL_CONNECTION_CHANGED',
              });
            }
          }
        });
      };

      let folders: EmailFolderInfo[];
      try {
        ({ folders } = await provider.probeAndListFolders(target, {
          signal: AbortSignal.timeout(15_000),
          assertPermitted: () => verifyStillAuthorized(false),
        }));
      } catch (error) {
        if (
          savedRef &&
          error instanceof EmailProviderError &&
          PERSISTABLE_ERROR_CODES.has(error.code)
        ) {
          await recordProbeFailure(
            actor.ownerId,
            savedRef.connectionId,
            savedRef.revision,
            error.code,
          );
        }
        mapEmailProviderError(error);
      }

      // Re-check session, owner, connection active status, and revision BEFORE returning folders.
      await verifyStillAuthorized(true);
      return { ok: true, folders };
    },

    async create(actor, input) {
      const emailAddress = normalizeEmailAddress(input.emailAddress);
      const imapHost = input.imapHost.trim().toLowerCase();
      const folders = normalizeFolders(input.folders);
      const key = getKeyOrNotReady();

      await withOwnerTransaction(pool, actor.ownerId, (client) =>
        requireSignedViewer(client, actor),
      );
      const target: EmailConnectionTarget = {
        providerKind: 'imap',
        emailAddress,
        imapHost,
        imapPort: input.imapPort,
        tlsMode: input.tlsMode,
        password: input.password,
      };

      const checkSession = () =>
        withOwnerTransaction(pool, actor.ownerId, (client) =>
          requireSignedViewer(client, actor, false, true),
        );

      // Probe & explicitly EXAMINE every confirmed folder before persisting.
      let discovered: EmailFolderInfo[];
      try {
        ({ folders: discovered } = await provider.probeAndListFolders(target, {
          signal: AbortSignal.timeout(15_000),
          assertPermitted: checkSession,
        }));
        const selectableByName = new Map(
          discovered.filter((f) => f.selectable).map((f) => [f.name, f]),
        );
        for (const chosen of folders) {
          if (!selectableByName.has(chosen.name)) {
            throw new EmailProviderError(
              'folder_unavailable',
              '选定的文件夹不存在或不允许只读打开，请重新读取文件夹列表。',
            );
          }
          chosen.displayName = selectableByName.get(chosen.name)!.displayName;
        }
        await provider.verifyFoldersAccessible(
          target,
          folders.map((f) => f.name),
          {
            signal: AbortSignal.timeout(15_000),
            assertPermitted: checkSession,
          },
        );
      } catch (error) {
        mapEmailProviderError(error);
      }

      return withOwnerTransaction(pool, actor.ownerId, async (client) => {
        await requireSignedViewer(client, actor, true, true);
        await assertWithinResourceQuota(
          client,
          actor.ownerId,
          'maxEmailConnections',
          countEmailConnections,
        );
        const id = randomUUID();
        const revision = randomUUID();
        const grantRevision = randomUUID();
        const ciphertext = sealEmailCredential(
          key,
          {
            ownerId: actor.ownerId,
            connectionId: id,
            emailAddress,
            imapHost,
            imapPort: input.imapPort,
            tlsMode: input.tlsMode,
          },
          input.password,
        );
        const {
          rows: [created],
        } = await client.query<ConnectionRow>(
          `INSERT INTO email_connections (
             owner_id, id, provider_kind, label, email_address, imap_host, imap_port, tls_mode,
             credential_ciphertext, lookback_days, max_messages_per_read, status,
             revision, grant_revision, last_verified_at, last_error_code
           ) VALUES ($1,$2,'imap',$3,$4,$5,$6,$7,$8,$9,$10,'connected',$11,$12,clock_timestamp(),NULL)
           RETURNING *`,
          [
            actor.ownerId,
            id,
            (input.label ?? '').trim().slice(0, 120),
            emailAddress,
            imapHost,
            input.imapPort,
            input.tlsMode,
            ciphertext,
            input.lookbackDays,
            input.maxMessagesPerRead,
            revision,
            grantRevision,
          ],
        );
        for (const folder of folders) {
          await client.query(
            `INSERT INTO email_connection_folders (owner_id, connection_id, folder_name, display_name)
             VALUES ($1, $2, $3, $4)`,
            [actor.ownerId, id, folder.name, folder.displayName],
          );
        }
        await recordSecurityAuditEvent(client, {
          eventType: 'credential.email',
          outcome: 'succeeded',
          ownerId: actor.ownerId,
          actorId: actor.ownerId,
          resourceType: 'email_connection',
          resourceId: id,
          metadata: { action: 'connect' },
        });
        const savedFolders = (await loadActiveFolders(client, actor.ownerId, [id])).get(id) ?? [];
        return toView(created!, savedFolders);
      });
    },

    async update(actor, id, input) {
      // Defer key access until a branch actually decrypts/re-encrypts credentials,
      // so pure folder narrowing or window tightening works even if the keyring is unavailable.
      const snapshot = await withOwnerTransaction(pool, actor.ownerId, async (client) => {
        await requireSignedViewer(client, actor);
        const current = await loadOwnedConnection(client, actor.ownerId, id);
        if (current.revision !== input.revision) {
          throw stateConflict('邮箱连接配置已变更，请刷新后重试。', {
            reason: 'EMAIL_CONNECTION_CHANGED',
          });
        }
        const activeFolders = (await loadActiveFolders(client, actor.ownerId, [id])).get(id) ?? [];
        return { current, activeFolders };
      });

      const { current, activeFolders } = snapshot;
      const nextEmail =
        input.emailAddress !== undefined
          ? normalizeEmailAddress(input.emailAddress)
          : current.email_address;
      const nextHost =
        input.imapHost !== undefined ? input.imapHost.trim().toLowerCase() : current.imap_host;
      const nextPort = input.imapPort ?? current.imap_port;
      const nextTls = input.tlsMode ?? current.tls_mode;
      const nextLabel =
        input.label !== undefined ? input.label.trim().slice(0, 120) : current.label;
      const nextLookback = input.lookbackDays ?? current.lookback_days;
      const nextMax = input.maxMessagesPerRead ?? current.max_messages_per_read;

      // Preserve local-part case when comparing email identity (P0-6).
      const targetChanged =
        normalizeEmailAddressIdentity(nextEmail) !==
          normalizeEmailAddressIdentity(current.email_address) ||
        nextHost.toLowerCase() !== current.imap_host.toLowerCase() ||
        nextPort !== current.imap_port ||
        nextTls !== current.tls_mode;

      // Hard rule: never silently forward an existing credential to a changed host/port/TLS/account.
      if (targetChanged && input.credential.action !== 'replace') {
        throw new ApplicationError(
          422,
          'VALIDATION_ERROR',
          '修改邮箱地址、IMAP 主机、端口或加密模式时必须显式提供新的授权码。',
          { reason: 'EMAIL_TARGET_CHANGE_REQUIRES_CREDENTIAL' },
        );
      }

      const nextFolders =
        input.folders !== undefined
          ? normalizeFolders(input.folders)
          : activeFolders.map((f) => ({ name: f.folder_name, displayName: f.display_name }));

      const currentFolderSet = new Set(activeFolders.map((f) => f.folder_name));
      const addedFolders = nextFolders.filter((f) => !currentFolderSet.has(f.name));
      const needsRemoteVerify =
        targetChanged || input.credential.action === 'replace' || addedFolders.length > 0;

      let key: Buffer | undefined;
      if (needsRemoteVerify || input.credential.action === 'replace') {
        key = getKeyOrNotReady();
      }

      if (needsRemoteVerify) {
        let password: string;
        if (input.credential.action === 'replace') {
          password = input.credential.password;
        } else {
          try {
            password = openEmailCredential(
              key!,
              {
                ownerId: actor.ownerId,
                connectionId: current.id,
                emailAddress: current.email_address,
                imapHost: current.imap_host,
                imapPort: current.imap_port,
                tlsMode: current.tls_mode,
              },
              current.credential_ciphertext!,
            );
          } catch {
            throw notReady('无法解封已保存的邮箱凭据，请显式替换授权码。');
          }
        }
        const target: EmailConnectionTarget = {
          providerKind: 'imap',
          emailAddress: nextEmail,
          imapHost: nextHost,
          imapPort: nextPort,
          tlsMode: nextTls,
          password,
        };
        const verifyBeforeStep = () =>
          withOwnerTransaction(pool, actor.ownerId, async (client) => {
            await requireSignedViewer(client, actor, false, true);
            const live = await loadOwnedConnection(client, actor.ownerId, id);
            if (live.revision !== input.revision) {
              throw stateConflict('邮箱连接配置已变更，请刷新后重试。', {
                reason: 'EMAIL_CONNECTION_CHANGED',
              });
            }
          });
        try {
          const { folders: discovered } = await provider.probeAndListFolders(target, {
            signal: AbortSignal.timeout(15_000),
            assertPermitted: verifyBeforeStep,
          });
          const selectableByName = new Map(
            discovered.filter((f) => f.selectable).map((f) => [f.name, f]),
          );
          const foldersToVerify = targetChanged
            ? nextFolders
            : addedFolders.length
              ? addedFolders
              : nextFolders;
          for (const chosen of nextFolders) {
            const match = selectableByName.get(chosen.name);
            if (match) chosen.displayName = match.displayName;
            else if (foldersToVerify.some((item) => item.name === chosen.name)) {
              throw new EmailProviderError(
                'folder_unavailable',
                '新选定的文件夹不存在或无法只读打开。',
              );
            }
          }
          await provider.verifyFoldersAccessible(
            target,
            foldersToVerify.map((f) => f.name),
            {
              signal: AbortSignal.timeout(15_000),
              assertPermitted: verifyBeforeStep,
            },
          );
        } catch (error) {
          mapEmailProviderError(error);
        }
      }

      return withOwnerTransaction(pool, actor.ownerId, async (client) => {
        await requireSignedViewer(client, actor, true, true);
        const locked = await loadOwnedConnection(client, actor.ownerId, id, true);
        if (locked.revision !== input.revision) {
          throw stateConflict('邮箱连接配置在保存期间发生变更，请刷新后重试。', {
            reason: 'EMAIL_CONNECTION_CHANGED',
          });
        }
        const nextRevision = randomUUID();
        // Rotate connection grant_revision on target change OR explicit credential replacement
        // so prior delegations/drafts cannot continue under replaced credentials, while keeping
        // grant_revision stable on pure folder narrowing so unaffected folders stay authorized.
        const rotateGrantRevision = targetChanged || input.credential.action === 'replace';
        const nextGrantRevision = rotateGrantRevision ? randomUUID() : locked.grant_revision;
        const nextCiphertext =
          input.credential.action === 'replace'
            ? sealEmailCredential(
                key!,
                {
                  ownerId: actor.ownerId,
                  connectionId: locked.id,
                  emailAddress: nextEmail,
                  imapHost: nextHost,
                  imapPort: nextPort,
                  tlsMode: nextTls,
                },
                input.credential.password,
              )
            : locked.credential_ciphertext!;

        const {
          rows: [updated],
        } = await client.query<ConnectionRow>(
          `UPDATE email_connections
           SET label = $3,
               email_address = $4,
               imap_host = $5,
               imap_port = $6,
               tls_mode = $7,
               credential_ciphertext = $8,
               lookback_days = $9,
               max_messages_per_read = $10,
               revision = $11,
               grant_revision = $12,
               last_verified_at = CASE WHEN $13 THEN clock_timestamp() ELSE last_verified_at END,
               last_error_code = CASE WHEN $13 THEN NULL ELSE last_error_code END,
               updated_at = clock_timestamp()
           WHERE owner_id = $1 AND id = $2
           RETURNING *`,
          [
            actor.ownerId,
            id,
            nextLabel,
            nextEmail,
            nextHost,
            nextPort,
            nextTls,
            nextCiphertext,
            nextLookback,
            nextMax,
            nextRevision,
            nextGrantRevision,
            needsRemoteVerify,
          ],
        );

        if (targetChanged) {
          // B2: changing mailbox business identity must revoke any active SMTP write grant
          // so prior send authorization can never silently carry over to a new identity.
          if (
            normalizeEmailAddressIdentity(locked.email_address) !==
            normalizeEmailAddressIdentity(nextEmail)
          ) {
            await revokeEmailWriteGrantInTx(client, actor.ownerId, id, 'identity_changed');
          }
          // Revoke all old folder grants and create fresh ones under the new target.
          await client.query(
            `UPDATE email_connection_folders
             SET status = 'revoked', revoked_at = clock_timestamp()
             WHERE owner_id = $1 AND connection_id = $2 AND status = 'active'`,
            [actor.ownerId, id],
          );
          for (const folder of nextFolders) {
            await client.query(
              `INSERT INTO email_connection_folders (owner_id, connection_id, folder_name, display_name)
               VALUES ($1, $2, $3, $4)`,
              [actor.ownerId, id, folder.name, folder.displayName],
            );
          }
        } else if (input.folders !== undefined) {
          const desiredNames = new Set(nextFolders.map((f) => f.name));
          const existing = (await loadActiveFolders(client, actor.ownerId, [id])).get(id) ?? [];
          const existingNames = new Set(existing.map((f) => f.folder_name));
          // Revoke removed folders without disturbing still-permitted folders' grant_revisions.
          const toRevoke = existing
            .filter((f) => !desiredNames.has(f.folder_name))
            .map((f) => f.id);
          if (toRevoke.length > 0) {
            await client.query(
              `UPDATE email_connection_folders
               SET status = 'revoked', revoked_at = clock_timestamp()
               WHERE owner_id = $1 AND connection_id = $2 AND id = ANY($3::uuid[]) AND status = 'active'`,
              [actor.ownerId, id, toRevoke],
            );
          }
          for (const folder of nextFolders) {
            if (!existingNames.has(folder.name)) {
              await client.query(
                `INSERT INTO email_connection_folders (owner_id, connection_id, folder_name, display_name)
                 VALUES ($1, $2, $3, $4)`,
                [actor.ownerId, id, folder.name, folder.displayName],
              );
            }
          }
        }

        await recordSecurityAuditEvent(client, {
          eventType: 'credential.email',
          outcome: 'succeeded',
          ownerId: actor.ownerId,
          actorId: actor.ownerId,
          resourceType: 'email_connection',
          resourceId: id,
          metadata: { action: 'update' },
        });
        const savedFolders = (await loadActiveFolders(client, actor.ownerId, [id])).get(id) ?? [];
        const writeGrants = await loadEmailWriteGrantViews(client, actor.ownerId, [id]);
        return toView(updated!, savedFolders, writeGrants.get(id) ?? null);
      });
    },

    async disableRead(actor, id, revision) {
      return withOwnerTransaction(pool, actor.ownerId, async (client) => {
        await requireSignedViewer(client, actor, true);
        const locked = await loadOwnedConnection(client, actor.ownerId, id, true);
        if (locked.revision !== revision) {
          throw stateConflict('邮箱连接配置已变更，请刷新后重试。', {
            reason: 'EMAIL_CONNECTION_CHANGED',
          });
        }
        await client.query(
          `UPDATE email_connections
           SET status = 'revoked',
               credential_ciphertext = NULL,
               revoked_at = clock_timestamp(),
               revision = $3,
               grant_revision = $4,
               updated_at = clock_timestamp()
           WHERE owner_id = $1 AND id = $2`,
          [actor.ownerId, id, randomUUID(), randomUUID()],
        );
        await client.query(
          `UPDATE email_connection_folders
           SET status = 'revoked', revoked_at = clock_timestamp()
           WHERE owner_id = $1 AND connection_id = $2 AND status = 'active'`,
          [actor.ownerId, id],
        );
        await recordSecurityAuditEvent(client, {
          eventType: 'credential.email',
          outcome: 'succeeded',
          ownerId: actor.ownerId,
          actorId: actor.ownerId,
          resourceType: 'email_connection',
          resourceId: id,
          metadata: { action: 'disable_read' },
        });
        // B2: intentionally leave email_write_grants untouched.
        return { disabled: true as const, id };
      });
    },

    async disconnect(actor, id, revision) {
      return withOwnerTransaction(pool, actor.ownerId, async (client) => {
        await requireSignedViewer(client, actor, true);
        if (!isUuid(id)) throw notFound('找不到该邮箱连接。');
        const {
          rows: [locked],
        } = await client.query<ConnectionRow>(
          `SELECT * FROM email_connections WHERE owner_id = $1 AND id = $2 FOR UPDATE`,
          [actor.ownerId, id],
        );
        if (!locked) throw notFound('找不到该邮箱连接。');
        const {
          rows: [activeWrite],
        } = await client.query<{ status: string }>(
          `SELECT status FROM email_write_grants
           WHERE owner_id = $1 AND connection_id = $2 AND purpose = 'email_send' AND status = 'connected' FOR UPDATE`,
          [actor.ownerId, id],
        );
        if (locked.status !== 'connected' && !activeWrite) {
          throw notFound('找不到该邮箱连接。');
        }
        if (locked.revision !== revision) {
          throw stateConflict('邮箱连接配置已变更，请刷新后重试。', {
            reason: 'EMAIL_CONNECTION_CHANGED',
          });
        }
        // Always rotate parent connection revision on full disconnect (even if read was already
        // disabled) so any concurrent SMTP upsert comparing parentRevision fails closed (P1-01).
        if (locked.status === 'connected') {
          await client.query(
            `UPDATE email_connections
             SET status = 'revoked',
                 credential_ciphertext = NULL,
                 revoked_at = clock_timestamp(),
                 revision = $3,
                 grant_revision = $4,
                 updated_at = clock_timestamp()
             WHERE owner_id = $1 AND id = $2`,
            [actor.ownerId, id, randomUUID(), randomUUID()],
          );
          await client.query(
            `UPDATE email_connection_folders
             SET status = 'revoked', revoked_at = clock_timestamp()
             WHERE owner_id = $1 AND connection_id = $2 AND status = 'active'`,
            [actor.ownerId, id],
          );
        } else {
          await client.query(
            `UPDATE email_connections
             SET revision = $3,
                 updated_at = clock_timestamp()
             WHERE owner_id = $1 AND id = $2`,
            [actor.ownerId, id, randomUUID()],
          );
        }
        // B2: full disconnect revokes BOTH read and write credentials and rotates both revisions atomically.
        await revokeEmailWriteGrantInTx(client, actor.ownerId, id, 'full_disconnect');
        await recordSecurityAuditEvent(client, {
          eventType: 'credential.email',
          outcome: 'succeeded',
          ownerId: actor.ownerId,
          actorId: actor.ownerId,
          resourceType: 'email_connection',
          resourceId: id,
          metadata: { action: 'disconnect' },
        });
        return { disconnected: true as const, id };
      });
    },

    standing: createStandingEmailAccess(pool, provider, deps.clock),
    write,
  };
}
