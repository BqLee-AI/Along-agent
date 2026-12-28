import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  HARNESS_CONTEXT_PROTOCOL_VERSION,
  type HarnessObservation,
} from '../../src/platform/harness-contracts';
import { z } from 'zod';
import { handleRequest } from '../helpers/http-app.js';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import { createLocalFixtureModelTransport } from '../helpers/local-fixture-model.js';
import { createHarnessSession } from '../../src/agent/runtime/session.js';
import { continueConversationPause } from '../../src/agent/run/pause.js';
import { getRunView } from '../../src/agent/run/run-actions.js';
import { createRunDriver } from '../../src/agent/execution/driver/driver.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import {
  executeNonTransactionalInvocation,
  reserveInvocation,
} from '../../src/agent/tools/invocations/invocations.js';
import { configureWorkspaceRegistry } from '../../src/features/workspaces/public.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import { configureTestModel, controlledModelDeps } from '../helpers/model-selection.js';
import { closeHarnessServer, listen, sendModelSse } from '../helpers/harness-consumer.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;

maybe('user pause and continue over HTTP', () => {
  let database: IntegrationDatabase;

  beforeAll(async () => {
    database = await createIntegrationDatabase();
  });
  afterAll(async () => {
    await database?.close();
  });

  async function fixture(maxIterations = 8, pendingBatch = false) {
    const session = await seedAdmittedSession(database.pool);
    const foreign = await seedAdmittedSession(database.pool);
    await configureTestModel(database.pool, session.userId, 'fixture-transport-only');
    const release = Promise.withResolvers<void>();
    let calls = 0;
    let modelEntered = false;
    const modelServer = createServer((_req, res) => {
      calls += 1;
      const call = calls;
      void (async () => {
        if (call === 2) {
          modelEntered = true;
          await release.promise;
        }
        if (res.destroyed) return;
        sendModelSse(res, {
          message: {
            content: null,
            tool_calls:
              pendingBatch && call === 2
                ? ['get_user_prefs', 'list_tasks', 'get_user_prefs'].map((name, i) => ({
                    id: `pending-${i}`,
                    type: 'function' as const,
                    function: { name, arguments: '{}' },
                  }))
                : [
                    {
                      id: `fixture-${call}`,
                      type: 'function',
                      function:
                        call === 1
                          ? { name: 'get_user_prefs', arguments: '{}' }
                          : {
                              name: 'finish_goal',
                              arguments: JSON.stringify({
                                status: 'completed',
                                outcomes: [
                                  { description: '回答', status: 'achieved', receipt_refs: [] },
                                ],
                                clarification: null,
                                answer: '完成',
                              }),
                            },
                    },
                  ],
          },
          usage: { total_tokens: 5 },
        });
      })();
    });
    const modelBase = await listen(modelServer);
    const transport = createLocalFixtureModelTransport({
      baseUrl: `${modelBase}/v1`,
      model: 'fixture-transport-only',
    });
    let exposedTools: string[] = [];
    const driver = createRunDriver(database.pool);
    const deps = {
      pool: database.pool,
      timeContext: loadTimeContext('fixture-v1'),
      runDriver: driver,
      harness: {
        maxIterations,
        maxTokens: 8000,
        contextPolicy: createContextPolicy({
          completionCap: 1024,
          model: 'fixture-transport-only',
        }),
        model: async function* (...args: Parameters<typeof transport>) {
          exposedTools = args[1].map((tool) => tool.name);
          yield* transport(...args);
        },
      },
    };
    controlledModelDeps(deps);
    const api = createServer((req, res) => {
      void handleRequest(req, res, deps).catch(() => res.destroy());
    });
    const base = await listen(api);
    const headers = {
      cookie: `better-auth.session_token=${session.token}`,
      'x-csrf-token': session.csrfToken,
    };
    const foreignHeaders = {
      cookie: `better-auth.session_token=${foreign.token}`,
      'x-csrf-token': foreign.csrfToken,
    };
    const run = await startConversationRun(
      deps,
      session.userId,
      randomUUID(),
      {
        conversation_id: await createFixtureConversation(database.pool, session.userId),
        execution: 'harness',
        authorization_revision: 'delegation/1',
        raw_text: '请读取偏好并回答。',
      },
      randomUUID(),
    );
    const deadline = Date.now() + 10000;
    let runStatus = 'running';
    while (!modelEntered && runStatus === 'running' && Date.now() < deadline) {
      runStatus = (
        await database.pool.query<{ status: string }>('SELECT status FROM agent_runs WHERE id=$1', [
          run.runId,
        ])
      ).rows[0]!.status;
      if (!modelEntered && runStatus === 'running') await delay(20);
    }
    if (!modelEntered) {
      const events = (
        await database.pool.query(
          `SELECT c.kind,c.payload FROM run_checkpoints c JOIN run_attempts a ON a.id=c.attempt_id
         WHERE a.run_id=$1 ORDER BY c.event_seq`,
          [run.runId],
        )
      ).rows;
      release.resolve();
      await driver.shutdown();
      for (const server of [api, modelServer]) {
        await closeHarnessServer(server);
      }
      throw new Error(`model barrier not reached: ${JSON.stringify({ runStatus, calls, events })}`);
    }
    const path = `${base}/api/v1/conversations/${run.conversationId}/runs/${run.runId}`;
    const post = (action: string, body: unknown, key: string, auth = headers) =>
      fetch(`${path}/actions/${action}`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json', 'idempotency-key': key },
        body: JSON.stringify(body),
      });
    const get = () => fetch(path, { headers });
    const invocations = async () =>
      (
        await database.pool.query(
          'SELECT invocation_id,tool_id,state FROM tool_invocations WHERE run_id=$1 ORDER BY created_at,invocation_id',
          [run.runId],
        )
      ).rows;
    const attempts = async () =>
      (
        await database.pool.query('SELECT count(*)::int AS n FROM run_attempts WHERE run_id=$1', [
          run.runId,
        ])
      ).rows[0]!.n as number;
    const close = async () => {
      release.resolve();
      await driver.shutdown();
      for (const server of [api, modelServer]) {
        await closeHarnessServer(server);
      }
    };
    return {
      run,
      path,
      headers,
      foreignHeaders,
      post,
      get,
      invocations,
      attempts,
      release,
      close,
      calls: () => calls,
      exposedTools: () => exposedTools,
    };
  }

  async function paused(f: { get: () => Promise<Response> }, pauseId: string) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const response = await f.get();
      expect(response.status).toBe(200);
      const { data } = (await response.json()) as {
        data: { status: string; pause: { pause_id: string } | null };
      };
      if (data.status === 'paused') {
        expect(data.pause?.pause_id).toBe(pauseId);
        return;
      }
      await delay(50);
    }
    throw new Error('run did not reach a paused safe point');
  }

  it('drains the active model, stays paused across reads, and permits only one explicit continuation', async () => {
    const f = await fixture();
    try {
      const frozen = (
        await database.pool.query<{ tools_allowlist: string[]; profile: string }>(
          `SELECT tools_allowlist,frozen_context->>'execution_profile' AS profile FROM agent_runs WHERE id=$1`,
          [f.run.runId],
        )
      ).rows[0]!;
      expect(frozen.profile).toBe('compact-memory/1');
      expect(frozen.tools_allowlist).toContain('remember_memory');
      expect(frozen.tools_allowlist).toContain('recall_memories');
      expect(frozen.tools_allowlist).toContain('read_memory_source');
      expect(f.exposedTools()).toContain('read_memory_source');
      const pauseKey = randomUUID();
      const body = { reason: 'user', purpose: 'none' };
      const denied = await f.post('pause', body, randomUUID(), f.foreignHeaders);
      expect(denied.status).toBe(404);
      const noCsrf = await f.post('pause', body, randomUUID(), {
        cookie: f.headers.cookie,
        'x-csrf-token': '',
      });
      expect(noCsrf.status).toBe(403);
      const requested = await f.post('pause', body, pauseKey);
      expect(requested.status).toBe(200);
      const first = ((await requested.json()) as { data: { status: string; pause_id: string } })
        .data;
      expect(first.status).toBe('pending');
      expect(first.pause_id).toMatch(/^[0-9a-f-]{36}$/i);
      const replay = await f.post('pause', body, pauseKey);
      expect(replay.status).toBe(200);
      expect(((await replay.json()) as { data: { pause_id: string } }).data.pause_id).toBe(
        first.pause_id,
      );
      expect(f.calls()).toBe(2);
      const before = await f.invocations();
      expect(
        before.filter((row) => row.tool_id === 'get_user_prefs' && row.state === 'completed'),
      ).toHaveLength(1);
      f.release.resolve();
      await paused(f, first.pause_id);
      for (let i = 0; i < 3; i++) {
        expect((await f.get()).status).toBe(200);
        await delay(100);
      }
      expect(f.calls()).toBe(2);
      expect(await f.invocations()).toEqual(before);
      expect(await f.attempts()).toBe(1);
      expect((await f.post('continue', { pause_id: randomUUID() }, randomUUID())).status).toBe(409);
      expect(
        (await f.post('continue', { pause_id: first.pause_id }, randomUUID(), f.foreignHeaders))
          .status,
      ).toBe(404);
      expect(
        (
          await f.post(
            'resume',
            { checkpoint_id: first.pause_id, idempotency_key: randomUUID() },
            randomUUID(),
          )
        ).status,
      ).toBe(409);
      const keyA = randomUUID();
      const keyB = randomUUID();
      const [a, b] = await Promise.all([
        f.post('continue', { pause_id: first.pause_id }, keyA),
        f.post('continue', { pause_id: first.pause_id }, keyB),
      ]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);
      const winner = a.status === 200 ? a : b;
      expect(winner.headers.get('content-type')).toContain('text/event-stream');
      await winner.text();
      const replayContinue = await f.post(
        'continue',
        { pause_id: first.pause_id },
        a.status === 200 ? keyA : keyB,
      );
      expect(replayContinue.status).toBe(200);
      await replayContinue.text();
      expect(await f.attempts()).toBe(2);
      const after = await f.invocations();
      expect(after.filter((row) => row.tool_id === 'get_user_prefs')).toEqual(
        before.filter((row) => row.tool_id === 'get_user_prefs'),
      );
      expect((await f.post('continue', { pause_id: first.pause_id }, randomUUID())).status).toBe(
        409,
      );
    } finally {
      await f.close();
    }
  }, 45000);

  it('continues a charged three-read proposal without reissuing its model call or first slot', async () => {
    const f = await fixture(3, true);
    try {
      const response = await f.post('pause', { reason: 'user', purpose: 'none' }, randomUUID());
      const { pause_id } = z
        .object({ data: z.object({ pause_id: z.string().uuid() }) })
        .parse(await response.json()).data;
      f.release.resolve();
      await paused(f, pause_id);
      const before = await f.invocations();
      expect(before).toHaveLength(1);
      const resumed = await f.post('continue', { pause_id }, randomUUID());
      expect(resumed.status).toBe(200);
      await resumed.text();
      expect(await (await f.get()).json()).toMatchObject({ data: { status: 'done' } });
      expect(f.calls()).toBe(3);
      const rows = await database.pool.query(
        `SELECT invocation_id,call_key,tool_id,state FROM tool_invocations WHERE run_id=$1 ORDER BY call_key`,
        [f.run.runId],
      );
      expect(rows.rows).toMatchObject([
        { ...before[0], call_key: 'harness/1' },
        { call_key: 'harness/2', tool_id: 'get_user_prefs', state: 'completed' },
        { call_key: 'harness/3', tool_id: 'list_tasks', state: 'completed' },
        { call_key: 'harness/4', tool_id: 'get_user_prefs', state: 'completed' },
      ]);
    } finally {
      await f.close();
    }
  }, 45000);

  it('continues an already generated final goal at the iteration limit', async () => {
    const f = await fixture(2);
    try {
      const response = await f.post('pause', { reason: 'user', purpose: 'none' }, randomUUID());
      expect(response.status).toBe(200);
      const { pause_id } = z
        .object({ data: z.object({ pause_id: z.string().uuid() }) })
        .parse(await response.json()).data;
      f.release.resolve();
      await paused(f, pause_id);
      const continued = await f.post('continue', { pause_id }, randomUUID());
      expect(continued.status).toBe(200);
      await continued.text();
      const view = z
        .object({ data: z.object({ status: z.string() }) })
        .parse(await (await f.get()).json());
      expect(view.data.status).toBe('done');
      expect(f.calls()).toBe(2);
    } finally {
      await f.close();
    }
  }, 45000);

  it('cancellation of a paused run invalidates its pause and prevents a successor', async () => {
    const f = await fixture();
    try {
      const response = await f.post('pause', { reason: 'user', purpose: 'none' }, randomUUID());
      expect(response.status).toBe(200);
      const { pause_id } = ((await response.json()) as { data: { pause_id: string } }).data;
      f.release.resolve();
      await paused(f, pause_id);
      const before = await f.invocations();
      const cancelled = await f.post(
        'cancel',
        { idempotency_key: randomUUID(), reason: 'user_cancelled' },
        randomUUID(),
      );
      expect(cancelled.status).toBe(200);
      expect(((await cancelled.json()) as { data: { status: string } }).data.status).toBe(
        'cancelled',
      );
      expect((await f.post('continue', { pause_id }, randomUUID())).status).toBe(409);
      expect(await f.attempts()).toBe(1);
      expect(await f.invocations()).toEqual(before);
      expect(f.calls()).toBe(2);
    } finally {
      await f.close();
    }
  }, 45000);

  it('cancellation wins while a pause is waiting for an in-flight model', async () => {
    const f = await fixture();
    try {
      const requested = await f.post('pause', { reason: 'user', purpose: 'none' }, randomUUID());
      expect(requested.status).toBe(200);
      const { pause_id } = ((await requested.json()) as { data: { pause_id: string } }).data;
      const before = await f.invocations();
      const cancelled = await f.post(
        'cancel',
        { idempotency_key: randomUUID(), reason: 'user_cancelled' },
        randomUUID(),
      );
      expect(cancelled.status).toBe(200);
      expect(((await cancelled.json()) as { data: { status: string } }).data.status).toBe(
        'cancelled',
      );
      f.release.resolve();
      expect((await f.post('continue', { pause_id }, randomUUID())).status).toBe(409);
      expect(await f.attempts()).toBe(1);
      expect(await f.invocations()).toEqual(before);
      expect(f.calls()).toBe(2);
    } finally {
      await f.close();
    }
  }, 45000);
});

