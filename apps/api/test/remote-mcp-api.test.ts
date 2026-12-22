import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import * as http from 'node:http';
import { once } from 'node:events';
import type { Pool, PoolClient } from 'pg';
import { createApp } from '../src/http/app.js';
import { attachConnection } from '../src/http/transport/metadata.js';
import { deriveCsrfToken } from '../src/features/identity/public.js';
import { createRemoteMcpService } from '../src/features/remote-mcp/service.js';
import { openMcpCredential } from '../src/features/remote-mcp/crypto.js';
import type { OutboundAddressPolicy } from '../src/platform/net/outbound-fetch.js';

interface StoredServer {
  id: string;
  owner_id: string;
  slug: string;
  display_name: string;
  endpoint_url: string;
  auth_kind: 'none' | 'bearer' | 'header';
  auth_header_name: string | null;
  credential_ciphertext: string | null;
  status: 'active' | 'disabled' | 'deleted';
  revision: number;
  grant_revision: number;
  latest_catalog_revision: number;
  last_synced_at: Date | null;
  last_sync_error_code: string | null;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

interface StoredSnapshot {
  id: string;
  owner_id: string;
  server_id: string;
  catalog_revision: number;
  grant_revision: number;
  tools_json: unknown[];
  catalog_sha256: string;
  synced_at: Date;
}

interface StoredAudit {
  owner_id: string | null;
  actor_id: string | null;
  event_type: string;
  outcome: string;
  resource_type: string | null;
  resource_id: string | null;
  metadata: Record<string, unknown>;
}

/**
 * In-memory PostgreSQL fixture for unit testing /api/v1/mcp-servers CRUD,
 * optimistic locking, grant_revision, entitlements quota, audit rollback, and sync.
 */
function createInMemoryMcpPool() {
  const servers = new Map<string, StoredServer>();
  const snapshots: StoredSnapshot[] = [];
  const audits: StoredAudit[] = [];
  let failNextAudit = false;
  let lockRowForNowait = false;
  let sawForUpdateNowait = false;
  let snapshotSelectCount = 0;

  function makeClient(): PoolClient {
    let txOwner: string | null = null;
    let savedServers: Map<string, StoredServer> | null = null;
    let savedSnapshotsLen = 0;
    let savedAuditsLen = 0;

    return {
      release() {},
      async query(sql: string, params: unknown[] = []) {
        const normalized = sql.replace(/\s+/g, ' ').trim();
        if (normalized.startsWith('BEGIN')) {
          savedServers = new Map(Array.from(servers.entries()).map(([k, v]) => [k, { ...v }]));
          savedSnapshotsLen = snapshots.length;
          savedAuditsLen = audits.length;
          return { command: 'BEGIN', rows: [], rowCount: 0 };
        }
        if (normalized === 'COMMIT') {
          savedServers = null;
          return { command: 'COMMIT', rows: [], rowCount: 0 };
        }
        if (normalized === 'ROLLBACK') {
          if (savedServers) {
            servers.clear();
            for (const [k, v] of savedServers) servers.set(k, v);
            snapshots.length = savedSnapshotsLen;
            audits.length = savedAuditsLen;
            savedServers = null;
          }
          return { command: 'ROLLBACK', rows: [], rowCount: 0 };
        }
        if (normalized.includes("set_config('app.current_owner_id'")) {
          txOwner = (params[0] as string) || null;
          return { rows: [{ set_config: txOwner }], rowCount: 1 };
        }
        if (normalized.includes("current_setting('app.current_owner_id'")) {
          return { rows: [{ previous: txOwner }], rowCount: 1 };
        }
        if (normalized.includes('pg_advisory_xact_lock')) {
          return { rows: [{ pg_advisory_xact_lock: '' }], rowCount: 1 };
        }
        // Identity lockViewerAccess / isActiveOwner checks
        if (normalized.includes('FROM users') || normalized.includes('FROM sessions')) {
          return { rows: [{ valid: true, status: 'active', admitted: true }], rowCount: 1 };
        }
        // Entitlements lookup: free plan (maxMcpServers = 2)
        if (normalized.includes('LEFT JOIN account_subscriptions')) {
          return {
            rows: [
              {
                plan_code: null,
                billing_status: null,
                current_period_end: null,
                grace_until: null,
                overrides: null,
                expires_at: null,
              },
            ],
            rowCount: 1,
          };
        }
        if (normalized.startsWith('INSERT INTO security_audit_events')) {
          if (failNextAudit) {
            failNextAudit = false;
            throw new Error('simulated audit insert failure');
          }
          audits.push({
            owner_id: (params[1] as string | null) ?? null,
            actor_id: (params[2] as string | null) ?? null,
            event_type: params[3] as string,
            outcome: params[4] as string,
            resource_type: (params[5] as string | null) ?? null,
            resource_id: (params[6] as string | null) ?? null,
            metadata: JSON.parse(params[10] as string) as Record<string, unknown>,
          });
          return { rows: [], rowCount: 1 };
        }
        if (normalized.includes('COUNT(*)::int AS count FROM mcp_servers')) {
          const ownerId = params[0] as string;
          const count = Array.from(servers.values()).filter(
            (s) => s.owner_id === ownerId && s.status === 'active',
          ).length;
          return { rows: [{ count }], rowCount: 1 };
        }
        if (normalized.startsWith('INSERT INTO mcp_servers')) {
          const [
            id,
            owner_id,
            slug,
            display_name,
            endpoint_url,
            auth_kind,
            auth_header_name,
            credential_ciphertext,
          ] = params as [
            string,
            string,
            string,
            string,
            string,
            'none' | 'bearer' | 'header',
            string | null,
            string | null,
          ];
          const conflict = Array.from(servers.values()).some(
            (s) => s.owner_id === owner_id && s.slug === slug,
          );
          if (conflict) {
            const err = Object.assign(new Error('duplicate slug'), { code: '23505' });
            throw err;
          }
          const now = new Date();
          const row: StoredServer = {
            id,
            owner_id,
            slug,
            display_name,
            endpoint_url,
            auth_kind,
            auth_header_name,
            credential_ciphertext,
            status: 'active',
            revision: 1,
            grant_revision: 1,
            latest_catalog_revision: 0,
            last_synced_at: null,
            last_sync_error_code: null,
            created_at: now,
            updated_at: now,
            deleted_at: null,
          };
          servers.set(id, row);
          return { rows: [{ ...row }], rowCount: 1 };
        }
        if (
          normalized.startsWith('SELECT') &&
          normalized.includes('FROM mcp_servers') &&
          normalized.includes('WHERE owner_id = $1 AND id = $2')
        ) {
          if (normalized.includes('FOR UPDATE NOWAIT')) {
            sawForUpdateNowait = true;
            if (lockRowForNowait) {
              throw Object.assign(
                new Error('could not obtain lock on row in relation "mcp_servers"'),
                {
                  code: '55P03',
                },
              );
            }
          }
          const [ownerId, id] = params as [string, string];
          const row = servers.get(id.toLowerCase());
          if (!row || row.owner_id !== ownerId) return { rows: [], rowCount: 0 };
          return { rows: [{ ...row }], rowCount: 1 };
        }
        if (
          normalized.startsWith('SELECT') &&
          normalized.includes('FROM mcp_servers') &&
          normalized.includes('LEFT JOIN mcp_server_tool_snapshots') &&
          normalized.includes("status <> 'deleted'")
        ) {
          const ownerId = params[0] as string;
          const rows = Array.from(servers.values())
            .filter((s) => s.owner_id === ownerId && s.status !== 'deleted')
            .sort(
              (a, b) => a.created_at.getTime() - b.created_at.getTime() || a.id.localeCompare(b.id),
            )
            .map((s) => {
              const snap =
                s.latest_catalog_revision > 0
                  ? snapshots.find(
                      (sn) =>
                        sn.owner_id === s.owner_id &&
                        sn.server_id === s.id &&
                        sn.catalog_revision === s.latest_catalog_revision,
                    )
                  : undefined;
              return {
                ...s,
                snap_id: snap?.id ?? null,
                snap_server_id: snap?.server_id ?? null,
                snap_catalog_revision: snap?.catalog_revision ?? null,
                snap_grant_revision: snap?.grant_revision ?? null,
                snap_tools_json: snap?.tools_json ?? null,
                snap_catalog_sha256: snap?.catalog_sha256 ?? null,
                snap_synced_at: snap?.synced_at ?? null,
              };
            });
          return { rows, rowCount: rows.length };
        }
        if (normalized.startsWith('UPDATE mcp_servers SET display_name = $3')) {
          const [
            ownerId,
            id,
            display_name,
            endpoint_url,
            auth_kind,
            auth_header_name,
            credential_ciphertext,
            bumpGrant,
          ] = params as [
            string,
            string,
            string,
            string,
            'none' | 'bearer' | 'header',
            string | null,
            string | null,
            boolean,
          ];
          const row = servers.get(id);
          if (!row || row.owner_id !== ownerId) return { rows: [], rowCount: 0 };
          row.display_name = display_name;
          row.endpoint_url = endpoint_url;
          row.auth_kind = auth_kind;
          row.auth_header_name = auth_header_name;
          row.credential_ciphertext = credential_ciphertext;
          row.revision += 1;
          if (bumpGrant) row.grant_revision += 1;
          row.updated_at = new Date();
          return { rows: [{ ...row }], rowCount: 1 };
        }
        if (normalized.startsWith("UPDATE mcp_servers SET status = 'disabled'")) {
          const [ownerId, id] = params as [string, string];
          const row = servers.get(id);
          if (!row || row.owner_id !== ownerId) return { rows: [], rowCount: 0 };
          row.status = 'disabled';
          row.revision += 1;
          row.grant_revision += 1;
          row.updated_at = new Date();
          return { rows: [{ ...row }], rowCount: 1 };
        }
        if (normalized.startsWith("UPDATE mcp_servers SET status = 'active'")) {
          const [ownerId, id] = params as [string, string];
          const row = servers.get(id);
          if (!row || row.owner_id !== ownerId) return { rows: [], rowCount: 0 };
          row.status = 'active';
          row.revision += 1;
          row.updated_at = new Date();
          return { rows: [{ ...row }], rowCount: 1 };
        }
        if (normalized.startsWith("UPDATE mcp_servers SET status = 'deleted'")) {
          const [ownerId, id] = params as [string, string];
          const row = servers.get(id);
          if (!row || row.owner_id !== ownerId) return { rows: [], rowCount: 0 };
          row.status = 'deleted';
          row.deleted_at = new Date();
          row.credential_ciphertext = null;
          row.revision += 1;
          row.grant_revision += 1;
          row.updated_at = new Date();
          return { rows: [{ ...row }], rowCount: 1 };
        }
        if (normalized.startsWith('UPDATE mcp_servers SET last_sync_error_code = $3')) {
          const [ownerId, id, errorCode] = params as [string, string, string];
          const row = servers.get(id);
          if (!row || row.owner_id !== ownerId) return { rows: [], rowCount: 0 };
          row.last_sync_error_code = errorCode;
          row.updated_at = new Date();
          return { rows: [{ ...row }], rowCount: 1 };
        }
        if (normalized.startsWith('UPDATE mcp_servers SET latest_catalog_revision = $3')) {
          const [ownerId, id, rev, syncedAt] = params as [string, string, number, Date];
          const row = servers.get(id);
          if (!row || row.owner_id !== ownerId) return { rows: [], rowCount: 0 };
          row.latest_catalog_revision = rev;
          row.last_synced_at = syncedAt;
          row.last_sync_error_code = null;
          row.updated_at = syncedAt;
          return { rows: [{ ...row }], rowCount: 1 };
        }
        if (normalized.startsWith('INSERT INTO mcp_server_tool_snapshots')) {
          const [
            id,
            owner_id,
            server_id,
            catalog_revision,
            grant_revision,
            tools_json,
            catalog_sha256,
          ] = params as [string, string, string, number, number, string, string];
          const snap: StoredSnapshot = {
            id,
            owner_id,
            server_id,
            catalog_revision,
            grant_revision,
            tools_json: JSON.parse(tools_json) as unknown[],
            catalog_sha256,
            synced_at: new Date(),
          };
          snapshots.push(snap);
          return { rows: [{ ...snap }], rowCount: 1 };
        }
        if (normalized.includes('FROM mcp_server_tool_snapshots')) {
          snapshotSelectCount += 1;
          const ownerId = params[0] as string;
          const serverId = params[1] as string;
          const rev = params[2] as number | undefined;
          const matching = snapshots
            .filter(
              (s) =>
                s.owner_id === ownerId &&
                s.server_id === serverId &&
                (rev === undefined || s.catalog_revision === rev),
            )
            .sort((a, b) => b.catalog_revision - a.catalog_revision);
          return {
            rows: matching.slice(0, 1).map((s) => ({ ...s })),
            rowCount: matching.length ? 1 : 0,
          };
        }
        throw new Error(`Unexpected SQL in test fixture: ${normalized}`);
      },
    } as unknown as PoolClient;
  }

  return {
    pool: { connect: async () => makeClient() } as unknown as Pool,
    servers,
    snapshots,
    audits,
    failNextAuditInsert() {
      failNextAudit = true;
    },
    setRowLockContention(locked: boolean) {
      lockRowForNowait = locked;
    },
    get sawForUpdateNowait() {
      return sawForUpdateNowait;
    },
    getSnapshotSelectCount() {
      return snapshotSelectCount;
    },
  };
}

describe('/api/v1/mcp-servers CRUD, S+C+O, credential binding, quota, audit and sync', () => {
  const ownerA = randomUUID();
  const ownerB = randomUUID();
  const sessionA = randomUUID();
  const sessionB = randomUUID();
  const savedEnv = new Map(
    ['BETTER_AUTH_SECRET', 'APP_CREDENTIAL_KEYRING_JSON', 'APP_ORIGIN', 'BILLING_ENABLED'].map(
      (k) => [k, process.env[k]] as const,
    ),
  );

  beforeEach(() => {
    process.env.BETTER_AUTH_SECRET = randomBytes(32).toString('hex');
    process.env.APP_ORIGIN = 'https://app.along.test';
    process.env.BILLING_ENABLED = 'true';
    const k1 = randomBytes(32).toString('base64');
    process.env.APP_CREDENTIAL_KEYRING_JSON = JSON.stringify({
      version: 1,
      active: 'k1',
      keys: { k1 },
    });
  });

  afterEach(() => {
    for (const [k, v] of savedEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  function makeRequest(
    path: string,
    options: {
      method?: string;
      sessionId?: string | null;
      csrf?: string | null;
      origin?: string | null;
      body?: unknown;
      encrypted?: boolean;
      extraHeaders?: Record<string, string>;
    } = {},
  ): Request {
    const method = options.method ?? 'GET';
    const headers: Record<string, string> = { ...(options.extraHeaders ?? {}) };
    if (options.origin !== null) {
      headers.origin = options.origin ?? 'https://app.along.test';
    }
    if (options.csrf !== null && options.sessionId) {
      headers['x-csrf-token'] = options.csrf ?? deriveCsrfToken(options.sessionId);
    }
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    const req = new Request(`https://app.along.test${path}`, {
      method,
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
    attachConnection(req, {
      encrypted: options.encrypted ?? true,
      remoteAddress: null,
      localAddress: null,
    });
    return req;
  }

  test('enforces signed session, excludes extension_token (403), checks Origin, CSRF, and secure connection', async () => {
    const db = createInMemoryMcpPool();
    let actor: {
      ownerId: string;
      sessionId: string | null;
      authKind: 'session' | 'extension_token' | 'dev';
      displayName: string;
      timezoneId: null;
    } | null = {
      ownerId: ownerA,
      sessionId: null,
      authKind: 'extension_token',
      displayName: 'Ext',
      timezoneId: null,
    };

    const app = createApp({
      pool: db.pool,
      apiRateLimitEnabled: false,
      resolveActor: async () => actor,
    });

    // Extension token denied on both GET and POST with 403.
    expect((await app.handle(makeRequest('/api/v1/mcp-servers'))).status).toBe(403);
    expect(
      (
        await app.handle(
          makeRequest('/api/v1/mcp-servers', {
            method: 'POST',
            body: {
              slug: 'docs',
              display_name: 'Docs',
              endpoint_url: 'https://mcp.example.com/rpc',
              auth_kind: 'none',
            },
          }),
        )
      ).status,
    ).toBe(403);

    // Anonymous gets 401.
    actor = null;
    expect((await app.handle(makeRequest('/api/v1/mcp-servers'))).status).toBe(401);

    // Signed session missing Origin -> 403, wrong Origin -> 403, missing CSRF -> 403, insecure connection -> 403.
    actor = {
      ownerId: ownerA,
      sessionId: sessionA,
      authKind: 'session',
      displayName: 'Alice',
      timezoneId: null,
    };
    const validBody = {
      slug: 'docs',
      display_name: 'Docs',
      endpoint_url: 'https://mcp.example.com/rpc',
      auth_kind: 'none',
    };
    expect(
      (
        await app.handle(
          makeRequest('/api/v1/mcp-servers', {
            method: 'POST',
            sessionId: sessionA,
            origin: null,
            body: validBody,
          }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await app.handle(
          makeRequest('/api/v1/mcp-servers', {
            method: 'POST',
            sessionId: sessionA,
            origin: 'https://evil.example',
            body: validBody,
          }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await app.handle(
          makeRequest('/api/v1/mcp-servers', {
            method: 'POST',
            sessionId: sessionA,
            csrf: null,
            body: validBody,
          }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await app.handle(
          makeRequest('/api/v1/mcp-servers', {
            method: 'POST',
            sessionId: sessionA,
            encrypted: false,
            body: validBody,
          }),
        )
      ).status,
    ).toBe(403);
  });

  test('enforces endpoint policy, 422 on endpoint/header change without replacing credential, revision 409, grant_revision rotation, quota, audit rollback, and cross-owner 404', async () => {
    const db = createInMemoryMcpPool();
    let currentOwner = ownerA;
    let currentSession = sessionA;

    const app = createApp({
      pool: db.pool,
      apiRateLimitEnabled: false,
      resolveActor: async () => ({
        ownerId: currentOwner,
        sessionId: currentSession,
        authKind: 'session',
        displayName: 'User',
        timezoneId: null,
      }),
    });

    const call = (path: string, method: string, body?: unknown) =>
      app.handle(makeRequest(path, { method, sessionId: currentSession, body }));

    // Reject insecure / private / userinfo / query / forbidden header on create -> 422.
    for (const bad of [
      {
        slug: 'bad-http',
        display_name: 'Bad',
        endpoint_url: 'http://mcp.example.com/rpc',
        auth_kind: 'none',
      },
      {
        slug: 'bad-ip',
        display_name: 'Bad',
        endpoint_url: 'https://169.254.169.254/mcp',
        auth_kind: 'none',
      },
      {
        slug: 'bad-user',
        display_name: 'Bad',
        endpoint_url: 'https://u:p@mcp.example.com/rpc',
        auth_kind: 'none',
      },
      {
        slug: 'bad-query',
        display_name: 'Bad',
        endpoint_url: 'https://mcp.example.com/rpc?token=leak',
        auth_kind: 'none',
      },
      {
        slug: 'bad-hdr',
        display_name: 'Bad',
        endpoint_url: 'https://mcp.example.com/rpc',
        auth_kind: 'header',
        auth_header_name: 'Cookie',
        credential: 'secret',
      },
      {
        slug: 'bad-encoded-len',
        display_name: 'Bad Encoded',
        endpoint_url: `https://mcp.example.com/${'测'.repeat(300)}`,
        auth_kind: 'none',
      },
    ]) {
      expect((await call('/api/v1/mcp-servers', 'POST', bad)).status).toBe(422);
    }

    // Create credentialed server -> 200, never echoes secret, writes sanitized credential.mcp_server audit.
    const createRes = await call('/api/v1/mcp-servers', 'POST', {
      slug: 'docs-one',
      display_name: 'Docs One',
      endpoint_url: 'https://MCP.Example.COM:443/rpc',
      auth_kind: 'bearer',
      credential: 'super-secret-token-1',
    });
    expect(createRes.status).toBe(200);
    const createdText = await createRes.text();
    expect(createdText).not.toContain('super-secret-token-1');
    const created = (JSON.parse(createdText) as { data: Record<string, unknown> }).data;
    expect(created).toMatchObject({
      slug: 'docs-one',
      endpoint_url: 'https://mcp.example.com/rpc',
      auth_kind: 'bearer',
      auth_header_name: 'authorization',
      has_credential: true,
      status: 'active',
      revision: 1,
      grant_revision: 1,
    });
    const serverId = created.id as string;
    expect(db.audits).toHaveLength(1);
    expect(db.audits[0]).toMatchObject({
      owner_id: ownerA,
      actor_id: ownerA,
      event_type: 'credential.mcp_server',
      outcome: 'succeeded',
      resource_type: 'mcp_server',
      resource_id: serverId,
      metadata: { action: 'create' },
    });

    // Cross-owner read & write return 404.
    currentOwner = ownerB;
    currentSession = sessionB;
    expect((await call(`/api/v1/mcp-servers/${serverId}`, 'GET')).status).toBe(404);
    expect(
      (
        await call(`/api/v1/mcp-servers/${serverId}`, 'PATCH', {
          expected_revision: 1,
          display_name: 'Hijack',
        })
      ).status,
    ).toBe(404);
    currentOwner = ownerA;
    currentSession = sessionA;

    // Changing endpoint without replacing credential -> 422 and state unchanged.
    expect(
      (
        await call(`/api/v1/mcp-servers/${serverId}`, 'PATCH', {
          expected_revision: 1,
          endpoint_url: 'https://other.example.com/rpc',
        })
      ).status,
    ).toBe(422);
    expect(db.servers.get(serverId)?.endpoint_url).toBe('https://mcp.example.com/rpc');
    expect(db.servers.get(serverId)?.revision).toBe(1);

    // Changing endpoint WITH credential replacement via UPPERCASE UUID path -> 200, binds AAD to lowercase row.id!
    const updateRes = await call(`/api/v1/mcp-servers/${serverId.toUpperCase()}`, 'PATCH', {
      expected_revision: 1,
      endpoint_url: 'https://other.example.com/rpc',
      credential: { action: 'replace', value: 'super-secret-token-2' },
    });
    expect(updateRes.status).toBe(200);
    const updated = (await updateRes.json()) as { data: Record<string, unknown> };
    expect(updated.data).toMatchObject({
      endpoint_url: 'https://other.example.com/rpc',
      revision: 2,
      grant_revision: 2,
    });
    expect(
      openMcpCredential(
        {
          ownerId: ownerA,
          serverId: serverId.toLowerCase(),
          endpointUrl: 'https://other.example.com/rpc',
          authKind: 'bearer',
          authHeaderName: 'authorization',
        },
        db.servers.get(serverId)!.credential_ciphertext!,
      ),
    ).toBe('super-secret-token-2');

    // Stale expected_revision -> 409.
    expect(
      (
        await call(`/api/v1/mcp-servers/${serverId}`, 'PATCH', {
          expected_revision: 1,
          display_name: 'Stale',
        })
      ).status,
    ).toBe(409);

    // Audit failure rolls back the entire credential mutation.
    db.failNextAuditInsert();
    const rolledBack = await call(`/api/v1/mcp-servers/${serverId}`, 'PATCH', {
      expected_revision: 2,
      credential: { action: 'replace', value: 'rolled-back-secret' },
    });
    expect(rolledBack.status).toBe(500);
    expect(db.servers.get(serverId)?.revision).toBe(2);
    expect(db.servers.get(serverId)?.grant_revision).toBe(2);

    // Enforce maxMcpServers quota (free plan = 2): 2nd active succeeds, 3rd returns 429 BUDGET_EXCEEDED.
    expect(
      (
        await call('/api/v1/mcp-servers', 'POST', {
          slug: 'docs-two',
          display_name: 'Docs Two',
          endpoint_url: 'https://two.example.com/rpc',
          auth_kind: 'none',
        })
      ).status,
    ).toBe(200);
    const quotaHit = await call('/api/v1/mcp-servers', 'POST', {
      slug: 'docs-three',
      display_name: 'Docs Three',
      endpoint_url: 'https://three.example.com/rpc',
      auth_kind: 'none',
    });
    expect(quotaHit.status).toBe(429);
    expect(await quotaHit.json()).toMatchObject({
      error: {
        code: 'BUDGET_EXCEEDED',
        details: { reason: 'QUOTA_EXCEEDED', quota_key: 'maxMcpServers' },
      },
    });

    // Disable increments grant_revision; delete clears ciphertext, increments grant_revision, hides server (404), preserves slug uniqueness.
    const disableRes = await call(`/api/v1/mcp-servers/${serverId}/actions/disable`, 'POST', {
      expected_revision: 2,
    });
    expect(disableRes.status).toBe(200);
    expect(((await disableRes.json()) as { data: Record<string, unknown> }).data).toMatchObject({
      status: 'disabled',
      revision: 3,
      grant_revision: 3,
    });

    const deleteRes = await call(`/api/v1/mcp-servers/${serverId}/actions/delete`, 'POST', {
      expected_revision: 3,
    });
    expect(deleteRes.status).toBe(200);
    expect(db.servers.get(serverId)?.status).toBe('deleted');
    expect(db.servers.get(serverId)?.credential_ciphertext).toBeNull();
    expect(db.servers.get(serverId)?.grant_revision).toBe(4);
    expect((await call(`/api/v1/mcp-servers/${serverId}`, 'GET')).status).toBe(404);
    expect(db.audits.at(-1)).toMatchObject({
      event_type: 'credential.mcp_server',
      resource_id: serverId,
      metadata: { action: 'delete' },
    });
  });

  test('syncs against real local HTTP MCP server and refuses stale result if server mutates during discovery', async () => {
    let holdToolsList: (() => void) | null = null;
    const reachedToolsList = Promise.withResolvers<void>();
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          id?: number;
          method: string;
        };
        if (rpc.method === 'initialize') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                protocolVersion: '2025-06-18',
                capabilities: { tools: {} },
                serverInfo: { name: 'local-mcp', version: '1.0.0' },
              },
            }),
          );
        } else if (rpc.method === 'notifications/initialized') {
          res.writeHead(202);
          res.end();
        } else if (rpc.method === 'tools/list') {
          const finish = () => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: rpc.id,
                result: {
                  tools: [
                    {
                      name: 'lookup_doc',
                      description: 'Lookup document',
                      annotations: { readOnlyHint: true },
                      inputSchema: {
                        type: 'object',
                        properties: { id: { type: 'string' } },
                        required: ['id'],
                        additionalProperties: false,
                      },
                    },
                  ],
                },
              }),
            );
          };
          if (holdToolsList === null) {
            finish();
          } else {
            reachedToolsList.resolve();
            holdToolsList = finish;
          }
        }
      });
    });
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('missing server address');
    const origin = `http://127.0.0.1:${addr.port}`;
    const testPolicy: OutboundAddressPolicy = {
      allowHttpOrigin: (u) => u.origin === origin,
      allowNonPublicAddress: (u, ip) => u.origin === origin && ip === '127.0.0.1',
    };

    const db = createInMemoryMcpPool();
    const remoteMcp = createRemoteMcpService(db.pool, { outboundPolicy: testPolicy });
    const app = createApp({
      pool: db.pool,
      apiRateLimitEnabled: false,
      remoteMcp,
      resolveActor: async () => ({
        ownerId: ownerA,
        sessionId: sessionA,
        authKind: 'session',
        displayName: 'Alice',
        timezoneId: null,
      }),
    });

    try {
      const createdRes = await app.handle(
        makeRequest('/api/v1/mcp-servers', {
          method: 'POST',
          sessionId: sessionA,
          body: {
            slug: 'local-docs',
            display_name: 'Local Docs',
            endpoint_url: `${origin}/mcp`,
            auth_kind: 'bearer',
            credential: 'sync-secret',
          },
        }),
      );
      const created = ((await createdRes.json()) as { data: { id: string } }).data;

      const syncRes = await app.handle(
        makeRequest(`/api/v1/mcp-servers/${created.id}/actions/sync`, {
          method: 'POST',
          sessionId: sessionA,
          body: {},
        }),
      );
      expect(syncRes.status).toBe(200);
      const synced = (await syncRes.json()) as {
        data: {
          server: { latest_catalog_revision: number };
          snapshot: { catalog_revision: number; tools: unknown[] };
        };
      };
      expect(synced.data.server.latest_catalog_revision).toBe(1);
      expect(synced.data.snapshot.catalog_revision).toBe(1);
      expect(synced.data.snapshot.tools).toHaveLength(1);
      expect(db.snapshots).toHaveLength(1);

      // List returns joined latest_snapshot in one query without issuing per-server snapshot SELECTs.
      const selectsBeforeList = db.getSnapshotSelectCount();
      const listRes = await app.handle(
        makeRequest('/api/v1/mcp-servers', { method: 'GET', sessionId: sessionA }),
      );
      expect(listRes.status).toBe(200);
      const listed = (await listRes.json()) as {
        data: {
          items: Array<{
            id: string;
            latest_snapshot: { catalog_revision: number; tools: unknown[] } | null;
          }>;
        };
      };
      expect(listed.data.items).toHaveLength(1);
      expect(listed.data.items[0]?.id).toBe(created.id);
      expect(listed.data.items[0]?.latest_snapshot?.catalog_revision).toBe(1);
      expect(listed.data.items[0]?.latest_snapshot?.tools).toHaveLength(1);
      expect(db.getSnapshotSelectCount()).toBe(selectsBeforeList);

      // Start a 2nd sync, mutate server (disable) while tools/list is in flight -> stale sync returns 409 and does NOT publish snapshot #2!
      holdToolsList = () => {};
      const inFlight = app.handle(
        makeRequest(`/api/v1/mcp-servers/${created.id}/actions/sync`, {
          method: 'POST',
          sessionId: sessionA,
          body: {},
        }),
      );
      await reachedToolsList.promise;
      expect(
        (
          await app.handle(
            makeRequest(`/api/v1/mcp-servers/${created.id}/actions/disable`, {
              method: 'POST',
              sessionId: sessionA,
              body: { expected_revision: 1 },
            }),
          )
        ).status,
      ).toBe(200);
      holdToolsList();
      expect((await inFlight).status).toBe(409);
      expect(db.snapshots).toHaveLength(1);
    } finally {
      const closed = new Promise<void>((resolve, reject) =>
        server.close((error) =>
          error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING'
            ? reject(error)
            : resolve(),
        ),
      );
      server.closeAllConnections();
      await closed;
    }
  });

  test('sync timeout uses FOR UPDATE NOWAIT and returns 504 immediately when the server row is concurrently locked', async () => {
    const server = http.createServer(() => {
      // Hold connection open without responding so sync hits the configured deadline.
    });
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('missing server address');
    const origin = `http://127.0.0.1:${addr.port}`;
    const testPolicy: OutboundAddressPolicy = {
      allowHttpOrigin: (u) => u.origin === origin,
      allowNonPublicAddress: (u, ip) => u.origin === origin && ip === '127.0.0.1',
    };

    const db = createInMemoryMcpPool();
    const remoteMcp = createRemoteMcpService(db.pool, {
      outboundPolicy: testPolicy,
      syncDeadlineMs: 80,
    });
    const actor = { ownerId: ownerA, sessionId: sessionA };

    try {
      const created = await remoteMcp.create(actor, {
        slug: 'timeout-lock',
        display_name: 'Timeout Lock',
        endpoint_url: `${origin}/mcp`,
        auth_kind: 'none',
      });
      db.setRowLockContention(true);
      const started = performance.now();
      await expect(remoteMcp.sync(actor, created.id, {})).rejects.toMatchObject({
        code: 504,
        errorCode: 'REMOTE_MCP_TIMEOUT',
      });
      expect(performance.now() - started).toBeLessThan(400);
      expect(db.sawForUpdateNowait).toBe(true);
      // Lock contention skipped error-code write-back without disturbing concurrent writer state.
      expect(db.servers.get(created.id)?.last_sync_error_code).toBeNull();
    } finally {
      const closed = new Promise<void>((resolve, reject) =>
        server.close((error) =>
          error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING'
            ? reject(error)
            : resolve(),
        ),
      );
      server.closeAllConnections();
      await closed;
    }
  });
});
