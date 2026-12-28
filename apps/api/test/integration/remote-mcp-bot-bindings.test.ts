import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import * as http from 'node:http';
import { type McpServerView } from '@along/contracts';
import {
  HARNESS_MAX_FRAME_BYTES,
  HarnessR3SnapshotSchema,
  type HarnessTool,
} from '../../src/platform/harness-contracts';
import type { PersonalBot } from '../../src/features/bots/public.js';
import { createApp } from '../../src/http/app.js';
import {
  decodeRunSnapshot,
  encodeRunSnapshot,
  type RunRow,
} from '../../src/features/conversations/public.js';
import { continueConversationPause, requestConversationPause } from '../../src/agent/run/pause.js';
import { executeAttempt } from '../../src/agent/runtime/execute.js';
import { buildHarnessStart, contextOf } from '../../src/agent/runtime/context.js';
import {
  readAuthorizedMcpDispatchTarget,
  resolveLiveAuthorizedMcpModelNames,
} from '../../src/features/remote-mcp/public.js';
import { listen } from '../helpers/harness-consumer.js';
import {
  BOT_CATALOG_MAX_JSON_BYTES,
  BOT_CATALOG_MAX_MCP_TOOLS,
  BOT_CATALOG_MAX_TOTAL_TOOLS,
  validateBotToolCatalogBudget,
} from '../../src/agent/tools/catalog.js';
import { configureTestModel, controlledModelDeps } from '../helpers/model-selection.js';
import {
  admitHarnessRun,
  callMcpApi,
  closeServer,
  createBotConversation,
  createHarnessMcpDeps,
  createMcpBot,
  installMcpTestEnv,
  LOOPBACK_POLICY,
  mcpBinding,
  registerAndSyncMcpServer,
  startMockMcpServer,
  syncMcpServer,
  type MockMcpToolDef,
} from '../helpers/remote-mcp-fixture.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const suite = databaseUrl ? describe : describe.skip;

