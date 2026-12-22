import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import * as http from 'node:http';
import { once } from 'node:events';
import {
  HARNESS_MAX_FRAME_BYTES,
  HarnessR3SnapshotSchema,
  type HarnessTool,
  type McpServerView,
} from '@along/contracts';
import type { PersonalBot } from '../../src/features/bots/public.js';
import { createApp } from '../../src/http/app.js';
import { attachConnection } from '../../src/http/transport/metadata.js';
import {
  createBrowserExtensionToken,
  deriveCsrfToken,
  type SeededSession,
} from '../../src/features/identity/public.js';
import {
  createContextPolicy,
  decodeRunSnapshot,
  encodeRunSnapshot,
  type RunRow,
} from '../../src/features/conversations/public.js';
import { loadTimeContext } from '../../src/features/time/public.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { continueConversationPause, requestConversationPause } from '../../src/agent/run/pause.js';
import { executeAttempt } from '../../src/agent/runtime/execute.js';
import { buildHarnessStart, contextOf } from '../../src/agent/runtime/context.js';
import {
  readAuthorizedMcpDispatchTarget,
  resolveLiveAuthorizedMcpModelNames,
} from '../../src/features/remote-mcp/public.js';
import { measureSdkContext } from '../../src/features/model-providers/public.js';
import { createLocalFixtureModelTransport } from '../helpers/local-fixture-model.js';
import { listen } from '../helpers/harness-consumer.js';
import {
  BOT_CATALOG_MAX_JSON_BYTES,
  BOT_CATALOG_MAX_MCP_TOOLS,
  BOT_CATALOG_MAX_TOTAL_TOOLS,
  validateBotToolCatalogBudget,
} from '../../src/agent/tools/catalog.js';
import type { OutboundAddressPolicy } from '../../src/platform/net/outbound-fetch.js';
import { configureTestModel, controlledModelDeps } from '../helpers/model-selection.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const suite = databaseUrl ? describe : describe.skip;

const LOOPBACK_POLICY: OutboundAddressPolicy = {
  allowHttpOrigin: (url) => url.hostname === '127.0.0.1',
  allowNonPublicAddress: (url, ip) => url.hostname === '127.0.0.1' && ip === '127.0.0.1',
};

