import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type {
  McpServerAuthKind,
  McpServerCreateInput,
  McpServerList,
  McpServerStatus,
  McpServerSyncInput,
  McpServerSyncResult,
  McpServerUpdateInput,
  McpServerView,
  McpSnapshotTool,
  McpToolSnapshotView,
} from '@along/contracts';
import { withOwnerRead, withOwnerTransaction } from '../../db/transaction.js';
import { recordSecurityAuditEvent } from '../../platform/audit/security-audit.js';
import {
  ApplicationError,
  notFound,
  notReady,
  stateConflict,
  unauthorized,
} from '../../platform/errors.js';
import type {
  OutboundAddressPolicy,
  OutboundTransport,
} from '../../platform/net/outbound-fetch.js';
import { assertWithinResourceQuota } from '../entitlements/public.js';
import { lockViewerAccess } from '../identity/public.js';
import { openMcpCredential, sealMcpCredential } from './crypto.js';
import { normalizeMcpAuthHeaderName, normalizeMcpEndpointUrl } from './endpoint-policy.js';
import type { ManagedMcpListFailureCode } from './managed-session.js';
import { syncManagedMcpCatalog } from './sync-client.js';

export interface McpActor {
  ownerId: string;
  sessionId: string;
}

export interface RemoteMcpServiceOptions {
  /** Test-only policy/transport DI for isolated local HTTP MCP servers; never populated from user input or env. */
  outboundPolicy?: OutboundAddressPolicy;
  outboundTransport?: OutboundTransport;
  syncDeadlineMs?: number;
}

export interface RemoteMcpService {
  list(actor: McpActor): Promise<McpServerList>;
  get(actor: McpActor, serverId: string): Promise<McpServerView>;
  create(actor: McpActor, input: McpServerCreateInput, requestId?: string): Promise<McpServerView>;
  update(
    actor: McpActor,
    serverId: string,
    input: McpServerUpdateInput,
    requestId?: string,
  ): Promise<McpServerView>;
  disable(
    actor: McpActor,
    serverId: string,
    expectedRevision: number,
    requestId?: string,
  ): Promise<McpServerView>;
  enable(
    actor: McpActor,
    serverId: string,
    expectedRevision: number,
    requestId?: string,
  ): Promise<McpServerView>;
  delete(
    actor: McpActor,
    serverId: string,
    expectedRevision: number,
    requestId?: string,
  ): Promise<{ deleted: true }>;
  sync(
    actor: McpActor,
    serverId: string,
    input: McpServerSyncInput,
    signal?: AbortSignal,
  ): Promise<McpServerSyncResult>;
}

interface McpServerRow {
  id: string;
  owner_id: string;
  slug: string;
  display_name: string;
  endpoint_url: string;
  auth_kind: McpServerAuthKind;
  auth_header_name: string | null;
  credential_ciphertext: string | null;
  status: McpServerStatus;
  revision: number;
  grant_revision: number;
  latest_catalog_revision: number;
  last_synced_at: Date | string | null;
  last_sync_error_code: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  deleted_at: Date | string | null;
}

interface McpSnapshotRow {
  id: string;
  owner_id: string;
  server_id: string;
  catalog_revision: number;
  grant_revision: number;
  tools_json: McpSnapshotTool[];
  catalog_sha256: string;
  synced_at: Date | string;
}

interface McpServerWithSnapshotRow extends McpServerRow {
  snap_id: string | null;
  snap_server_id: string | null;
  snap_catalog_revision: number | null;
  snap_grant_revision: number | null;
  snap_tools_json: McpSnapshotTool[] | null;
  snap_catalog_sha256: string | null;
  snap_synced_at: Date | string | null;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toSnapshotView(row: McpSnapshotRow): McpToolSnapshotView {
  return {
    id: row.id,
    server_id: row.server_id,
    catalog_revision: row.catalog_revision,
    grant_revision: row.grant_revision,
    catalog_sha256: row.catalog_sha256,
    synced_at: toIso(row.synced_at),
    tools: row.tools_json,
  };
}

function toServerView(row: McpServerRow, snapshot: McpToolSnapshotView | null): McpServerView {
  return {
    id: row.id,
    slug: row.slug,
    display_name: row.display_name,
    endpoint_url: row.endpoint_url,
    auth_kind: row.auth_kind,
    auth_header_name: row.auth_header_name,
    has_credential: row.credential_ciphertext !== null,
    status: row.status,
    revision: row.revision,
    grant_revision: row.grant_revision,
    latest_catalog_revision: row.latest_catalog_revision,
    last_synced_at: row.last_synced_at ? toIso(row.last_synced_at) : null,
    last_sync_error_code: row.last_sync_error_code,
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
    latest_snapshot: snapshot,
  };
}

function unprocessable(message: string, reason: string): ApplicationError {
  return new ApplicationError(422, 'VALIDATION_ERROR', message, { reason });
}

function isPgUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === '23505'
  );
}