suite('Bot managed MCP bindings, extension 403 gate, and catalog/frame budgets on PG16', () => {
  let db: IntegrationDatabase;
  let restoreEnv: (() => void) | undefined;

  beforeAll(async () => {
    db = await createIntegrationDatabase();
    restoreEnv = installMcpTestEnv();
  });

  afterAll(async () => {
    restoreEnv?.();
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
        inputSchema: { type: 'object', properties: { x: { $ref: '#/defs/x' } } },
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
      const serverA = await registerAndSyncMcpServer(app, owner, {
        slug: 'docs-a',
        url: mcpA.url,
      });
      const serverB = await registerAndSyncMcpServer(app, owner, {
        slug: 'docs-b',
        url: mcpB.url,
      });
      const foreignServer = await registerAndSyncMcpServer(app, other, {
        slug: 'foreign-docs',
        url: mcpOther.url,
      });

      // Reject non-read-only, destructive, unsupported schema, unknown tool, and reserved tool_ids.
      for (const badTool of ['write_note', 'delete_note', 'bad_schema', 'nonexistent']) {
        const res = await callMcpApi(app, owner, 'POST', '/api/v1/bots', {
          ...baseBotConfig,
          mcp_bindings: [mcpBinding(serverA, [badTool])],
        });
        expect(res.status).toBe(422);
      }
      for (const reserved of ['mcp__docs_a__search', 'load_skill']) {
        const res = await callMcpApi(app, owner, 'POST', '/api/v1/bots', {
          ...baseBotConfig,
          tool_ids: [reserved],
        });
        expect([400, 422]).toContain(res.status);
      }
      // Cross-owner server -> 404.
      expect(
        (
          await callMcpApi(app, owner, 'POST', '/api/v1/bots', {
            ...baseBotConfig,
            mcp_bindings: [mcpBinding(foreignServer, ['search'])],
          })
        ).status,
      ).toBe(404);
      // Stale catalog_revision -> 409.
      expect(
        (
          await callMcpApi(app, owner, 'POST', '/api/v1/bots', {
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
        mcp_bindings: [mcpBinding(serverA, ['search']), mcpBinding(serverB, ['search'])],
      };
      const bot = await createMcpBot(app, owner, validPayload, '/api/v1/bots?format=avatars-v1', {
        'idempotency-key': idemKey,
      });
      expect(bot.config.avatar).toBe('data:image/jpeg;base64,/9j/AAAA');
      expect(bot.config.mcp_bindings).toHaveLength(2);

      // Same idempotency key with identical payload replays exact same Bot; different payload conflicts.
      const replay = await createMcpBot(
        app,
        owner,
        validPayload,
        '/api/v1/bots?format=avatars-v1',
        {
          'idempotency-key': idemKey,
        },
      );
      expect(replay.id).toBe(bot.id);
      const conflictReplay = await callMcpApi(
        app,
        owner,
        'POST',
        '/api/v1/bots?format=avatars-v1',
        { ...validPayload, name: 'Different Name' },
        { 'idempotency-key': idemKey },
      );
      expect(conflictReplay.status).toBe(409);

      // Revision concurrency: updating with stale revision fails with 409 and preserves config.
      const updated = await createMcpBot(
        app,
        owner,
        { revision: bot.revision, ...validPayload, instructions: 'Updated instructions' },
        `/api/v1/bots/${bot.id}?format=avatars-v1`,
      );
      expect(updated.revision).toBe(bot.revision + 1);
      const staleUpdate = await callMcpApi(
        app,
        owner,
        'POST',
        `/api/v1/bots/${bot.id}?format=avatars-v1`,
        { revision: bot.revision, ...validPayload, instructions: 'Stale write' },
      );
      expect(staleUpdate.status).toBe(409);

      // Admit a conversation + Run bound to this Bot and verify frozen disambiguated mapping.
      const conversationId = await createBotConversation(app, owner, bot.id);
      const deps = controlledModelDeps(createHarnessMcpDeps(db.pool, 'fixture'));
      const admitted = await admitHarnessRun(deps, owner, conversationId, '请查文档');
      const runCtx = admitted.context!;
      expect(runCtx.mcpTools?.map((t) => t.model_name).sort()).toEqual([
        'mcp__docs-a__search',
        'mcp__docs-b__search',
      ]);
      const frozenA = runCtx.mcpTools!.find((t) => t.server_id === serverA.id)!;
      expect(frozenA.input_schema).toMatchObject({ type: 'object', required: ['query'] });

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
      await syncMcpServer(app, owner, serverA);
      const serverB2 = await syncMcpServer(app, owner, serverB);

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
          frozen_context: row.frozen_context ? { ...row.frozen_context, mcpTools: [] } : null,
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
          { ...toolsB[0]!, annotations: { readOnlyHint: true, openWorldHint: true } },
          toolsB[1]!,
        ];
        const serverB3 = await syncMcpServer(app, owner, serverB2);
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
      const disabled = await callMcpApi(
        app,
        owner,
        'POST',
        `/api/v1/mcp-servers/${serverB2.id}/actions/disable`,
        { expected_revision: serverB2.revision },
      );
      expect(disabled.status).toBe(200);
      expect(
        (
          await callMcpApi(app, owner, 'POST', '/api/v1/bots', {
            ...baseBotConfig,
            mcp_bindings: [mcpBinding(serverB2, ['search'])],
          })
        ).status,
      ).toBe(409);
    } finally {
      await closeServer(mcpA.server);
      await closeServer(mcpB.server);
      await closeServer(mcpOther.server);
    }
  }, 60_000);

  test('enforces cross-server 32/33, total 64/65, 512 KiB / +1 B JSON budget on create & update, and 1 MiB / +1 B start frame boundary without 500', async () => {
    const owner = await seedAdmittedSession(db.pool);
    await configureTestModel(db.pool, owner.userId, 'fixture');

    const makeRangeTools = (prefix: string, count: number): MockMcpToolDef[] =>
      Array.from({ length: count }, (_, idx) => ({
        name: `${prefix}_${idx}`,
        description: 'Tool',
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
      const s1 = await registerAndSyncMcpServer(app, owner, { slug: 'budget-s1', url: mcp1.url });
      const s2 = await registerAndSyncMcpServer(app, owner, { slug: 'budget-s2', url: mcp2.url });
      const tools16A = Array.from({ length: 16 }, (_, i) => `alpha_${i}`);
      const tools16B = Array.from({ length: 16 }, (_, i) => `beta_${i}`);
      const tools17B = Array.from({ length: 17 }, (_, i) => `beta_${i}`);
      const bindings32 = [mcpBinding(s1, tools16A), mcpBinding(s2, tools16B)];
      const bindings33 = [mcpBinding(s1, tools16A), mcpBinding(s2, tools17B)];

      // Cross-server 32 MCP tools succeeds on create; 33 fails with 422.
      const bot32 = await createMcpBot(app, owner, {
        ...baseBotConfig,
        name: 'Budget 32',
        mcp_bindings: bindings32,
      });
      expect(
        (
          await callMcpApi(app, owner, 'POST', '/api/v1/bots', {
            ...baseBotConfig,
            name: 'Budget 33',
            mcp_bindings: bindings33,
          })
        ).status,
      ).toBe(422);

      // Update to 33 MCP tools fails with 422 and leaves revision unchanged.
      expect(
        (
          await callMcpApi(app, owner, 'POST', `/api/v1/bots/${bot32.id}`, {
            revision: bot32.revision,
            ...bot32.config,
            mcp_bindings: bindings33,
          })
        ).status,
      ).toBe(422);
      const afterFailedUpdate = await callMcpApi(app, owner, 'GET', `/api/v1/bots/${bot32.id}`);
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
      const bot64 = await createMcpBot(app64, owner, {
        ...baseBotConfig,
        name: 'Budget 64',
        tool_ids: syntheticBuiltIns.map((t) => t.name),
        mcp_bindings: bindings32,
      });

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
          await callMcpApi(app65, owner, 'POST', '/api/v1/bots', {
            ...baseBotConfig,
            name: 'Budget 65',
            tool_ids: builtIns31.map((t) => t.name),
            mcp_bindings: bindings32,
          })
        ).status,
      ).toBe(422);
      expect(
        (
          await callMcpApi(app65, owner, 'POST', `/api/v1/bots/${bot64.id}`, {
            revision: bot64.revision,
            ...bot64.config,
            tool_ids: builtIns31.map((t) => t.name),
            name: 'Should Not Commit 65',
          })
        ).status,
      ).toBe(422);
      expect(
        ((await callMcpApi(app, owner, 'GET', `/api/v1/bots/${bot64.id}`)).json.data as PersonalBot)
          .revision,
      ).toBe(bot64.revision);

      // Exact 512 KiB vs 512 KiB + 1 B JSON serialized tools array across 5 compliant <131 KiB servers
      // (with JSON escapes & multibyte Chinese).
      const fillerDesc = '测\\"\\'.repeat(900); // 4500 chars (< 8192) -> ~8100 bytes serialized
      const bigProps = Object.fromEntries(
        Array.from({ length: 10 }, (_, p) => [
          `field_${p}`,
          { type: 'string', description: '中\\"文'.repeat(80) },
        ]),
      );
      const makeSizedTool = (prefix: string, idx: number): MockMcpToolDef => ({
        name: `${prefix}_${idx}`,
        description: fillerDesc,
        annotations: { readOnlyHint: true },
        inputSchema: { type: 'object', properties: bigProps, additionalProperties: false },
      });
      // Distribute 31 full-sized tools (~16.7 KiB each) + 1 adjustable tool across 5 servers:
      // 7 + 6 + 6 + 6 + 7 = 32 tools; each server's tools/list payload is <= ~120 KiB (< 131 KiB cap).
      const counts = [7, 6, 6, 6, 7] as const;
      for (let sIdx = 0; sIdx < 5; sIdx++) {
        const count = counts[sIdx]!;
        sizeServerToolSets[sIdx] =
          sIdx < 4
            ? Array.from({ length: count }, (_, i) => makeSizedTool(`sz${sIdx}`, i))
            : [
                ...Array.from({ length: count - 1 }, (_, i) => makeSizedTool(`sz${sIdx}`, i)),
                {
                  name: `sz${sIdx}_pad`,
                  description: '',
                  annotations: { readOnlyHint: true },
                  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
                },
              ];
      }
      const syncedSizeServers: McpServerView[] = [];
      for (let sIdx = 0; sIdx < 5; sIdx++) {
        syncedSizeServers.push(
          await registerAndSyncMcpServer(app, owner, {
            slug: `budget-sz${sIdx}`,
            url: mcpSizeServers[sIdx]!.url,
          }),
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
        syncedSizeServers.map((srv, sIdx) =>
          mcpBinding(
            sIdx === 4 ? lastView : srv,
            sizeServerToolSets[sIdx]!.map((t) => t.name),
          ),
        );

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
      const lastExact = await syncMcpServer(app, owner, lastServer);
      const exactBot = await createMcpBot(app, owner, {
        ...baseBotConfig,
        name: 'Budget 512KiB Exact',
        mcp_bindings: makeBindingsWithLast(lastExact),
      });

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
      const lastOver = await syncMcpServer(app, owner, lastExact);
      expect(
        (
          await callMcpApi(app, owner, 'POST', '/api/v1/bots', {
            ...baseBotConfig,
            name: 'Budget 512KiB Over',
            mcp_bindings: makeBindingsWithLast(lastOver),
          })
        ).status,
      ).toBe(422);
      expect(
        (
          await callMcpApi(app, owner, 'POST', `/api/v1/bots/${exactBot.id}`, {
            revision: exactBot.revision,
            ...exactBot.config,
            mcp_bindings: makeBindingsWithLast(lastOver),
          })
        ).status,
      ).toBe(422);
      expect(
        (
          (await callMcpApi(app, owner, 'GET', `/api/v1/bots/${exactBot.id}`)).json
            .data as PersonalBot
        ).revision,
      ).toBe(exactBot.revision);

      // Start frame 1 MiB vs 1 MiB + 1 B boundary on admission & resume (422 HARNESS_CONTEXT_LIMIT, never 500).
      const convId = await createBotConversation(app, owner, exactBot.id);
      const deps = controlledModelDeps(createHarnessMcpDeps(db.pool, 'fixture'));
      const runCtx = (await admitHarnessRun(deps, owner, convId, 'x')).context!;
      const baseBytes = Buffer.byteLength(
        JSON.stringify(buildHarnessStart(runCtx, null, [], null)),
        'utf8',
      );
      const padNeeded = HARNESS_MAX_FRAME_BYTES - baseBytes;
      expect(padNeeded).toBeGreaterThan(1000);

      // Exact 1 MiB start frame succeeds on resume (`buildHarnessStart`), and 1 MiB + 1 B fails with 422 HARNESS_CONTEXT_LIMIT (not 500).
      const withInputPad = (padLen: number) => ({
        ...runCtx,
        r3Context: {
          ...runCtx.r3Context!,
          input: {
            ...runCtx.r3Context!.input,
            ...(runCtx.r3Context!.input.type === 'user'
              ? { content: 'x' + 'p'.repeat(padLen) }
              : {}),
          },
        },
      });
      const exactFrame = buildHarnessStart(withInputPad(padNeeded), null, [], null);
      expect(Buffer.byteLength(JSON.stringify(exactFrame), 'utf8')).toBe(HARNESS_MAX_FRAME_BYTES);
      const overCtx = withInputPad(padNeeded + 1);
      expect(() => buildHarnessStart(overCtx, null, [], null)).toThrow();
      try {
        buildHarnessStart(overCtx, null, [], null);
      } catch (err) {
        expect(err).toMatchObject({ code: 422, errorCode: 'HARNESS_CONTEXT_LIMIT' });
      }

      // Admission itself also enforces 1 MiB start frame without committing a broken Run or returning 500.
      const convOverflowId = await createBotConversation(app, owner, exactBot.id);
      const countRows = async (sql: string, param: string) =>
        Number((await db.pool.query<{ count: string }>(sql, [param])).rows[0]!.count);
      const beforeRuns = await countRows(
        'SELECT count(*) FROM agent_runs WHERE conversation_id = $1',
        convOverflowId,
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
        admitHarnessRun(deps, owner, convOverflowId, 'trigger overflow on admission'),
      ).rejects.toMatchObject({ code: 422, errorCode: 'HARNESS_CONTEXT_LIMIT' });
      expect(
        await countRows(
          'SELECT count(*) FROM agent_runs WHERE conversation_id = $1',
          convOverflowId,
        ),
      ).toBe(beforeRuns);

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
        const resumeDeps = createHarnessMcpDeps(db.pool, 'fixture', {
          modelBaseUrl: `${resumeModelBase}/v1`,
        });
        const withPauseSnapshot = async <T>(
          cid: string,
          runId: string,
          pauseId: string,
          fn: (
            client: import('pg').PoolClient,
            pauseRow: { attempt_id: string; snapshot: unknown },
            snap: import('../../src/platform/harness-contracts').HarnessR3Snapshot,
            ref: {
              ownerId: string;
              conversationId: string;
              runId: string;
              attemptId: string;
              kind: 'pause';
              id: string;
            },
          ) => Promise<T>,
        ) => {
          const client = await db.pool.connect();
          try {
            const pauseRow = (
              await client.query<{ attempt_id: string; snapshot: unknown }>(
                'SELECT attempt_id, snapshot FROM harness_pauses WHERE id = $1',
                [pauseId],
              )
            ).rows[0]!;
            const ref = {
              ownerId: owner.userId,
              conversationId: cid,
              runId,
              attemptId: pauseRow.attempt_id,
              kind: 'pause' as const,
              id: pauseId,
            };
            const snap = HarnessR3SnapshotSchema.parse(
              await decodeRunSnapshot(client, ref, pauseRow.snapshot),
            );
            return await fn(client, pauseRow, snap, ref);
          } finally {
            client.release();
          }
        };

        const createPausedRunWithResumePad = async (protectedPadLen: number | null) => {
          const cid = await createBotConversation(app, owner, exactBot.id);
          await db.pool.query(
            `INSERT INTO messages (id, owner_id, conversation_id, role, content)
             VALUES ($1, $2, $3, 'user', 'prior history message that must remain intact')`,
            [randomUUID(), owner.userId, cid],
          );
          const ctx = (await admitHarnessRun(resumeDeps, owner, cid, 'pause before model'))
            .context!;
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
          await executeAttempt(resumeDeps, ctx, async () => true);
          expect(
            (
              await db.pool.query<{ status: string }>(
                'SELECT status FROM agent_runs WHERE id = $1',
                [ctx.runId],
              )
            ).rows[0]!.status,
          ).toBe('paused');

          if (protectedPadLen !== null) {
            await withPauseSnapshot(
              cid,
              ctx.runId,
              paused.pause_id,
              async (client, _pr, snap, ref) => {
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
                const encoded = await encodeRunSnapshot(client, ref, paddedSnap);
                await client.query('UPDATE harness_pauses SET snapshot = $2::jsonb WHERE id = $1', [
                  paused.pause_id,
                  encoded,
                ]);
              },
            );
          }
          return { cid, runId: ctx.runId, pauseId: paused.pause_id };
        };

        // Measure the exact serialized resume start frame of a probe paused Run from PG16.
        const probe = await createPausedRunWithResumePad(100);
        const probeResumeBytes = await withPauseSnapshot(
          probe.cid,
          probe.runId,
          probe.pauseId,
          async (client, _pr, snap) => {
            const runRow = (
              await client.query<RunRow>('SELECT * FROM agent_runs WHERE id = $1', [probe.runId])
            ).rows[0]!;
            const restored = await contextOf(
              client,
              resumeDeps,
              runRow,
              randomUUID(),
              randomUUID(),
            );
            restored.r3Context = snap.context;
            return Buffer.byteLength(
              JSON.stringify(buildHarnessStart(restored, snap, [], null)),
              'utf8',
            );
          },
        );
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
        const readMessages = async (cid: string) =>
          (
            await db.pool.query<{ id: string; content: string }>(
              'SELECT id, content FROM messages WHERE conversation_id = $1 ORDER BY created_at, id',
              [cid],
            )
          ).rows;
        const historyBefore = await readMessages(overResume.cid);
        const attemptsBefore = await countRows(
          'SELECT count(*) FROM run_attempts WHERE run_id = $1',
          overResume.runId,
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
          await countRows('SELECT count(*) FROM run_attempts WHERE run_id = $1', overResume.runId),
        ).toBe(attemptsBefore);
        expect(await readMessages(overResume.cid)).toEqual(historyBefore);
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
