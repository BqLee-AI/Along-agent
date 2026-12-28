import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { expectApplicationRejection } from '../helpers/application-error.js';
import { configureTestModel, controlledModelDeps } from '../helpers/model-selection.js';
import { admitTestUser } from './setup.js';
import { beforeAll, afterAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool } from 'pg';
import { ThreadEventSchema, type ThreadEvent } from '@along/stream-protocol';
import { handleRequest } from '../helpers/http-app.js';
import { executeRun } from '../../src/agent/run/execute-turn.js';
import { getConversationDetail } from '../../src/features/conversations/history/conversation-detail.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import type { HarnessServices, StartResult } from '../../src/agent/execution/contracts.js';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import { findIdempotency } from '../../src/features/conversations/run/idempotency.js';
import { listRunEvents } from '../../src/features/conversations/run/checkpoints.js';
import { streamRun } from '../../src/features/conversations/run-event-response.js';
import { invokeTool, reserveToolInvocation } from '../../src/agent/tools/gateway.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  type IntegrationDatabase,
  seedAdmittedSession,
} from './setup.js';
import { loadTimeContext } from '../../src/features/time/context.js';

const timeContext = loadTimeContext('fixture-v1');
const MODEL_ID = 'sse-fixture-model';
const maybe = databaseUrl ? describe : describe.skip;

function sseDeps(pool: Pool) {
  return controlledModelDeps({
    pool,
    timeContext,
    harness: {
      maxIterations: 4,
      maxTokens: 4096,
      contextPolicy: createContextPolicy({ completionCap: 512, model: MODEL_ID }),
      model: async function* () {
        yield { type: 'delta', delta: '已收到。' };
        yield {
          type: 'complete',
          reply: {
            message: {
              content: '已收到。',
              tool_calls: [
                {
                  id: randomUUID(),
                  type: 'function',
                  function: {
                    name: 'finish_goal',
                    arguments: JSON.stringify({
                      status: 'completed',
                      outcomes: [{ description: '完成回复', status: 'achieved', receipt_refs: [] }],
                      clarification: null,
                      answer: '已收到。',
                    }),
                  },
                },
              ],
            },
            usage: { total_tokens: 10 },
          },
        };
      },
    } satisfies HarnessServices,
  });
}