function mapSyncFailure(code: ManagedMcpListFailureCode): ApplicationError {
  switch (code) {
    case 'REMOTE_MCP_TIMEOUT':
      return new ApplicationError(504, code, 'MCP server synchronization timed out');
    case 'REMOTE_MCP_RESULT_TOO_LARGE':
      return new ApplicationError(422, code, 'MCP server catalog exceeded size or count limits');
    case 'REMOTE_MCP_BLOCKED_ADDRESS':
      return new ApplicationError(422, code, 'MCP server destination address is not allowed');
    case 'REMOTE_MCP_PROTOCOL_ERROR':
      return new ApplicationError(502, code, 'MCP server returned an invalid catalog response');
    case 'REMOTE_MCP_SERVICE_FAILED':
      return new ApplicationError(502, code, 'MCP server synchronization failed');
  }
}

async function readLatestSnapshot(
  client: PoolClient,
  ownerId: string,
  serverId: string,
  catalogRevision: number,
): Promise<McpToolSnapshotView | null> {
  if (catalogRevision <= 0) return null;
  const { rows } = await client.query<McpSnapshotRow>(
    `SELECT id, owner_id, server_id, catalog_revision, grant_revision, tools_json, catalog_sha256, synced_at
       FROM mcp_server_tool_snapshots
      WHERE owner_id = $1 AND server_id = $2 AND catalog_revision = $3
      LIMIT 1`,
    [ownerId, serverId, catalogRevision],
  );
  return rows[0] ? toSnapshotView(rows[0]) : null;
}

function isPgLockNotAvailable(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === '55P03'
  );
}

async function lockOwnedServer(
  client: PoolClient,
  ownerId: string,
  serverId: string,
  lockMode: 'FOR UPDATE' | 'FOR UPDATE NOWAIT' | 'FOR SHARE' | '' = 'FOR UPDATE',
  conflictIfDeleted = false,
): Promise<McpServerRow> {
  const { rows } = await client.query<McpServerRow>(
    `SELECT id, owner_id, slug, display_name, endpoint_url, auth_kind, auth_header_name,
            credential_ciphertext, status, revision, grant_revision, latest_catalog_revision,
            last_synced_at, last_sync_error_code, created_at, updated_at, deleted_at
       FROM mcp_servers
      WHERE owner_id = $1 AND id = $2 ${lockMode}`,
    [ownerId, serverId],
  );
  const row = rows[0];
  // Cross-owner rows are invisible under RLS and treated identically to nonexistent/deleted servers.
  if (!row) throw notFound('mcp server not found');
  if (row.status === 'deleted') {
    if (conflictIfDeleted) {
      throw stateConflict('mcp server changed during synchronization', { reason: 'SYNC_STALE' });
    }
    throw notFound('mcp server not found');
  }
  return row;
}

