import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { withTransaction } from '../../apps/api/src/db/transaction.js';
import { conversationMemorySources } from '../../apps/api/src/features/conversations/public.js';
import {
  createMemoryService,
  enqueueLearningMessage,
} from '../../apps/api/src/features/memory/public.js';
import {
  addModel,
  createProvider,
  updateProvider,
} from '../../apps/api/src/features/model-providers/public.js';
import { createFixtureConversation } from '../../apps/api/test/helpers/bot-conversation.js';
import { jsonBody, sendModelSse } from '../../apps/api/test/helpers/harness-consumer.js';
import {
  createIntegrationDatabase,
  seedAdmittedSession,
} from '../../apps/api/test/integration/setup.js';
import { configureNativeSmokeModel, createNativeSmokeClient } from './host-smoke-fixtures.js';

const database = await createIntegrationDatabase();
const appOrigin = 'http://localhost:3000';
const base = 'http://127.0.0.1:3012';
const calls: string[] = [];
const children: ReturnType<typeof Bun.spawn>[] = [];
const model = createServer(async (request, response) => {
  const body = (await jsonBody(request)) as { messages: { content: string }[] };
  const material = JSON.stringify(body.messages);
  const owner = material.includes('未暂停账号正对照')
    ? 'control'
    : material.includes('暂停账号旧消息')
      ? 'paused-old'
      : material.includes('暂停账号新消息')
        ? 'resumed-new'
        : 'unexpected';
  calls.push(owner);
  sendModelSse(response, {
    message: { content: '{"memories":[]}', tool_calls: [] },
    usage: { total_tokens: 17 },
  });
});
try {
  const paused = await seedAdmittedSession(database.pool);
  const control = await seedAdmittedSession(database.pool);
  await configureNativeSmokeModel(
    database.pool,
    paused.userId,
    model,
    'Background smoke',
    'smoke-model',
  );
  const {
    rows: [provider],
  } = await database.pool.query<{ provider_id: string }>(
    'SELECT provider_id FROM model_provider_defaults WHERE owner_id=$1',
    [paused.userId],
  );
  const service = createMemoryService({ pool: database.pool, sources: conversationMemorySources });
  // Each owner must have a distinct approved destination, even when both reach the same receiver.
  const other = await createProvider(database.pool, control.userId, 'Background control');
  await updateProvider(database.pool, control.userId, other.id, {
    base_url: `${process.env.MODEL_PROVIDER_ALLOWED_LOCAL_ORIGINS}/v1`,
    credential: { action: 'replace', api_key: 'fixture-only' },
  });
  await addModel(database.pool, control.userId, other.id, 'smoke-model');
  const conversations = new Map<string, string>();
  for (const [owner, providerId] of [
    [paused, provider!.provider_id],
    [control, other.id],
  ] as const) {
    await service.account.saveSettings(owner.userId, {
      expectedRevision: 0,
      chat: true,
      office: false,
      model: { provider_id: providerId, model_id: 'smoke-model' },
    });
    conversations.set(owner.userId, await createFixtureConversation(database.pool, owner.userId));
  }
  async function enqueue(ownerId: string, content: string) {
    const messageId = randomUUID();
    const conversationId = conversations.get(ownerId)!;
    await withTransaction(database.pool, async (client) => {
      await client.query(
        "INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user',$4)",
        [messageId, ownerId, conversationId, content],
      );
      await enqueueLearningMessage(client, { ownerId, conversationId, messageId });
    });
  }
  function start(role: 'api' | 'worker') {
    // A Windows bin shim can exit while leaving its Worker child alive.
    const child = Bun.spawn([process.execPath, '--no-env-file', 'apps/api/dist/main.js'], {
      env: {
        ...process.env,
        ROLE: role,
        DATABASE_URL: database.connectionString,
        APP_ORIGIN: appOrigin,
        PORT: '3012',
      },
      stdout: 'inherit',
      stderr: 'inherit',
    });
    children.push(child);
    return child;
  }
  const api = start('api');
  for (let index = 0; ; index++) {
    if ((await fetch(`${base}/readyz`).catch(() => null))?.ok) break;
    assert.ok(index < 75 && api.exitCode === null, 'oversight API startup');
    await Bun.sleep(200);
  }
  const http = createNativeSmokeClient(base, paused, { timeoutMs: 5000, origin: appOrigin });
  const path = '/api/v1/oversight';
  await enqueue(paused.userId, '暂停账号旧消息');
  await enqueue(control.userId, '未暂停账号正对照');
  const response = await http.post(`${path}/background-pause`, { action: 'indefinite' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data.paused, true);
  const worker = start('worker');
  async function waitForCalls(count: number, current: typeof worker) {
    for (let index = 0; calls.length < count; index++) {
      assert.ok(
        index < 100 && current.exitCode === null,
        'Worker did not reach the model receiver',
      );
      await Bun.sleep(200);
    }
  }
  await waitForCalls(1, worker);
  assert.deepEqual(calls, ['control']);
  worker.kill();
  await worker.exited;
  assert.equal((await (await http.get(path)).json()).data.pause.paused, true);
  const resume = await http.post(`${path}/background-pause`, { action: 'resume' });
  assert.equal((await resume.json()).data.paused, false);
  await enqueue(paused.userId, '暂停账号新消息');
  await waitForCalls(2, start('worker'));
  assert.deepEqual(calls, ['control', 'resumed-new']);
  console.log(
    'Oversight API and two Worker processes: paused queued calls=0, control calls=1, resumed new calls=1.',
  );
} finally {
  for (const child of children) if (child.exitCode === null) child.kill();
  await Promise.all(children.map((child) => child.exited));
  model.closeAllConnections();
  const closed = Promise.withResolvers<void>();
  model.close(() => closed.resolve());
  await closed.promise;
  await database.close();
}
