import { futureShanghaiWallTarget } from '../helpers/future-wall-time.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { configureTestModel } from '../helpers/model-selection.js';
import { admitTestUser } from './setup.js';
import { withDeepSeekSearchFixture } from './fixtures/deepseek-search.js';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureWorkspaceRegistry } from '../../src/features/workspaces/public.js';
import type { GoalResult } from '@along/contracts';
import { Client, type Pool } from 'pg';
import type { ConversationDeps } from '../../src/agent/execution/contracts.js';
import { RunOwnership } from '../../src/agent/execution/driver/ownership.js';
import {
  MissingResearchEvidence,
  validateGoalResult,
} from '../../src/agent/execution/result/goal-result.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { invokeTool, reserveToolInvocation } from '../../src/agent/tools/gateway.js';
import { selectDelegationToolDefinitions } from '../../src/agent/tools/catalog.js';
import type { ToolContext, ToolOutcome } from '../../src/agent/tools/contracts.js';
import { readInvocationSnapshots } from '../../src/agent/tools/invocations/invocations.js';
import { withTransaction } from '../../src/db/transaction.js';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import { readSearchBudget, reserveBaiduSearch } from '../../src/features/search-budget/public.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedApproval,
  type IntegrationDatabase,
} from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;
const tools = ['create_reminder', 'list_tasks', 'read_brief_cards', 'get_user_prefs'];
const futureMorning = futureShanghaiWallTarget(new Date(), 7, 9, 20);
const futureAfternoon = futureShanghaiWallTarget(new Date(), 7, 15, 20);
const args = {
  raw_time_text: futureMorning.wallTime,
  note: '喝水',
  occurrence: 'once' as const,
};

function taskOf(outcome: ToolOutcome) {
  if (outcome.status !== 'ok' || outcome.result.kind !== 'task_created') {
    throw new Error('expected an accepted task_created receipt');
  }
  return outcome.result;
}

