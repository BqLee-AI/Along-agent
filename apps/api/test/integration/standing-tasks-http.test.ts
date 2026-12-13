import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { createApp } from '../../src/http/app.js';
import { createIntegrationDatabase, databaseUrl, seedAdmittedSession } from './setup.js';

const run = databaseUrl ? test : test.skip;

test('a signed viewer gets a 503 when the standing tasks controller has no service', async () => {
  const app = createApp({
    pool: null,
    resolveActor: async () => ({
      ownerId: randomUUID(),
      sessionId: randomUUID(),
      displayName: '测试用户',
      timezoneId: null,
    }),
  });
  const response = await app.handle(new Request('http://localhost/api/v1/standing-tasks'));
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ error: { code: 'NOT_READY' } });
});

run('a signed viewer can read the empty standing tasks page without scheduling work', async () => {
  const db = await createIntegrationDatabase();
  try {
    const session = await seedAdmittedSession(db.pool);
    const app = createApp({ pool: db.pool, tzdbVersion: 'fixture-v1' });
    const response = await app.handle(
      new Request('http://localhost/api/v1/standing-tasks', {
        headers: { cookie: `better-auth.session_token=${session.token}` },
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject({ data: { items: [] } });
    const origin = 'http://localhost:3000';
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      app.handle(
        new Request(`${origin}/api/v1/standing-tasks${path}`, {
          method: 'POST',
          headers: {
            cookie: `better-auth.session_token=${session.token}`,
            'content-type': 'application/json',
            'x-csrf-token': session.csrfToken,
            origin,
            ...headers,
          },
          body: JSON.stringify(body),
        }),
      );
    const reference = { conversationId: randomUUID(), messageId: randomUUID() };
    const prefill = (body: unknown, headers?: Record<string, string>) =>
      post('/prefill', body, headers);
    expect((await prefill(reference, { origin: 'http://localhost:3100' })).status).toBe(403);
    expect((await prefill(reference, { 'x-csrf-token': 'unrelated' })).status).toBe(403);
    expect((await prefill({ ...reference, scope: '无关字段' })).status).toBe(400);
    expect((await prefill(reference)).status).toBe(404);
    const botId = randomUUID();
    const definition = {
      requestId: randomUUID(),
      title: '工作计划',
      botId,
      scope: '本周安排',
      output: '列出新事项',
      sources: [{ kind: 'calendar', id: randomUUID() }],
      destination: {
        provider_id: randomUUID(),
        model_id: 'fixture-model',
        version_id: randomUUID(),
      },
      cadence: { frequency: 'daily', time: '08:00' },
      fold: 'none',
      delivery: 'brief',
    };
    for (const body of [definition, { ...definition, timezone: '' }]) {
      const invalid = await post('', body);
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ error: { message: '请选择时区。' } });
    }
    await db.pool.query('INSERT INTO personal_bots(id,owner_id,config) VALUES($1,$2,$3)', [
      botId,
      session.userId,
      {
        name: '核对 Bot',
        introduction: '',
        role: '',
        instructions: '',
        model_selection: null,
        tool_ids: [],
        workspace_ids: [],
      },
    ]);
    await db.pool.query('INSERT INTO conversations(id,owner_id,bot_id) VALUES($1,$2,$3)', [
      reference.conversationId,
      session.userId,
      botId,
    ]);
    await db.pool.query(
      'INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,$4,$5)',
      [
        reference.messageId,
        session.userId,
        reference.conversationId,
        'assistant',
        '这轮没有确定范围。',
      ],
    );
    const inputId = randomUUID();
    const runId = randomUUID();
    const input = '请列出本周新增事项。';
    await db.pool.query(
      `INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user',$4)`,
      [inputId, session.userId, reference.conversationId, input],
    );
    await db.pool.query(
      `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,status,
         budget_max_iterations,budget_max_tokens,execution,input_message_id,frozen_context)
       VALUES($1,$2,$3,'fixture','chat','done',16,4096,'harness',$4,'{}')`,
      [runId, session.userId, reference.conversationId, inputId],
    );
    expect((await prefill(reference)).status).toBe(404);
    await db.pool.query('UPDATE messages SET reply_run_id=$1 WHERE id=$2', [
      runId,
      reference.messageId,
    ]);
    const prefilled = await prefill(reference);
    expect(prefilled.status).toBe(200);
    expect(await prefilled.json()).toMatchObject({
      data: { botId, scope: '', output: input, sources: [] },
    });
    await db.pool.query('INSERT INTO legacy_history_bots(owner_id,bot_id) VALUES($1,$2)', [
      session.userId,
      botId,
    ]);
    expect((await prefill(reference)).status).toBe(404);
    const { rows } = await db.pool.query('SELECT FROM standing_tasks WHERE owner_id=$1', [
      session.userId,
    ]);
    expect(rows).toHaveLength(0);
  } finally {
    await db.close();
  }
});
