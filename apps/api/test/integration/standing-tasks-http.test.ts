import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { createApp } from '../../src/http/app.js';
import { createIntegrationDatabase, databaseUrl, seedAdmittedSession } from './setup.js';

const run = databaseUrl ? test : test.skip;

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
    const post = (body: unknown, headers: Record<string, string> = {}) =>
      app.handle(
        new Request(`${origin}/api/v1/standing-tasks/prefill`, {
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
    expect((await post(reference, { origin: 'http://localhost:3100' })).status).toBe(403);
    expect((await post(reference, { 'x-csrf-token': 'unrelated' })).status).toBe(403);
    expect((await post({ ...reference, scope: '无关字段' })).status).toBe(400);
    expect((await post(reference)).status).toBe(404);
    const botId = randomUUID();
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
    const prefilled = await post(reference);
    expect(prefilled.status).toBe(200);
    expect(await prefilled.json()).toMatchObject({
      data: { botId, scope: '', output: '', sources: [] },
    });
    const { rows } = await db.pool.query('SELECT FROM standing_tasks WHERE owner_id=$1', [
      session.userId,
    ]);
    expect(rows).toHaveLength(0);
  } finally {
    await db.close();
  }
});
