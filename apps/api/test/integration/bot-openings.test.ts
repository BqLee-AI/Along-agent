import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { ConversationMessagePageSchema, EnvelopeSchema } from '@along/contracts';
import type { SeededSession } from '../../src/features/identity/public.js';
import {
  ensureBotOpening,
  processBotOpenings,
  readBotOpening,
} from '../../src/features/bots/opening.js';
import { withTransaction } from '../../src/db/transaction.js';
import {
  conversationMemorySources,
  createContextPolicy,
  readR3Context,
} from '../../src/features/conversations/public.js';
import type { HarnessServices } from '../../src/agent/execution/contracts.js';
import { configureTestModel } from '../helpers/model-selection.js';
import { createMemoryService } from '../../src/features/memory/public.js';
import {
  addModel,
  createProvider,
  measureSdkContext,
  updateProvider,
  type ModelTransportFactory,
} from '../../src/features/model-providers/public.js';
import { createOfficeLearning } from '../../src/features/office-connectors/public.js';
import { createApp } from '../../src/http/app.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { httpTestDeps } from '../helpers/http-app.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const config = {
  name: '周末厨房',
  role: '客户演示教练',
  introduction: '',
  instructions: '',
  model_selection: null,
  tool_ids: ['create_reminder'],
  workspace_ids: [],
};
const memoryFields = {
  category: 'preference' as const,
  title: '客户演示',
  summary: '给客户演示时，先讲这版改了什么。',
  scope: '客户演示',
};