// These cases drive the authority session directly to exercise persisted legacy
// and uncertain-effect facts.
(databaseUrl ? describe : describe.skip)('pause compatibility and uncertain effects', () => {
  let database: IntegrationDatabase;
  let api: Server;
  let base: string;
  const deps = () =>
    controlledModelDeps({
      pool: database.pool,
      timeContext: loadTimeContext('fixture-v1'),
      harness: {
        maxIterations: 8,
        maxTokens: 8000,
        contextPolicy: createContextPolicy({ completionCap: 512, model: 'pause-authority-model' }),
        model: async function* () {
          yield {
            type: 'complete' as const,
            reply: { message: { content: 'answer', tool_calls: [] }, usage: null },
          };
        },
      },
    });
  beforeAll(async () => {
    database = await createIntegrationDatabase();
    api = createServer((req, res) => {
      void handleRequest(req, res, deps()).catch(() => res.destroy());
    });
    base = await listen(api);
  });
  afterAll(async () => {
    if (api) await closeHarnessServer(api);
    await database?.close();
  });
  async function fresh(
    profile: 'compact-memory/1' | 'pause-memory/1' | 'pause/1' | 'v6' = 'compact-memory/1',
    workspace?: { id: string; root: string },
  ) {
    const actor = await seedAdmittedSession(database.pool);
    await configureTestModel(database.pool, actor.userId, 'pause-authority-model');
    if (workspace) {
      await configureWorkspaceRegistry([
        {
          workspace_id: workspace.id,
          label: 'Pause Doc',
          owner_id: actor.userId,
          root: workspace.root,
          readable_paths: ['brief.md'],
          writable_paths: ['brief.md'],
        },
      ]);
    }
    const started = await startConversationRun(
      deps(),
      actor.userId,
      randomUUID(),
      {
        conversation_id: await createFixtureConversation(database.pool, actor.userId),
        execution: 'harness',
        authorization_revision: 'delegation/1',
        ...(workspace ? { workspace_ids: [workspace.id] } : {}),
        raw_text: '2027-11-02 09:20 提醒我喝水',
        confirmed_timezone: 'Asia/Shanghai',
      },
      randomUUID(),
    );
    if (!started.context?.userMessageId) throw new Error('missing fixture user context');
    let runId = started.runId;
    let context = { ...started.context, userMessageId: started.context.userMessageId };
    if (profile !== 'compact-memory/1') {
      runId = randomUUID();
      const attemptId = randomUUID();
      // Insert historical authority as accepted, rather than mutating an immutable Run.
      await database.pool.query(
        `WITH legacy AS (
          INSERT INTO agent_runs (id,owner_id,conversation_id,agent_revision,mode,status,
            budget_max_iterations,budget_max_tokens,execution,tools_allowlist,frozen_context,input_message_id)
          SELECT $2,owner_id,conversation_id,agent_revision,mode,'running',
            budget_max_iterations,budget_max_tokens,execution,
            CASE WHEN $4 = 'pause-memory/1' THEN tools_allowlist - 'read_memory_source'
                 ELSE tools_allowlist - 'remember_memory' - 'recall_memories' - 'read_memory_source' END,
            CASE WHEN $4 = 'v6' THEN (frozen_context - 'execution_profile') || jsonb_build_object('messageRefs', jsonb_build_array(input_message_id))
                 ELSE jsonb_set(frozen_context, '{execution_profile}', to_jsonb($4::text)) || jsonb_build_object('messageRefs', jsonb_build_array(input_message_id)) END,
            input_message_id
          FROM agent_runs WHERE id=$1 RETURNING id,owner_id
        ) INSERT INTO run_attempts (id,owner_id,run_id,attempt_no,status)
          SELECT $3,owner_id,id,1,'running' FROM legacy`,
        [started.runId, runId, attemptId, profile],
      );
      await database.pool.query(
        `INSERT INTO run_context_policies(run_id,owner_id,policy,policy_hash)
         SELECT $2,owner_id,policy,policy_hash FROM run_context_policies WHERE run_id=$1`,
        [started.runId, runId],
      );
      await database.pool.query(
        `INSERT INTO model_provider_run_bindings(run_id,owner_id,version_id,provider_id,provider_name,model_id)
         SELECT $2,owner_id,version_id,provider_id,provider_name,model_id
         FROM model_provider_run_bindings WHERE run_id=$1`,
        [started.runId, runId],
      );
      const historicalContext = { ...context };
      delete historicalContext.executionProfile;
      delete historicalContext.r3Context;
      context = {
        ...historicalContext,
        runId,
        attemptId,
        allowlist:
          profile === 'pause-memory/1'
            ? historicalContext.allowlist.filter((tool) => tool !== 'read_memory_source')
            : historicalContext.allowlist.filter(
                (tool) =>
                  tool !== 'remember_memory' &&
                  tool !== 'recall_memories' &&
                  tool !== 'read_memory_source',
              ),
      };
    }
    const path = `${base}/api/v1/conversations/${started.conversationId}/runs/${runId}`;
    const post = (action: string, body: unknown, key = randomUUID()) =>
      fetch(`${path}/actions/${action}`, {
        method: 'POST',
        headers: {
          cookie: `better-auth.session_token=${actor.token}`,
          'x-csrf-token': actor.csrfToken,
          'content-type': 'application/json',
          'idempotency-key': key,
        },
        body: JSON.stringify(body),
      });
    return { actor, started: { ...started, runId }, context, post };
  }

  it('rejects pause and continue on retired pause/1 and pause-memory/1 Runs with 409 while keeping 404 for foreign owners', async () => {
    const foreign = await seedAdmittedSession(database.pool);
    for (const profile of ['pause/1', 'pause-memory/1'] as const) {
      const f = await fresh(profile);
      expect((await f.post('pause', { reason: 'user', purpose: 'none' })).status).toBe(409);
      const pauseId = randomUUID();
      await database.pool.query(`UPDATE agent_runs SET status='paused' WHERE id=$1`, [
        f.started.runId,
      ]);
      await database.pool.query(
        `INSERT INTO harness_pauses(id,owner_id,conversation_id,run_id,attempt_id,idempotency_key,
           reason,purpose,resume_source,state,snapshot)
         VALUES($1,$2,$3,$4,$5,$6,'user','none','user','paused','{}'::jsonb)`,
        [
          pauseId,
          f.actor.userId,
          f.started.conversationId,
          f.started.runId,
          f.context.attemptId,
          randomUUID(),
        ],
      );
      const view = await getRunView(
        deps(),
        f.actor.userId,
        f.started.conversationId,
        f.started.runId,
      );
      expect(view).toMatchObject({
        status: 'paused',
        can_pause: false,
        can_continue: false,
        can_resume: false,
        pause: { pause_id: pauseId, reason: 'user', purpose: 'none', status: 'paused' },
      });
      await expect(
        continueConversationPause(
          deps(),
          f.actor.userId,
          f.started.conversationId,
          f.started.runId,
          randomUUID(),
          { pause_id: pauseId },
          randomUUID(),
        ),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT', code: 400010 });
      await expect(
        continueConversationPause(
          deps(),
          foreign.userId,
          f.started.conversationId,
          f.started.runId,
          randomUUID(),
          { pause_id: pauseId },
          randomUUID(),
        ),
      ).rejects.toMatchObject({ errorCode: 'NOT_FOUND', code: 404 });
      expect(
        (
          await database.pool.query('SELECT count(*)::int n FROM run_attempts WHERE run_id=$1', [
            f.started.runId,
          ])
        ).rows[0]?.n,
      ).toBe(1);
    }
  }, 30000);

  for (const action of ['model', 'reserve'] as const) {
    it(`linearizes pause registration before a previously probed ${action}`, async () => {
      const f = await fresh();
      const session = await createHarnessSession(
        deps(),
        f.context,
        async () => true,
        new AbortController().signal,
      );
      const protocol = session.start.protocol;
      const locker = await database.pool.connect();
      try {
        expect(protocol).toBe(HARNESS_CONTEXT_PROTOCOL_VERSION);
        expect(await session.operations.pauseProbe({})).toEqual({ pending: false });
        await locker.query('BEGIN');
        await locker.query('SELECT id FROM run_attempts WHERE id=$1 FOR UPDATE', [
          f.context.attemptId,
        ]);
        await locker.query('SELECT id FROM agent_runs WHERE id=$1 FOR UPDATE', [f.context.runId]);
        const pauseId = randomUUID();
        await locker.query(
          `INSERT INTO harness_pauses(id,owner_id,conversation_id,run_id,attempt_id,idempotency_key,reason,purpose,resume_source,state)
           VALUES($1,$2,$3,$4,$5,$6,'user','none','user','pending')`,
          [
            pauseId,
            f.actor.userId,
            f.started.conversationId,
            f.started.runId,
            f.context.attemptId,
            randomUUID(),
          ],
        );
        const pending =
          action === 'model'
            ? (async () => {
                let received: unknown;
                await session.operations.startModel(
                  {
                    model_ref: randomUUID(),
                    messages: [{ role: 'user', content: f.context.inputText }],
                    remaining_tokens: f.context.maxTokens,
                    max_output_tokens: 128,
                  },
                  (reply) => {
                    received = reply;
                    return undefined;
                  },
                );
                return received;
              })()
            : session.operations.reserveTool({
                call_key: 'harness/1',
                tool_id: 'list_tasks',
                args: {},
              });
        await delay(30);
        await locker.query('COMMIT');
        expect(await pending).toEqual(
          action === 'model' ? { type: 'pause_requested' } : { pause_requested: true },
        );
        expect(
          (
            await database.pool.query(
              'SELECT count(*)::int AS n FROM tool_invocations WHERE run_id=$1',
              [f.started.runId],
            )
          ).rows[0]?.n,
        ).toBe(0);
        expect(await session.operations.pauseProbe({})).toEqual({ pending: true });
        expect(
          await session.operations.pausePoint({
            context: {
              version: 4,
              original_manifest: f.context.r3Context!.manifest,
              original_summary: null,
              context: f.context.r3Context!,
              tool_refs: [],
              next_call_no: 1,
              usage: { iterations: 0, tokens: 0 },
              waiting: null,
              native_state: {
                protected_messages: [],
                history_index: 0,
                units: [],
                hard_denied: '',
                closing_goal: false,
                pending_model: null,
              },
            },
          }),
        ).toEqual({ paused: true });
        expect(
          (
            await database.pool.query('SELECT status FROM agent_runs WHERE id=$1', [
              f.started.runId,
            ])
          ).rows[0]?.status,
        ).toBe('paused');
      } finally {
        await locker.query('ROLLBACK');
        locker.release();
        await session.close();
      }
    }, 30000);
  }

  it('invalidates an outstanding pause when an accepted tool enters approval waiting', async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'along-pause-approval-'));
    const workspaceId = randomUUID();
    await writeFile(join(workspaceRoot, 'brief.md'), 'Heading\nPENDING\n', { mode: 0o600 });
    try {
      const f = await fresh('compact-memory/1', { id: workspaceId, root: workspaceRoot });
      const session = await createHarnessSession(
        deps(),
        f.context,
        async () => true,
        new AbortController().signal,
      );
      try {
        expect(await session.operations.pauseProbe({})).toEqual({ pending: false });
        const readArgs = { workspace_id: workspaceId, path: 'brief.md' };
        const readReserve = (await session.operations.reserveTool({
          call_key: 'harness/1',
          tool_id: 'workspace_read',
          args: readArgs,
        })) as { invocation_id: string };
        await session.operations.invokeTool(
          { invocation_id: readReserve.invocation_id, tool_id: 'workspace_read', args: readArgs },
          () => undefined,
        );
        expect(await session.operations.pauseProbe({})).toEqual({ pending: false });
        const args = {
          read_invocation_id: readReserve.invocation_id,
          change: { kind: 'literal' as const, old_text: 'PENDING', new_text: 'DONE' },
        };
        const reserve = (await session.operations.reserveTool({
          call_key: 'harness/2',
          tool_id: 'workspace_propose_replace',
          args,
        })) as { invocation_id: string };
        const pause = await f.post('pause', { reason: 'user', purpose: 'none' });
        expect(pause.status).toBe(200);
        const { pause_id } = z
          .object({ data: z.object({ pause_id: z.string().uuid() }) })
          .parse(await pause.json()).data;
        let invoked: unknown;
        await session.operations.invokeTool(
          { invocation_id: reserve.invocation_id, tool_id: 'workspace_propose_replace', args },
          (reply) => {
            invoked = reply;
            return undefined;
          },
        );
        const outcome = invoked as { result: { approval: { approval_id: string } } };
        const approvalId = outcome.result.approval.approval_id;
        let readObs: HarnessObservation | undefined;
        let proposeObs: HarnessObservation | undefined;
        await session.operations.readContextSource(
          { invocation_id: readReserve.invocation_id, view: 'full' },
          (reply) => {
            readObs = reply;
            return undefined;
          },
        );
        await session.operations.readContextSource(
          { invocation_id: reserve.invocation_id, view: 'full' },
          (reply) => {
            proposeObs = reply;
            return undefined;
          },
        );
        const toUnit = (observation: HarnessObservation) => ({
          observation,
          entries: [{ role: 'user' as const, content: JSON.stringify(observation) }],
          seen: false,
          projected: false,
        });
        const checkpoint = await session.operations.writeSnapshot({
          version: 4,
          original_manifest: f.context.r3Context!.manifest,
          original_summary: null,
          context: f.context.r3Context!,
          tool_refs: [readReserve.invocation_id, reserve.invocation_id],
          next_call_no: 3,
          usage: { iterations: 0, tokens: 0 },
          waiting: { invocation_id: reserve.invocation_id, approval_id: approvalId },
          native_state: {
            protected_messages: [],
            history_index: 0,
            units: [toUnit(readObs!), toUnit(proposeObs!)],
            hard_denied: '',
            closing_goal: false,
            pending_model: null,
          },
        });
        await session.operations.suspend({
          checkpoint_ref: checkpoint.checkpoint_ref,
          invocation_id: reserve.invocation_id,
          approval_id: approvalId,
        });
        expect(
          (await database.pool.query('SELECT state FROM harness_pauses WHERE id=$1', [pause_id]))
            .rows[0]?.state,
        ).toBe('invalidated');
        expect(
          (
            await database.pool.query('SELECT status FROM agent_runs WHERE id=$1', [
              f.started.runId,
            ])
          ).rows[0]?.status,
        ).toBe('suspended_approval');
      } finally {
        await session.close();
      }
    } finally {
      await configureWorkspaceRegistry([]);
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  }, 30000);

  it('rejects pause for a pre-profile v6 run without mutating pause state', async () => {
    const f = await fresh('v6');
    expect((await f.post('pause', { reason: 'user', purpose: 'none' })).status).toBe(409);
    await expect(
      createHarnessSession(deps(), f.context, async () => true, new AbortController().signal),
    ).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
    });
    expect(
      (
        await database.pool.query('SELECT count(*)::int n FROM harness_pauses WHERE run_id=$1', [
          f.started.runId,
        ])
      ).rows[0]?.n,
    ).toBe(0);
  }, 30000);

  it('does not confirm a pause after an in-flight nontransactional effect becomes unknown', async () => {
    const f = await fresh();
    const session = await createHarnessSession(
      deps(),
      f.context,
      async () => true,
      new AbortController().signal,
    );
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    try {
      const reserved = await reserveInvocation(database.pool, f.context, {
        callKey: 'harness/1',
        toolId: 'list_tasks',
        args: {},
        executionKind: 'non_transactional',
      });
      const execution = executeNonTransactionalInvocation(
        database.pool,
        f.context,
        { invocationId: reserved.invocationId, toolId: 'list_tasks', args: {} },
        {
          execute: async () => {
            entered.resolve();
            await release.promise;
            throw new Error('lost effect response');
          },
        },
      );
      await entered.promise;
      const requested = await f.post('pause', { reason: 'user', purpose: 'none' });
      expect(requested.status).toBe(200);
      const { pause_id } = ((await requested.json()) as { data: { pause_id: string } }).data;
      release.resolve();
      expect((await execution).status).toBe('unknown');
      await expect(
        session.operations.pausePoint({
          context: {
            version: 4,
            original_manifest: f.context.r3Context!.manifest,
            original_summary: null,
            context: f.context.r3Context!,
            tool_refs: [],
            next_call_no: 1,
            usage: { iterations: 0, tokens: 0 },
            waiting: null,
            native_state: {
              protected_messages: [],
              history_index: 0,
              units: [],
              hard_denied: '',
              closing_goal: false,
              pending_model: null,
            },
          },
        }),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
      expect(
        (
          await database.pool.query('SELECT state FROM tool_invocations WHERE invocation_id=$1', [
            reserved.invocationId,
          ])
        ).rows[0]?.state,
      ).toBe('unknown');
      expect(
        (await database.pool.query('SELECT status FROM agent_runs WHERE id=$1', [f.started.runId]))
          .rows[0]?.status,
      ).not.toBe('paused');
      expect(
        (await database.pool.query('SELECT state FROM harness_pauses WHERE id=$1', [pause_id]))
          .rows[0]?.state,
      ).not.toBe('paused');
      expect((await f.post('continue', { pause_id })).status).toBe(409);
      await session.operations.finish({
        outcome: 'failed',
        usage: { iterations: 0, tokens: 0 },
        error: { code: 'TOOL_EFFECT_UNKNOWN', message: '工具效果尚未确认；不会自动再次执行。' },
      });
      expect(
        (await database.pool.query('SELECT status FROM agent_runs WHERE id=$1', [f.started.runId]))
          .rows[0]?.status,
      ).toBe('failed');
      const failed = await database.pool.query(
        `SELECT c.payload FROM run_checkpoints c JOIN run_attempts a ON a.id=c.attempt_id
         WHERE a.run_id=$1 AND c.kind='thread.failed'`,
        [f.started.runId],
      );
      expect(failed.rows[0]?.payload).toMatchObject({
        payload: { error: { code: 'TOOL_EFFECT_UNKNOWN' } },
      });
      expect(
        (
          await database.pool.query('SELECT state FROM tool_invocations WHERE invocation_id=$1', [
            reserved.invocationId,
          ])
        ).rows[0]?.state,
      ).toBe('unknown');
      expect(
        (
          await database.pool.query(
            'SELECT count(*)::int n FROM tool_invocations WHERE run_id=$1',
            [f.started.runId],
          )
        ).rows[0]?.n,
      ).toBe(1);
    } finally {
      release.resolve();
      await session.close();
    }
  }, 30000);

  it('rejects invalid pause_point/writeSnapshot inputs and invalid auto_compact probes without mutating state', async () => {
    const f = await fresh('compact-memory/1');
    const session = await createHarnessSession(
      deps(),
      f.context,
      async () => true,
      new AbortController().signal,
    );
    try {
      expect(session.start.protocol).toBe(HARNESS_CONTEXT_PROTOCOL_VERSION);
      await expect(
        session.operations.pauseProbe({ auto_compact: false as unknown as true }),
      ).rejects.toMatchObject({
        errorCode: 'VALIDATION_ERROR',
        message: 'pause probe auto_compact must be true when set',
      });
      // Rejected auto_compact probe must not grant a safe-point permit.
      await expect(
        session.operations.reserveTool({
          call_key: 'harness/1',
          tool_id: 'list_tasks',
          args: {},
        }),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });

      const v3Snapshot = {
        version: 3,
        message_refs: [f.context.userMessageId],
        tool_refs: [],
        next_call_no: 1,
        usage: { iterations: 0, tokens: 0 },
        waiting: null,
        native_state: {
          protected_messages: [],
          units: [],
          hard_denied: '',
          closing_goal: false,
          pending_model: null,
        },
      };

      // Reject retired v1/v2/v3 snapshots on writeSnapshot without inserting checkpoints.
      await expect(
        session.operations.writeSnapshot({
          version: 1,
          message_refs: [f.context.userMessageId],
          tool_refs: [],
          next_call_no: 1,
          usage: { iterations: 0, tokens: 0 },
          waiting: null,
        } as unknown as Parameters<typeof session.operations.writeSnapshot>[0]),
      ).rejects.toBeInstanceOf(z.ZodError);
      await expect(
        session.operations.writeSnapshot({
          version: 2,
          message_refs: [f.context.userMessageId],
          tool_refs: [],
          next_call_no: 1,
          usage: { iterations: 0, tokens: 0 },
          waiting: { invocation_id: randomUUID(), approval_id: randomUUID(), kind: 'document' },
        } as unknown as Parameters<typeof session.operations.writeSnapshot>[0]),
      ).rejects.toBeInstanceOf(z.ZodError);
      await expect(
        session.operations.writeSnapshot(
          v3Snapshot as unknown as Parameters<typeof session.operations.writeSnapshot>[0],
        ),
      ).rejects.toBeInstanceOf(z.ZodError);
      expect(
        (
          await database.pool.query(
            `SELECT count(*)::int n FROM run_checkpoints WHERE attempt_id=$1 AND kind='harness_snapshot'`,
            [f.context.attemptId],
          )
        ).rows[0]?.n,
      ).toBe(0);

      const requested = await f.post('pause', { reason: 'user', purpose: 'none' });
      expect(requested.status).toBe(200);
      const { pause_id } = ((await requested.json()) as { data: { pause_id: string } }).data;

      // Reject retired v2/v3 snapshots on pausePoint via decodePauseSnapshot schema validation.
      await expect(
        session.operations.pausePoint({
          context: {
            version: 2,
            message_refs: [f.context.userMessageId],
            tool_refs: [],
            next_call_no: 1,
            usage: { iterations: 0, tokens: 0 },
            waiting: null,
          } as unknown as Parameters<typeof session.operations.pausePoint>[0]['context'],
        }),
      ).rejects.toBeInstanceOf(z.ZodError);

      await expect(
        session.operations.pausePoint({
          context: v3Snapshot as unknown as Parameters<
            typeof session.operations.pausePoint
          >[0]['context'],
        }),
      ).rejects.toBeInstanceOf(z.ZodError);

      expect(
        (await database.pool.query('SELECT state FROM harness_pauses WHERE id=$1', [pause_id]))
          .rows[0]?.state,
      ).toBe('pending');
      expect(
        (await database.pool.query('SELECT status FROM agent_runs WHERE id=$1', [f.started.runId]))
          .rows[0]?.status,
      ).toBe('running');
    } finally {
      await session.close();
    }
  }, 30000);
});