maybe('persistent tool invocation identity and local results', () => {
  let database: IntegrationDatabase;
  let pool: Pool;
  beforeAll(async () => {
    database = await createIntegrationDatabase();
    pool = database.pool;
  });
  afterAll(async () => {
    await database?.close();
  });

  async function fresh(rawText = `${args.raw_time_text} 提醒我喝水`): Promise<ToolContext> {
    const ownerId = randomUUID();
    await pool.query(
      'INSERT INTO users (id,auth_email,display_name,timezone_id) VALUES ($1,$2,$3,$4)',
      [ownerId, `${ownerId}@fixture.test`, 'tester', 'Asia/Shanghai'],
    );
    await admitTestUser(pool, ownerId);
    await configureTestModel(pool, ownerId, 'tool-invocations-test-model');
    const started = await startConversationRun(
      {
        pool,
        timeContext: loadTimeContext('fixture-v1'),
        harness: {
          maxIterations: 8,
          maxTokens: 8000,
          contextPolicy: createContextPolicy({
            completionCap: 512,
            model: 'tool-invocations-test-model',
          }),
        },
        modelTransport: async () => {
          throw new Error('model transport unused in gateway test');
        },
      },
      ownerId,
      randomUUID(),
      {
        conversation_id: await createFixtureConversation(pool, ownerId),
        raw_text: rawText,
        confirmed_timezone: 'Asia/Shanghai',
      },
      randomUUID(),
    );
    if (!started.context) throw new Error('expected a fresh run');
    return { ...started.context, allowlist: tools };
  }

  async function reserve(
    ctx: ToolContext,
    callKey = 'action/1',
    toolId = 'create_reminder',
    input: unknown = args,
  ) {
    const { invocationId } = await reserveToolInvocation(pool, ctx, {
      callKey,
      toolId,
      args: input,
    });
    return { invocationId, toolId, args: input };
  }

  async function effects(ownerId: string) {
    const counts: Record<string, number> = {};
    for (const table of ['approvals', 'tasks', 'task_events', 'outbox', 'notifications']) {
      counts[table] = (
        await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ${table} WHERE owner_id=$1`,
          [ownerId],
        )
      ).rows[0]!.n;
    }
    return counts;
  }

  it('the production reminder entry asks for missing fields without creating commitments', async () => {
    for (const [rawTime, timezone, note, reason, phraseKey] of [
      ['15:20', 'Asia/Shanghai', '喝水', 'DATE_MISSING', 'ASK_DATE'],
      ['下午三点二十分', 'Asia/Shanghai', '喝水', 'DATE_MISSING', 'ASK_DATE'],
      [
        `${futureAfternoon.chineseDate}下午三点二十分`,
        null,
        '喝水',
        'TIMEZONE_MISSING',
        'ASK_TIMEZONE',
      ],
      [
        `${futureAfternoon.chineseDate}3点20分`,
        'Asia/Shanghai',
        '喝水',
        'DAYPART_MISSING',
        'ASK_DAYPART',
      ],
      [
        `${futureAfternoon.chineseDate}下午三点二十分`,
        'Asia/Shanghai',
        '   ',
        'CONTENT_MISSING',
        'ASK_REMINDER_CONTENT',
      ],
    ] as const) {
      const ctx = { ...(await fresh(`${rawTime} 提醒我`)), confirmedTimezone: timezone };
      const input = await reserve(ctx, 'missing/1', 'create_reminder', {
        raw_time_text: rawTime,
        note,
        occurrence: 'once',
      });
      const outcome = await invokeTool(pool, ctx, input);
      expect(outcome).toMatchObject({
        status: 'ok',
        result: { kind: 'clarify', reason, phrase_key: phraseKey },
      });
      expect(await invokeTool(pool, ctx, input)).toEqual({ ...outcome, replayed: true });
      expect(await effects(ctx.ownerId)).toEqual({
        approvals: 0,
        tasks: 0,
        task_events: 0,
        outbox: 0,
        notifications: 0,
      });
    }
  });

  it('accepts a complete Chinese clock with content supplied in the separate note field', async () => {
    const ctx = await fresh(`${futureAfternoon.chineseDate}下午三点二十分提醒我买二十三瓶水`);
    const input = await reserve(ctx, 'chinese/1', 'create_reminder', {
      raw_time_text: `${futureAfternoon.chineseDate}下午三点二十分`,
      note: '买二十三瓶水',
      occurrence: 'once',
    });
    const created = taskOf(await invokeTool(pool, ctx, input));
    expect(created.wall_time).toBe(futureAfternoon.wallTime);
    expect(created.fire_at_utc).toBe(futureAfternoon.fireAtUtcIso);
    expect(
      (await pool.query('SELECT original_note,wall_time FROM tasks WHERE id=$1', [created.task_id]))
        .rows[0],
    ).toEqual({ original_note: '买二十三瓶水', wall_time: futureAfternoon.wallTime });
    expect((await effects(ctx.ownerId)).tasks).toBe(1);
    expect((await effects(ctx.ownerId)).approvals).toBe(0);
  });

  for (const target of ['result'] as const) {
    it(`${target} persistence fault rolls back the task and can retry the same reservation`, async () => {
      const ctx = await fresh();
      const input = await reserve(ctx);
      const table = 'tool_invocations';
      const event = 'UPDATE';
      const fn = `fail_${target}_${ctx.ownerId.replaceAll('-', '')}`;
      await pool.query(`
        CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'fixture persistence fault'; END $$;
        CREATE TRIGGER ${fn} BEFORE ${event} ON ${table}
        FOR EACH ROW WHEN (NEW.owner_id='${ctx.ownerId}'::uuid) EXECUTE FUNCTION ${fn}();
      `);
      try {
        await expect(invokeTool(pool, ctx, input)).rejects.toMatchObject({ code: 'P0001' });
        expect(await effects(ctx.ownerId)).toEqual({
          approvals: 0,
          tasks: 0,
          task_events: 0,
          outbox: 0,
          notifications: 0,
        });
        const { rows } = await pool.query(
          'SELECT state FROM tool_invocations WHERE invocation_id=$1',
          [input.invocationId],
        );
        expect(rows[0]).toEqual({ state: 'reserved' });
      } finally {
        await pool.query(`DROP TRIGGER ${fn} ON ${table}; DROP FUNCTION ${fn}();`);
      }
      const first = await invokeTool(pool, ctx, input);
      expect(first.replayed).toBe(false);
      const replay = await invokeTool(pool, { ...ctx, requestId: randomUUID() }, input);
      expect(replay).toEqual({ ...first, replayed: true });
      expect((await effects(ctx.ownerId)).tasks).toBe(1);
      expect((await effects(ctx.ownerId)).approvals).toBe(0);
    });
  }

  it('two connections reserve and invoke one logical call once; equal args in a new slot are a new action', async () => {
    const ctx = await fresh();
    const left = database.connect();
    const right = database.connect();
    try {
      const request = { callKey: 'concurrent/1', toolId: 'create_reminder', args };
      const [a, b] = await Promise.all([
        reserveToolInvocation(left, ctx, request),
        reserveToolInvocation(right, { ...ctx, requestId: randomUUID() }, request),
      ]);
      expect(a.invocationId).toBe(b.invocationId);
      const input = { invocationId: a.invocationId, toolId: request.toolId, args };
      const [first, second] = await Promise.all([
        invokeTool(left, ctx, input),
        invokeTool(right, ctx, input),
      ]);
      expect(taskOf(first)).toEqual(taskOf(second));
      expect([first.replayed, second.replayed].sort()).toEqual([false, true]);
      expect((await effects(ctx.ownerId)).tasks).toBe(1);
      const next = await reserve(ctx, 'concurrent/2', 'create_reminder', {
        ...args,
        note: '喝水2',
      });
      expect(next.invocationId).not.toBe(a.invocationId);
      expect(taskOf(await invokeTool(pool, ctx, next)).task_id).not.toBe(taskOf(first).task_id);
      expect((await effects(ctx.ownerId)).tasks).toBe(2);
    } finally {
      await left.end();
      await right.end();
    }
  });

  it('keeps the paid search receipt authoritative across concurrent gateway calls', async () => {
    const toolId = 'browser_search_public_web';
    const searchArgs = { query: '公开模型 发布记录' };
    const ownerId = randomUUID();
    await pool.query(
      'INSERT INTO users (id,auth_email,display_name,timezone_id) VALUES ($1,$2,$3,$4)',
      [ownerId, `${ownerId}@fixture.test`, 'search tester', 'Asia/Shanghai'],
    );
    await admitTestUser(pool, ownerId);
    await configureTestModel(pool, ownerId, 'fixture-search');
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    let outbound = 0;
    const upstream = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        expect((await request.formData()).get('q')).toBe(searchArgs.query);
        outbound += 1;
        entered.resolve();
        await released.promise;
        return Response.json({ results: [] });
      },
    });
    const env = {
      WEB_SEARCH_URL: '',
      WEB_SEARCH_FREE_URL: '',
      WEB_SEARCH_BAIDU_URL: new URL('/search', upstream.url).href,
      BROWSER_RUNNER_SOCKET: '/unused-for-empty-search-results',
    };
    const previous = Object.keys(env).map((key) => [key, process.env[key]] as const);
    Object.assign(process.env, env);
    const owners: RunOwnership[] = [];
    let captureContext: (ctx: ToolContext) => void;
    const deps: ConversationDeps = {
      pool,
      timeContext: loadTimeContext('fixture-v1'),
      harness: {
        maxIterations: 8,
        maxTokens: 8000,
        contextPolicy: createContextPolicy({ completionCap: 512, model: 'fixture-search' }),
      },
      runDriver: {
        async acquire(runId) {
          const owner = await RunOwnership.tryAcquire(pool, runId);
          if (!owner) throw new Error('expected to acquire test Run');
          owners.push(owner);
          return owner;
        },
        release: (owner) => owner.close(),
        start(_deps, ctx) {
          captureContext(ctx);
        },
      },
    };
    async function openSearch() {
      const conversationId = await createFixtureConversation(pool, ownerId);
      await pool.query(
        `UPDATE personal_bots SET config = jsonb_set(config,'{tool_ids}',
           (config->'tool_ids') || '["browser_search_public_web_contextual"]'::jsonb)
         WHERE id=(SELECT bot_id FROM conversations WHERE id=$1)`,
        [conversationId],
      );
      const context = Promise.withResolvers<ToolContext>();
      captureContext = context.resolve;
      const started = await startConversationRun(
        deps,
        ownerId,
        randomUUID(),
        {
          conversation_id: conversationId,
          execution: 'harness',
          authorization_revision: 'delegation/1',
          raw_text: searchArgs.query,
        },
        randomUUID(),
      );
      if (!started.serverOwned) throw new Error('missing server-owned search context');
      const ctx = await context.promise;
      expect(ctx.allowlist).toContain(toolId);
      return { ctx, input: await reserve(ctx, 'search/1', toolId, searchArgs) };
    }
    try {
      const stale = await openSearch();
      const prefs = await reserve(stale.ctx, 'private', 'get_user_prefs', {});
      expect((await invokeTool(pool, stale.ctx, prefs)).status).toBe('ok');
      expect(await invokeTool(pool, stale.ctx, stale.input)).toMatchObject({
        status: 'denied',
        error: { code: 'TOOL_FORBIDDEN' },
      });
      expect(outbound).toBe(0);
      expect((await readSearchBudget(pool, ownerId, false)).personal.used).toBe(0);
      const { ctx, input } = await openSearch();
      const first = invokeTool(pool, ctx, input);
      const duplicate = { ...ctx, requestId: randomUUID() };
      try {
        await Promise.race([
          entered.promise,
          first.then(() => {
            throw new Error('search finished before issuing its paid request');
          }),
        ]);
        expect((await readSearchBudget(pool, ownerId, false)).personal.used).toBe(1);
        await expect(invokeTool(pool, duplicate, input)).rejects.toMatchObject({
          errorCode: 'STATE_CONFLICT',
          message: 'web search invocation is still in flight',
        });
        expect(await invokeTool(pool, { ...duplicate, allowlist: [] }, input)).toMatchObject({
          status: 'denied',
        });
        expect(outbound).toBe(1);
        expect(
          (
            await pool.query(
              'SELECT state, accepted_result FROM tool_invocations WHERE invocation_id=$1',
              [input.invocationId],
            )
          ).rows[0],
        ).toEqual({ state: 'reserved', accepted_result: null });
      } finally {
        released.resolve();
        await first.catch(() => undefined);
      }
      const paid = await first;
      expect(paid).toMatchObject({
        status: 'ok',
        replayed: false,
        result: { kind: toolId, items: [] },
      });
      expect(await invokeTool(pool, duplicate, input)).toEqual({ ...paid, replayed: true });
      expect(
        (
          await pool.query(
            'SELECT outcome_kind, accepted_result FROM tool_invocations WHERE invocation_id=$1',
            [input.invocationId],
          )
        ).rows[0],
      ).toEqual({
        outcome_kind: 'success',
        accepted_result: { status: 'ok', result: { kind: toolId, items: [] } },
      });

      const orphaned = await openSearch();
      // Model process loss after the permit COMMIT, with no accepted result.
      await withTransaction(pool, async (client) => {
        expect(await reserveBaiduSearch(client, ownerId, orphaned.input.invocationId)).toBe('all');
      });
      delete process.env.WEB_SEARCH_BAIDU_URL;
      process.env.WEB_SEARCH_URL = env.WEB_SEARCH_BAIDU_URL;
      expect(await invokeTool(pool, orphaned.ctx, orphaned.input)).toMatchObject({
        status: 'unknown',
        replayed: true,
        error: { code: 'TOOL_EFFECT_UNKNOWN' },
      });
      expect(
        (
          await pool.query(
            'SELECT state, accepted_result FROM tool_invocations WHERE invocation_id=$1',
            [orphaned.input.invocationId],
          )
        ).rows[0],
      ).toEqual({ state: 'reserved', accepted_result: null });
      expect(outbound).toBe(1);
      expect((await readSearchBudget(pool, ownerId, false)).personal.used).toBe(2);
    } finally {
      released.resolve();
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await upstream.stop(true);
      await Promise.all(owners.map((owner) => owner.close()));
    }
  });

  const searchTool = 'browser_search_public_web';
  const researchTool = 'browser_research_public_web';

  async function searchActor() {
    const ownerId = randomUUID();
    await pool.query(
      'INSERT INTO users (id,auth_email,display_name,timezone_id) VALUES ($1,$2,$3,$4)',
      [ownerId, `${ownerId}@fixture.test`, 'search tester', 'Asia/Shanghai'],
    );
    await admitTestUser(pool, ownerId);
    await configureTestModel(pool, ownerId, 'fixture-search');
    return ownerId;
  }

  async function openSearch(
    ownerId: string,
    query: string,
    owners: RunOwnership[],
    toolId = searchTool,
    purpose?: 'find_sources' | 'verify_facts',
    instruction = query,
  ) {
    const context = Promise.withResolvers<ToolContext>();
    const deps: ConversationDeps = {
      pool,
      timeContext: loadTimeContext('fixture-v1'),
      harness: {
        maxIterations: 8,
        maxTokens: 8000,
        contextPolicy: createContextPolicy({ completionCap: 512, model: 'fixture-search' }),
      },
      runDriver: {
        async acquire(runId) {
          const owner = await RunOwnership.tryAcquire(pool, runId);
          if (!owner) throw new Error('expected to acquire test Run');
          owners.push(owner);
          return owner;
        },
        release: (owner) => owner.close(),
        start(_deps, ctx) {
          context.resolve(ctx);
        },
      },
    };
    const conversationId = await createFixtureConversation(pool, ownerId);
    await pool.query(
      `UPDATE personal_bots SET config = jsonb_set(config,'{tool_ids}',
         (config->'tool_ids') || '["browser_search_public_web_contextual"]'::jsonb)
       WHERE id=(SELECT bot_id FROM conversations WHERE id=$1)`,
      [conversationId],
    );
    const started = await startConversationRun(
      deps,
      ownerId,
      randomUUID(),
      {
        conversation_id: conversationId,
        execution: 'harness',
        authorization_revision: 'delegation/1',
        raw_text: instruction,
      },
      randomUUID(),
    );
    if (!started.serverOwned) throw new Error('missing server-owned search context');
    const ctx = await context.promise;
    expect(ctx.allowlist).toContain(toolId);
    expect(ctx.allowlist).not.toContain(toolId === researchTool ? searchTool : researchTool);
    return {
      ctx,
      input: await reserve(ctx, 'search/1', toolId, { query, ...(purpose ? { purpose } : {}) }),
    };
  }

  it('reads ledger and memory once per locked research stage, including a fresh dispatch check', async () => {
    const owners: RunOwnership[] = [];
    const ownerId = await searchActor();
    try {
      await withDeepSeekSearchFixture(
        undefined,
        () => Response.json({ results: [candidate(1)] }),
        async (calls) => {
          const { ctx, input } = await openSearch(ownerId, '公开信息', owners, researchTool);
          // Count result sets on the actual owned PG connection, not helper calls or SQL text.
          const connection = await ctx.ownership!.transaction(async (client) => {
            if (!(client instanceof Client)) throw new Error('expected a PG session');
            return client.connection;
          });
          const stages: { ledger: number; memory: number }[] = [];
          function command({ text }: { text: string }) {
            if (text === 'BEGIN') stages.push({ ledger: 0, memory: 0 });
          }
          function describeRows({ fields }: { fields: { name: string }[] }) {
            const names = fields.map(({ name }) => name);
            const stage = stages.at(-1)!;
            if (
              names.includes('outcome_kind') &&
              names.includes('call_key') &&
              !names.includes('args_hash')
            )
              stage.ledger++;
            if (names.length === 1 && names[0] === 'memory_context') stage.memory++;
          }
          connection.on('commandComplete', command);
          connection.on('rowDescription', describeRows);
          try {
            expect(await invokeTool(pool, ctx, input)).toMatchObject({
              status: 'ok',
              replayed: false,
            });
          } finally {
            connection.off('commandComplete', command);
            connection.off('rowDescription', describeRows);
          }
          expect(calls).toHaveLength(1);
          // Qualification, outbound handoff and acceptance must each recheck; none may reuse another transaction.
          expect(stages).toEqual([
            { ledger: 1, memory: 1 },
            { ledger: 1, memory: 1 },
            { ledger: 1, memory: 1 },
          ]);
        },
      );
    } finally {
      await Promise.all(owners.map((owner) => owner.close()));
    }
  });

  it('refuses a stale research reservation after a private observation, before any charge or IO', async () => {
    const owners: RunOwnership[] = [];
    const ownerId = await searchActor();
    try {
      await withDeepSeekSearchFixture(
        undefined,
        () => Response.json({ results: [candidate(1)] }),
        async (calls) => {
          const { ctx, input } = await openSearch(ownerId, '公开信息', owners, researchTool);
          // A narrower catalog must not hide the private observation from a previous proposal.
          const local = { ...ctx, allowlist: ['get_user_prefs'] };
          const prefs = await reserve(local, 'prefs', 'get_user_prefs', {});
          expect(await invokeTool(pool, local, prefs)).toMatchObject({ status: 'ok' });
          await expect(reserve(ctx, 'again', researchTool, input.args)).rejects.toMatchObject({
            errorCode: 'FORBIDDEN',
          });
          const stale = await invokeTool(pool, ctx, input);
          expect(calls).toEqual([]);
          expect(stale.status).toBe('denied');
          expect(
            (await pool.query('SELECT 1 FROM web_research_dispatches WHERE run_id=$1', [ctx.runId]))
              .rowCount,
          ).toBe(0);
        },
      );
    } finally {
      await Promise.all(owners.map((owner) => owner.close()));
    }
  });

  it('retains public data restrictions across attempts while permitting local reads and exact replay', async () => {
    const owners: RunOwnership[] = [];
    const ownerId = await searchActor();
    try {
      await withDeepSeekSearchFixture(
        undefined,
        () => Response.json({ results: [] }),
        async (calls) => {
          const { ctx, input } = await openSearch(ownerId, '公开信息', owners, researchTool);
          const first = await invokeTool(pool, ctx, input);
          expect(first.status).toBe('ok');
          const attemptId = randomUUID();
          await withTransaction(pool, async (client) => {
            await client.query("UPDATE run_attempts SET status='fenced_out' WHERE id=$1", [
              ctx.attemptId,
            ]);
            await client.query(
              `INSERT INTO run_attempts(id,owner_id,run_id,attempt_no,status,lease_token)
               VALUES($1,$2,$3,2,'running',$4)`,
              [attemptId, ctx.ownerId, ctx.runId, ctx.ownership!.token],
            );
          });
          const current = { ...ctx, attemptId };
          const local = {
            ...current,
            allowlist: ['set_user_timezone', 'cancel_reminder'],
          };
          expect(ctx.allowlist).toEqual(expect.arrayContaining(local.allowlist));
          for (const tool of local.allowlist) {
            await expect(reserve(local, tool, tool, {})).rejects.toMatchObject({
              errorCode: 'FORBIDDEN',
            });
          }
          const prefs = await reserve(current, 'prefs', 'get_user_prefs', {});
          expect(await invokeTool(pool, current, prefs)).toMatchObject({ status: 'ok' });
          expect(await invokeTool(pool, current, input)).toEqual({ ...first, replayed: true });
          expect(calls).toHaveLength(1);
        },
      );
    } finally {
      await Promise.all(owners.map((owner) => owner.close()));
    }
  });

  // The production exclusive writer requires Linux directory and file handles.
  it.skipIf(process.platform !== 'linux')(
    'verifies public evidence, exclusive creation, fresh read and scheduled reminder independently',
    async () => {
      const owners: RunOwnership[] = [];
      const ownerId = await searchActor();
      const root = await mkdtemp(join(tmpdir(), 'along-research-output-'));
      const fact = 'Official release: November 18.';
      try {
        await mkdir(join(root, 'out'));
        await writeFile(join(root, 'memo.txt'), 'draft');
        await configureWorkspaceRegistry([
          {
            owner_id: ownerId,
            workspace_id: 'docs',
            label: 'Docs',
            root,
            readable_paths: ['memo.txt'],
            writable_paths: ['memo.txt'],
            output_directories: ['out'],
          },
        ]);
        await withDeepSeekSearchFixture(
          undefined,
          ({ url }) =>
            url.endsWith('/fetch')
              ? Response.json({ title: 'Release', content: fact })
              : Response.json({ results: [candidate(1)] }),
          async (calls) => {
            const { ctx, input } = await openSearch(
              ownerId,
              '公开模型 发布记录',
              owners,
              researchTool,
              'find_sources',
              `查证公开模型发布日期，保存摘要到 out/report.txt，${args.raw_time_text} 提醒我核对报告`,
            );
            const search = researchResults(await invokeTool(pool, ctx, input));
            const call = async (slot: string, tool: string, data: object) =>
              invokeTool(pool, ctx, await reserve(ctx, slot, tool, data));
            const page = await call('page', researchTool, {
              sources: [search.items[0]!.source_id],
            });
            expect(researchResults(page).items[0]?.page?.text).toBe(fact);
            const create = await call('create', 'workspace_create', {
              workspace_id: 'docs',
              output_directory: 'out',
              filename: 'report.txt',
              content: fact,
            });
            expect(create).toMatchObject({ status: 'ok', result: { kind: 'create_applied' } });
            const read = await call('verify', 'workspace_read', {
              workspace_id: 'docs',
              path: 'out/report.txt',
            });
            expect(read).toMatchObject({ status: 'ok', result: { kind: 'read', content: fact } });
            expect(await readFile(join(root, 'out/report.txt'), 'utf8')).toBe(fact);
            const task = await call('reminder', 'create_reminder', { ...args, note: '核对报告' });
            const taskId = taskOf(task).task_id;
            expect(
              (
                await pool.query(
                  `SELECT e.type,o.command->>'kind' AS command FROM tasks t
           JOIN task_events e ON e.task_id=t.id JOIN outbox o ON o.task_id=t.id
           WHERE t.owner_id=$1 AND t.id=$2`,
                  [ownerId, taskId],
                )
              ).rows,
            ).toEqual([{ type: 'created', command: 'schedule' }]);
            expect(await effects(ownerId)).toMatchObject({
              tasks: 1,
              task_events: 1,
              outbox: 1,
              approvals: 0,
            });
            // Dispatch and acceptance are separate audit facts. Count actual
            // acceptances by identity, not incidental coordinator transitions.
            const accepted = await pool.query(
              `SELECT invocation_id FROM tool_invocations
               WHERE run_id=$1 AND state='completed' AND outcome_kind='success'`,
              [ctx.runId],
            );
            const refs = [page, create, read, task].map((receipt) => receipt.invocationId);
            expect(accepted.rows.map((row) => row.invocation_id).sort()).toEqual(
              [input.invocationId, ...refs].sort(),
            );
            const validate = (omit?: string) =>
              withTransaction(pool, (client) =>
                validateGoalResult(client, ctx, {
                  status: 'completed',
                  answer: fact,
                  clarification: null,
                  outcomes: [
                    {
                      description: '查证、保存、核对和提醒',
                      status: 'achieved',
                      receipt_refs: refs.filter((id) => id !== omit),
                    },
                  ],
                }),
              );
            await expect(validate(page.invocationId)).rejects.toBeInstanceOf(
              MissingResearchEvidence,
            );
            await expect(validate(read.invocationId)).rejects.toMatchObject({
              errorCode: 'STATE_CONFLICT',
            });
            await expect(validate(task.invocationId)).rejects.toMatchObject({
              errorCode: 'STATE_CONFLICT',
            });
            await expect(validate()).resolves.toMatchObject({ status: 'completed' });
            const baseline = await call('memo', 'workspace_read', {
              workspace_id: 'docs',
              path: 'memo.txt',
            });
            await expect(
              reserve(ctx, 'overwrite', 'workspace_replace', {
                read_invocation_id: baseline.invocationId,
                change: { kind: 'literal', old_text: 'draft', new_text: 'untrusted' },
              }),
            ).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
            expect(await readFile(join(root, 'memo.txt'), 'utf8')).toBe('draft');
            expect(calls).toHaveLength(2);
          },
        );
      } finally {
        await Promise.all(owners.map((owner) => owner.close()));
        await configureWorkspaceRegistry([]);
        await rm(root, { recursive: true, force: true });
      }
    },
  );
  it('replays an accepted DeepSeek failure without retrying or charging Baidu', async () => {
    const ownerId = await searchActor();
    const query = '公开模型 服务状态';
    const owners: RunOwnership[] = [];
    const before = await readSearchBudget(pool, ownerId, true);
    try {
      await withDeepSeekSearchFixture(
        '/unused-legacy-runner-socket',
        () => new Response(null, { status: 503 }),
        async (calls) => {
          const { ctx, input } = await openSearch(ownerId, query, owners, researchTool);
          const first = await invokeTool(pool, ctx, input);
          expect(first).toMatchObject({
            status: 'failed',
            replayed: false,
            error: { code: 'WEB_SEARCH_UNAVAILABLE' },
          });
          const replayContext = { ...ctx, requestId: randomUUID() };
          expect(await invokeTool(pool, { ...replayContext, allowlist: [] }, input)).toMatchObject({
            status: 'denied',
          });
          expect(await invokeTool(pool, replayContext, input)).toEqual({
            ...first,
            replayed: true,
          });
          expect(calls).toEqual([
            {
              url: 'https://api.deepseek.com/v1/tools/search',
              method: 'POST',
              authorization: 'Bearer fixture-search-key',
              body: { query, count: 10, need_content: false },
            },
          ]);
          const after = await readSearchBudget(pool, ownerId, true);
          expect(after.personal).toEqual(before.personal);
          expect(after.admin).toEqual(before.admin);
          expect(await researchDispatches(ctx)).toEqual([{ action: 'search', count: 1 }]);
          const serialized = JSON.stringify(first);
          expect(serialized).not.toContain('fixture-search-key');
          expect(serialized).not.toContain('baidu');
        },
      );
    } finally {
      await Promise.all(owners.map((owner) => owner.close()));
    }
  });

  it('shares the plan search quota across SearXNG, legacy DeepSeek and research dispatches', async () => {
    const ownerId = await searchActor();
    const owners: RunOwnership[] = [];
    const previousBilling = process.env.BILLING_ENABLED;
    const limit = 3;
    await pool.query(
      `INSERT INTO account_entitlement_overrides (id,owner_id,overrides,reason)
       VALUES ($1,$2,$3,'Search quota fixture')`,
      [randomUUID(), ownerId, { dailyWebSearchLimit: limit, maxConcurrentRuns: limit }],
    );
    const usage = async () =>
      (
        await pool.query<{ used_count: number }>(
          `SELECT used_count FROM account_quota_usage
           WHERE owner_id=$1 AND quota_key='web_search_daily'`,
          [ownerId],
        )
      ).rows;
    process.env.BILLING_ENABLED = 'true';
    try {
      await withDeepSeekSearchFixture(
        '/unused-search-runner-socket',
        ({ url, body }) => {
          if (url === 'https://baidu-fixture.invalid/search') return Response.json({ results: [] });
          if (url.endsWith('/fetch')) return Response.json({ title: 'Page', content: 'Article' });
          if (
            body &&
            typeof body === 'object' &&
            'query' in body &&
            body.query === 'Legacy DeepSeek fixture'
          )
            return new Response(null, { status: 503 });
          return Response.json({ results: [candidate(1)] });
        },
        async (calls) => {
          delete process.env.DEEPSEEK_SEARCH_API_KEY;
          const searx = await openSearch(ownerId, 'SearXNG fixture', owners);
          const legacyDeepSeek = await openSearch(ownerId, 'Legacy DeepSeek fixture', owners);
          const first = await invokeTool(pool, searx.ctx, searx.input);
          expect(first).toMatchObject({ status: 'ok' });
          expect(await invokeTool(pool, searx.ctx, searx.input)).toEqual({
            ...first,
            replayed: true,
          });
          expect(await usage()).toEqual([{ used_count: 1 }]);

          // A Run admitted with the legacy search tool can dispatch through
          // DeepSeek if the provider changes before its tool invocation.
          process.env.DEEPSEEK_SEARCH_API_KEY = 'fixture-search-key';
          const second = await invokeTool(pool, legacyDeepSeek.ctx, legacyDeepSeek.input);
          expect(second).toMatchObject({
            status: 'failed',
            error: { code: 'WEB_SEARCH_UNAVAILABLE' },
          });
          expect(await invokeTool(pool, legacyDeepSeek.ctx, legacyDeepSeek.input)).toEqual({
            ...second,
            replayed: true,
          });
          expect(await usage()).toEqual([{ used_count: 2 }]);

          const research = await openSearch(ownerId, 'Research fixture', owners, researchTool);
          const third = researchResults(await invokeTool(pool, research.ctx, research.input));
          expect(await usage()).toEqual([{ used_count: limit }]);
          const blocked = await reserve(research.ctx, 'search/2', researchTool, {
            query: 'Quota overflow',
          });
          await expect(invokeTool(pool, research.ctx, blocked)).rejects.toMatchObject({
            code: 429,
            details: {
              quota_key: 'web_search_daily',
              current: limit,
              limit,
              upgrade_required: true,
            },
          });
          expect(await researchDispatches(research.ctx)).toEqual([{ action: 'search', count: 1 }]);
          expect(calls).toHaveLength(3);

          const read = await reserve(research.ctx, 'read/1', researchTool, {
            sources: [third.items[0]!.source_id],
          });
          expect(researchResults(await invokeTool(pool, research.ctx, read))).toMatchObject({
            action: 'read',
            items: [{ page: { text: 'Article' } }],
          });
          expect(await usage()).toEqual([{ used_count: limit }]);
          expect(calls.map(({ url }) => url)).toEqual([
            'https://baidu-fixture.invalid/search',
            'https://api.deepseek.com/v1/tools/search',
            'https://api.deepseek.com/v1/tools/search',
            'https://api.deepseek.com/v1/tools/fetch',
          ]);
        },
      );
    } finally {
      if (previousBilling === undefined) delete process.env.BILLING_ENABLED;
      else process.env.BILLING_ENABLED = previousBilling;
      await Promise.all(owners.map((owner) => owner.close()));
    }
  });

  async function researchDispatches(ctx: ToolContext) {
    return (
      await pool.query<{ action: 'search' | 'read'; count: number }>(
        `SELECT action, count(*)::int AS count FROM web_research_dispatches
         WHERE run_id=$1 GROUP BY action ORDER BY action`,
        [ctx.runId],
      )
    ).rows;
  }

  function researchResults(outcome: ToolOutcome) {
    if (outcome.status !== 'ok' || outcome.result.kind !== researchTool)
      throw new Error('expected an accepted research receipt');
    return outcome.result;
  }

  function candidate(index: number) {
    return {
      url: `https://example.com/result/${index}`,
      title: `Source ${index}`,
      snippet: 'Summary',
    };
  }

  it('accepts a verified goal after a failed search but rejects summary-only completion', async () => {
    const owners: RunOwnership[] = [];
    const ownerId = await searchActor();
    const failedQuery = '公开模型 初步发布记录';
    const officialQuery = '公开模型 官方发布记录';
    const source = { ...candidate(1), snippet: 'Before\u0000after; literal \\u0000' };
    const pageText = 'The official release took place on November 18. Literal \\u0000.';
    try {
      await withDeepSeekSearchFixture(
        undefined,
        ({ url, body }) => {
          if (url.endsWith('/fetch'))
            return Response.json({ title: 'Official release', content: pageText });
          if (JSON.stringify(body).includes(failedQuery))
            return new Response(null, { status: 503 });
          return Response.json({ results: [source] });
        },
        async (calls) => {
          const { ctx, input } = await openSearch(
            ownerId,
            failedQuery,
            owners,
            researchTool,
            'find_sources',
          );
          expect(await invokeTool(pool, ctx, input)).toMatchObject({ status: 'failed' });

          const search = await reserve(ctx, 'search/2', researchTool, { query: officialQuery });
          const [item] = researchResults(await invokeTool(pool, ctx, search)).items;
          expect(item?.snippet).toBe('Before�after; literal \\u0000');
          const later = await reserve(ctx, 'search/3', researchTool, {
            query: '公开模型 发行公告',
            purpose: 'find_sources',
          });
          expect(researchResults(await invokeTool(pool, ctx, later)).purpose).toBe('find_sources');
          const goal = (receipt: string): GoalResult => ({
            status: 'completed',
            clarification: null,
            answer: `${pageText} [Official release](${source.url})`,
            outcomes: [{ description: '发布日期', status: 'achieved', receipt_refs: [receipt] }],
          });
          await expect(
            withTransaction(pool, (client) =>
              validateGoalResult(client, ctx, goal(later.invocationId)),
            ),
          ).rejects.toBeInstanceOf(MissingResearchEvidence);

          const read = await reserve(ctx, 'read/1', researchTool, { sources: [item!.source_id] });
          expect(researchResults(await invokeTool(pool, ctx, read)).items[0]?.page?.text).toBe(
            pageText,
          );
          const completed = goal(read.invocationId);
          await expect(
            withTransaction(pool, (client) => validateGoalResult(client, ctx, completed)),
          ).resolves.toEqual(completed);
          await expect(
            withTransaction(pool, (client) =>
              validateGoalResult(client, ctx, goal(input.invocationId)),
            ),
          ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
          expect(calls).toHaveLength(4);
        },
      );
    } finally {
      await Promise.all(owners.map((owner) => owner.close()));
    }
  });

  it('selects explicit sources across searches and attempts without exceeding either durable cap', async () => {
    const owners: RunOwnership[] = [];
    const ownerId = await searchActor();
    const initialQuery = '公开模型 发布记录';
    const secondQuery = '公开模型 历史版本';
    const thirdQuery = '公开模型 版本公告';
    const before = await readSearchBudget(pool, ownerId, true);
    try {
      await withDeepSeekSearchFixture(
        undefined,
        ({ url, body }) => {
          if (!body || typeof body !== 'object') throw new Error('missing provider request body');
          if (url.endsWith('/search') && 'query' in body) {
            const offset = body.query === initialQuery ? 1 : 6;
            return Response.json({
              results: Array.from({ length: 10 }, (_, i) => candidate(offset + i)),
            });
          }
          if (url.endsWith('/fetch') && 'url' in body && typeof body.url === 'string') {
            const target = body.url;
            if (target === candidate(4).url)
              return Response.json({ title: 'Echo', content: 'Bearer fixture-search-key' });
            if (target === candidate(6).url) return new Response(null, { status: 503 });
            return Response.json({ title: 'Page', content: `Article from ${target}` });
          }
          throw new Error(`unexpected endpoint ${url}`);
        },
        async (calls) => {
          const { ctx, input } = await openSearch(
            ownerId,
            initialQuery,
            owners,
            researchTool,
            'find_sources',
          );
          // A pending slot is not an observation. Actual private reads are covered by
          // the stale-reservation test above; a different backend remains forbidden.
          await expect(
            reserve(ctx, 'legacy', searchTool, { query: initialQuery }),
          ).rejects.toMatchObject({
            errorCode: 'FORBIDDEN',
          });
          const first = await invokeTool(pool, ctx, input);
          const search = researchResults(first);
          expect(search).toMatchObject({
            provider: 'deepseek',
            action: 'search',
            purpose: 'find_sources',
          });
          expect(search.items.map((item) => item.source_id)).toEqual(
            Array.from({ length: 10 }, (_, i) => `${input.invocationId}:${i + 1}`),
          );
          expect(search.items.every(({ page }) => page === null)).toBe(true);
          expect(calls.map(({ body }) => body)).toEqual([
            { query: initialQuery, count: 10, need_content: false },
          ]);

          const attemptId = randomUUID();
          await withTransaction(pool, async (client) => {
            await client.query("UPDATE run_attempts SET status='fenced_out' WHERE id=$1", [
              ctx.attemptId,
            ]);
            await client.query(
              `INSERT INTO run_attempts(id,owner_id,run_id,attempt_no,status,lease_token)
               VALUES($1,$2,$3,2,'running',$4)`,
              [attemptId, ctx.ownerId, ctx.runId, ctx.ownership!.token],
            );
          });
          const current = { ...ctx, attemptId, requestId: randomUUID() };
          expect(await invokeTool(pool, ctx, input)).toMatchObject({ status: 'denied' });
          expect(await invokeTool(pool, current, input)).toEqual({ ...first, replayed: true });
          const action = async (callKey: string, toolArgs: unknown) =>
            invokeTool(pool, current, await reserve(current, callKey, researchTool, toolArgs));
          expect(
            await action('search/duplicate', {
              query: ` ${initialQuery.replace(' ', '  ')} `,
              purpose: 'verify_facts',
            }),
          ).toMatchObject({
            status: 'denied',
            error: { code: 'WEB_RESEARCH_DUPLICATE' },
          });
          expect(
            await action('search/invalid-purpose', { query: secondQuery, purpose: 'unknown' }),
          ).toMatchObject({ status: 'denied', error: { code: 'TOOL_INPUT_INVALID' } });
          const second = researchResults(await action('search/2', { query: secondQuery }));
          expect(second).not.toHaveProperty('purpose');
          expect(researchResults(await action('search/3', { query: thirdQuery })).action).toBe(
            'search',
          );
          expect(await action('search/4', { query: '公开模型 第四次查询' })).toMatchObject({
            status: 'denied',
            error: { code: 'WEB_RESEARCH_LIMIT' },
          });
          expect(calls).toHaveLength(3);

          const fromFirst = (index: number) => search.items[index - 1]!.source_id;
          const fromSecond = (index: number) => second.items[index - 1]!.source_id;
          const foreign = await openSearch(ownerId, secondQuery, owners, researchTool);
          const foreignRead = await reserve(foreign.ctx, 'read/foreign', researchTool, {
            sources: [fromFirst(10)],
          });
          expect(await invokeTool(pool, foreign.ctx, foreignRead)).toMatchObject({
            status: 'denied',
            error: { code: 'TOOL_INPUT_INVALID' },
          });
          expect(
            await action('read/invalid-purpose', {
              sources: [fromFirst(10)],
              purpose: 'find_sources',
            }),
          ).toMatchObject({ status: 'denied', error: { code: 'TOOL_INPUT_INVALID' } });
          expect(
            await action('read/duplicate-input', { sources: [fromFirst(6), fromFirst(6)] }),
          ).toMatchObject({
            status: 'denied',
            error: { code: 'TOOL_INPUT_INVALID' },
          });
          expect(calls).toHaveLength(3);
          const readInput = await reserve(current, 'read/1', researchTool, {
            sources: [fromFirst(10), fromFirst(4), fromFirst(6), fromSecond(10), fromSecond(9)],
          });
          const read = await invokeTool(pool, current, readInput);
          const receipt = researchResults(read);
          expect(receipt).toMatchObject({
            action: 'read',
            items: [
              { source_id: fromFirst(10), page: { url: candidate(10).url } },
              { source_id: fromFirst(4), page: null },
              { source_id: fromFirst(6), page: null },
              { source_id: fromSecond(10), page: { url: candidate(15).url } },
              { source_id: fromSecond(9), page: { url: candidate(14).url } },
            ],
          });
          expect(receipt).not.toHaveProperty('purpose');
          expect(await invokeTool(pool, current, readInput)).toEqual({ ...read, replayed: true });
          expect(await action('read/repeated-target', { sources: [fromSecond(1)] })).toMatchObject({
            status: 'denied',
            error: { code: 'WEB_RESEARCH_DUPLICATE' },
          });
          expect(
            await action('read/overflow', { sources: [fromFirst(2), fromFirst(3)] }),
          ).toMatchObject({
            status: 'denied',
            error: { code: 'WEB_RESEARCH_LIMIT' },
          });
          const last = await action('read/last', { sources: [fromFirst(2)] });
          expect(researchResults(last)).toMatchObject({
            action: 'read',
            items: [{ page: { url: candidate(2).url } }],
          });
          expect(await researchDispatches(ctx)).toEqual([
            { action: 'read', count: 6 },
            { action: 'search', count: 3 },
          ]);
          expect(calls.map(({ url }) => url)).toEqual([
            ...Array(3).fill('https://api.deepseek.com/v1/tools/search'),
            ...Array(6).fill('https://api.deepseek.com/v1/tools/fetch'),
          ]);
          const stored = (
            await pool.query(
              'SELECT accepted_result FROM tool_invocations WHERE invocation_id=$1',
              [readInput.invocationId],
            )
          ).rows[0]!.accepted_result;
          expect(stored).toEqual({ status: 'ok', result: receipt });
          expect(JSON.stringify(stored)).not.toContain('fixture-search-key');
          expect(JSON.stringify(stored)).not.toContain('baidu');
          expect(await readSearchBudget(pool, ownerId, true)).toEqual(before);
        },
      );
    } finally {
      await Promise.all(owners.map((owner) => owner.close()));
    }
  });

  it('never retries an uncertain paid search and blocks reserved work after a Run stops', async () => {
    const owners: RunOwnership[] = [];
    const ownerId = await searchActor();
    const query = '公开模型 服务状态';
    try {
      await withDeepSeekSearchFixture(
        undefined,
        () => Response.json({ results: [] }),
        async (calls) => {
          const { ctx, input } = await openSearch(ownerId, query, owners, researchTool);
          // A process was lost after committing this permit with no accepted result.
          await pool.query(
            `INSERT INTO web_research_dispatches (run_id,invocation_id,action,target_hash)
             VALUES ($1,$2,'search',$3)`,
            [
              ctx.runId,
              input.invocationId,
              new Bun.CryptoHasher('sha256').update(query).digest('hex'),
            ],
          );
          expect(await invokeTool(pool, ctx, input)).toMatchObject({
            status: 'unknown',
            replayed: true,
            error: { code: 'TOOL_EFFECT_UNKNOWN' },
          });
          const duplicate = await reserve(ctx, 'search/duplicate', researchTool, { query });
          expect(await invokeTool(pool, ctx, duplicate)).toMatchObject({
            status: 'denied',
            error: { code: 'WEB_RESEARCH_DUPLICATE' },
          });
          for (const index of [2, 3]) {
            const args = { query: `公开模型 查询 ${index}` };
            const admitted = await reserve(ctx, `search/${index}`, researchTool, args);
            expect(researchResults(await invokeTool(pool, ctx, admitted)).items).toEqual([]);
          }
          const overflow = await reserve(ctx, 'search/4', researchTool, {
            query: '公开模型 查询 4',
          });
          expect(await invokeTool(pool, ctx, overflow)).toMatchObject({
            status: 'denied',
            error: { code: 'WEB_RESEARCH_LIMIT' },
          });
          const pending = await reserve(ctx, 'search/stopped', researchTool, {
            query: '公开模型 新公告',
          });
          await pool.query("UPDATE agent_runs SET status='cancelled' WHERE id=$1", [ctx.runId]);
          expect(await invokeTool(pool, ctx, pending)).toMatchObject({ status: 'denied' });
          expect(await researchDispatches(ctx)).toEqual([{ action: 'search', count: 3 }]);
          expect(calls).toHaveLength(2);
        },
      );
    } finally {
      await Promise.all(owners.map((owner) => owner.close()));
    }
  });

  it('retains the committed search charge when the Bot grant is revoked in flight', async () => {
    const owners: RunOwnership[] = [];
    const ownerId = await searchActor();
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    try {
      await withDeepSeekSearchFixture(
        undefined,
        async () => {
          entered.resolve();
          await released.promise;
          return Response.json({ results: [candidate(1)] });
        },
        async (calls) => {
          const { ctx, input } = await openSearch(
            ownerId,
            '公开模型 官方网站',
            owners,
            researchTool,
          );
          const pending = await reserve(ctx, 'search/2', researchTool, {
            query: '公开模型 发布日期',
          });
          const first = invokeTool(pool, ctx, input);
          try {
            await Promise.race([
              entered.promise,
              first.then(() => {
                throw new Error('search finished before dispatch');
              }),
            ]);
            expect(await researchDispatches(ctx)).toEqual([{ action: 'search', count: 1 }]);
            expect(await invokeTool(pool, ctx, input)).toMatchObject({
              status: 'unknown',
              replayed: true,
            });
            await pool.query(
              `UPDATE personal_bots SET config=jsonb_set(config,'{tool_ids}',
                 (config->'tool_ids') - 'browser_search_public_web_contextual')
               WHERE id=(SELECT bot_id FROM conversations WHERE id=$1)`,
              [ctx.conversationId],
            );
            expect(await invokeTool(pool, ctx, pending)).toMatchObject({ status: 'denied' });
          } finally {
            released.resolve();
            await first.catch(() => undefined);
          }
          expect(await first).toMatchObject({ status: 'denied' });
          expect(calls).toHaveLength(1);
        },
      );
    } finally {
      released.resolve();
      await Promise.all(owners.map((owner) => owner.close()));
    }
  });

  it('canonical object order preserves identity while changed content, tool and explicit defaults conflict', async () => {
    const ctx = await fresh();
    const input = await reserve(ctx);
    const same = await reserve(ctx, 'action/1', 'create_reminder', {
      note: args.note,
      occurrence: args.occurrence,
      raw_time_text: args.raw_time_text,
    });
    expect(same.invocationId).toBe(input.invocationId);
    await expect(
      reserve(ctx, 'action/1', 'create_reminder', { ...args, note: '不同动作' }),
    ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
    expect(
      await invokeTool(pool, ctx, { ...input, args: { ...args, note: '不同动作' } }),
    ).toMatchObject({ status: 'denied', error: { code: 'STATE_CONFLICT' } });
    expect(await invokeTool(pool, ctx, { ...input, toolId: 'list_tasks' })).toMatchObject({
      status: 'denied',
      error: { code: 'STATE_CONFLICT' },
    });
    const defaults = await reserve(ctx, 'defaults/1', 'list_tasks', {});
    expect(await invokeTool(pool, ctx, { ...defaults, args: { limit: 20 } })).toMatchObject({
      status: 'denied',
      error: { code: 'STATE_CONFLICT' },
    });
    expect((await effects(ctx.ownerId)).tasks).toBe(0);
  });

  it('first reservation freezes time; replay and ordered read-only snapshots survive terminal task state', async () => {
    const ctx = await fresh('明天 9:20 提醒我喝水');
    const prefs = await reserve(ctx, 'prefs/1', 'get_user_prefs', {});
    const firstPrefs = await invokeTool(pool, ctx, prefs);
    if (firstPrefs.status !== 'ok') throw new Error('expected an accepted preferences receipt');
    const input = await reserve(ctx, 'freeze/1', 'create_reminder', {
      ...args,
      raw_time_text: '明天 9:20',
    });
    const first = await invokeTool(
      pool,
      { ...ctx, receivedAtUtc: '2026-12-25T01:00:00Z', confirmedTimezone: 'Europe/Paris' },
      input,
    );
    const created = taskOf(first);
    expect(created.timezone_id).toBe('Asia/Shanghai');
    const nextDay = new Date(Date.parse(ctx.anchorReceivedAtUtc) + 24 * 3600_000 + 8 * 3600_000)
      .toISOString()
      .slice(0, 10);
    expect(created.wall_time).toBe(`${nextDay} 09:20`);
    for (const state of ['scheduled', 'cancel_pending', 'cancelled']) {
      await pool.query('UPDATE tasks SET state=$2 WHERE id=$1', [created.task_id, state]);
      const replay = await invokeTool(
        pool,
        { ...ctx, timeContext: loadTimeContext(undefined) },
        input,
      );
      expect(replay).toEqual({ ...first, replayed: true });
    }
    await pool.query("UPDATE users SET timezone_id='Europe/Paris' WHERE id=$1", [ctx.ownerId]);
    await pool.query("UPDATE run_attempts SET status='done' WHERE id=$1", [ctx.attemptId]);
    await pool.query("UPDATE agent_runs SET status='done' WHERE id=$1", [ctx.runId]);

    const ledger = async () =>
      (
        await pool.query('SELECT * FROM tool_invocations WHERE run_id=$1 ORDER BY invocation_id', [
          ctx.runId,
        ])
      ).rows;
    const before = await ledger();
    expect(before).toHaveLength(2);
    const effectsBefore = await effects(ctx.ownerId);
    expect(effectsBefore.tasks).toBe(1);
    const ids = [input.invocationId, prefs.invocationId];
    const taskSnapshot = {
      invocation_id: input.invocationId,
      tool_id: input.toolId,
      result: { status: 'ok' as const, result: created },
    };
    const prefsSnapshot = {
      invocation_id: prefs.invocationId,
      tool_id: prefs.toolId,
      result: { status: 'ok' as const, result: firstPrefs.result },
    };
    const client = await pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      const historical = { ...ctx, timeContext: loadTimeContext(undefined) };
      expect(await readInvocationSnapshots(client, historical, ids)).toEqual([
        taskSnapshot,
        prefsSnapshot,
      ]);
      expect(
        await readInvocationSnapshots(client, { ...historical, allowlist: [input.toolId] }, ids),
      ).toEqual([
        taskSnapshot,
        {
          invocation_id: prefs.invocationId,
          tool_id: prefs.toolId,
          result: { status: 'denied', error: { code: 'TOOL_DENIED', message: expect.any(String) } },
        },
      ]);
    } finally {
      try {
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
    }
    expect(await ledger()).toEqual(before);
    expect(await effects(ctx.ownerId)).toEqual(effectsBefore);
  });

  it('current permission can hide an accepted result without replacing it, and an original denial never upgrades', async () => {
    const ctx = await fresh();
    const input = await reserve(ctx);
    const first = await invokeTool(pool, ctx, input);
    const blocked = { ...ctx, allowlist: [] };
    expect((await invokeTool(pool, blocked, input)).status).toBe('denied');
    expect(await invokeTool(pool, ctx, input)).toEqual({ ...first, replayed: true });
    const deniedInput = await reserve(ctx, 'denied/1');
    const denied = await invokeTool(pool, blocked, deniedInput);
    expect(denied.status).toBe('denied');
    expect(await invokeTool(pool, ctx, deniedInput)).toEqual({ ...denied, replayed: true });
    expect((await effects(ctx.ownerId)).tasks).toBe(1);
  });

  it('owner, conversation, Run and attempt association are checked before history or effects', async () => {
    const ctx = await fresh();
    const other = await fresh();
    const input = await reserve(ctx);
    await invokeTool(pool, ctx, input);
    for (const [stolen, errorCode] of [
      [other, 'NOT_FOUND'],
      [{ ...ctx, ownerId: other.ownerId }, 'FORBIDDEN'],
      [{ ...ctx, runId: other.runId }, 'FORBIDDEN'],
      [{ ...ctx, conversationId: other.conversationId }, 'FORBIDDEN'],
      [{ ...ctx, attemptId: other.attemptId }, 'FORBIDDEN'],
    ] as const) {
      await expect(invokeTool(pool, stolen, input)).rejects.toMatchObject({ errorCode });
    }
    expect((await effects(ctx.ownerId)).tasks).toBe(1);
    expect((await effects(other.ownerId)).tasks).toBe(0);
  });

  it('valid later attempts retain identity, while fenced attempts and cancelled Runs cannot begin new effects', async () => {
    const ctx = await fresh();
    const input = await reserve(ctx);
    const nextAttempt = randomUUID();
    await pool.query("UPDATE run_attempts SET status='fenced_out' WHERE id=$1", [ctx.attemptId]);
    await pool.query(
      "INSERT INTO run_attempts(id,owner_id,run_id,attempt_no,status) VALUES($1,$2,$3,2,'running')",
      [nextAttempt, ctx.ownerId, ctx.runId],
    );
    expect(await invokeTool(pool, ctx, input)).toMatchObject({
      status: 'denied',
      error: { code: 'TOOL_FORBIDDEN' },
    });
    const current = { ...ctx, attemptId: nextAttempt, requestId: randomUUID() };
    expect(
      (
        await reserveToolInvocation(pool, current, {
          callKey: 'action/1',
          toolId: 'create_reminder',
          args,
        })
      ).invocationId,
    ).toBe(input.invocationId);
    const first = await invokeTool(pool, current, input);
    const pending = await reserve(current, 'after-cancel/1');
    await pool.query("UPDATE agent_runs SET status='cancelled' WHERE id=$1", [ctx.runId]);
    expect(await invokeTool(pool, current, pending)).toMatchObject({
      status: 'denied',
      error: { code: 'TOOL_FORBIDDEN' },
    });
    expect(await invokeTool(pool, current, input)).toEqual({ ...first, replayed: true });
    expect((await effects(ctx.ownerId)).tasks).toBe(1);
  });

  it('read-only outputs are accepted snapshots, and a new reference sees changed source data', async () => {
    const ctx = await fresh();
    const prefs = await reserve(ctx, 'prefs/1', 'get_user_prefs', {});
    const firstPrefs = await invokeTool(pool, ctx, prefs);
    await pool.query("UPDATE users SET timezone_id='America/New_York' WHERE id=$1", [ctx.ownerId]);
    expect(await invokeTool(pool, ctx, prefs)).toEqual({ ...firstPrefs, replayed: true });
    const nextPrefs = await invokeTool(
      pool,
      ctx,
      await reserve(ctx, 'prefs/2', 'get_user_prefs', {}),
    );
    expect(nextPrefs).toMatchObject({
      status: 'ok',
      result: { kind: 'prefs', timezone_id: 'America/New_York' },
    });
    const invalidCtx = await fresh();
    const invalid = await invokeTool(
      pool,
      invalidCtx,
      await reserve(invalidCtx, 'prefs/invalid', 'get_user_prefs', {
        owner_id: invalidCtx.ownerId,
      }),
    );
    expect(invalid.status).toBe('denied');
    const list = await reserve(ctx, 'list/1', 'list_tasks', {});
    const brief = await reserve(ctx, 'brief/1', 'read_brief_cards', { date: '2026-11-02' });
    const firstList = await invokeTool(pool, ctx, list);
    const firstBrief = await invokeTool(pool, ctx, brief);
    const source = await seedApproval(pool, { ownerId: ctx.ownerId, state: 'consumed' });
    await pool.query(
      `INSERT INTO tasks(id,owner_id,original_note,fire_at_utc,wall_time,timezone_id,fold,resolved_utc_offset_seconds,tzdb_version,occurrence,state,state_version,source_approval_id)
      VALUES($1,$2,'新提醒','2026-11-02T08:20:00Z','2026-11-02 16:20','Asia/Shanghai',0,28800,'fixture-v1','once','saved',1,$3)`,
      [randomUUID(), ctx.ownerId, source.id],
    );
    expect(await invokeTool(pool, ctx, list)).toEqual({ ...firstList, replayed: true });
    expect(await invokeTool(pool, ctx, brief)).toEqual({ ...firstBrief, replayed: true });
    const latest = await invokeTool(pool, ctx, await reserve(ctx, 'list/2', 'list_tasks', {}));
    expect(latest).toMatchObject({
      status: 'ok',
      result: { kind: 'list_tasks', tasks: [{ note_preview: '新提醒' }] },
    });
    const latestBrief = await invokeTool(
      pool,
      ctx,
      await reserve(ctx, 'brief/2', 'read_brief_cards', { date: '2026-11-02' }),
    );
    expect(latestBrief).toMatchObject({
      status: 'ok',
      result: { kind: 'brief', cards: [{ title: '新提醒' }] },
    });
  });

  it('an empty active list does not hide terminal tasks from explicit history queries', async () => {
    const ctx = await fresh();
    const terminal = ['fired', 'missed', 'cancelled'] as const;
    const ids = terminal.map(() => randomUUID());
    for (const [index, state] of terminal.entries()) {
      const source = await seedApproval(pool, { ownerId: ctx.ownerId, state: 'consumed' });
      await pool.query(
        `INSERT INTO tasks(id,owner_id,original_note,fire_at_utc,wall_time,timezone_id,fold,resolved_utc_offset_seconds,tzdb_version,occurrence,state,state_version,source_approval_id)
         VALUES($1,$2,'已结束的提醒','2026-11-01T08:40:00Z','2026-11-01 16:40','Asia/Shanghai',0,28800,'fixture-v1','once',$3,1,$4)`,
        [ids[index], ctx.ownerId, state, source.id],
      );
    }
    const active = await invokeTool(pool, ctx, await reserve(ctx, 'active/1', 'list_tasks', {}));
    expect(active).toMatchObject({
      status: 'ok',
      result: { kind: 'list_tasks', tasks: [], has_more: false },
    });
    for (const [index, state] of terminal.entries()) {
      const history = await invokeTool(
        pool,
        ctx,
        await reserve(ctx, `history/${state}`, 'list_tasks', { state }),
      );
      expect(history).toMatchObject({
        status: 'ok',
        result: { kind: 'list_tasks', tasks: [{ task_id: ids[index], state }], has_more: false },
      });
    }
  });

  it('minimal-privilege list_tasks-only Bot omits and rejects pagination parameters while full cancel scope enables them', async () => {
    const restrictedDefs = selectDelegationToolDefinitions(['list_tasks'], []);
    const restrictedList = restrictedDefs.find((tool) => tool.name === 'list_tasks');
    const restrictedProps = (restrictedList?.parameters as { properties?: Record<string, unknown> })
      ?.properties;
    expect(restrictedProps).toBeDefined();
    expect(restrictedProps).not.toHaveProperty('after_task_id');
    expect(restrictedProps).not.toHaveProperty('future_only');

    const fullDefs = selectDelegationToolDefinitions(
      ['list_tasks', 'get_task', 'cancel_reminder'],
      [],
    );
    const fullList = fullDefs.find((tool) => tool.name === 'list_tasks');
    const fullProps = (fullList?.parameters as { properties?: Record<string, unknown> })
      ?.properties;
    expect(fullProps).toHaveProperty('after_task_id');
    expect(fullProps).toHaveProperty('future_only');

    const baseCtx = await fresh();
    const restrictedCtx: ToolContext = { ...baseCtx, allowlist: ['list_tasks'] };
    const deniedFuture = await invokeTool(
      pool,
      restrictedCtx,
      await reserve(restrictedCtx, 'restricted/future', 'list_tasks', { future_only: true }),
    );
    expect(deniedFuture).toMatchObject({
      status: 'ok',
      result: { kind: 'clarify', reason: 'INVALID_ARGS' },
    });
    const deniedCursor = await invokeTool(
      pool,
      restrictedCtx,
      await reserve(restrictedCtx, 'restricted/cursor', 'list_tasks', {
        after_task_id: randomUUID(),
      }),
    );
    expect(deniedCursor).toMatchObject({
      status: 'ok',
      result: { kind: 'clarify', reason: 'INVALID_ARGS' },
    });

    const fullCtx: ToolContext = {
      ...baseCtx,
      allowlist: ['list_tasks', 'get_task', 'cancel_reminder'],
    };
    const allowedFuture = await invokeTool(
      pool,
      fullCtx,
      await reserve(fullCtx, 'full/future', 'list_tasks', { future_only: true }),
    );
    expect(allowedFuture).toMatchObject({ status: 'ok', result: { kind: 'list_tasks' } });
  });

  it('clarification and typed time failures replay their original structures rather than rerun normalization', async () => {
    const ctx = await fresh('2026-11-01 01:30 提醒我喝水');
    for (const [callKey, raw_time_text, confirmedTimezone, kind] of [
      ['clarify/1', '11月2日 9:20', 'Asia/Shanghai', 'clarify'],
      ['typed/1', '2026-11-01 01:30', 'America/New_York', 'time_error'],
    ] as const) {
      const scopedCtx = { ...ctx, confirmedTimezone };
      const input = await reserve(scopedCtx, callKey, 'create_reminder', {
        ...args,
        raw_time_text,
      });
      const first = await invokeTool(pool, scopedCtx, input);
      expect(first).toMatchObject({ status: 'ok', result: { kind } });
      expect(await invokeTool(pool, scopedCtx, input)).toEqual({ ...first, replayed: true });
    }
    expect((await effects(ctx.ownerId)).tasks).toBe(0);
  });
});
