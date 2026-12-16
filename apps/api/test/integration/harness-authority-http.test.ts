import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { configureTestModel, controlledModelDeps } from '../helpers/model-selection.js';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { ThreadEventSchema } from '@along/stream-protocol';
import { RunViewSchema } from '@along/contracts';
import { z } from 'zod';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import type { HarnessServices } from '../../src/agent/execution/contracts.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import { handleRequest } from '../helpers/http-app.js';
import { seedAdmittedSession as seedSession } from './setup.js';
import { createIntegrationDatabase, databaseUrl, type IntegrationDatabase } from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;

maybe('harness authority signed HTTP boundary', () => {
  let database: IntegrationDatabase;
  let server: Server;
  let base: string;
  beforeAll(async () => {
    database = await createIntegrationDatabase();
    server = createServer((req, res) => {
      void handleRequest(req, res, { pool: database.pool, tzdbVersion: 'fixture-v1' }).catch(() =>
        res.destroy(),
      );
    });
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('HTTP address unavailable');
    base = `http://127.0.0.1:${address.port}`;
  });
  afterAll(async () => {
    if (server) {
      const closed = once(server, 'close');
      server.closeAllConnections();
      server.close();
      await closed;
    }
    await database?.close();
  });

  async function actor() {
    const session = await seedSession(database.pool, {});
    await configureTestModel(database.pool, session.userId, 'http-test-model');
    return {
      session,
      conversationId: await createFixtureConversation(database.pool, session.userId),
      headers: {
        cookie: `better-auth.session_token=${session.token}`,
        'x-csrf-token': session.csrfToken,
      },
    };
  }
  function post(path: string, body: unknown, headers: Record<string, string>) {
    return fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  }

  it('missing native services fails before SSE and writes no Run, message, invocation, or approval', async () => {
    const { session, headers, conversationId } = await actor();
    const response = await post(
      '/api/v1/conversations/messages',
      {
        conversation_id: conversationId,
        execution: 'harness',
        raw_text: '你好',
        idempotency_key: randomUUID(),
      },
      headers,
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toMatchObject({ error: { code: 'HARNESS_UNAVAILABLE' } });
    for (const table of ['agent_runs', 'messages', 'tool_invocations', 'approvals']) {
      expect(
        (
          await database.pool.query(`SELECT count(*)::int n FROM ${table} WHERE owner_id=$1`, [
            session.userId,
          ])
        ).rows[0]?.n,
      ).toBe(0);
    }
  });

  it('omitted and explicit delegation/1 harness share inbound idempotency while retired business returns 400', async () => {
    const { headers, conversationId } = await actor();
    const body = {
      conversation_id: conversationId,
      raw_text: '你好',
      idempotency_key: randomUUID(),
    };
    const retired = await post(
      '/api/v1/conversations/messages',
      { ...body, execution: 'business' },
      headers,
    );
    expect(retired.status).toBe(400);
    expect(await retired.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    const retiredRevision = await post(
      '/api/v1/conversations/messages',
      { ...body, authorization_revision: 'legacy/1' },
      headers,
    );
    expect(retiredRevision.status).toBe(400);
    expect(await retiredRevision.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    const retiredWorkspace = await post(
      '/api/v1/conversations/messages',
      { ...body, workspace_id: randomUUID() },
      headers,
    );
    expect(retiredWorkspace.status).toBe(400);
    expect(await retiredWorkspace.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    const injected = await post(
      '/api/v1/conversations/messages',
      {
        ...body,
        idempotency_key: randomUUID(),
        execution: 'harness',
        owner_id: randomUUID(),
        allowlist: ['effect'],
        binaryPath: 'injected',
      },
      headers,
    );
    expect(injected.status).toBe(400);

    // Full signed HTTP inbound idempotency combination on a controlled-model host:
    // (1) omitted execution/authorization_revision -> 200 SSE completion,
    // (2) explicit execution:'harness' + authorization_revision:'delegation/1' with same key -> 200 replay,
    // (3) changed binding material (raw_text) with same key -> 409 STATE_CONFLICT,
    // with zero duplicate messages, Runs, attempts, model calls, or tool invocations.
    let modelCalls = 0;
    const controlledDeps = controlledModelDeps({
      pool: database.pool,
      tzdbVersion: 'fixture-v1',
      timeContext: loadTimeContext('fixture-v1'),
      harness: {
        maxIterations: 8,
        maxTokens: 8000,
        contextPolicy: createContextPolicy({ completionCap: 512, model: 'http-test-model' }),
        model: async function* () {
          modelCalls += 1;
          yield {
            type: 'complete',
            reply: {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: 'call-1',
                    type: 'function',
                    function: {
                      name: 'finish_goal',
                      arguments: JSON.stringify({
                        status: 'completed',
                        outcomes: [
                          { description: '完成问候', status: 'achieved', receipt_refs: [] },
                        ],
                        clarification: null,
                        answer: '你好，已收到。',
                      }),
                    },
                  },
                ],
              },
              usage: { total_tokens: 16 },
            },
          };
        },
      } satisfies HarnessServices,
    });
    const controlledServer = createServer((req, res) => {
      void handleRequest(req, res, controlledDeps).catch(() => res.destroy());
    });
    const listening = once(controlledServer, 'listening');
    controlledServer.listen(0, '127.0.0.1');
    await listening;
    const address = controlledServer.address();
    if (!address || typeof address === 'string') throw new Error('controlled HTTP unavailable');
    const controlledBase = `http://127.0.0.1:${address.port}`;
    const postControlled = (path: string, payload: unknown) =>
      fetch(`${controlledBase}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(payload),
      });
    try {
      const parseSse = (raw: string) =>
        raw
          .split('\n')
          .filter((line) => line.startsWith('data: '))
          .map((line) => ThreadEventSchema.parse(JSON.parse(line.slice(6))));
      const firstRes = await postControlled('/api/v1/conversations/messages', body);
      expect(firstRes.status).toBe(200);
      const firstRunId = firstRes.headers.get('x-run-id');
      expect(firstRunId).toBeTruthy();
      const firstEvents = parseSse(await firstRes.text());
      expect(firstEvents.at(-1)?.type).toBe('thread.completed');

      const explicitReplayRes = await postControlled('/api/v1/conversations/messages', {
        ...body,
        execution: 'harness',
        authorization_revision: 'delegation/1',
      });
      expect(explicitReplayRes.status).toBe(200);
      expect(explicitReplayRes.headers.get('x-run-id')).toBe(firstRunId);
      const explicitReplayEvents = parseSse(await explicitReplayRes.text());
      expect(explicitReplayEvents).toEqual(firstEvents);

      const conflictRes = await postControlled('/api/v1/conversations/messages', {
        ...body,
        raw_text: '改了请求正文',
        execution: 'harness',
        authorization_revision: 'delegation/1',
      });
      expect(conflictRes.status).toBe(409);
      expect(await conflictRes.json()).toMatchObject({ error: { code: 'STATE_CONFLICT' } });

      expect(modelCalls).toBe(1);
      expect(
        (
          await database.pool.query(
            `SELECT (SELECT count(*)::int FROM messages WHERE conversation_id=$1 AND role='user') AS messages,
                    (SELECT count(*)::int FROM agent_runs WHERE conversation_id=$1) AS runs,
                    (SELECT count(*)::int FROM run_attempts WHERE run_id=$2) AS attempts,
                    (SELECT count(*)::int FROM tool_invocations WHERE run_id=$2) AS invocations`,
            [conversationId, firstRunId],
          )
        ).rows[0],
      ).toEqual({ messages: 1, runs: 1, attempts: 1, invocations: 0 });
    } finally {
      const closed = once(controlledServer, 'close');
      controlledServer.closeAllConnections();
      controlledServer.close();
      await closed;
    }
  });

  it('owner GET and CSRF cancel are durable and idempotent without executing a model or native process', async () => {
    const { session, headers, conversationId } = await actor();
    const foreign = await actor();
    let models = 0;
    const started = await startConversationRun(
      controlledModelDeps({
        pool: database.pool,
        timeContext: loadTimeContext('fixture-v1'),
        harness: {
          maxIterations: 8,
          maxTokens: 8000,
          contextPolicy: createContextPolicy({ completionCap: 512, model: 'http-test-model' }),
          // oxlint-disable-next-line require-yield -- Failure-only provider intentionally emits no events.
          model: async function* () {
            models += 1;
            throw new Error('GET/cancel must never call model');
          },
        } satisfies HarnessServices,
      }),
      session.userId,
      randomUUID(),
      {
        conversation_id: conversationId,
        execution: 'harness',
        raw_text: '你好',
        idempotency_key: randomUUID(),
      },
      null,
    );
    const path = `/api/v1/conversations/${started.conversationId}/runs/${started.runId}`;
    const get = await fetch(`${base}${path}`, { headers });
    expect(get.status).toBe(200);
    const view = z.object({ data: RunViewSchema }).parse(await get.json()).data;
    expect(view).toMatchObject({
      execution: 'harness',
      status: 'running',
      attempt_no: 1,
      waiting: null,
      can_resume: false,
    });
    expect((await fetch(`${base}${path}`, { headers: foreign.headers })).status).toBe(404);
    expect((await fetch(`${base}${path}`)).status).toBe(401);
    const body = { idempotency_key: randomUUID(), reason: 'user_cancelled' };
    expect((await post(`${path}/actions/cancel`, body, { cookie: headers.cookie })).status).toBe(
      403,
    );
    for (let n = 0; n < 2; n += 1) {
      const cancelled = await post(`${path}/actions/cancel`, body, headers);
      expect(cancelled.status).toBe(200);
      expect(z.object({ data: RunViewSchema }).parse(await cancelled.json()).data.status).toBe(
        'cancelled',
      );
    }
    const history = await fetch(`${base}/api/v1/conversations/${started.conversationId}`, {
      headers,
    });
    expect(history.status).toBe(200);
    const events = z
      .object({ data: z.object({ events: z.array(ThreadEventSchema) }) })
      .parse(await history.json()).data.events;
    expect(events.map((event) => event.type)).toEqual(['thread.cancelled']);
    expect(models).toBe(0);
    expect(
      (
        await database.pool.query('SELECT count(*)::int n FROM run_attempts WHERE run_id=$1', [
          started.runId,
        ])
      ).rows[0]?.n,
    ).toBe(1);
  });

  it('cancel reason bounds reject before writes and preserve the longest accepted reason once', async () => {
    const { session, headers, conversationId } = await actor();
    const started = await startConversationRun(
      controlledModelDeps({
        pool: database.pool,
        timeContext: loadTimeContext('fixture-v1'),
        harness: {
          maxIterations: 8,
          maxTokens: 8000,
          contextPolicy: createContextPolicy({ completionCap: 512, model: 'http-test-model' }),
          // oxlint-disable-next-line require-yield -- Failure-only provider intentionally emits no events.
          model: async function* () {
            throw new Error('cancel must never execute model');
          },
        } satisfies HarnessServices,
      }),
      session.userId,
      randomUUID(),
      {
        conversation_id: conversationId,
        execution: 'harness',
        raw_text: 'cancel boundary',
        idempotency_key: randomUUID(),
      },
      null,
    );
    const path = `/api/v1/conversations/${started.conversationId}/runs/${started.runId}`;
    const sideEffectsQuery = `
      SELECT 'cancellation' AS source, to_jsonb(t) AS value
        FROM harness_cancellations t WHERE owner_id=$1
      UNION ALL SELECT 'checkpoint', to_jsonb(t)
        FROM run_checkpoints t WHERE owner_id=$1
      UNION ALL SELECT 'invocation', to_jsonb(t)
        FROM tool_invocations t WHERE owner_id=$1
      ORDER BY source, value`;
    const beforeInvalid = (await database.pool.query(sideEffectsQuery, [session.userId])).rows;
    const oversized = await post(
      `${path}/actions/cancel`,
      { idempotency_key: randomUUID(), reason: 'r'.repeat(201) },
      headers,
    );
    expect(oversized.status).toBe(400);
    expect(await oversized.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    expect(
      (await database.pool.query('SELECT status FROM agent_runs WHERE id=$1', [started.runId]))
        .rows,
    ).toEqual([{ status: 'running' }]);
    expect((await database.pool.query(sideEffectsQuery, [session.userId])).rows).toEqual(
      beforeInvalid,
    );
    const body = { idempotency_key: randomUUID(), reason: '理'.repeat(198) + '😀' };
    for (let n = 0; n < 2; n += 1) {
      const response = await post(`${path}/actions/cancel`, body, headers);
      expect(response.status).toBe(200);
      expect(z.object({ data: RunViewSchema }).parse(await response.json()).data.status).toBe(
        'cancelled',
      );
    }
    const history = await fetch(`${base}/api/v1/conversations/${started.conversationId}`, {
      headers,
    });
    const events = z
      .object({ data: z.object({ events: z.array(ThreadEventSchema) }) })
      .parse(await history.json()).data.events;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'thread.cancelled',
      payload: { reason: body.reason },
    });
    expect(
      (
        await database.pool.query('SELECT reason FROM harness_cancellations WHERE run_id=$1', [
          started.runId,
        ])
      ).rows,
    ).toEqual([{ reason: body.reason }]);
  });

  it('retired execution=business is rejected with 400 VALIDATION_ERROR without creating a Run', async () => {
    const session = await seedSession(database.pool, {});
    const conversationId = await createFixtureConversation(database.pool, session.userId);
    const response = await fetch(`${base}/api/v1/conversations/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: `better-auth.session_token=${session.token}`,
        'x-csrf-token': session.csrfToken,
      },
      body: JSON.stringify({
        conversation_id: conversationId,
        execution: 'business',
        raw_text: '你好',
        idempotency_key: randomUUID(),
      }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    const runs = await database.pool.query(
      'SELECT count(*)::int AS n FROM agent_runs WHERE owner_id=$1',
      [session.userId],
    );
    expect(runs.rows[0]?.n).toBe(0);
  });
});
