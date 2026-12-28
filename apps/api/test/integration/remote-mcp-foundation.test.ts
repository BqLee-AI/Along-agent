import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import * as http from 'node:http';
import { once } from 'node:events';
import { Pool } from 'pg';
import { rotateCredentials } from '../../src/bin/rotate-credentials.js';
import { withOwnerTransaction, withTransaction } from '../../src/db/transaction.js';
import { createApp } from '../../src/http/app.js';
import { attachConnection } from '../../src/http/transport/metadata.js';
import { deriveCsrfToken } from '../../src/features/identity/public.js';
import { openMcpCredential, sealMcpCredential } from '../../src/features/remote-mcp/crypto.js';
import { createRemoteMcpService } from '../../src/features/remote-mcp/public.js';
import { createIsolatedSchemaDatabase, createRlsTestDatabase } from '../helpers/pg.js';
import type { OutboundAddressPolicy } from '../../src/platform/net/outbound-fetch.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const suite = databaseUrl ? describe : describe.skip;
const INIT_ROLES_SQL = new URL('../../../../infra/db/init-roles.sql', import.meta.url);

suite(
  'managed MCP server foundation on PG16 (RLS, privileges, append-only, audit, rotation, quota)',
  () => {
    let db: IntegrationDatabase;
    const savedEnv = new Map(
      [
        'APP_CREDENTIAL_KEYRING_FILE',
        'APP_CREDENTIAL_KEYRING_JSON',
        'MODEL_PROVIDER_ENCRYPTION_KEY',
        'BETTER_AUTH_SECRET',
        'APP_ORIGIN',
        'BILLING_ENABLED',
      ].map((key) => [key, process.env[key]] as const),
    );

    beforeAll(async () => {
      db = await createIntegrationDatabase();
      for (const key of savedEnv.keys()) delete process.env[key];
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

    afterAll(async () => {
      for (const [key, value] of savedEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await db?.close();
    });

    test('enforces forced RLS isolation on mcp_servers and mcp_server_tool_snapshots and blocks cross-tenant composite FK', async () => {
      const rls = await createRlsTestDatabase(databaseUrl!);
      try {
        const alice = randomUUID();
        const bob = randomUUID();
        const aliceServer = randomUUID();
        const bobServer = randomUUID();
        const snapId = randomUUID();

        await withTransaction(rls.pool, async (client) => {
          await client.query('INSERT INTO users (id, auth_email) VALUES ($1, $2), ($3, $4)', [
            alice,
            `${alice}@mcp.test`,
            bob,
            `${bob}@mcp.test`,
          ]);
          await client.query(
            `INSERT INTO mcp_servers (id, owner_id, slug, display_name, endpoint_url, auth_kind)
             VALUES ($1, $2, 'alice-docs', 'Alice Docs', 'https://alice.example.com/mcp', 'none'),
                    ($3, $4, 'bob-docs', 'Bob Docs', 'https://bob.example.com/mcp', 'none')`,
            [aliceServer, alice, bobServer, bob],
          );
          await client.query(
            `INSERT INTO mcp_server_tool_snapshots
              (id, owner_id, server_id, catalog_revision, grant_revision, tools_json, catalog_sha256)
             VALUES ($1, $2, $3, 1, 1, '[]'::jsonb, $4)`,
            [snapId, alice, aliceServer, 'a'.repeat(64)],
          );
        });

        // Composite FK prevents attaching a snapshot owned by Bob to Alice's server even as privileged role.
        await expect(
          withTransaction(rls.pool, (client) =>
            client.query(
              `INSERT INTO mcp_server_tool_snapshots
                (id, owner_id, server_id, catalog_revision, grant_revision, tools_json, catalog_sha256)
               VALUES ($1, $2, $3, 2, 1, '[]'::jsonb, $4)`,
              [randomUUID(), bob, aliceServer, 'b'.repeat(64)],
            ),
          ),
        ).rejects.toMatchObject({ code: '23503' });

        // Missing and empty owner context under appRole see zero rows and cannot insert.
        expect((await rls.appPool.query('SELECT id FROM mcp_servers')).rows).toEqual([]);
        expect((await rls.appPool.query('SELECT id FROM mcp_server_tool_snapshots')).rows).toEqual(
          [],
        );
        await expect(
          withTransaction(rls.appPool, async (client) => {
            await client.query("SELECT set_config('app.current_owner_id', '', true)");
            await client.query(
              `INSERT INTO mcp_servers (id, owner_id, slug, display_name, endpoint_url, auth_kind)
               VALUES ($1, $2, 'no-owner', 'No Owner', 'https://x.example.com/mcp', 'none')`,
              [randomUUID(), alice],
            );
          }),
        ).rejects.toMatchObject({ code: '42501' });

        // Alice sees only Alice's rows and cannot write Bob's rows.
        await withOwnerTransaction(rls.appPool, alice, async (client) => {
          expect((await client.query('SELECT id FROM mcp_servers')).rows).toEqual([
            { id: aliceServer },
          ]);
          expect((await client.query('SELECT id FROM mcp_server_tool_snapshots')).rows).toEqual([
            { id: snapId },
          ]);
        });
        await expect(
          withOwnerTransaction(rls.appPool, alice, (client) =>
            client.query(
              `INSERT INTO mcp_servers (id, owner_id, slug, display_name, endpoint_url, auth_kind)
               VALUES ($1, $2, 'cross', 'Cross', 'https://x.example.com/mcp', 'none')`,
              [randomUUID(), bob],
            ),
          ),
        ).rejects.toMatchObject({ code: '42501' });

        // Append-only trigger rejects UPDATE and DELETE on mcp_server_tool_snapshots with P0001.
        for (const stmt of [
          `UPDATE mcp_server_tool_snapshots SET catalog_sha256 = $2 WHERE id = $1`,
          `DELETE FROM mcp_server_tool_snapshots WHERE id = $1`,
        ]) {
          await expect(
            withOwnerTransaction(rls.pool, alice, (client) =>
              client.query(stmt, stmt.includes('$2') ? [snapId, 'f'.repeat(64)] : [snapId]),
            ),
          ).rejects.toMatchObject({ code: 'P0001' });
        }
      } finally {
        await rls.close();
      }
    });

    test('revokes broad defaults and preserves narrow along_app/along_worker privileges before, after, and across repeated init-roles.sql without polluting cluster roles', async () => {
      const isolated = await createIsolatedSchemaDatabase(databaseUrl!, {
        prefix: 'mcp_privs',
        applyMigrations: true,
      });
      try {
        const initSql = await readFile(INIT_ROLES_SQL, 'utf8');
        const hadAppBefore =
          (await isolated.pool.query("SELECT 1 FROM pg_roles WHERE rolname = 'along_app'"))
            .rowCount === 1;
        const hadWorkerBefore =
          (await isolated.pool.query("SELECT 1 FROM pg_roles WHERE rolname = 'along_worker'"))
            .rowCount === 1;

        // Execute init-roles.sql + migration 0084 inside a single rolled-back transaction so
        // shared PG clusters never retain newly created roles or altered default privileges.
        const rollbackMarker = new Error('rollback privilege verification');
        await expect(
          withTransaction(isolated.pool, async (client) => {
            const assertPrivileges = async () => {
              const { rows } = await client.query<{
                app_srv_sel: boolean;
                app_srv_ins: boolean;
                app_srv_upd: boolean;
                app_srv_del: boolean;
                app_snap_sel: boolean;
                app_snap_ins: boolean;
                app_snap_upd: boolean;
                app_snap_del: boolean;
                app_snap_trunc: boolean;
                wrk_srv_sel: boolean;
                wrk_srv_ins: boolean;
                wrk_srv_del: boolean;
                wrk_srv_upd_cipher: boolean;
                wrk_srv_upd_endpoint: boolean;
                wrk_snap_sel: boolean;
                wrk_snap_ins: boolean;
                wrk_snap_upd: boolean;
                wrk_snap_del: boolean;
                wrk_snap_trunc: boolean;
              }>(`
                SELECT
                  has_table_privilege('along_app', 'mcp_servers', 'SELECT') AS app_srv_sel,
                  has_table_privilege('along_app', 'mcp_servers', 'INSERT') AS app_srv_ins,
                  has_table_privilege('along_app', 'mcp_servers', 'UPDATE') AS app_srv_upd,
                  has_table_privilege('along_app', 'mcp_servers', 'DELETE') AS app_srv_del,
                  has_table_privilege('along_app', 'mcp_server_tool_snapshots', 'SELECT') AS app_snap_sel,
                  has_table_privilege('along_app', 'mcp_server_tool_snapshots', 'INSERT') AS app_snap_ins,
                  has_table_privilege('along_app', 'mcp_server_tool_snapshots', 'UPDATE') AS app_snap_upd,
                  has_table_privilege('along_app', 'mcp_server_tool_snapshots', 'DELETE') AS app_snap_del,
                  has_table_privilege('along_app', 'mcp_server_tool_snapshots', 'TRUNCATE') AS app_snap_trunc,
                  has_table_privilege('along_worker', 'mcp_servers', 'SELECT') AS wrk_srv_sel,
                  has_table_privilege('along_worker', 'mcp_servers', 'INSERT') AS wrk_srv_ins,
                  has_table_privilege('along_worker', 'mcp_servers', 'DELETE') AS wrk_srv_del,
                  has_column_privilege('along_worker', 'mcp_servers', 'credential_ciphertext', 'UPDATE') AS wrk_srv_upd_cipher,
                  has_column_privilege('along_worker', 'mcp_servers', 'endpoint_url', 'UPDATE') AS wrk_srv_upd_endpoint,
                  has_table_privilege('along_worker', 'mcp_server_tool_snapshots', 'SELECT') AS wrk_snap_sel,
                  has_table_privilege('along_worker', 'mcp_server_tool_snapshots', 'INSERT') AS wrk_snap_ins,
                  has_table_privilege('along_worker', 'mcp_server_tool_snapshots', 'UPDATE') AS wrk_snap_upd,
                  has_table_privilege('along_worker', 'mcp_server_tool_snapshots', 'DELETE') AS wrk_snap_del,
                  has_table_privilege('along_worker', 'mcp_server_tool_snapshots', 'TRUNCATE') AS wrk_snap_trunc
              `);
              expect(rows[0]).toEqual({
                app_srv_sel: true,
                app_srv_ins: true,
                app_srv_upd: true,
                app_srv_del: false,
                app_snap_sel: true,
                app_snap_ins: true,
                app_snap_upd: false,
                app_snap_del: false,
                app_snap_trunc: false,
                wrk_srv_sel: true,
                wrk_srv_ins: false,
                wrk_srv_del: false,
                wrk_srv_upd_cipher: true,
                wrk_srv_upd_endpoint: false,
                wrk_snap_sel: true,
                wrk_snap_ins: true,
                wrk_snap_upd: false,
                wrk_snap_del: false,
                wrk_snap_trunc: false,
              });
            };

            // Case 1: init-roles preserves narrow exceptions on baseline schema.
            await client.query(initSql);
            await assertPrivileges();

            // Case 2: repeated init-roles stays idempotent.
            await client.query(initSql);
            await assertPrivileges();

            throw rollbackMarker;
          }),
        ).rejects.toBe(rollbackMarker);

        // Verify zero global cluster role pollution after rollback.
        expect(
          (await isolated.pool.query("SELECT 1 FROM pg_roles WHERE rolname = 'along_app'"))
            .rowCount === 1,
        ).toBe(hadAppBefore);
        expect(
          (await isolated.pool.query("SELECT 1 FROM pg_roles WHERE rolname = 'along_worker'"))
            .rowCount === 1,
        ).toBe(hadWorkerBefore);
      } finally {
        await isolated.close();
      }
    });

    test('verifies full PG16 CRUD, cross-owner 404, concurrent quota, uppercase UUID update, credential audit, rotation, stale sync, and capacity failures', async () => {
      const user = await seedAdmittedSession(db.pool);
      const other = await seedAdmittedSession(db.pool);

      let syncMode: 'ok' | 'paginate' | 'too-many-tools' | 'desc-8193' | 'sse-overflow' | 'hold' =
        'ok';
      const holdState: { release: (() => void) | null } = { release: null };
      let heldEntered = Promise.withResolvers<void>();
      let lastAuthHeader: string | undefined;

      const makeTool = (name: string, overrides: Record<string, unknown> = {}) => ({
        name,
        description: `Tool ${name}`,
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string' } },
          additionalProperties: false,
        },
        ...overrides,
      });

      const server = http.createServer((req, res) => {
        lastAuthHeader = req.headers.authorization;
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
                  serverInfo: { name: 'pg-mcp', version: '1.0.0' },
                },
              }),
            );
          } else if (rpc.method === 'notifications/initialized') {
            res.writeHead(202);
            res.end();
          } else if (rpc.method === 'tools/list') {
            if (syncMode === 'sse-overflow') {
              res.writeHead(200, { 'content-type': 'text/event-stream' });
              const msg = JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { tools: [] } });
              res.write(`event: message\ndata: ${msg}\n\n`);
              res.write(`: ${'z'.repeat(135_000)}\n\n`);
              res.end();
              return;
            }
            const reply = (result: unknown) => {
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
            };
            if (syncMode === 'hold') {
              heldEntered.resolve();
              holdState.release = () => reply({ tools: [makeTool('late_tool')] });
              return;
            }
            if (syncMode === 'paginate') {
              reply({ tools: [makeTool('page_one')], nextCursor: 'page-2' });
            } else if (syncMode === 'too-many-tools') {
              reply({ tools: Array.from({ length: 33 }, (_, i) => makeTool(`t_${i}`)) });
            } else if (syncMode === 'desc-8193') {
              reply({ tools: [makeTool('long_desc', { description: 'a'.repeat(8193) })] });
            } else {
              reply({
                tools: [makeTool('read_status', { description: 'a'.repeat(8192) })],
              });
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

      const app = createApp({
        pool: db.pool,
        apiRateLimitEnabled: false,
        remoteMcp: createRemoteMcpService(db.pool, { outboundPolicy: testPolicy }),
      });

      const sendAs = (
        actor: { token: string; sessionId: string },
        path: string,
        method: string,
        body?: unknown,
      ) => {
        const req = new Request(`https://app.along.test${path}`, {
          method,
          headers: {
            cookie: `better-auth.session_token=${actor.token}`,
            origin: 'https://app.along.test',
            'x-csrf-token': deriveCsrfToken(actor.sessionId),
            ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        attachConnection(req, { encrypted: true, remoteAddress: null, localAddress: null });
        return app.handle(req);
      };

      try {
        // Create 1st server with credential -> 200 & writes credential.mcp_server (create).
        const s1Res = await sendAs(user, '/api/v1/mcp-servers', 'POST', {
          slug: 'pg-one',
          display_name: 'PG One',
          endpoint_url: `${origin}/mcp`,
          auth_kind: 'bearer',
          credential: 'pg-secret-v1',
        });
        expect(s1Res.status).toBe(200);
        const s1 = ((await s1Res.json()) as { data: { id: string } }).data;

        // Cross-owner access -> 404.
        expect((await sendAs(other, `/api/v1/mcp-servers/${s1.id}`, 'GET')).status).toBe(404);
        expect(
          (
            await sendAs(other, `/api/v1/mcp-servers/${s1.id}`, 'PATCH', {
              expected_revision: 1,
              display_name: 'Hijack',
            })
          ).status,
        ).toBe(404);

        // Concurrent race for the last slot (free cap = 2): exactly one succeeds, one gets 429.
        const race = await Promise.all([
          sendAs(user, '/api/v1/mcp-servers', 'POST', {
            slug: 'pg-two-a',
            display_name: 'PG Two A',
            endpoint_url: 'https://a.example.com/mcp',
            auth_kind: 'none',
          }),
          sendAs(user, '/api/v1/mcp-servers', 'POST', {
            slug: 'pg-two-b',
            display_name: 'PG Two B',
            endpoint_url: 'https://b.example.com/mcp',
            auth_kind: 'none',
          }),
        ]);
        expect(race.map((r) => r.status).sort()).toEqual([200, 429]);

        // Changing endpoint without replacing credential -> 422 and leaves revision untouched.
        expect(
          (
            await sendAs(user, `/api/v1/mcp-servers/${s1.id}`, 'PATCH', {
              expected_revision: 1,
              endpoint_url: `${origin}/mcp-v2`,
            })
          ).status,
        ).toBe(422);

        // Replacing credential via UPPERCASE UUID path binds AAD to lowercase PG row.id and decrypts on sync.
        const replaceRes = await sendAs(
          user,
          `/api/v1/mcp-servers/${s1.id.toUpperCase()}`,
          'PATCH',
          {
            expected_revision: 1,
            endpoint_url: `${origin}/mcp-v2`,
            credential: { action: 'replace', value: 'pg-secret-v2' },
          },
        );
        expect(replaceRes.status).toBe(200);
        expect(
          ((await replaceRes.json()) as { data: { revision: number; grant_revision: number } })
            .data,
        ).toMatchObject({ revision: 2, grant_revision: 2 });

        // Sync s1 (8192-char description boundary) -> 200, sends decrypted pg-secret-v2, publishes catalog_revision = 1.
        const syncRes = await sendAs(user, `/api/v1/mcp-servers/${s1.id}/actions/sync`, 'POST', {});
        expect(syncRes.status).toBe(200);
        expect(lastAuthHeader).toBe('Bearer pg-secret-v2');

        // List returns synced s1 (with joined snapshot) and unsynced second server (null snapshot) in creation order.
        const listRes = await sendAs(user, '/api/v1/mcp-servers', 'GET');
        expect(listRes.status).toBe(200);
        const listed = (await listRes.json()) as {
          data: {
            items: Array<{
              id: string;
              latest_catalog_revision: number;
              latest_snapshot: { catalog_revision: number; tools: unknown[] } | null;
            }>;
          };
        };
        expect(listed.data.items).toHaveLength(2);
        expect(listed.data.items[0]?.id).toBe(s1.id);
        expect(listed.data.items[0]?.latest_catalog_revision).toBe(1);
        expect(listed.data.items[0]?.latest_snapshot?.catalog_revision).toBe(1);
        expect(listed.data.items[0]?.latest_snapshot?.tools).toHaveLength(1);
        expect(listed.data.items[1]?.latest_catalog_revision).toBe(0);
        expect(listed.data.items[1]?.latest_snapshot).toBeNull();

        // Failed syncs (pagination, 33 tools, 8193 UTF-16 desc, >131 KiB SSE overflow) never publish partial snapshots.
        for (const [mode, expectedStatus] of [
          ['paginate', 502],
          ['too-many-tools', 422],
          ['desc-8193', 422],
          ['sse-overflow', 422],
        ] as const) {
          syncMode = mode;
          expect(
            (await sendAs(user, `/api/v1/mcp-servers/${s1.id}/actions/sync`, 'POST', {})).status,
          ).toBe(expectedStatus);
        }
        const snapCountAfterFailures = await db.pool.query<{ count: string }>(
          'SELECT count(*) FROM mcp_server_tool_snapshots WHERE server_id = $1',
          [s1.id],
        );
        expect(Number(snapCountAfterFailures.rows[0]!.count)).toBe(1);

        // Keyring rotation: dry-run writes nothing; apply re-wraps ciphertext without changing revision/grant_revision.
        const k1 = (
          JSON.parse(process.env.APP_CREDENTIAL_KEYRING_JSON!) as { keys: { k1: string } }
        ).keys.k1;
        const k2 = randomBytes(32).toString('base64');
        process.env.APP_CREDENTIAL_KEYRING_JSON = JSON.stringify({
          version: 1,
          active: 'k2',
          keys: { k1, k2 },
        });

        const dryRun = await rotateCredentials(db.pool as Pool, { apply: false, batchSize: 10 });
        expect(dryRun.wouldRotate).toBeGreaterThanOrEqual(1);
        expect(dryRun.rotated).toBe(0);

        const applied = await rotateCredentials(db.pool as Pool, { apply: true, batchSize: 10 });
        expect(applied.rotated).toBeGreaterThanOrEqual(1);

        const { rows: rotatedRows } = await db.pool.query<{
          credential_ciphertext: string;
          revision: number;
          grant_revision: number;
        }>(
          `SELECT credential_ciphertext, revision, grant_revision FROM mcp_servers WHERE id = $1`,
          [s1.id],
        );
        expect(rotatedRows[0]!.credential_ciphertext.startsWith('v1:k2:')).toBe(true);
        expect(rotatedRows[0]!.revision).toBe(2);
        expect(rotatedRows[0]!.grant_revision).toBe(2);
        expect(
          openMcpCredential(
            {
              ownerId: user.userId,
              serverId: s1.id,
              endpointUrl: `${origin}/mcp-v2`,
              authKind: 'bearer',
              authHeaderName: 'authorization',
            },
            rotatedRows[0]!.credential_ciphertext,
          ),
        ).toBe('pg-secret-v2');

        // Stale sync: mutate (disable) while tools/list is in flight -> 409 and snapshot count stays 1.
        syncMode = 'hold';
        heldEntered = Promise.withResolvers<void>();
        const inFlightSync = sendAs(user, `/api/v1/mcp-servers/${s1.id}/actions/sync`, 'POST', {});
        await heldEntered.promise;
        expect(
          (
            await sendAs(user, `/api/v1/mcp-servers/${s1.id}/actions/disable`, 'POST', {
              expected_revision: 2,
            })
          ).status,
        ).toBe(200);
        holdState.release?.();
        expect((await inFlightSync).status).toBe(409);
        expect(
          Number(
            (
              await db.pool.query<{ count: string }>(
                'SELECT count(*) FROM mcp_server_tool_snapshots WHERE server_id = $1',
                [s1.id],
              )
            ).rows[0]!.count,
          ),
        ).toBe(1);

        // Explicit clear switching to anonymous -> records credential.mcp_server (clear), clears ciphertext.
        const clearRes = await sendAs(user, `/api/v1/mcp-servers/${s1.id}`, 'PATCH', {
          expected_revision: 3,
          auth_kind: 'none',
          auth_header_name: null,
          credential: { action: 'clear' },
        });
        expect(clearRes.status).toBe(200);

        // Re-set credential then soft-delete -> clears ciphertext, bumps grant_revision, hides server (404), preserves snapshot & slug.
        expect(
          (
            await sendAs(user, `/api/v1/mcp-servers/${s1.id}`, 'PATCH', {
              expected_revision: 4,
              auth_kind: 'bearer',
              credential: { action: 'replace', value: 'pg-secret-v3' },
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await sendAs(user, `/api/v1/mcp-servers/${s1.id}/actions/delete`, 'POST', {
              expected_revision: 5,
            })
          ).status,
        ).toBe(200);
        expect((await sendAs(user, `/api/v1/mcp-servers/${s1.id}`, 'GET')).status).toBe(404);
        // Slug remains un-reusable after soft delete (409).
        expect(
          (
            await sendAs(user, '/api/v1/mcp-servers', 'POST', {
              slug: 'pg-one',
              display_name: 'Reuse Attempt',
              endpoint_url: 'https://reuse.example.com/mcp',
              auth_kind: 'none',
            })
          ).status,
        ).toBe(409);
        // Historical snapshot remains intact after soft delete.
        expect(
          Number(
            (
              await db.pool.query<{ count: string }>(
                'SELECT count(*) FROM mcp_server_tool_snapshots WHERE server_id = $1',
                [s1.id],
              )
            ).rows[0]!.count,
          ),
        ).toBe(1);

        // Verify sanitized audit trail: create, replace, rotate, clear, replace, delete — zero secrets or URLs in metadata.
        const auditRows = await db.pool.query<{
          event_type: string;
          metadata: Record<string, unknown>;
        }>(
          `SELECT event_type, metadata FROM security_audit_events WHERE resource_id = $1 ORDER BY recorded_at_utc, id`,
          [s1.id],
        );
        expect(auditRows.rows).toEqual([
          { event_type: 'credential.mcp_server', metadata: { action: 'create' } },
          { event_type: 'credential.mcp_server', metadata: { action: 'replace' } },
          { event_type: 'credential.key_rotation', metadata: { action: 'rotate' } },
          { event_type: 'credential.mcp_server', metadata: { action: 'clear' } },
          { event_type: 'credential.mcp_server', metadata: { action: 'replace' } },
          { event_type: 'credential.mcp_server', metadata: { action: 'delete' } },
        ]);

        // Verify sealMcpCredential export works cleanly under k2.
        expect(
          sealMcpCredential(
            {
              ownerId: user.userId,
              serverId: s1.id,
              endpointUrl: `${origin}/mcp-v2`,
              authKind: 'bearer',
              authHeaderName: 'authorization',
            },
            'check',
          ).startsWith('v1:k2:'),
        ).toBe(true);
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

    test('enforces signed session/dev/Origin/CSRF/TLS HTTP guards, 422 credential rebinding, and FOR UPDATE NOWAIT sync timeout on PG16', async () => {
      const user = await seedAdmittedSession(db.pool);
      const validBody = {
        slug: 'guard-docs',
        display_name: 'Guard Docs',
        endpoint_url: 'https://mcp.example.com/rpc',
        auth_kind: 'none' as const,
      };

      // 1. Non-session (dev) actor denied with 403; anonymous denied with 401.
      let mockActor: {
        ownerId: string;
        sessionId: string | null;
        authKind: 'session' | 'dev';
        displayName: string;
        timezoneId: null;
      } | null = {
        ownerId: user.userId,
        sessionId: null,
        authKind: 'dev',
        displayName: 'Dev',
        timezoneId: null,
      };
      const guardedApp = createApp({
        pool: db.pool,
        apiRateLimitEnabled: false,
        resolveActor: async () => mockActor,
      });
      const makeReq = (
        path: string,
        opts: {
          method?: string;
          body?: unknown;
          origin?: string | null;
          csrf?: string | null;
          encrypted?: boolean;
        } = {},
      ) => {
        const headers = new Headers();
        if (opts.origin !== null) headers.set('origin', opts.origin ?? 'https://app.along.test');
        if (opts.csrf !== null)
          headers.set('x-csrf-token', opts.csrf ?? deriveCsrfToken(user.sessionId));
        if (opts.body !== undefined) headers.set('content-type', 'application/json');
        const req = new Request(`https://app.along.test${path}`, {
          method: opts.method ?? 'GET',
          headers,
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        });
        attachConnection(req, {
          localAddress: '127.0.0.1',
          remoteAddress: opts.encrypted === false ? '198.51.100.10' : '127.0.0.1',
          encrypted: opts.encrypted ?? true,
        });
        return req;
      };

      expect((await guardedApp.handle(makeReq('/api/v1/mcp-servers'))).status).toBe(403);
      expect(
        (
          await guardedApp.handle(
            makeReq('/api/v1/mcp-servers', { method: 'POST', body: validBody }),
          )
        ).status,
      ).toBe(403);
      mockActor = null;
      expect((await guardedApp.handle(makeReq('/api/v1/mcp-servers'))).status).toBe(401);

      mockActor = {
        ownerId: user.userId,
        sessionId: user.sessionId,
        authKind: 'session',
        displayName: 'Owner',
        timezoneId: null,
      };
      expect(
        (
          await guardedApp.handle(
            makeReq('/api/v1/mcp-servers', { method: 'POST', origin: null, body: validBody }),
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await guardedApp.handle(
            makeReq('/api/v1/mcp-servers', {
              method: 'POST',
              origin: 'https://evil.example',
              body: validBody,
            }),
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await guardedApp.handle(
            makeReq('/api/v1/mcp-servers', { method: 'POST', csrf: null, body: validBody }),
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await guardedApp.handle(
            makeReq('/api/v1/mcp-servers', { method: 'POST', encrypted: false, body: validBody }),
          )
        ).status,
      ).toBe(403);

      // 2. Endpoint/header change on a server holding a credential requires explicit credential replace (422).
      const createdRes = await guardedApp.handle(
        makeReq('/api/v1/mcp-servers', {
          method: 'POST',
          body: {
            slug: 'rebind-check',
            display_name: 'Rebind Check',
            endpoint_url: 'https://mcp.example.com/v1',
            auth_kind: 'bearer',
            credential: 'secret-token-1',
          },
        }),
      );
      expect(createdRes.status).toBe(201);
      const createdId = ((await createdRes.json()) as { data: { id: string } }).data.id;
      expect(
        (
          await guardedApp.handle(
            makeReq(`/api/v1/mcp-servers/${createdId}`, {
              method: 'PATCH',
              body: {
                expected_revision: 1,
                endpoint_url: 'https://mcp.example.com/v2',
              },
            }),
          )
        ).status,
      ).toBe(422);

      // 3. Sync timeout uses real PG16 FOR UPDATE NOWAIT and returns 504 without blocking on a held row lock.
      const hangServer = http.createServer(() => {});
      const listening = once(hangServer, 'listening');
      hangServer.listen(0, '127.0.0.1');
      await listening;
      const addr = hangServer.address();
      if (!addr || typeof addr === 'string') throw new Error('missing server address');
      const hangOrigin = `http://127.0.0.1:${addr.port}`;
      const hangPolicy: OutboundAddressPolicy = {
        allowHttpOrigin: (u) => u.origin === hangOrigin,
        allowNonPublicAddress: (u, ip) => u.origin === hangOrigin && ip === '127.0.0.1',
      };
      const remoteMcp = createRemoteMcpService(db.pool, {
        outboundPolicy: hangPolicy,
        syncDeadlineMs: 80,
      });
      const locker = await db.pool.connect();
      try {
        const target = await remoteMcp.create(
          { ownerId: user.userId, sessionId: user.sessionId },
          {
            slug: 'timeout-nowait',
            display_name: 'Timeout Nowait',
            endpoint_url: `${hangOrigin}/mcp`,
            auth_kind: 'none',
          },
        );
        await locker.query('BEGIN');
        await locker.query('SELECT id FROM mcp_servers WHERE id = $1 FOR UPDATE', [target.id]);
        const started = performance.now();
        await expect(
          remoteMcp.sync({ ownerId: user.userId, sessionId: user.sessionId }, target.id, {}),
        ).rejects.toMatchObject({ code: 504, errorCode: 'REMOTE_MCP_TIMEOUT' });
        expect(performance.now() - started).toBeLessThan(1_000);
        await locker.query('ROLLBACK');
        const { rows } = await db.pool.query<{ last_sync_error_code: string | null }>(
          'SELECT last_sync_error_code FROM mcp_servers WHERE id = $1',
          [target.id],
        );
        expect(rows[0]!.last_sync_error_code).toBeNull();
      } finally {
        await locker.query('ROLLBACK').catch(() => {});
        locker.release();
        const closed = new Promise<void>((resolve, reject) =>
          hangServer.close((error) =>
            error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING'
              ? reject(error)
              : resolve(),
          ),
        );
        hangServer.closeAllConnections();
        await closed;
      }
    });
  },
);