async function seedUser(pool: Pool): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO users (id, auth_email, display_name, timezone_id)
     VALUES ($1, $2, 'tester', 'Asia/Shanghai')`,
    [id, `tester-${id}@along.test`],
  );
  await admitTestUser(pool, id);
  await configureTestModel(pool, id, MODEL_ID);
  return id;
}

async function seedSessionWithModel(pool: Pool) {
  const session = await seedAdmittedSession(pool);
  await configureTestModel(pool, session.userId, MODEL_ID);
  return session;
}

async function postMessage(pool: Pool, ownerId: string, requestId: string) {
  const deps = sseDeps(pool);
  const server = createServer((req, res) => {
    void handleRequest(req, res, {
      ...deps,
      resolveActor: async () => ({
        ownerId,
        sessionId: null,
        displayName: 'tester',
        timezoneId: 'Asia/Shanghai',
      }),
    });
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing server address');
    const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/conversations/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-request-id': requestId },
      body: JSON.stringify({
        conversation_id: await createFixtureConversation(pool, ownerId),
        raw_text: '你好',
        confirmed_timezone: 'Asia/Shanghai',
      }),
    });
    return { response, text: await response.text() };
  } finally {
    const closed = once(server, 'close');
    server.closeAllConnections();
    server.close();
    await closed;
  }
}

async function collect(
  pool: Pool,
  started: StartResult,
  disconnectAfter?: number,
): Promise<ThreadEvent[]> {
  if (started.replay) return started.replay;
  const events: ThreadEvent[] = [];
  if (!started.context) return events;
  await executeRun(sseDeps(pool), started.context, async (event) => {
    events.push(ThreadEventSchema.parse(event));
    if (disconnectAfter !== undefined && events.length >= disconnectAfter) {
      return false;
    }
    return true;
  });
  return events;
}

maybe('conversation SSE, idempotency, cursor, revocation, and disconnect contracts', () => {
  let database: IntegrationDatabase;
  let pool: Pool;

  beforeAll(async () => {
    database = await createIntegrationDatabase();
    pool = database.pool;
  });

  afterAll(async () => {
    await database?.close();
  });

  it('same Idempotency-Key replays the stored events; a changed body is 409', async () => {
    const ownerId = await seedUser(pool);
    const deps = sseDeps(pool);
    const key = randomUUID();
    const body = {
      conversation_id: await createFixtureConversation(pool, ownerId),
      raw_text: '明天 9:20 提醒我喝水',
      confirmed_timezone: 'Asia/Shanghai',
    };
    const first = await startConversationRun(deps, ownerId, randomUUID(), body, key);
    const firstEvents = await collect(pool, first);
    const replay = await startConversationRun(deps, ownerId, randomUUID(), body, key);
    expect(replay.replay).toEqual(firstEvents);
    const mismatch = startConversationRun(
      deps,
      ownerId,
      randomUUID(),
      { ...body, raw_text: '明天 10:20 提醒我喝水' },
      key,
    );
    await expectApplicationRejection(mismatch, { status: 409 });
  });

  it('does not replay stored SSE after the owner is disabled following admission', async () => {
    const session = await seedSessionWithModel(pool);
    const deps = sseDeps(pool);
    const key = randomUUID();
    const body = {
      conversation_id: await createFixtureConversation(pool, session.userId),
      raw_text: '你好',
      confirmed_timezone: 'Asia/Shanghai',
    };
    const first = await startConversationRun(deps, session.userId, randomUUID(), body, key);
    const original = await collect(pool, first);
    expect(original.length).toBeGreaterThan(0);

    let revoked = false;
    const replayPool = new Proxy(pool, {
      get(target, property) {
        if (property === 'connect')
          return async () => {
            const client = await target.connect();
            let foundReplay = false;
            return new Proxy(client, {
              get(connection, key) {
                if (key === 'query')
                  return async (...args: unknown[]) => {
                    const result = await Reflect.apply(connection.query, connection, args);
                    if (
                      typeof args[0] === 'string' &&
                      args[0].includes('FROM idempotency_keys') &&
                      result.rows?.some(
                        (row: { payload?: { run_id?: string } }) =>
                          row.payload?.run_id === first.runId,
                      )
                    ) {
                      foundReplay = true;
                    }
                    if (args[0] === 'COMMIT' && foundReplay && !revoked) {
                      await pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [
                        session.userId,
                      ]);
                      revoked = true;
                    }
                    return result;
                  };
                const value = Reflect.get(connection, key, connection);
                return typeof value === 'function' ? value.bind(connection) : value;
              },
            });
          };
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const server = createServer((req, res) => {
      void handleRequest(req, res, { ...deps, pool: replayPool }).catch(() => res.destroy());
    });
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('HTTP address unavailable');
    try {
      const response = await fetch(
        `http://127.0.0.1:${address.port}/api/v1/conversations/messages`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: `better-auth.session_token=${session.token}`,
            'x-csrf-token': session.csrfToken,
            'idempotency-key': key,
          },
          body: JSON.stringify(body),
        },
      );
      const text = await response.text();
      expect(revoked).toBe(true);
      expect([200, 403]).toContain(response.status);
      expect(text).not.toContain('data: ');
      for (const event of original) expect(text).not.toContain(JSON.stringify(event));
    } finally {
      const closed = once(server, 'close');
      server.closeAllConnections();
      server.close();
      await closed;
    }
  });

  it('offers the stored POST replay only while the admitted session is valid', async () => {
    const session = await seedSessionWithModel(pool);
    const actor = {
      ownerId: session.userId,
      sessionId: session.sessionId,
      displayName: 'tester',
      timezoneId: 'Asia/Shanghai',
    };
    const deps = sseDeps(pool);
    const key = randomUUID();
    const body = {
      conversation_id: await createFixtureConversation(pool, actor.ownerId),
      raw_text: '你好',
      confirmed_timezone: 'Asia/Shanghai',
    };
    const original = await collect(
      pool,
      await startConversationRun(deps, actor.ownerId, randomUUID(), body, key),
    );
    expect(original.length).toBeGreaterThan(0);
    const replay = await startConversationRun(deps, actor.ownerId, randomUUID(), body, key);
    const authorized = await streamRun(deps, replay, actor, randomUUID());
    expect(await authorized.text()).toBe(
      original.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
    );

    await pool.query('UPDATE sessions SET revoked_at=clock_timestamp() WHERE id=$1', [
      session.sessionId,
    ]);
    const revoked = await streamRun(deps, replay, actor, randomUUID());
    expect(await revoked.text()).toBe('');
    expect(await listRunEvents(pool, actor.ownerId, replay.runId)).toEqual(original);
  });

  it('an expired idempotency key starts a fresh run instead of colliding', async () => {
    const ownerId = await seedUser(pool);
    const deps = sseDeps(pool);
    const key = randomUUID();
    const body = {
      conversation_id: await createFixtureConversation(pool, ownerId),
      raw_text: '你好',
      confirmed_timezone: 'Asia/Shanghai',
    };
    const first = await startConversationRun(deps, ownerId, randomUUID(), body, key);
    await pool.query(
      "UPDATE idempotency_keys SET expires_at = now() - interval '1 hour' WHERE owner_id = $1 AND scope = 'conversation_run' AND idempotency_key = $2",
      [ownerId, key],
    );
    const second = await startConversationRun(
      deps,
      ownerId,
      randomUUID(),
      { ...body, conversation_id: await createFixtureConversation(pool, ownerId) },
      key,
    );
    expect(second.replay).toBeNull();
    expect(second.runId).not.toBe(first.runId);
    expect(second.conversationId).not.toBe(first.conversationId);
  });

  it('concurrent requests with one key create one run and replay the stored prefix', async () => {
    const ownerId = await seedUser(pool);
    const deps = sseDeps(pool);
    const key = randomUUID();
    const body = {
      conversation_id: await createFixtureConversation(pool, ownerId),
      raw_text: '你好',
      confirmed_timezone: 'Asia/Shanghai',
    };
    const [a, b] = await Promise.all([
      startConversationRun(deps, ownerId, randomUUID(), body, key),
      startConversationRun(deps, ownerId, randomUUID(), body, key),
    ]);
    expect(a.runId).toBe(b.runId);
    expect([a.context !== null, b.context !== null].filter(Boolean)).toHaveLength(1);
    const { rows } = await pool.query(
      'SELECT count(*)::int AS n FROM agent_runs WHERE owner_id=$1',
      [ownerId],
    );
    expect(rows[0]?.n).toBe(1);
  });

  it('oversized request ids are replaced before they reach checkpoints', async () => {
    const ownerId = await seedUser(pool);
    const { response, text } = await postMessage(pool, ownerId, 'x'.repeat(250));
    expect(response.status).toBe(200);
    const first = ThreadEventSchema.parse(JSON.parse(text.split('\n\n')[0]!.slice(6)));
    expect(first.request_id.length).toBeLessThanOrEqual(200);
  });

  it('a writer failure after the stream opens still ends the run as failed', async () => {
    const ownerId = await seedUser(pool);
    const deps = sseDeps(pool);
    const started = await startConversationRun(
      deps,
      ownerId,
      randomUUID(),
      {
        conversation_id: await createFixtureConversation(pool, ownerId),
        raw_text: '你好',
        confirmed_timezone: 'Asia/Shanghai',
      },
      randomUUID(),
    );
    if (!started.context) throw new Error('expected fresh run');
    await executeRun(deps, started.context, async () => {
      const stored = await listRunEvents(pool, ownerId, started.runId);
      if (stored.some((event) => event.type === 'thread.started')) {
        throw new Error('socket gone');
      }
      return true;
    });
    const stored = await listRunEvents(pool, ownerId, started.runId);
    expect(stored.at(-1)?.type).toBe('thread.failed');
    const { rows } = await pool.query('SELECT status FROM agent_runs WHERE id = $1', [
      started.runId,
    ]);
    expect(rows[0]?.status).toBe('failed');
  });

  it('GET after_seq resumes from the global event cursor', async () => {
    const ownerId = await seedUser(pool);
    const deps = sseDeps(pool);
    const started = await startConversationRun(
      deps,
      ownerId,
      randomUUID(),
      {
        conversation_id: await createFixtureConversation(pool, ownerId),
        raw_text: '你好',
        confirmed_timezone: 'Asia/Shanghai',
      },
      randomUUID(),
    );
    const events = await collect(pool, started);
    const firstSeq = events[0]?.seq ?? 0;
    const detail = await getConversationDetail(deps, ownerId, started.conversationId, {
      after_seq: String(firstSeq),
      limit: '10',
    });
    expect(detail.events).toEqual(events.slice(1));
    expect<number | null | undefined>(detail.next_after_seq).toBe(events.at(-1)?.seq);
  });

  it('disconnect persists thread.cancelled and marks the run cancelled', async () => {
    const ownerId = await seedUser(pool);
    const deps = sseDeps(pool);
    const started = await startConversationRun(
      deps,
      ownerId,
      randomUUID(),
      {
        conversation_id: await createFixtureConversation(pool, ownerId),
        raw_text: '你好',
        confirmed_timezone: 'Asia/Shanghai',
      },
      randomUUID(),
    );
    const seen = await collect(pool, started, 1);
    expect(seen[0]?.type).toBe('thread.started');
    const stored = await listRunEvents(pool, ownerId, started.runId);
    expect(stored.at(-1)?.type).toBe('thread.cancelled');
    const cancelled = stored.at(-1);
    if (cancelled?.type === 'thread.cancelled') {
      expect(cancelled.payload.reason).toBe('client_disconnected');
    }
    const { rows } = await pool.query('SELECT status FROM agent_runs WHERE id = $1', [
      started.runId,
    ]);
    expect(rows[0]?.status).toBe('cancelled');
  });

  it('cancels a request-bound run when the socket closes before SSE headers', async () => {
    const session = await seedSessionWithModel(pool);
    const baseDeps = sseDeps(pool);
    const key = randomUUID();
    const admitted = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const socketClosed = Promise.withResolvers<boolean>();
    let paused = false;
    const gatedPool = new Proxy(pool, {
      get(target, property) {
        if (property === 'connect' && !paused)
          return async () => {
            const client = await target.connect();
            return new Proxy(client, {
              get(connection, property) {
                if (property === 'query')
                  return async (...args: unknown[]) => {
                    const result = await Reflect.apply(connection.query, connection, args);
                    if (args[0] === 'COMMIT' && !paused) {
                      paused = true;
                      admitted.resolve();
                      await resume.promise;
                    }
                    return result;
                  };
                const value = Reflect.get(connection, property, connection);
                return typeof value === 'function' ? value.bind(connection) : value;
              },
            });
          };
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    let handled: Promise<void> | undefined;
    const server = createServer((req, res) => {
      res.once('close', () => socketClosed.resolve(res.headersSent));
      handled = handleRequest(req, res, { ...baseDeps, pool: gatedPool });
    });
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    const abort = new AbortController();
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing server address');
      const response = fetch(`http://127.0.0.1:${address.port}/api/v1/conversations/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: `better-auth.session_token=${session.token}`,
          'x-csrf-token': session.csrfToken,
          'idempotency-key': key,
        },
        body: JSON.stringify({
          conversation_id: await createFixtureConversation(pool, session.userId),
          raw_text: '你好',
          confirmed_timezone: 'Asia/Shanghai',
        }),
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]),
      }).then(
        () => 'response',
        () => 'disconnected',
      );
      const first = await Promise.race([admitted.promise.then(() => 'admitted'), response]);
      expect(first).toBe('admitted');
      abort.abort();
      expect(await response).toBe('disconnected');
      const headersSent = await Promise.race([
        socketClosed.promise,
        delay(5000, undefined, { ref: false }),
      ]);
      expect(headersSent).toBe(false);
      resume.resolve();
      await handled;

      const accepted = await findIdempotency(pool, session.userId, key);
      if (!accepted) throw new Error('missing admitted run');
      let status: string | undefined;
      const deadline = Date.now() + 5000;
      do {
        const { rows } = await pool.query<{ status: string }>(
          'SELECT status FROM agent_runs WHERE id = $1',
          [accepted.run_id],
        );
        status = rows[0]?.status;
        if (status !== 'running') break;
        await delay(20);
      } while (Date.now() < deadline);
      expect(status).toBe('cancelled');
      const events = await listRunEvents(pool, session.userId, accepted.run_id);
      expect(events.map((event) => event.type)).toEqual(['thread.cancelled']);
      expect(events.at(-1)?.payload).toMatchObject({ reason: 'client_disconnected' });
    } finally {
      abort.abort();
      resume.resolve();
      const closed = once(server, 'close');
      server.closeAllConnections();
      server.close();
      await closed;
      await handled;
    }
  });

  it('gateway denies tools outside the run allowlist and audits the denial', async () => {
    const ownerId = await seedUser(pool);
    const deps = sseDeps(pool);
    const started = await startConversationRun(
      deps,
      ownerId,
      randomUUID(),
      {
        conversation_id: await createFixtureConversation(pool, ownerId),
        raw_text: '你好',
        confirmed_timezone: 'Asia/Shanghai',
      },
      randomUUID(),
    );
    if (!started.context) throw new Error('expected a fresh run');
    const ctx = { ...started.context, allowlist: ['list_tasks'] };
    const args = { timezone_id: 'Asia/Shanghai' };
    await expect(
      reserveToolInvocation(pool, ctx, {
        callKey: 'deny/1',
        toolId: 'set_user_timezone',
        args,
      }),
    ).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    // A previously valid slot must still be denied and audited if the scope narrows.
    const { invocationId } = await reserveToolInvocation(pool, started.context, {
      callKey: 'deny/1',
      toolId: 'set_user_timezone',
      args,
    });
    const outcome = await invokeTool(pool, ctx, {
      invocationId,
      toolId: 'set_user_timezone',
      args,
    });
    expect(outcome.status).toBe('denied');
    const { rows } = await pool.query(
      "SELECT decision, error_code FROM tool_calls WHERE run_id = $1 AND tool_id = 'set_user_timezone'",
      [started.runId],
    );
    expect(rows[0]).toMatchObject({ decision: 'deny', error_code: 'TOOL_DENIED' });
  });

  it('GET route replays history for the owner and hides other owners', async () => {
    const ownerId = await seedUser(pool);
    const deps = sseDeps(pool);
    const started = await startConversationRun(
      deps,
      ownerId,
      randomUUID(),
      {
        conversation_id: await createFixtureConversation(pool, ownerId),
        raw_text: '你好',
        confirmed_timezone: 'Asia/Shanghai',
      },
      randomUUID(),
    );
    const events = await collect(pool, started);

    const make = (actorId: string) => {
      const req = {
        method: 'GET',
        url: `/api/v1/conversations/${started.conversationId}?after_seq=${events[0]?.seq}&limit=3`,
        headers: { 'x-request-id': randomUUID() },
      } as unknown as IncomingMessage;
      interface JsonRes extends ServerResponse {
        status: number;
        payload: string;
      }
      const json = { status: 0, payload: '' };
      const res = {
        get status() {
          return json.status;
        },
        get payload() {
          return json.payload;
        },
        writeHead(status: number) {
          json.status = status;
        },
        end(body: string) {
          json.payload = body;
        },
      } as unknown as JsonRes;
      return { req, res, actorId };
    };

    const own = make(ownerId);
    await handleRequest(own.req, own.res, {
      pool,
      timeContext,
      resolveActor: async () => ({
        ownerId: own.actorId,
        sessionId: null,
        displayName: 'tester',
        timezoneId: 'Asia/Shanghai',
      }),
    });
    expect(own.res.status).toBe(200);
    const payload = JSON.parse(own.res.payload) as { data: { events: ThreadEvent[] } };
    expect(payload.data.events).toEqual(events.slice(1));

    const other = make(randomUUID());
    await handleRequest(other.req, other.res, {
      pool,
      timeContext,
      resolveActor: async () => ({
        ownerId: other.actorId,
        sessionId: null,
        displayName: 'other',
        timezoneId: 'Asia/Shanghai',
      }),
    });
    expect(other.res.status).toBe(403);
  });

  it('SSE route emits data: frames that parse against the v2 envelope', async () => {
    const ownerId = await seedUser(pool);
    const { response, text } = await postMessage(pool, ownerId, randomUUID());
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    const events = text
      .split('\n\n')
      .filter((frame) => frame.startsWith('data: '))
      .map((frame) => ThreadEventSchema.parse(JSON.parse(frame.slice(6))));
    expect(events.map((e) => e.type)).toEqual([
      'thread.started',
      'message.delta',
      'thread.completed',
    ]);
    expect(events[0]?.protocol_version).toBe('v2');
  });

  it('GET run events follows the durable cursor without executing again', async () => {
    const ownerId = await seedUser(pool);
    const deps = sseDeps(pool);
    const started = await startConversationRun(
      deps,
      ownerId,
      randomUUID(),
      {
        conversation_id: await createFixtureConversation(pool, ownerId),
        raw_text: '你好',
        confirmed_timezone: 'Asia/Shanghai',
      },
      randomUUID(),
    );
    const original = await collect(pool, started);
    const path = `/api/v1/conversations/${started.conversationId}/runs/${started.runId}/events?after_seq=${original[0]!.seq}`;
    const server = createServer((req, res) => {
      void handleRequest(req, res, {
        pool,
        timeContext,
        resolveActor: async () => ({
          ownerId,
          sessionId: null,
          displayName: 'tester',
          timezoneId: 'Asia/Shanghai',
        }),
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing server address');
      const response = await fetch(`http://127.0.0.1:${address.port}${path}`);
      expect(response.status).toBe(200);
      const replay = (await response.text())
        .split('\n\n')
        .filter((frame) => frame.startsWith('data: '))
        .map((frame) => ThreadEventSchema.parse(JSON.parse(frame.slice(6))));
      expect(replay).toEqual(original.slice(1));
      expect(await listRunEvents(pool, ownerId, started.runId)).toEqual(original);
    } finally {
      server.closeAllConnections();
      const { promise, resolve } = Promise.withResolvers<void>();
      server.close(() => resolve());
      await promise;
    }
  });

  it('closes an idle HTTP subscription after session revocation without cancelling the run', async () => {
    const session = await seedSessionWithModel(pool);
    const deps = sseDeps(pool);
    const started = await startConversationRun(
      deps,
      session.userId,
      randomUUID(),
      {
        conversation_id: await createFixtureConversation(pool, session.userId),
        raw_text: '你好',
        confirmed_timezone: 'Asia/Shanghai',
      },
      randomUUID(),
    );
    const path = `/api/v1/conversations/${started.conversationId}/runs/${started.runId}/events`;
    const server = createServer((req, res) => {
      void handleRequest(req, res, {
        pool,
        timeContext,
        resolveActor: async () => ({
          ownerId: session.userId,
          sessionId: session.sessionId,
          displayName: 'tester',
          timezoneId: 'Asia/Shanghai',
        }),
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing server address');
      const response = await fetch(`http://127.0.0.1:${address.port}${path}`);
      expect(response.status).toBe(200);
      await pool.query('UPDATE sessions SET revoked_at=clock_timestamp() WHERE id=$1', [
        session.sessionId,
      ]);
      const events = await collect(pool, started);
      expect(events.at(-1)?.type).toBe('thread.completed');
      expect(await response.text()).toBe('');
      expect(await listRunEvents(pool, session.userId, started.runId)).toEqual(events);
    } finally {
      server.closeAllConnections();
      const { promise, resolve } = Promise.withResolvers<void>();
      server.close(() => resolve());
      await promise;
    }
  });
});