async function closeServer(server: http.Server | undefined): Promise<void> {
  if (!server) return;
  await new Promise<void>((resolve, reject) => {
    server.close((err) => {
      if (err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(err);
      else resolve();
    });
    server.closeAllConnections();
  });
}

interface MockMcpToolDef {
  name: string;
  description?: string;
  annotations?: Record<string, unknown>;
  inputSchema: Record<string, unknown>;
}

async function startMockMcpServer(getTools: () => MockMcpToolDef[]) {
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests++;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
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
              serverInfo: { name: 'test-mcp', version: '1.0.0' },
            },
          }),
        );
        return;
      }
      if (rpc.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (rpc.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { tools: getTools() },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('unexpected server address');
  return {
    server,
    url: `http://127.0.0.1:${addr.port}/mcp`,
    get requests() {
      return requests;
    },
    resetRequests() {
      requests = 0;
    },
  };
}

suite('Bot managed MCP bindings, extension 403 gate, and catalog/frame budgets on PG16', () => {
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
    process.env.BILLING_ENABLED = 'false';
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

  function makeApp(extra: Partial<Parameters<typeof createApp>[0]> = {}) {
    return createApp({
      pool: db.pool,
      tzdbVersion: 'fixture-v1',
      apiRateLimitEnabled: false,
      remoteMcpOptions: { outboundPolicy: LOOPBACK_POLICY },
      ...extra,
    });
  }

  async function callApi(
    app: ReturnType<typeof createApp>,
    session: SeededSession,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) {
    const req = new Request(`https://app.along.test${path}`, {
      method,
      headers: {
        cookie: `better-auth.session_token=${session.token}`,
        ...(method !== 'GET'
          ? {
              'x-csrf-token': deriveCsrfToken(session.sessionId),
              origin: 'https://app.along.test',
              'content-type': 'application/json',
            }
          : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    attachConnection(req, { encrypted: true, remoteAddress: null, localAddress: null });
    const res = await app.handle(req);
    return {
      status: res.status,
      json: (await res.json()) as { data?: unknown; error?: { code: string; message: string } },
    };
  }

  async function registerAndSync(
    app: ReturnType<typeof createApp>,
    session: SeededSession,
    slug: string,
    url: string,
  ): Promise<McpServerView> {
    const created = await callApi(app, session, 'POST', '/api/v1/mcp-servers', {
      slug,
      display_name: slug,
      endpoint_url: url,
      auth_kind: 'none',
    });
    expect(created.status).toBe(200);
    const serverView = created.json.data as McpServerView;
    const synced = await callApi(
      app,
      session,
      'POST',
      `/api/v1/mcp-servers/${serverView.id}/actions/sync`,
      { expected_revision: serverView.revision },
    );
    expect(synced.status).toBe(200);
    return (synced.json.data as { server: McpServerView }).server;
  }

  const baseBotConfig = {
    name: 'MCP Bot',
    introduction: 'Uses managed MCP tools',
    role: 'Researcher',
    instructions: 'Follow frozen tools',
    model_selection: null,
    tool_ids: ['list_tasks'],
    workspace_ids: [],
  };

  test('validates read-only bindings, disambiguates same-name tools, preserves legacy/avatar/skill config, enforces revision & idempotency, and freezes Run mapping across resync drift', async () => {
    const owner = await seedAdmittedSession(db.pool);
    const other = await seedAdmittedSession(db.pool);
    await configureTestModel(db.pool, owner.userId, 'fixture');

    let toolsA: MockMcpToolDef[] = [
      {
        name: 'search',
        description: 'Search server A docs',
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string', minLength: 1 } },
          required: ['query'],
          additionalProperties: false,
        },
      },
      {
        name: 'write_note',
        description: 'Not read-only',
        annotations: { readOnlyHint: false },
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
      },
      {
        name: 'delete_note',
        description: 'Destructive despite readOnlyHint',
        annotations: { readOnlyHint: true, destructiveHint: true },
        inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
      },
      {
        name: 'bad_schema',
        description: 'Unsupported $ref schema',
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: 'object',
          properties: { x: { $ref: '#/defs/x' } },
        },
      },
    ];
    let toolsB: MockMcpToolDef[] = [
      {
        name: 'search',
        description: 'Search server B docs',
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: 'object',
          properties: { keyword: { type: 'string' } },
          required: ['keyword'],
          additionalProperties: false,
        },
      },
    ];

    const mcpA = await startMockMcpServer(() => toolsA);
    const mcpB = await startMockMcpServer(() => toolsB);
    const mcpOther = await startMockMcpServer(() => toolsB);
    const app = makeApp();

    try {
      const serverA = await registerAndSync(app, owner, 'docs-a', mcpA.url);
      const serverB = await registerAndSync(app, owner, 'docs-b', mcpB.url);
      const foreignServer = await registerAndSync(app, other, 'foreign-docs', mcpOther.url);

      // Reject non-read-only, destructive, unsupported schema, unknown tool, and reserved tool_ids.
      for (const badTool of ['write_note', 'delete_note', 'bad_schema', 'nonexistent']) {
        const res = await callApi(app, owner, 'POST', '/api/v1/bots', {
          ...baseBotConfig,
          mcp_bindings: [
            {
              server_id: serverA.id,
              catalog_revision: serverA.latest_catalog_revision,
              allowed_tools: [badTool],
            },
          ],
        });
        expect(res.status).toBe(422);
      }
      for (const reserved of ['mcp__docs_a__search', 'load_skill', 'finish_goal']) {
        const res = await callApi(app, owner, 'POST', '/api/v1/bots', {
          ...baseBotConfig,
          tool_ids: [reserved],
        });
        expect([400, 422]).toContain(res.status);
      }
      // Cross-owner server -> 404.
      expect(
        (
          await callApi(app, owner, 'POST', '/api/v1/bots', {
            ...baseBotConfig,
            mcp_bindings: [
              {
                server_id: foreignServer.id,
                catalog_revision: foreignServer.latest_catalog_revision,
                allowed_tools: ['search'],
              },
            ],
          })
        ).status,
      ).toBe(404);
      // Stale catalog_revision -> 409.
      expect(
        (
          await callApi(app, owner, 'POST', '/api/v1/bots', {
            ...baseBotConfig,
            mcp_bindings: [
              {
                server_id: serverA.id,
                catalog_revision: serverA.latest_catalog_revision + 99,
                allowed_tools: ['search'],
              },
            ],
          })
        ).status,
      ).toBe(409);

      // Valid creation with same-name tools across two servers + avatar + idempotency key.
      const idemKey = randomUUID();
      const validPayload = {
        ...baseBotConfig,
        avatar: 'data:image/jpeg;base64,/9j/AAAA',
        mcp_bindings: [
          {
            server_id: serverA.id,
            catalog_revision: serverA.latest_catalog_revision,
            allowed_tools: ['search'],
          },
          {
            server_id: serverB.id,
            catalog_revision: serverB.latest_catalog_revision,
            allowed_tools: ['search'],
          },
        ],
      };
      const created = await callApi(
        app,
        owner,
        'POST',
        '/api/v1/bots?format=avatars-v1',
        validPayload,
        { 'idempotency-key': idemKey },
      );
      expect(created.status).toBe(200);
      const bot = created.json.data as PersonalBot;
      expect(bot.config.avatar).toBe('data:image/jpeg;base64,/9j/AAAA');
      expect(bot.config.mcp_bindings).toHaveLength(2);

      // Same idempotency key with identical payload replays exact same Bot; different payload conflicts.
      const replay = await callApi(
        app,
        owner,
        'POST',
        '/api/v1/bots?format=avatars-v1',
        validPayload,
        { 'idempotency-key': idemKey },
      );
      expect(replay.status).toBe(200);
      expect((replay.json.data as PersonalBot).id).toBe(bot.id);
      const conflictReplay = await callApi(
        app,
        owner,
        'POST',
        '/api/v1/bots?format=avatars-v1',
        { ...validPayload, name: 'Different Name' },
        { 'idempotency-key': idemKey },
      );
      expect(conflictReplay.status).toBe(409);

      // Revision concurrency: updating with stale revision fails with 409 and preserves config.
      const updated = await callApi(
        app,
        owner,
        'POST',
        `/api/v1/bots/${bot.id}?format=avatars-v1`,
        {
          revision: bot.revision,
          ...validPayload,
          instructions: 'Updated instructions',
        },
      );
      expect(updated.status).toBe(200);
      const updatedBot = updated.json.data as PersonalBot;
      expect(updatedBot.revision).toBe(bot.revision + 1);
      const staleUpdate = await callApi(
        app,
        owner,
        'POST',
        `/api/v1/bots/${bot.id}?format=avatars-v1`,
        {
          revision: bot.revision,
          ...validPayload,
          instructions: 'Stale write',
        },
      );
      expect(staleUpdate.status).toBe(409);

      // Admit a conversation + Run bound to this Bot and verify frozen disambiguated mapping.
      const convRes = await callApi(
        app,
        owner,
        'POST',
        `/api/v1/bots/${bot.id}/conversations`,
        {},
        { 'idempotency-key': randomUUID() },
      );
      expect(convRes.status).toBe(200);
      const conversationId = (convRes.json.data as { conversation_id: string }).conversation_id;

      const deps = {
        pool: db.pool,
        timeContext: loadTimeContext('fixture-v1'),
        remoteMcpOptions: { outboundPolicy: LOOPBACK_POLICY },
        harness: {
          maxIterations: 8,
          maxTokens: 8000,
          contextPolicy: createContextPolicy({ completionCap: 512, model: 'fixture' }),
        },
      };
      controlledModelDeps(deps);
      const admitted = await startConversationRun(
        deps,
        owner.userId,
        randomUUID(),
        {
          conversation_id: conversationId,
          execution: 'harness',
          authorization_revision: 'delegation/1',
          raw_text: '请查文档',
        },
        null,
        owner.sessionId,
      );
      const runCtx = admitted.context!;
      expect(runCtx.mcpTools?.map((t) => t.model_name).sort()).toEqual([
        'mcp__docs-a__search',
        'mcp__docs-b__search',
      ]);
      const frozenA = runCtx.mcpTools!.find((t) => t.server_id === serverA.id)!;
      expect(frozenA.input_schema).toMatchObject({
        type: 'object',
        required: ['query'],
      });

      // Resync serverA changing `search` schema & renaming it; resync serverB adding unrelated tool.
      toolsA = [
        {
          name: 'search_v2',
          description: 'Renamed search tool',
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: 'object',
            properties: { q: { type: 'string' } },
            required: ['q'],
          },
        },
      ];
      toolsB = [
        ...toolsB,
        {
          name: 'extra_lookup',
          description: 'New unrelated tool',
          annotations: { readOnlyHint: true },
          inputSchema: { type: 'object', properties: {} },
        },
      ];
      const syncedA2 = await callApi(
        app,
        owner,
        'POST',
        `/api/v1/mcp-servers/${serverA.id}/actions/sync`,
        { expected_revision: serverA.revision },
      );
      expect(syncedA2.status).toBe(200);
      const syncedB2 = await callApi(
        app,
        owner,
        'POST',
        `/api/v1/mcp-servers/${serverB.id}/actions/sync`,
        { expected_revision: serverB.revision },
      );
      expect(syncedB2.status).toBe(200);
      const serverB2 = (syncedB2.json.data as { server: McpServerView }).server;

      // Restoring the old Run retains its exact frozen mapping/schema without mutation.
      const restoreClient = await db.pool.connect();
      try {
        const row = (
          await restoreClient.query<RunRow>('SELECT * FROM agent_runs WHERE id = $1', [
            runCtx.runId,
          ])
        ).rows[0]!;
        const restored = await contextOf(restoreClient, deps, row, runCtx.attemptId, randomUUID());
        expect(restored.mcpTools).toEqual(runCtx.mcpTools);
        // Old Run never gets the newly added `extra_lookup` tool from serverB.
        expect(restored.allowlist).not.toContain('mcp__docs-b__extra_lookup');

        // Tampered Run with mcp__* in allowlist but missing frozen_context.mcpTools is rejected.
        const tamperedRow: RunRow = {
          ...row,
          frozen_context: row.frozen_context
            ? {
                ...row.frozen_context,
                mcpTools: [],
              }
            : null,
        };
        await expect(
          contextOf(restoreClient, deps, tamperedRow, runCtx.attemptId, randomUUID()),
        ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });

        // Adding an unrelated tool on serverB keeps bound tool authorized; changing an annotation
        // (e.g. openWorldHint) on serverB's bound tool blocks BOTH live revalidation and new admission.
        const frozenB = runCtx.mcpTools!.find((t) => t.server_id === serverB.id)!;
        expect(
          await resolveLiveAuthorizedMcpModelNames(restoreClient, owner.userId, [frozenB]),
        ).toEqual(new Set(['mcp__docs-b__search']));
        expect(
          await readAuthorizedMcpDispatchTarget(restoreClient, owner.userId, frozenB),
        ).not.toBeNull();

        toolsB = [
          {
            ...toolsB[0]!,
            annotations: { readOnlyHint: true, openWorldHint: true },
          },
          toolsB[1]!,
        ];
        const syncedB3 = await callApi(
          app,
          owner,
          'POST',
          `/api/v1/mcp-servers/${serverB2.id}/actions/sync`,
          { expected_revision: serverB2.revision },
        );
        expect(syncedB3.status).toBe(200);
        const serverB3 = (syncedB3.json.data as { server: McpServerView }).server;
        expect(
          await resolveLiveAuthorizedMcpModelNames(restoreClient, owner.userId, [frozenB]),
        ).toEqual(new Set());
        expect(
          await readAuthorizedMcpDispatchTarget(restoreClient, owner.userId, frozenB),
        ).toBeNull();

        serverB2.revision = serverB3.revision;
        serverB2.latest_catalog_revision = serverB3.latest_catalog_revision;
      } finally {
        restoreClient.release();
      }

      // Disabled server rejects new Bot bindings with 409.
      const disabled = await callApi(
        app,
        owner,
        'POST',
        `/api/v1/mcp-servers/${serverB2.id}/actions/disable`,
        { expected_revision: serverB2.revision },
      );
      expect(disabled.status).toBe(200);
      expect(
        (
          await callApi(app, owner, 'POST', '/api/v1/bots', {
            ...baseBotConfig,
            mcp_bindings: [
              {
                server_id: serverB2.id,
                catalog_revision: serverB2.latest_catalog_revision,
                allowed_tools: ['search'],
              },
            ],
          })
        ).status,
      ).toBe(409);
    } finally {
      await closeServer(mcpA.server);
      await closeServer(mcpB.server);
      await closeServer(mcpOther.server);
    }
  }, 60_000);

  test('extension_token POST /api/v1/bots rejects any non-empty mcp_bindings with uniform 403 before schema/DB/idempotency lookup, while empty/omitted works', async () => {
    const owner = await seedAdmittedSession(db.pool);
    const other = await seedAdmittedSession(db.pool);
    const extToken = await createBrowserExtensionToken(
      db.pool,
      {
        ownerId: owner.userId,
        sessionId: owner.sessionId,
        authKind: 'session',
        displayName: 'Owner',
        timezoneId: null,
      },
      { name: 'Bot Ext Gate Test' },
    );

    const mcp = await startMockMcpServer(() => [
      {
        name: 'lookup',
        description: 'Lookup',
        annotations: { readOnlyHint: true },
        inputSchema: { type: 'object', properties: {} },
      },
    ]);
    const app = makeApp();

    try {
      const ownServer = await registerAndSync(app, owner, 'ext-own', mcp.url);
      const foreignServer = await registerAndSync(app, other, 'ext-foreign', mcp.url);

      // Seed an existing Bot with an idempotency key to prove the 403 gate runs BEFORE idempotency replay.
      const existingKey = randomUUID();
      const seeded = await callApi(app, owner, 'POST', '/api/v1/bots', baseBotConfig, {
        'idempotency-key': existingKey,
      });
      expect(seeded.status).toBe(200);

      const postWithExtension = async (
        body: unknown,
        extraHeaders: Record<string, string> = {},
      ) => {
        const req = new Request('https://app.along.test/api/v1/bots', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${extToken.token}`,
            origin: 'https://app.along.test',
            'content-type': 'application/json',
            ...extraHeaders,
          },
          body: JSON.stringify(body),
        });
        attachConnection(req, { encrypted: true, remoteAddress: null, localAddress: null });
        const res = await app.handle(req);
        return {
          status: res.status,
          json: (await res.json()) as { data?: unknown; error?: { code: string } },
        };
      };

      const countBots = async () =>
        Number(
          (
            await db.pool.query<{ count: string }>(
              'SELECT count(*) FROM personal_bots WHERE owner_id = $1',
              [owner.userId],
            )
          ).rows[0]!.count,
        );
      const initialCount = await countBots();
      mcp.resetRequests();

      const rejectedPayloads = [
        // Own valid server & revision
        {
          ...baseBotConfig,
          mcp_bindings: [
            {
              server_id: ownServer.id,
              catalog_revision: ownServer.latest_catalog_revision,
              allowed_tools: ['lookup'],
            },
          ],
        },
        // Foreign owner's server (must NOT leak 404)
        {
          ...baseBotConfig,
          mcp_bindings: [
            {
              server_id: foreignServer.id,
              catalog_revision: foreignServer.latest_catalog_revision,
              allowed_tools: ['lookup'],
            },
          ],
        },
        // Nonexistent server_id (must NOT leak 404)
        {
          ...baseBotConfig,
          mcp_bindings: [
            {
              server_id: randomUUID(),
              catalog_revision: 1,
              allowed_tools: ['lookup'],
            },
          ],
        },
        // Stale catalog_revision (must NOT leak 409)
        {
          ...baseBotConfig,
          mcp_bindings: [
            {
              server_id: ownServer.id,
              catalog_revision: ownServer.latest_catalog_revision + 42,
              allowed_tools: ['lookup'],
            },
          ],
        },
        // Malformed binding entry (must NOT leak 422)
        {
          ...baseBotConfig,
          mcp_bindings: [{ server_id: 'not-a-uuid', catalog_revision: -1, allowed_tools: [] }],
        },
      ];

      for (const payload of rejectedPayloads) {
        const res = await postWithExtension(payload, { 'idempotency-key': existingKey });
        expect(res.status).toBe(403);
        expect(res.json.error?.code).toBe('FORBIDDEN');
      }
      expect(await countBots()).toBe(initialCount);
      expect(mcp.requests).toBe(0);

      // Omitted mcp_bindings and empty array [] keep original zero-privilege allowed behavior.
      const zeroPrivBot = { ...baseBotConfig, tool_ids: [] as string[] };
      const omitted = await postWithExtension({ ...zeroPrivBot, name: 'Ext Omitted' });
      expect(omitted.status).toBe(200);
      const emptyArray = await postWithExtension({
        ...zeroPrivBot,
        name: 'Ext Empty',
        mcp_bindings: [],
      });
      expect(emptyArray.status).toBe(200);
      expect(await countBots()).toBe(initialCount + 2);
    } finally {
      await closeServer(mcp.server);
    }
  }, 60_000);

  test('enforces cross-server 32/33, total 64/65, 512 KiB / +1 B JSON budget on create & update, and 1 MiB / +1 B start frame boundary without 500', async () => {
    const owner = await seedAdmittedSession(db.pool);
    await configureTestModel(db.pool, owner.userId, 'fixture');

    const makeRangeTools = (prefix: string, count: number, desc = 'Tool'): MockMcpToolDef[] =>
      Array.from({ length: count }, (_, idx) => ({
        name: `${prefix}_${idx}`,
        description: desc,
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: 'object',
          properties: { q: { type: 'string' } },
          additionalProperties: false,
        },
      }));

    // Two servers with 20 tools each -> allows testing 32 vs 33 across servers.
    const mcp1 = await startMockMcpServer(() => makeRangeTools('alpha', 20));
    const mcp2 = await startMockMcpServer(() => makeRangeTools('beta', 20));

    // Five servers (6-7 tools each, 32 total) so each server stays under the 131 KiB per-server
    // sync response limit while their combined Bot catalog hits exact 512 KiB and 512 KiB + 1 B.
    const sizeServerToolSets: MockMcpToolDef[][] = [[], [], [], [], []];
    const mcpSizeServers = await Promise.all(
      sizeServerToolSets.map((_, idx) => startMockMcpServer(() => sizeServerToolSets[idx]!)),
    );

    const app = makeApp();

    try {
      const s1 = await registerAndSync(app, owner, 'budget-s1', mcp1.url);
      const s2 = await registerAndSync(app, owner, 'budget-s2', mcp2.url);

      const tools16A = Array.from({ length: 16 }, (_, i) => `alpha_${i}`);
      const tools16B = Array.from({ length: 16 }, (_, i) => `beta_${i}`);
      const tools17B = Array.from({ length: 17 }, (_, i) => `beta_${i}`);

      // Cross-server 32 MCP tools succeeds on create; 33 fails with 422.
      const create32 = await callApi(app, owner, 'POST', '/api/v1/bots', {
        ...baseBotConfig,
        name: 'Budget 32',
        mcp_bindings: [
          {
            server_id: s1.id,
            catalog_revision: s1.latest_catalog_revision,
            allowed_tools: tools16A,
          },
          {
            server_id: s2.id,
            catalog_revision: s2.latest_catalog_revision,
            allowed_tools: tools16B,
          },
        ],
      });
      expect(create32.status).toBe(200);
      const bot32 = create32.json.data as PersonalBot;

      const create33 = await callApi(app, owner, 'POST', '/api/v1/bots', {
        ...baseBotConfig,
        name: 'Budget 33',
        mcp_bindings: [
          {
            server_id: s1.id,
            catalog_revision: s1.latest_catalog_revision,
            allowed_tools: tools16A,
          },
          {
            server_id: s2.id,
            catalog_revision: s2.latest_catalog_revision,
            allowed_tools: tools17B,
          },
        ],
      });
      expect(create33.status).toBe(422);

      // Update to 33 MCP tools fails with 422 and leaves revision unchanged.
      const update33 = await callApi(app, owner, 'POST', `/api/v1/bots/${bot32.id}`, {
        revision: bot32.revision,
        ...bot32.config,
        mcp_bindings: [
          {
            server_id: s1.id,
            catalog_revision: s1.latest_catalog_revision,
            allowed_tools: tools16A,
          },
          {
            server_id: s2.id,
            catalog_revision: s2.latest_catalog_revision,
            allowed_tools: tools17B,
          },
        ],
      });
      expect(update33.status).toBe(422);
      const afterFailedUpdate = await callApi(app, owner, 'GET', `/api/v1/bots/${bot32.id}`);
      expect((afterFailedUpdate.json.data as PersonalBot).revision).toBe(bot32.revision);

      // 64/65 total tools boundary (built-in + load_skill + finish_goal + MCP) via top-level DI.
      const syntheticBuiltIns: HarnessTool[] = Array.from({ length: 30 }, (_, idx) => ({
        name: `builtin_pad_${idx}`,
        description: 'Synthetic built-in tool for 64/65 boundary verification',
        risk: 'low',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      }));
      const app64 = makeApp({
        validateBotToolCatalogBudget: (input) =>
          validateBotToolCatalogBudget(input, { builtInDefinitions: syntheticBuiltIns }),
      });
      // 30 built-ins + load_skill (1) + finish_goal (1) + 32 MCP = 64 -> allowed.
      const create64 = await callApi(app64, owner, 'POST', '/api/v1/bots', {
        ...baseBotConfig,
        name: 'Budget 64',
        tool_ids: syntheticBuiltIns.map((t) => t.name),
        mcp_bindings: [
          {
            server_id: s1.id,
            catalog_revision: s1.latest_catalog_revision,
            allowed_tools: tools16A,
          },
          {
            server_id: s2.id,
            catalog_revision: s2.latest_catalog_revision,
            allowed_tools: tools16B,
          },
        ],
      });
      expect(create64.status).toBe(200);
      const bot64 = create64.json.data as PersonalBot;

      // 31 built-ins + load_skill (1) + finish_goal (1) + 32 MCP = 65 -> rejected 422 without changing revision.
      const builtIns31: HarnessTool[] = [
        ...syntheticBuiltIns,
        {
          name: 'builtin_pad_30',
          description: '31st built-in pushing total to 65',
          risk: 'low',
          parameters: { type: 'object', properties: {}, additionalProperties: false },
        },
      ];
      const app65 = makeApp({
        validateBotToolCatalogBudget: (input) =>
          validateBotToolCatalogBudget(input, { builtInDefinitions: builtIns31 }),
      });
      expect(
        (
          await callApi(app65, owner, 'POST', '/api/v1/bots', {
            ...baseBotConfig,
            name: 'Budget 65',
            tool_ids: builtIns31.map((t) => t.name),
            mcp_bindings: [
              {
                server_id: s1.id,
                catalog_revision: s1.latest_catalog_revision,
                allowed_tools: tools16A,
              },
              {
                server_id: s2.id,
                catalog_revision: s2.latest_catalog_revision,
                allowed_tools: tools16B,
              },
            ],
          })
        ).status,
      ).toBe(422);
      expect(
        (
          await callApi(app65, owner, 'POST', `/api/v1/bots/${bot64.id}`, {
            revision: bot64.revision,
            ...bot64.config,
            tool_ids: builtIns31.map((t) => t.name),
            name: 'Should Not Commit 65',
          })
        ).status,
      ).toBe(422);
      expect(
        ((await callApi(app, owner, 'GET', `/api/v1/bots/${bot64.id}`)).json.data as PersonalBot)
          .revision,
      ).toBe(bot64.revision);

      // Exact 512 KiB vs 512 KiB + 1 B JSON serialized tools array across 5 compliant <131 KiB servers
      // (with JSON escapes & multibyte Chinese).
      const escapedUnit = '测\\"\\'; // 5 UTF-16 code units, 9 UTF-8 bytes in JSON ("测\\\"\\\\")
      const fillerDesc = escapedUnit.repeat(900); // 4500 chars (< 8192) -> ~8100 bytes serialized
      const bigProps = Object.fromEntries(
        Array.from({ length: 10 }, (_, p) => [
          `field_${p}`,
          { type: 'string', description: '中\\"文'.repeat(80) },
        ]),
      );
      const makeSizedTool = (
        prefix: string,
        idx: number,
        description = fillerDesc,
      ): MockMcpToolDef => ({
        name: `${prefix}_${idx}`,
        description,
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: 'object',
          properties: bigProps,
          additionalProperties: false,
        },
      });
      // Distribute 31 full-sized tools (~16.7 KiB each) + 1 adjustable tool across 5 servers:
      // 7 + 6 + 6 + 6 + 7 = 32 tools; each server's tools/list payload is <= ~120 KiB (< 131 KiB cap).
      const counts = [7, 6, 6, 6, 7] as const;
      for (let sIdx = 0; sIdx < 5; sIdx++) {
        const count = counts[sIdx]!;
        if (sIdx < 4) {
          sizeServerToolSets[sIdx] = Array.from({ length: count }, (_, i) =>
            makeSizedTool(`sz${sIdx}`, i),
          );
        } else {
          sizeServerToolSets[sIdx] = [
            ...Array.from({ length: count - 1 }, (_, i) => makeSizedTool(`sz${sIdx}`, i)),
            {
              name: `sz${sIdx}_pad`,
              description: '',
              annotations: { readOnlyHint: true },
              inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            },
          ];
        }
      }
      const syncedSizeServers: McpServerView[] = [];
      for (let sIdx = 0; sIdx < 5; sIdx++) {
        syncedSizeServers.push(
          await registerAndSync(app, owner, `budget-sz${sIdx}`, mcpSizeServers[sIdx]!.url),
        );
      }

      // Measure actual JSON byte size using the shared catalog validator.
      const baseBytesMeasured = validateBotToolCatalogBudget({
        config: baseBotConfig,
        mcpTools: syncedSizeServers.flatMap((srv, sIdx) =>
          sizeServerToolSets[sIdx]!.map((t) => ({
            server_id: srv.id,
            server_slug: srv.slug,
            catalog_revision: srv.latest_catalog_revision,
            grant_revision: srv.grant_revision,
            catalog_sha256: 'a'.repeat(64),
            original_name: t.name,
            model_name: `mcp__${srv.slug}__${t.name}`,
            description: t.description ?? '',
            classification: 'read_only' as const,
            input_schema: t.inputSchema,
          })),
        ),
      });
      expect(sizeServerToolSets.reduce((sum, list) => sum + list.length, 0)).toBe(
        BOT_CATALOG_MAX_MCP_TOOLS,
      );
      expect(BOT_CATALOG_MAX_TOTAL_TOOLS).toBe(64);
      const remainingTo512KiB = BOT_CATALOG_MAX_JSON_BYTES - baseBytesMeasured;
      expect(remainingTo512KiB).toBeGreaterThan(100);
      expect(remainingTo512KiB).toBeLessThanOrEqual(8192);

      const lastServer = syncedSizeServers[4]!;
      const lastBaseTools = sizeServerToolSets[4]!.slice(0, -1);
      const makeBindingsWithLast = (lastView: McpServerView) =>
        syncedSizeServers.map((srv, sIdx) => {
          const current = sIdx === 4 ? lastView : srv;
          return {
            server_id: current.id,
            catalog_revision: current.latest_catalog_revision,
            allowed_tools: sizeServerToolSets[sIdx]!.map((t) => t.name),
          };
        });

      // Resync 5th server with exact 512 KiB description -> create succeeds.
      sizeServerToolSets[4] = [
        ...lastBaseTools,
        {
          name: 'sz4_pad',
          description: 'a'.repeat(remainingTo512KiB),
          annotations: { readOnlyHint: true },
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        },
      ];
      const lastExact = (
        (
          await callApi(app, owner, 'POST', `/api/v1/mcp-servers/${lastServer.id}/actions/sync`, {
            expected_revision: lastServer.revision,
          })
        ).json.data as { server: McpServerView }
      ).server;
      const createExact = await callApi(app, owner, 'POST', '/api/v1/bots', {
        ...baseBotConfig,
        name: 'Budget 512KiB Exact',
        mcp_bindings: makeBindingsWithLast(lastExact),
      });
      expect(createExact.status).toBe(200);
      const exactBot = createExact.json.data as PersonalBot;

      // Resync 5th server with 512 KiB + 1 byte -> create and update both fail with 422, revision unchanged.
      sizeServerToolSets[4] = [
        ...lastBaseTools,
        {
          name: 'sz4_pad',
          description: 'a'.repeat(remainingTo512KiB + 1),
          annotations: { readOnlyHint: true },
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        },
      ];
      const lastOver = (
        (
          await callApi(app, owner, 'POST', `/api/v1/mcp-servers/${lastServer.id}/actions/sync`, {
            expected_revision: lastExact.revision,
          })
        ).json.data as { server: McpServerView }
      ).server;
      expect(
        (
          await callApi(app, owner, 'POST', '/api/v1/bots', {
            ...baseBotConfig,
            name: 'Budget 512KiB Over',
            mcp_bindings: makeBindingsWithLast(lastOver),
          })
        ).status,
      ).toBe(422);
      expect(
        (
          await callApi(app, owner, 'POST', `/api/v1/bots/${exactBot.id}`, {
            revision: exactBot.revision,
            ...exactBot.config,
            mcp_bindings: makeBindingsWithLast(lastOver),
          })
        ).status,
      ).toBe(422);
      expect(
        ((await callApi(app, owner, 'GET', `/api/v1/bots/${exactBot.id}`)).json.data as PersonalBot)
          .revision,
      ).toBe(exactBot.revision);

      // Start frame 1 MiB vs 1 MiB + 1 B boundary on admission & resume (422 HARNESS_CONTEXT_LIMIT, never 500).
      const convRes = await callApi(
        app,
        owner,
        'POST',
        `/api/v1/bots/${exactBot.id}/conversations`,
        {},
        { 'idempotency-key': randomUUID() },
      );
      expect(convRes.status).toBe(200);
      const convId = (convRes.json.data as { conversation_id: string }).conversation_id;
      const deps = {
        pool: db.pool,
        timeContext: loadTimeContext('fixture-v1'),
        remoteMcpOptions: { outboundPolicy: LOOPBACK_POLICY },
        harness: {
          maxIterations: 8,
          maxTokens: 8000,
          contextPolicy: createContextPolicy({ completionCap: 512, model: 'fixture' }),
        },
      };
      controlledModelDeps(deps);
      const admitted = await startConversationRun(
        deps,
        owner.userId,
        randomUUID(),
        {
          conversation_id: convId,
          execution: 'harness',
          authorization_revision: 'delegation/1',
          raw_text: 'x',
        },
        null,
        owner.sessionId,
      );
      const runCtx = admitted.context!;
      const baseFrame = buildHarnessStart(runCtx, null, [], null);
      const baseBytes = Buffer.byteLength(JSON.stringify(baseFrame), 'utf8');
      const padNeeded = HARNESS_MAX_FRAME_BYTES - baseBytes;
      expect(padNeeded).toBeGreaterThan(1000);

      // Exact 1 MiB start frame succeeds on resume (`buildHarnessStart`), and 1 MiB + 1 B fails with 422 HARNESS_CONTEXT_LIMIT (not 500).
      const exactCtx = {
        ...runCtx,
        r3Context: {
          ...runCtx.r3Context!,
          input: {
            ...runCtx.r3Context!.input,
            ...(runCtx.r3Context!.input.type === 'user'
              ? { content: 'x' + 'p'.repeat(padNeeded) }
              : {}),
          },
        },
      };
      const exactFrame = buildHarnessStart(exactCtx, null, [], null);
      expect(Buffer.byteLength(JSON.stringify(exactFrame), 'utf8')).toBe(HARNESS_MAX_FRAME_BYTES);

      const overCtx = {
        ...runCtx,
        r3Context: {
          ...runCtx.r3Context!,
          input: {
            ...runCtx.r3Context!.input,
            ...(runCtx.r3Context!.input.type === 'user'
              ? { content: 'x' + 'p'.repeat(padNeeded + 1) }
              : {}),
          },
        },
      };
      expect(() => buildHarnessStart(overCtx, null, [], null)).toThrow();
      try {
        buildHarnessStart(overCtx, null, [], null);
      } catch (err) {
        expect(err).toMatchObject({ code: 422, errorCode: 'HARNESS_CONTEXT_LIMIT' });
      }

      // Admission itself also enforces 1 MiB start frame without committing a broken Run or returning 500.
      const convOverflowRes = await callApi(
        app,
        owner,
        'POST',
        `/api/v1/bots/${exactBot.id}/conversations`,
        {},
        { 'idempotency-key': randomUUID() },
      );
      expect(convOverflowRes.status).toBe(200);
      const convOverflowId = (convOverflowRes.json.data as { conversation_id: string })
        .conversation_id;
      const beforeRuns = Number(
        (
          await db.pool.query<{ count: string }>(
            'SELECT count(*) FROM agent_runs WHERE conversation_id = $1',
            [convOverflowId],
          )
        ).rows[0]!.count,
      );
      // Seed prior messages so admission start frame exceeds 1 MiB (messages + 512 KiB MCP tools > 1 MiB).
      for (let i = 0; i < 6; i++) {
        await db.pool.query(
          `INSERT INTO messages (id, owner_id, conversation_id, role, content)
           VALUES ($1, $2, $3, 'user', $4)`,
          [randomUUID(), owner.userId, convOverflowId, 'h'.repeat(100_000)],
        );
      }
      await expect(
        startConversationRun(
          deps,
          owner.userId,
          randomUUID(),
          {
            conversation_id: convOverflowId,
            execution: 'harness',
            authorization_revision: 'delegation/1',
            raw_text: 'trigger overflow on admission',
          },
          null,
          owner.sessionId,
        ),
      ).rejects.toMatchObject({ code: 422, errorCode: 'HARNESS_CONTEXT_LIMIT' });
      const afterRuns = Number(
        (
          await db.pool.query<{ count: string }>(
            'SELECT count(*) FROM agent_runs WHERE conversation_id = $1',
            [convOverflowId],
          )
        ).rows[0]!.count,
      );
      expect(afterRuns).toBe(beforeRuns);

      // Real PG16 persisted-Run resume (`continueConversationPause`) 1 MiB vs 1 MiB + 1 B boundary:
      // zero model requests, 422 HARNESS_CONTEXT_LIMIT (not 500), Run stays paused, history preserved.
      let resumeModelRequests = 0;
      const resumeModelServer = http.createServer((_req, res) => {
        resumeModelRequests++;
        res.writeHead(500);
        res.end('model should never be called on paused/rejected resume');
      });
      try {
        const resumeModelBase = await listen(resumeModelServer);
        const resumeDeps = {
          pool: db.pool,
          timeContext: loadTimeContext('fixture-v1'),
          remoteMcpOptions: { outboundPolicy: LOOPBACK_POLICY },
          harness: {
            maxIterations: 8,
            maxTokens: 8000,
            contextPolicy: createContextPolicy({ completionCap: 512, model: 'fixture' }),
          },
          modelTransport: async ({ model_id }: { model_id: string }) => ({
            model: createLocalFixtureModelTransport({
              baseUrl: `${resumeModelBase}/v1`,
              model: model_id,
            }),
            measure: measureSdkContext,
          }),
        };

        const createPausedRunWithResumePad = async (protectedPadLen: number | null) => {
          const cRes = await callApi(
            app,
            owner,
            'POST',
            `/api/v1/bots/${exactBot.id}/conversations`,
            {},
            { 'idempotency-key': randomUUID() },
          );
          expect(cRes.status).toBe(200);
          const cid = (cRes.json.data as { conversation_id: string }).conversation_id;
          await db.pool.query(
            `INSERT INTO messages (id, owner_id, conversation_id, role, content)
             VALUES ($1, $2, $3, 'user', 'prior history message that must remain intact')`,
            [randomUUID(), owner.userId, cid],
          );

          const admittedPause = await startConversationRun(
            resumeDeps,
            owner.userId,
            randomUUID(),
            {
              conversation_id: cid,
              execution: 'harness',
              authorization_revision: 'delegation/1',
              raw_text: 'pause before model',
            },
            null,
            owner.sessionId,
          );
          const ctx = admittedPause.context!;
          // Request a user pause immediately before executeAttempt so the loop pauses at its
          // very first safe point, persisting a real harness_pauses snapshot with zero model calls.
          const paused = await requestConversationPause(
            resumeDeps,
            owner.userId,
            cid,
            ctx.runId,
            { reason: 'user', purpose: 'none' },
            randomUUID(),
          );
          const pauseId = paused.pause_id;
          await executeAttempt(resumeDeps, ctx, async () => true);
          const pausedRow = (
            await db.pool.query<{ status: string }>('SELECT status FROM agent_runs WHERE id = $1', [
              ctx.runId,
            ])
          ).rows[0]!;
          expect(pausedRow.status).toBe('paused');

          if (protectedPadLen !== null) {
            const client = await db.pool.connect();
            try {
              const pauseRow = (
                await client.query<{ attempt_id: string; snapshot: unknown }>(
                  'SELECT attempt_id, snapshot FROM harness_pauses WHERE id = $1',
                  [pauseId],
                )
              ).rows[0]!;
              const decoded = await decodeRunSnapshot(
                client,
                {
                  ownerId: owner.userId,
                  conversationId: cid,
                  runId: ctx.runId,
                  attemptId: pauseRow.attempt_id,
                  kind: 'pause',
                  id: pauseId,
                },
                pauseRow.snapshot,
              );
              const snap = HarnessR3SnapshotSchema.parse(decoded);
              const paddedSnap = HarnessR3SnapshotSchema.parse({
                ...snap,
                native_state: {
                  ...snap.native_state,
                  protected_messages: [
                    ...snap.native_state.protected_messages,
                    { role: 'assistant' as const, content: 'r'.repeat(protectedPadLen) },
                  ],
                },
              });
              const encoded = await encodeRunSnapshot(
                client,
                {
                  ownerId: owner.userId,
                  conversationId: cid,
                  runId: ctx.runId,
                  attemptId: pauseRow.attempt_id,
                  kind: 'pause',
                  id: pauseId,
                },
                paddedSnap,
              );
              await client.query('UPDATE harness_pauses SET snapshot = $2::jsonb WHERE id = $1', [
                pauseId,
                encoded,
              ]);
            } finally {
              client.release();
            }
          }
          return { cid, runId: ctx.runId, pauseId };
        };

        // Measure the exact serialized resume start frame of a probe paused Run from PG16.
        const probe = await createPausedRunWithResumePad(100);
        const probeResumeBytes = await (async () => {
          const client = await db.pool.connect();
          try {
            const runRow = (
              await client.query<RunRow>('SELECT * FROM agent_runs WHERE id = $1', [probe.runId])
            ).rows[0]!;
            const pauseRow = (
              await client.query<{ attempt_id: string; snapshot: unknown }>(
                'SELECT attempt_id, snapshot FROM harness_pauses WHERE id = $1',
                [probe.pauseId],
              )
            ).rows[0]!;
            const decoded = await decodeRunSnapshot(
              client,
              {
                ownerId: owner.userId,
                conversationId: probe.cid,
                runId: probe.runId,
                attemptId: pauseRow.attempt_id,
                kind: 'pause',
                id: probe.pauseId,
              },
              pauseRow.snapshot,
            );
            const snap = HarnessR3SnapshotSchema.parse(decoded);
            const restored = await contextOf(
              client,
              resumeDeps,
              runRow,
              randomUUID(),
              randomUUID(),
            );
            restored.r3Context = snap.context;
            const frame = buildHarnessStart(restored, snap, [], null);
            return Buffer.byteLength(JSON.stringify(frame), 'utf8');
          } finally {
            client.release();
          }
        })();
        const resumeDelta = HARNESS_MAX_FRAME_BYTES - probeResumeBytes;
        expect(resumeDelta).toBeGreaterThan(1000);

        // Exact 1 MiB persisted Run resume succeeds via continueConversationPause.
        const exactResume = await createPausedRunWithResumePad(100 + resumeDelta);
        const resumedOk = await continueConversationPause(
          resumeDeps,
          owner.userId,
          exactResume.cid,
          exactResume.runId,
          randomUUID(),
          { pause_id: exactResume.pauseId },
          randomUUID(),
        );
        expect(resumedOk.context).toBeTruthy();
        expect(resumeModelRequests).toBe(0);

        // 1 MiB + 1 B persisted Run resume rejects cleanly with 422 HARNESS_CONTEXT_LIMIT (not 500),
        // zero model requests, Run stays paused with no successor attempt, and history is preserved.
        const overResume = await createPausedRunWithResumePad(100 + resumeDelta + 1);
        const historyBefore = (
          await db.pool.query<{ id: string; content: string }>(
            'SELECT id, content FROM messages WHERE conversation_id = $1 ORDER BY created_at, id',
            [overResume.cid],
          )
        ).rows;
        const attemptsBefore = Number(
          (
            await db.pool.query<{ count: string }>(
              'SELECT count(*) FROM run_attempts WHERE run_id = $1',
              [overResume.runId],
            )
          ).rows[0]!.count,
        );
        await expect(
          continueConversationPause(
            resumeDeps,
            owner.userId,
            overResume.cid,
            overResume.runId,
            randomUUID(),
            { pause_id: overResume.pauseId },
            randomUUID(),
          ),
        ).rejects.toMatchObject({ code: 422, errorCode: 'HARNESS_CONTEXT_LIMIT' });
        expect(resumeModelRequests).toBe(0);
        expect(
          (
            await db.pool.query<{ status: string }>('SELECT status FROM agent_runs WHERE id = $1', [
              overResume.runId,
            ])
          ).rows[0]!.status,
        ).toBe('paused');
        expect(
          Number(
            (
              await db.pool.query<{ count: string }>(
                'SELECT count(*) FROM run_attempts WHERE run_id = $1',
                [overResume.runId],
              )
            ).rows[0]!.count,
          ),
        ).toBe(attemptsBefore);
        expect(
          (
            await db.pool.query<{ id: string; content: string }>(
              'SELECT id, content FROM messages WHERE conversation_id = $1 ORDER BY created_at, id',
              [overResume.cid],
            )
          ).rows,
        ).toEqual(historyBefore);
      } finally {
        await closeServer(resumeModelServer);
      }
    } finally {
      await closeServer(mcp1.server);
      await closeServer(mcp2.server);
      for (const srv of mcpSizeServers) await closeServer(srv.server);
    }
  }, 60_000);
});