/** Live projection for `entitlements` quota checks and `/api/v1/me/entitlements` usage. */
export async function countActiveMcpServers(client: PoolClient, ownerId: string): Promise<number> {
  const { rows } = await client.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM mcp_servers WHERE owner_id = $1 AND status = 'active'`,
    [ownerId],
  );
  return rows[0]?.count ?? 0;
}

export function createRemoteMcpService(
  pool: Pool,
  options: RemoteMcpServiceOptions = {},
): RemoteMcpService {
  const assertSession = async (client: PoolClient, actor: McpActor) => {
    if (!(await lockViewerAccess(client, actor.ownerId, actor.sessionId, 'session'))) {
      throw unauthorized();
    }
  };

  const sealOrFailClosed = (
    binding: {
      ownerId: string;
      serverId: string;
      endpointUrl: string;
      authKind: McpServerAuthKind;
      authHeaderName: string | null;
    },
    secret: string,
  ): string => {
    try {
      return sealMcpCredential(binding, secret);
    } catch {
      throw notReady('credential encryption key unavailable');
    }
  };

  return {
    async list(actor) {
      return withOwnerRead(pool, actor.ownerId, async (client) => {
        // Composite LEFT JOIN hits UNIQUE (owner_id, server_id, catalog_revision) in a single
        // query without N+1 round-trips; snap.catalog_revision >= 1 ensures unsynced rows
        // (latest_catalog_revision = 0) yield NULL snapshot columns and never duplicate rows.
        const { rows } = await client.query<McpServerWithSnapshotRow>(
          `SELECT s.id, s.owner_id, s.slug, s.display_name, s.endpoint_url, s.auth_kind, s.auth_header_name,
                  s.credential_ciphertext, s.status, s.revision, s.grant_revision, s.latest_catalog_revision,
                  s.last_synced_at, s.last_sync_error_code, s.created_at, s.updated_at, s.deleted_at,
                  snap.id AS snap_id, snap.server_id AS snap_server_id,
                  snap.catalog_revision AS snap_catalog_revision, snap.grant_revision AS snap_grant_revision,
                  snap.tools_json AS snap_tools_json, snap.catalog_sha256 AS snap_catalog_sha256,
                  snap.synced_at AS snap_synced_at
             FROM mcp_servers s
             LEFT JOIN mcp_server_tool_snapshots snap
               ON snap.owner_id = s.owner_id
              AND snap.server_id = s.id
              AND snap.catalog_revision = s.latest_catalog_revision
            WHERE s.owner_id = $1 AND s.status <> 'deleted'
            ORDER BY s.created_at, s.id`,
          [actor.ownerId],
        );
        const items = rows.map((row) => {
          const snapshot: McpToolSnapshotView | null =
            row.snap_id !== null &&
            row.snap_server_id !== null &&
            row.snap_catalog_revision !== null &&
            row.snap_grant_revision !== null &&
            row.snap_tools_json !== null &&
            row.snap_catalog_sha256 !== null &&
            row.snap_synced_at !== null
              ? {
                  id: row.snap_id,
                  server_id: row.snap_server_id,
                  catalog_revision: row.snap_catalog_revision,
                  grant_revision: row.snap_grant_revision,
                  catalog_sha256: row.snap_catalog_sha256,
                  synced_at: toIso(row.snap_synced_at),
                  tools: row.snap_tools_json,
                }
              : null;
          return toServerView(row, snapshot);
        });
        return { items };
      });
    },

    async get(actor, serverId) {
      return withOwnerRead(pool, actor.ownerId, async (client) => {
        const row = await lockOwnedServer(client, actor.ownerId, serverId, '');
        const snapshot = await readLatestSnapshot(
          client,
          actor.ownerId,
          row.id,
          row.latest_catalog_revision,
        );
        return toServerView(row, snapshot);
      });
    },

    async create(actor, input, requestId) {
      const endpointUrl = normalizeMcpEndpointUrl(input.endpoint_url, options.outboundPolicy);
      const authHeaderName = normalizeMcpAuthHeaderName(input.auth_kind, input.auth_header_name);

      if (input.auth_kind === 'none' && input.credential !== undefined) {
        throw unprocessable('anonymous mcp server must not include a credential', 'INVALID_AUTH');
      }
      if (input.auth_kind !== 'none' && !input.credential) {
        throw unprocessable(
          'authenticated mcp server requires a credential',
          'CREDENTIAL_REQUIRED',
        );
      }

      const id = randomUUID();
      const ciphertext =
        input.auth_kind !== 'none'
          ? sealOrFailClosed(
              {
                ownerId: actor.ownerId,
                serverId: id,
                endpointUrl,
                authKind: input.auth_kind,
                authHeaderName,
              },
              input.credential!,
            )
          : null;

      return withOwnerTransaction(pool, actor.ownerId, async (client) => {
        await assertSession(client, actor);
        await assertWithinResourceQuota(
          client,
          actor.ownerId,
          'maxMcpServers',
          countActiveMcpServers,
        );
        let row: McpServerRow;
        try {
          const { rows } = await client.query<McpServerRow>(
            `INSERT INTO mcp_servers
              (id, owner_id, slug, display_name, endpoint_url, auth_kind, auth_header_name, credential_ciphertext)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             RETURNING id, owner_id, slug, display_name, endpoint_url, auth_kind, auth_header_name,
                       credential_ciphertext, status, revision, grant_revision, latest_catalog_revision,
                       last_synced_at, last_sync_error_code, created_at, updated_at, deleted_at`,
            [
              id,
              actor.ownerId,
              input.slug,
              input.display_name,
              endpointUrl,
              input.auth_kind,
              authHeaderName,
              ciphertext,
            ],
          );
          row = rows[0]!;
        } catch (error) {
          if (isPgUniqueViolation(error)) {
            throw stateConflict('mcp server slug already exists', {
              reason: 'SLUG_ALREADY_EXISTS',
            });
          }
          throw error;
        }
        if (ciphertext !== null) {
          // Audit must commit in the same transaction; failure rolls back credential persistence.
          await recordSecurityAuditEvent(client, {
            ownerId: actor.ownerId,
            actorId: actor.ownerId,
            eventType: 'credential.mcp_server',
            outcome: 'succeeded',
            resourceType: 'mcp_server',
            resourceId: id,
            requestId,
            metadata: { action: 'create' },
          });
        }
        return toServerView(row, null);
      });
    },

    async update(actor, serverId, input, requestId) {
      return withOwnerTransaction(pool, actor.ownerId, async (client) => {
        await assertSession(client, actor);
        const row = await lockOwnedServer(client, actor.ownerId, serverId, 'FOR UPDATE');
        if (row.revision !== input.expected_revision) {
          throw stateConflict('mcp server revision conflict', { reason: 'REVISION_CONFLICT' });
        }

        const nextDisplayName = input.display_name ?? row.display_name;
        const nextEndpointUrl =
          input.endpoint_url !== undefined
            ? normalizeMcpEndpointUrl(input.endpoint_url, options.outboundPolicy)
            : row.endpoint_url;
        const nextAuthKind = input.auth_kind ?? row.auth_kind;
        const rawHeaderForNext =
          input.auth_header_name !== undefined
            ? input.auth_header_name
            : nextAuthKind === row.auth_kind
              ? row.auth_header_name
              : undefined;
        const nextAuthHeaderName = normalizeMcpAuthHeaderName(nextAuthKind, rawHeaderForNext);

        const hadCredential = row.credential_ciphertext !== null;
        const bindingChanged =
          nextEndpointUrl !== row.endpoint_url ||
          nextAuthKind !== row.auth_kind ||
          nextAuthHeaderName !== row.auth_header_name;

        const credentialAction = input.credential.action;
        let nextCiphertext: string | null = row.credential_ciphertext;

        if (nextAuthKind === 'none') {
          if (credentialAction === 'replace') {
            throw unprocessable('anonymous mcp server must not store a credential', 'INVALID_AUTH');
          }
          if (hadCredential && credentialAction !== 'clear') {
            throw unprocessable(
              'switching to anonymous auth requires explicitly clearing the stored credential',
              'CREDENTIAL_CLEAR_REQUIRED',
            );
          }
          nextCiphertext = null;
        } else {
          if (credentialAction === 'clear') {
            throw unprocessable(
              'authenticated mcp server cannot clear credential without switching to anonymous auth',
              'CREDENTIAL_REQUIRED',
            );
          }
          if (hadCredential && bindingChanged && credentialAction !== 'replace') {
            // Never allow an existing credential to be redirected to a new destination or auth header.
            throw unprocessable(
              'changing endpoint or auth configuration requires replacing the stored credential',
              'CREDENTIAL_REPLACEMENT_REQUIRED',
            );
          }
          if (!hadCredential && credentialAction !== 'replace') {
            throw unprocessable(
              'authenticated mcp server requires providing a credential',
              'CREDENTIAL_REQUIRED',
            );
          }
          if (credentialAction === 'replace') {
            // Always bind AAD to the DB-canonical lowercase row.id, never raw route casing.
            nextCiphertext = sealOrFailClosed(
              {
                ownerId: actor.ownerId,
                serverId: row.id,
                endpointUrl: nextEndpointUrl,
                authKind: nextAuthKind,
                authHeaderName: nextAuthHeaderName,
              },
              input.credential.value,
            );
          }
        }

        const grantChanged =
          bindingChanged ||
          credentialAction === 'replace' ||
          (credentialAction === 'clear' && hadCredential);
        const { rows } = await client.query<McpServerRow>(
          `UPDATE mcp_servers
              SET display_name = $3,
                  endpoint_url = $4,
                  auth_kind = $5,
                  auth_header_name = $6,
                  credential_ciphertext = $7,
                  revision = revision + 1,
                  grant_revision = grant_revision + CASE WHEN $8::boolean THEN 1 ELSE 0 END,
                  updated_at = now()
            WHERE owner_id = $1 AND id = $2
           RETURNING id, owner_id, slug, display_name, endpoint_url, auth_kind, auth_header_name,
                     credential_ciphertext, status, revision, grant_revision, latest_catalog_revision,
                     last_synced_at, last_sync_error_code, created_at, updated_at, deleted_at`,
          [
            actor.ownerId,
            row.id,
            nextDisplayName,
            nextEndpointUrl,
            nextAuthKind,
            nextAuthHeaderName,
            nextCiphertext,
            grantChanged,
          ],
        );
        const updated = rows[0]!;

        if (credentialAction === 'replace' || (credentialAction === 'clear' && hadCredential)) {
          await recordSecurityAuditEvent(client, {
            ownerId: actor.ownerId,
            actorId: actor.ownerId,
            eventType: 'credential.mcp_server',
            outcome: 'succeeded',
            resourceType: 'mcp_server',
            resourceId: row.id,
            requestId,
            metadata: { action: credentialAction },
          });
        }

        const snapshot = await readLatestSnapshot(
          client,
          actor.ownerId,
          updated.id,
          updated.latest_catalog_revision,
        );
        return toServerView(updated, snapshot);
      });
    },

    async disable(actor, serverId, expectedRevision) {
      return withOwnerTransaction(pool, actor.ownerId, async (client) => {
        await assertSession(client, actor);
        const row = await lockOwnedServer(client, actor.ownerId, serverId, 'FOR UPDATE');
        if (row.revision !== expectedRevision) {
          throw stateConflict('mcp server revision conflict', { reason: 'REVISION_CONFLICT' });
        }
        if (row.status !== 'active') {
          throw stateConflict('mcp server is not active', { reason: 'SERVER_NOT_ACTIVE' });
        }
        const { rows } = await client.query<McpServerRow>(
          `UPDATE mcp_servers
              SET status = 'disabled',
                  revision = revision + 1,
                  grant_revision = grant_revision + 1,
                  updated_at = now()
            WHERE owner_id = $1 AND id = $2
           RETURNING id, owner_id, slug, display_name, endpoint_url, auth_kind, auth_header_name,
                     credential_ciphertext, status, revision, grant_revision, latest_catalog_revision,
                     last_synced_at, last_sync_error_code, created_at, updated_at, deleted_at`,
          [actor.ownerId, row.id],
        );
        const updated = rows[0]!;
        const snapshot = await readLatestSnapshot(
          client,
          actor.ownerId,
          updated.id,
          updated.latest_catalog_revision,
        );
        return toServerView(updated, snapshot);
      });
    },

    async enable(actor, serverId, expectedRevision) {
      return withOwnerTransaction(pool, actor.ownerId, async (client) => {
        await assertSession(client, actor);
        const row = await lockOwnedServer(client, actor.ownerId, serverId, 'FOR UPDATE');
        if (row.revision !== expectedRevision) {
          throw stateConflict('mcp server revision conflict', { reason: 'REVISION_CONFLICT' });
        }
        if (row.status !== 'disabled') {
          throw stateConflict('mcp server is not disabled', { reason: 'SERVER_NOT_DISABLED' });
        }
        await assertWithinResourceQuota(
          client,
          actor.ownerId,
          'maxMcpServers',
          countActiveMcpServers,
        );
        const { rows } = await client.query<McpServerRow>(
          `UPDATE mcp_servers
              SET status = 'active',
                  revision = revision + 1,
                  updated_at = now()
            WHERE owner_id = $1 AND id = $2
           RETURNING id, owner_id, slug, display_name, endpoint_url, auth_kind, auth_header_name,
                     credential_ciphertext, status, revision, grant_revision, latest_catalog_revision,
                     last_synced_at, last_sync_error_code, created_at, updated_at, deleted_at`,
          [actor.ownerId, row.id],
        );
        const updated = rows[0]!;
        const snapshot = await readLatestSnapshot(
          client,
          actor.ownerId,
          updated.id,
          updated.latest_catalog_revision,
        );
        return toServerView(updated, snapshot);
      });
    },

    async delete(actor, serverId, expectedRevision, requestId) {
      return withOwnerTransaction(pool, actor.ownerId, async (client) => {
        await assertSession(client, actor);
        const row = await lockOwnedServer(client, actor.ownerId, serverId, 'FOR UPDATE');
        if (row.revision !== expectedRevision) {
          throw stateConflict('mcp server revision conflict', { reason: 'REVISION_CONFLICT' });
        }
        const hadCredential = row.credential_ciphertext !== null;
        // Soft-delete preserves slug uniqueness and append-only snapshots while clearing ciphertext
        // and rotating grant_revision so in-flight or future dispatches fail immediately.
        await client.query(
          `UPDATE mcp_servers
              SET status = 'deleted',
                  deleted_at = now(),
                  credential_ciphertext = NULL,
                  revision = revision + 1,
                  grant_revision = grant_revision + 1,
                  updated_at = now()
            WHERE owner_id = $1 AND id = $2`,
          [actor.ownerId, row.id],
        );
        if (hadCredential) {
          await recordSecurityAuditEvent(client, {
            ownerId: actor.ownerId,
            actorId: actor.ownerId,
            eventType: 'credential.mcp_server',
            outcome: 'succeeded',
            resourceType: 'mcp_server',
            resourceId: row.id,
            requestId,
            metadata: { action: 'delete' },
          });
        }
        return { deleted: true as const };
      });
    },

    async sync(actor, serverId, input, signal) {
      // 1. Short read transaction: verify active session and capture starting server versions.
      const start = await withOwnerTransaction(pool, actor.ownerId, async (client) => {
        await assertSession(client, actor);
        const row = await lockOwnedServer(client, actor.ownerId, serverId, 'FOR SHARE');
        if (row.status !== 'active') {
          throw stateConflict('disabled mcp server cannot be synced', {
            reason: 'SERVER_DISABLED',
          });
        }
        if (input.expected_revision !== undefined && row.revision !== input.expected_revision) {
          throw stateConflict('mcp server revision conflict', { reason: 'REVISION_CONFLICT' });
        }
        return row;
      });

      // 2. Decrypt credential outside the transaction; fail closed with zero outbound IO on error.
      let authHeader: { name: string; value: string } | null = null;
      if (start.auth_kind !== 'none') {
        if (!start.credential_ciphertext || !start.auth_header_name) {
          throw notReady('mcp server credential unavailable');
        }
        let secret: string;
        try {
          secret = openMcpCredential(
            {
              ownerId: actor.ownerId,
              serverId: start.id,
              endpointUrl: start.endpoint_url,
              authKind: start.auth_kind,
              authHeaderName: start.auth_header_name,
            },
            start.credential_ciphertext,
          );
        } catch {
          throw notReady('mcp server credential unavailable');
        }
        authHeader =
          start.auth_kind === 'bearer'
            ? { name: 'authorization', value: `Bearer ${secret}` }
            : { name: start.auth_header_name, value: secret };
      }

      // 3. Perform Streamable HTTP discovery outside any DB transaction, re-authorizing every HTTP dispatch.
      const outcome = await syncManagedMcpCatalog(
        {
          serverId: start.id,
          slug: start.slug,
          endpointUrl: start.endpoint_url,
          authHeader,
          signal,
          authorizeDispatch: async (enqueue) => {
            await withOwnerTransaction(pool, actor.ownerId, async (client) => {
              await assertSession(client, actor);
              const current = await lockOwnedServer(
                client,
                actor.ownerId,
                start.id,
                'FOR SHARE',
                true,
              );
              if (
                current.status !== 'active' ||
                current.revision !== start.revision ||
                current.grant_revision !== start.grant_revision ||
                current.latest_catalog_revision !== start.latest_catalog_revision
              ) {
                throw stateConflict('mcp server changed during synchronization', {
                  reason: 'SYNC_STALE',
                });
              }
              enqueue();
            });
          },
        },
        {
          ...(options.outboundPolicy ? { outboundPolicy: options.outboundPolicy } : {}),
          ...(options.outboundTransport ? { outboundTransport: options.outboundTransport } : {}),
          ...(options.syncDeadlineMs ? { deadlineMs: options.syncDeadlineMs } : {}),
        },
      );

      // 4. Short write transaction: lock row, reject stale result, and atomically append snapshot or record error code.
      if (outcome.status === 'failed') {
        // Use FOR UPDATE NOWAIT when recording a sync failure so a concurrent row lock
        // never stalls past the 15s sync deadline; skip error-code persistence on contention.
        try {
          await withOwnerTransaction(pool, actor.ownerId, async (client) => {
            await assertSession(client, actor);
            const current = await lockOwnedServer(
              client,
              actor.ownerId,
              start.id,
              'FOR UPDATE NOWAIT',
              true,
            );
            if (
              current.status !== 'active' ||
              current.revision !== start.revision ||
              current.grant_revision !== start.grant_revision ||
              current.latest_catalog_revision !== start.latest_catalog_revision
            ) {
              return;
            }
            await client.query(
              `UPDATE mcp_servers
                  SET last_sync_error_code = $3,
                      updated_at = now()
                WHERE owner_id = $1 AND id = $2`,
              [actor.ownerId, start.id, outcome.code],
            );
          });
        } catch (error) {
          if (!isPgLockNotAvailable(error)) {
            // Preserve stale conflict / auth failures if the session or server changed;
            // otherwise fall through to the original sync failure.
            if (error instanceof ApplicationError && error.code === 401) throw error;
          }
        }
        throw mapSyncFailure(outcome.code);
      }

      const published = await withOwnerTransaction(pool, actor.ownerId, async (client) => {
        await assertSession(client, actor);
        const current = await lockOwnedServer(client, actor.ownerId, start.id, 'FOR UPDATE', true);
        if (
          current.status !== 'active' ||
          current.revision !== start.revision ||
          current.grant_revision !== start.grant_revision ||
          current.latest_catalog_revision !== start.latest_catalog_revision
        ) {
          throw stateConflict('mcp server changed during synchronization', {
            reason: 'SYNC_STALE',
          });
        }

        const nextCatalogRevision = current.latest_catalog_revision + 1;
        const snapshotId = randomUUID();
        const { rows: snapRows } = await client.query<McpSnapshotRow>(
          `INSERT INTO mcp_server_tool_snapshots
            (id, owner_id, server_id, catalog_revision, grant_revision, tools_json, catalog_sha256)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
           RETURNING id, owner_id, server_id, catalog_revision, grant_revision, tools_json, catalog_sha256, synced_at`,
          [
            snapshotId,
            actor.ownerId,
            start.id,
            nextCatalogRevision,
            current.grant_revision,
            JSON.stringify(outcome.tools),
            outcome.catalogSha256,
          ],
        );
        const snapshotRow = snapRows[0]!;
        const { rows: serverRows } = await client.query<McpServerRow>(
          `UPDATE mcp_servers
              SET latest_catalog_revision = $3,
                  last_synced_at = $4,
                  last_sync_error_code = NULL,
                  updated_at = $4
            WHERE owner_id = $1 AND id = $2
           RETURNING id, owner_id, slug, display_name, endpoint_url, auth_kind, auth_header_name,
                     credential_ciphertext, status, revision, grant_revision, latest_catalog_revision,
                     last_synced_at, last_sync_error_code, created_at, updated_at, deleted_at`,
          [actor.ownerId, start.id, nextCatalogRevision, snapshotRow.synced_at],
        );
        const snapshotView = toSnapshotView(snapshotRow);
        return {
          server: toServerView(serverRows[0]!, snapshotView),
          snapshot: snapshotView,
        };
      });

      return published;
    },
  };
}