(databaseUrl ? describe : describe.skip)('durable Bot opening over HTTP', () => {
  let db: IntegrationDatabase;
  let app: ReturnType<typeof createApp>;
  function openingHarness(model = 'opening-test'): HarnessServices {
    return {
      maxIterations: 4,
      maxTokens: 4096,
      contextPolicy: createContextPolicy({ completionCap: 512, model }),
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
    };
  }

  beforeAll(async () => {
    db = await createIntegrationDatabase();
    const harness = openingHarness();
    app = createApp(
      httpTestDeps({
        pool: db.pool,
        tzdbVersion: 'fixture-v1',
        harness,
        modelTransport: async () => ({ model: harness.model!, measure: measureSdkContext }),
      }),
    );
  });
  afterAll(async () => {
    await db?.close();
  });

  async function request(
    owner: SeededSession,
    path: string,
    body?: unknown,
    key?: string,
    server = app,
  ) {
    const response = await server.handle(
      new Request(`http://localhost/api/v1${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          cookie: `better-auth.session_token=${owner.token}`,
          'x-csrf-token': owner.csrfToken,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(key ? { 'idempotency-key': key } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    return response;
  }

  async function data(response: Response) {
    return EnvelopeSchema.parse(await response.json()).data;
  }

  async function archive(owner: SeededSession, id: string, server = app) {
    const result = await request(
      owner,
      `/conversations/${id}/messages`,
      undefined,
      undefined,
      server,
    );
    expect(result.ok).toBe(true);
    return ConversationMessagePageSchema.parse(await data(result)).items;
  }

  async function create(owner: SeededSession, draft: object, key = randomUUID()) {
    const response = await request(owner, '/bots?format=avatars-v1', draft, key);
    expect(response.status).toBe(200);
    return (await data(response)) as { id: string; opening_conversation_id: string };
  }

  async function modelFor(ownerId: string, name: string) {
    const { id: provider_id } = await createProvider(db.pool, ownerId, name);
    await updateProvider(db.pool, ownerId, provider_id, {
      base_url: 'https://provider.example.test/v1',
    });
    await addModel(db.pool, ownerId, provider_id, 'opening-test');
    return { provider_id, model_id: 'opening-test' };
  }

  test('replays the committed first thread after close and restart; never posts for a pre-existing Bot', async () => {
    const owner = await seedAdmittedSession(db.pool);
    const other = await seedAdmittedSession(db.pool);
    const legacy = await createFixtureConversation(db.pool, owner.userId);
    const key = randomUUID();
    const [first, replay] = await Promise.all([
      create(owner, config, key),
      create(owner, config, key),
    ]);
    expect(replay).toEqual(first);
    const id = first.opening_conversation_id;
    expect(await archive(owner, id)).toEqual([]);
    expect(await data(await request(owner, `/bots/${first.id}/opening`))).toEqual({
      conversation_id: id,
      pending: true,
      memory_status: null,
      memory_refs: null,
    });
    expect((await request(other, `/bots/${first.id}/opening`)).status).toBe(404);
    expect((await request(owner, '/bots', { ...config, name: 'Different' }, key)).status).toBe(409);

    // A worker that died after claiming cannot strand the first conversation.
    await db.pool.query(
      `UPDATE bot_openings SET claim_id=gen_random_uuid(),available_at=now()-interval '1 second'
       WHERE conversation_id=$1`,
      [id],
    );
    const worker = db.connect();
    try {
      await Promise.all([processBotOpenings(worker), processBotOpenings(db.pool)]);
      const reopened = createApp(httpTestDeps({ pool: worker, tzdbVersion: 'fixture-v1' }));
      const messages = await archive(owner, id, reopened);
      expect(messages).toHaveLength(1);
      expect(messages[0]!.role).toBe('assistant');
      expect(messages[0]!.content).toContain('听众');
      expect(messages[0]!.content).not.toContain('冰箱');
      expect(
        await data(
          await request(owner, `/bots/${first.id}/opening`, undefined, undefined, reopened),
        ),
      ).toEqual({
        conversation_id: id,
        pending: false,
        memory_status: 'available',
        memory_refs: [],
      });
      await processBotOpenings(worker);
      expect(await archive(owner, id, reopened)).toEqual(messages);
      expect(await archive(owner, legacy, reopened)).toEqual([]);
    } finally {
      await worker.end();
    }
  });

  test('preserves immediate user input after the opening even while a worker races admission', async () => {
    const owner = await seedAdmittedSession(db.pool);
    await configureTestModel(db.pool, owner.userId, 'opening-test');
    const { opening_conversation_id: conversationId } = await create(owner, {
      ...config,
      role: '',
    });
    const text = '明天 9:20 提醒我喝水';
    const [sent] = await Promise.all([
      request(owner, '/conversations/messages', {
        conversation_id: conversationId,
        raw_text: text,
        confirmed_timezone: 'Asia/Shanghai',
      }),
      processBotOpenings(db.pool),
    ]);
    expect(sent.status).toBe(200);
    expect(await sent.text()).toContain('thread.completed');
    const messages = await archive(owner, conversationId);
    expect(messages[0]?.role).toBe('assistant');
    expect(messages[0]?.content).toContain('食材');
    expect(messages[1]?.role).toBe('user');
    expect(messages[1]?.content).toBe(text);
    const runRow = await db.pool.query<{ id: string }>(
      'SELECT id FROM agent_runs WHERE conversation_id=$1 AND input_message_id=$2',
      [conversationId, messages[1]!.message_id],
    );
    const runId = runRow.rows[0]?.id;
    if (!runId) throw new Error('expected admitted run for immediate user message');
    const frozen = await withTransaction(db.pool, (client) =>
      readR3Context(client, {
        ownerId: owner.userId,
        conversationId,
        runId,
        userMessageId: messages[1]!.message_id,
      }),
    );
    expect(frozen.messages[0]?.message_id).toBe(messages[0]?.message_id);
    expect(frozen.messages[0]?.content).toBe(messages[0]?.content);
    expect(frozen.input).toEqual({
      type: 'user',
      message_id: messages[1]!.message_id,
      content: text,
    });
  });

  test('locally personalizes from the current shared revision, but never turns it or private notes into prompt history', async () => {
    const owner = await seedAdmittedSession(db.pool);
    const memory = createMemoryService({ pool: db.pool, sources: conversationMemorySources });
    await memory.createManual(owner.userId, {
      category: 'preference',
      content: '客户演示私有密码学话题',
      idempotencyKey: randomUUID(),
    });
    const shared = await memory.account.create(owner.userId, randomUUID(), memoryFields);
    const first = await create(owner, config);
    await ensureBotOpening(db.pool, owner.userId, first.opening_conversation_id);
    const [opening] = await archive(owner, first.opening_conversation_id);
    expect(opening!.content).toContain(memoryFields.summary);
    expect(opening!.content).not.toContain('私有密码学话题');
    const next = { ...memoryFields, summary: '客户演示时，先讲客户遇到的问题。' };
    await memory.account.change(owner.userId, shared, next);
    const second = await create(owner, config);
    await processBotOpenings(db.pool);
    const [updated] = await archive(owner, second.opening_conversation_id);
    expect(updated!.content).toContain(next.summary);
    expect(updated!.content).not.toContain(memoryFields.summary);
    const {
      rows: [saved],
    } = await db.pool.query(
      `SELECT o.memory_refs,m.content FROM bot_openings o JOIN messages m ON m.id=o.message_id WHERE o.bot_id=$1`,
      [second.id],
    );
    expect(saved.memory_refs).toEqual([{ id: shared.id, revision: 2 }]);
    expect(updated!.content).toContain(saved.content);
    expect(saved.content).not.toContain(next.summary);
    expect((await archive(owner, first.opening_conversation_id))[0]).toEqual(opening);
  });

  test('selects the Chinese role topic without personalizing from generic role words', async () => {
    const owner = await seedAdmittedSession(db.pool);
    const memory = createMemoryService({ pool: db.pool, sources: conversationMemorySources });
    const role = { ...config, name: '周报助理', role: '帮助整理内部周报。' };
    const unrelated = {
      ...memoryFields,
      title: '内部资料',
      summary: '帮助整理内部资料时先核对目录。',
    };
    await memory.account.create(owner.userId, randomUUID(), unrelated);
    const first = await create(owner, role);
    await ensureBotOpening(db.pool, owner.userId, first.opening_conversation_id);
    expect((await archive(owner, first.opening_conversation_id))[0]!.content).not.toContain(
      unrelated.summary,
    );

    const report = { ...memoryFields, title: '周报写作顺序', summary: '写周报时先说明下周事项。' };
    await memory.account.create(owner.userId, randomUUID(), report);
    const next = await create(owner, role);
    await ensureBotOpening(db.pool, owner.userId, next.opening_conversation_id);
    expect((await archive(owner, next.opening_conversation_id))[0]!.content).toContain(
      report.summary,
    );
  });

  test('honors the selected model and only sends shared facts to the exact approved destination', async () => {
    const { userId, ...session } = await seedAdmittedSession(db.pool);
    const owner = { userId, ...session };
    const memory = createMemoryService({ pool: db.pool, sources: conversationMemorySources });
    await memory.account.create(userId, randomUUID(), memoryFields);
    await memory.createManual(userId, {
      category: 'preference',
      content: '客户演示私有暗号',
      idempotencyKey: randomUUID(),
    });
    const approved = await modelFor(userId, 'Approved');
    const unapproved = await modelFor(userId, 'Different');
    await memory.account.saveSettings(userId, {
      expectedRevision: 0,
      chat: false,
      office: false,
      model: approved,
    });
    const instructions = '额外说明不可原样显示';
    const remote = await create(owner, { ...config, instructions, model_selection: approved });
    const local = await create(owner, { ...config, model_selection: unapproved });
    const prompts: string[] = [];
    const factory: ModelTransportFactory = async () => ({
      measure: measureSdkContext,
      model: async function* (input, tools, _signal, authorize) {
        expect(tools).toEqual([]);
        await authorize!(() => prompts.push(JSON.stringify(input.messages)));
        yield {
          type: 'complete',
          reply: {
            message: { content: '这次演示先呈现版本变化。', tool_calls: [] },
            usage: { total_tokens: 30 },
          },
        };
      },
    });
    const server = createApp(
      httpTestDeps({
        pool: db.pool,
        tzdbVersion: 'fixture-v1',
        harness: openingHarness(),
        modelTransport: factory,
      }),
    );
    const sent = await request(
      owner,
      '/conversations/messages',
      {
        conversation_id: remote.opening_conversation_id,
        raw_text: '明天 9:20 提醒我喝水',
        confirmed_timezone: 'Asia/Shanghai',
      },
      undefined,
      server,
    );
    expect(sent.status).toBe(200);
    await sent.text();
    await processBotOpenings(db.pool, undefined, factory);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toContain(instructions);
    expect(prompts[0]).toContain(memoryFields.summary);
    expect(prompts[0]).not.toContain('私有暗号');
    expect((await archive(owner, remote.opening_conversation_id))[0]!.content).toContain(
      '先呈现版本变化',
    );
    expect((await archive(owner, local.opening_conversation_id))[0]!.content).toContain(
      memoryFields.summary,
    );
    // A result that has already been dispatched is still not publishable after forgetting.
    const unreviewed = await memory.account.create(userId, randomUUID(), {
      ...memoryFields,
      title: '客户演示案例',
      summary: '客户演示先讲秘密案例。',
      scope: '客户演示教练',
    });
    const racing = await create(owner, { ...config, model_selection: approved });
    let forgotten = false;
    await processBotOpenings(db.pool, undefined, async () => ({
      measure: measureSdkContext,
      model: async function* (input, _tools, _signal, authorize) {
        expect(JSON.stringify(input.messages)).toContain('秘密案例');
        await authorize!(() => {});
        await memory.account.change(userId, unreviewed, null);
        forgotten = true;
        yield {
          type: 'complete',
          reply: {
            message: { content: '我会围绕秘密案例开场。', tool_calls: [] },
            usage: { total_tokens: 30 },
          },
        };
      },
    }));
    expect(forgotten).toBe(true);
    const after = await archive(owner, racing.opening_conversation_id);
    expect(after).toHaveLength(1);
    expect(after[0]!.content).not.toContain('秘密案例');
  });

  test('cancels a claimed opening without publishing or leaking instructions', async () => {
    const owner = await seedAdmittedSession(db.pool);
    const memory = createMemoryService({ pool: db.pool, sources: conversationMemorySources });
    const model = await modelFor(owner.userId, 'Cancelled opening');
    const enabled = await memory.account.saveSettings(owner.userId, {
      expectedRevision: 0,
      chat: false,
      office: false,
      model,
    });
    const instructions = 'raw instruction must remain private';
    const created = await create(owner, {
      ...config,
      name: '助手',
      role: '',
      instructions,
      model_selection: model,
    });
    const caller = new AbortController();
    const dispatched = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    const factory: ModelTransportFactory = async () => ({
      measure: measureSdkContext,
      model: async function* (_input, _tools, signal, authorize) {
        const cancelled = Promise.withResolvers<void>();
        signal.addEventListener('abort', () => cancelled.resolve(), { once: true });
        await authorize!(() => dispatched.resolve());
        await cancelled.promise;
        stopped.resolve();
        return yield* [];
      },
    });
    const opening = ensureBotOpening(db.pool, owner.userId, created.opening_conversation_id, {
      signal: caller.signal,
      factory,
    });
    void opening.catch(dispatched.reject);
    await dispatched.promise;
    const cancelled = new Error('client went away');
    caller.abort(cancelled);
    await expect(opening).rejects.toBe(cancelled);
    await stopped.promise;
    expect(await archive(owner, created.opening_conversation_id)).toEqual([]);
    await memory.account.saveSettings(owner.userId, {
      expectedRevision: enabled.revision,
      chat: false,
      office: false,
      model: null,
    });
    await ensureBotOpening(db.pool, owner.userId, created.opening_conversation_id);
    expect((await archive(owner, created.opening_conversation_id))[0]!.content).not.toContain(
      instructions,
    );
  });

  test('preserves FORBIDDEN when the owner is disabled during generation', async () => {
    const owner = await seedAdmittedSession(db.pool);
    const memory = createMemoryService({ pool: db.pool, sources: conversationMemorySources });
    const model = await modelFor(owner.userId, 'Revoked opening');
    await memory.account.saveSettings(owner.userId, {
      expectedRevision: 0,
      chat: false,
      office: false,
      model,
    });
    const created = await create(owner, { ...config, model_selection: model });
    const factory: ModelTransportFactory = async () => ({
      measure: measureSdkContext,
      model: async function* (_input, _tools, _signal, authorize) {
        await authorize!(() => {});
        await db.pool.query("UPDATE users SET status='disabled' WHERE id=$1", [owner.userId]);
        yield {
          type: 'complete',
          reply: {
            message: { content: 'What shall we cover first?', tool_calls: [] },
            usage: { total_tokens: 12 },
          },
        };
      },
    });
    await expect(
      ensureBotOpening(db.pool, owner.userId, created.opening_conversation_id, { factory }),
    ).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    await expect(
      ensureBotOpening(db.pool, owner.userId, created.opening_conversation_id),
    ).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    await expect(readBotOpening(db.pool, owner.userId, created.id)).rejects.toMatchObject({
      errorCode: 'FORBIDDEN',
    });
    expect(
      (
        await db.pool.query('SELECT 1 FROM messages WHERE conversation_id=$1', [
          created.opening_conversation_id,
        ])
      ).rowCount,
    ).toBe(0);
  });

  test('does not report an unreadable office-backed overview as empty or use its unverified fact', async () => {
    const owner = await seedAdmittedSession(db.pool);
    const memory = createMemoryService({ pool: db.pool, sources: conversationMemorySources });
    const model = await modelFor(owner.userId, 'Learning only');
    await memory.account.saveSettings(owner.userId, {
      expectedRevision: 0,
      chat: false,
      office: true,
      model,
    });
    const item = await memory.account.create(owner.userId, randomUUID(), memoryFields);
    await db.pool.query(
      `UPDATE account_memory_revisions r SET evidence=jsonb_build_array(jsonb_build_object(
         'kind','office','epoch',s.office_epoch,'sourceId','office:unavailable','version','1',
         'sourceKey','office:unavailable:1','permissionVersion',gen_random_uuid(),'observedAt',now()))
       FROM account_memory_settings s WHERE r.owner_id=s.owner_id AND r.owner_id=$1 AND r.item_id=$2`,
      [owner.userId, item.id],
    );
    const created = await create(owner, config);
    const office = {
      ...createOfficeLearning(db.pool, null),
      verifyEvidence: async (_owner: string, _ref: unknown, signal?: AbortSignal) => {
        expect(signal).toBeInstanceOf(AbortSignal);
        return 'unavailable' as const;
      },
      eligibleLocalEvidence: async <T>(_client: unknown, _owner: string, refs: readonly T[]) => [
        ...refs,
      ],
    };
    await configureTestModel(db.pool, owner.userId, 'opening-test');
    const server = createApp(
      httpTestDeps({
        pool: db.pool,
        tzdbVersion: 'fixture-v1',
        harness: openingHarness(),
        officeLearning: office,
      }),
    );
    const sent = await request(
      owner,
      '/conversations/messages',
      {
        conversation_id: created.opening_conversation_id,
        raw_text: '明天 9:20 提醒我喝水',
        confirmed_timezone: 'Asia/Shanghai',
      },
      undefined,
      server,
    );
    expect(sent.status).toBe(200);
    await sent.text();
    expect((await archive(owner, created.opening_conversation_id))[0]!.content).not.toContain(
      memoryFields.summary,
    );
    expect(
      (
        await db.pool.query('SELECT memory_status,memory_refs FROM bot_openings WHERE bot_id=$1', [
          created.id,
        ])
      ).rows,
    ).toEqual([{ memory_status: 'partial', memory_refs: [] }]);
  });
});
