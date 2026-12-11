import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { withTransaction } from '../../src/db/transaction.js';
import { createApp } from '../../src/http/app.js';
import { httpTestDeps } from '../helpers/http-app.js';
import { conversationMemorySources } from '../../src/features/conversations/public.js';
import { createProactiveService } from '../../src/features/proactive-service/public.js';
import {
  assertAccountMemoryForRun,
  createMemoryService,
  enqueueLearningMessage,
  freezeAccountMemoryForRun,
  hasAccountMemoryForRun,
  readAccountMemoryForRun,
  readSharedMemory,
  readSharedMemoryOverview,
  runAccountMemoryLearning,
  verifySharedMemory,
} from '../../src/features/memory/public.js';
import {
  addModel,
  createProvider,
  measureSdkContext,
  updateProvider,
  type ModelTransportFactory,
} from '../../src/features/model-providers/public.js';
import {
  createOfficeLearning,
  type OfficeEvidence,
  type OfficeLearning,
} from '../../src/features/office-connectors/public.js';
import { createFixtureConversation, seedFixtureBot } from '../helpers/bot-conversation.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const preference = {
  category: 'preference' as const,
  title: '客户演示',
  summary: '客户演示时先讲这版改了什么。',
  scope: '经常做的客户演示',
};
const sourceChat = '给客户演示时，我希望先讲这版改了什么。';

(databaseUrl ? describe : describe.skip)('account memory eligibility and revisions', () => {
  let db: IntegrationDatabase;
  beforeAll(async () => {
    db = await createIntegrationDatabase();
  });
  afterAll(async () => {
    await db?.close();
  });

  async function fixture() {
    const { userId: ownerId, sessionId } = await seedAdmittedSession(db.pool);
    const botId = await seedFixtureBot(db.pool, ownerId);
    const conversationId = await createFixtureConversation(db.pool, ownerId);
    const { id: provider_id } = await createProvider(db.pool, ownerId, 'Approved destination');
    await updateProvider(db.pool, ownerId, provider_id, {
      base_url: 'https://provider.example.test/v1',
    });
    await addModel(db.pool, ownerId, provider_id, 'test');
    const model = { provider_id, model_id: 'test' };
    const memory = createMemoryService({ pool: db.pool, sources: conversationMemorySources });
    return { ownerId, sessionId, botId, conversationId, model, memory };
  }

  function transport(
    fields: typeof preference,
    paragraphId: string,
    quote: string,
    dispatched: () => void,
  ): ModelTransportFactory {
    return async () => ({
      measure: measureSdkContext,
      model: async function* (request, tools, _signal, authorize) {
        expect(tools).toEqual([]);
        expect(
          request.messages.some(
            ({ content }) => typeof content === 'string' && content.includes(quote),
          ),
        ).toBe(true);
        await authorize!(dispatched);
        yield {
          type: 'complete',
          reply: {
            message: {
              tool_calls: [],
              content: JSON.stringify({
                memories: [{ ...fields, key: '客户演示顺序', citations: [{ paragraphId, quote }] }],
              }),
            },
            usage: { total_tokens: 30 },
          },
        };
      },
    });
  }

  test('management HTTP routes protect writes and isolate account revision details', async () => {
    const owner = await seedAdmittedSession(db.pool);
    const other = await seedAdmittedSession(db.pool);
    const app = createApp(httpTestDeps({ pool: db.pool, tzdbVersion: 'fixture-v1' }));
    const root = '/api/v1/memories/account';
    async function call(path: string, actor: typeof owner, body?: unknown, csrf = true) {
      return app.handle(
        new Request(`http://localhost${path}`, {
          method: body === undefined ? 'GET' : 'POST',
          headers: {
            cookie: `better-auth.session_token=${actor.token}`,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            ...(csrf ? { 'x-csrf-token': actor.csrfToken } : {}),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    }
    expect(await (await call(`${root}/settings`, owner)).json()).toMatchObject({
      data: { chat: false, office: false, binding: null },
    });
    const payload = { ...preference, requestId: randomUUID() };
    expect((await call(root, owner, payload, false)).status).toBe(403);
    const created = await call(root, owner, payload);
    expect(created.status).toBe(200);
    const { data } = (await created.json()) as { data: { id: string; revision: number } };
    const path = `${root}/items/${data.id}`;
    expect((await call(path, other)).status).toBe(404);
    expect(await (await call(path, owner)).json()).toMatchObject({
      data: { revisions: [{ fields: preference }] },
    });
    const forgotten = await call(`${path}/forget`, owner, { expectedRevision: data.revision });
    expect(forgotten.status).toBe(200);
    expect((await call(path, owner)).status).toBe(404);
  });

  test('learns only new messages with consent; forgotten sources cannot replay after reauthorization', async () => {
    const { memory, ownerId, botId, conversationId, model } = await fixture();
    let dispatches = 0;
    const factory = transport(preference, 'message', '先讲这版改了什么', () => {
      dispatches++;
    });
    async function accept() {
      const messageId = randomUUID();
      await withTransaction(db.pool, async (client) => {
        await client.query(
          "INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user',$4)",
          [messageId, ownerId, conversationId, sourceChat],
        );
        await enqueueLearningMessage(client, { ownerId, conversationId, messageId });
      });
      return messageId;
    }
    await accept();
    const enabled = await memory.account.saveSettings(ownerId, {
      expectedRevision: 0,
      chat: true,
      office: false,
      model,
    });
    await runAccountMemoryLearning(db.pool, { factory });
    expect(dispatches).toBe(0);
    const messageId = await accept();
    await runAccountMemoryLearning(db.pool, { factory });
    expect(dispatches).toBe(1);
    const query = { ownerId, botId, binding: enabled.binding, query: '客户演示' };
    const learned = (await readSharedMemory(db.pool, query)).entries[0]!;
    expect(learned).toMatchObject(preference);
    const detail = await memory.account.detail(ownerId, learned.id);
    expect(detail.revisions[0]?.evidence).toMatchObject([
      { kind: 'chat', messageId, conversationId },
    ]);
    await memory.account.change(ownerId, learned, null);
    const disabled = await memory.account.saveSettings(ownerId, {
      expectedRevision: enabled.revision,
      chat: false,
      office: false,
      model: null,
    });
    await memory.account.saveSettings(ownerId, {
      expectedRevision: disabled.revision,
      chat: true,
      office: false,
      model,
    });
    await withTransaction(db.pool, (client) =>
      enqueueLearningMessage(client, { ownerId, conversationId, messageId }),
    );
    await runAccountMemoryLearning(db.pool, { factory });
    expect(dispatches).toBe(1);
    expect((await readSharedMemory(db.pool, query)).entries).toEqual([]);
    await expect(memory.account.detail(ownerId, learned.id)).rejects.toMatchObject({
      errorCode: 'NOT_FOUND',
    });
  });

  test('uses exact shared revisions for new Runs without promoting private manual entries', async () => {
    const { memory, ownerId, botId, model } = await fixture();
    await memory.createManual(ownerId, {
      category: 'preference',
      content: '客户演示私有资料',
      idempotencyKey: randomUUID(),
    });
    expect(
      (await readSharedMemoryOverview(db.pool, { ownerId, botId, binding: null })).topics,
    ).toEqual([]);
    const shared = await memory.account.create(ownerId, randomUUID(), preference);
    const grant = await memory.account.saveSettings(ownerId, {
      expectedRevision: 0,
      chat: false,
      office: false,
      model,
    });
    const run = { ownerId, runId: randomUUID() };
    const old = { ownerId, runId: randomUUID() };
    await withTransaction(db.pool, (client) =>
      freezeAccountMemoryForRun(client, {
        ...run,
        botId,
        query: '客户演示',
        binding: grant.binding,
      }),
    );
    expect((await readAccountMemoryForRun(db.pool, run))?.text).toContain(preference.summary);
    expect(await readAccountMemoryForRun(db.pool, old)).toBeNull();
    const next = { ...preference, summary: '客户演示时先讲客户遇到的问题。' };
    await memory.account.change(ownerId, shared, next);
    await expect(readAccountMemoryForRun(db.pool, run)).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
    });
    expect(await withTransaction(db.pool, (client) => hasAccountMemoryForRun(client, run))).toBe(
      true,
    );
    expect(await withTransaction(db.pool, (client) => assertAccountMemoryForRun(client, old))).toBe(
      false,
    );
    expect(
      (
        await readSharedMemory(db.pool, {
          ownerId,
          botId,
          binding: grant.binding,
          query: '客户演示',
        })
      ).entries,
    ).toMatchObject([{ revision: 2, summary: next.summary }]);
    const revokedRun = { ownerId, runId: randomUUID() };
    await withTransaction(db.pool, (client) =>
      freezeAccountMemoryForRun(client, {
        ...revokedRun,
        botId,
        query: '客户演示',
        binding: grant.binding,
      }),
    );
    const revoked = await memory.account.saveSettings(ownerId, {
      expectedRevision: grant.revision,
      chat: false,
      office: false,
      model: null,
    });
    await memory.account.saveSettings(ownerId, {
      expectedRevision: revoked.revision,
      chat: false,
      office: false,
      model,
    });
    await expect(readAccountMemoryForRun(db.pool, revokedRun)).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
    });
    expect(
      await withTransaction(db.pool, (client) => hasAccountMemoryForRun(client, revokedRun)),
    ).toBe(true);
    await updateProvider(db.pool, ownerId, model.provider_id, {
      base_url: 'https://changed.example.test/v1',
    });
    expect(
      (
        await readSharedMemory(db.pool, {
          ownerId,
          botId,
          binding: grant.binding,
          query: '客户演示',
        })
      ).entries,
    ).toEqual([]);
    expect(
      (await readSharedMemory(db.pool, { ownerId, botId, binding: null, query: '客户演示' }))
        .entries,
    ).toMatchObject([{ summary: next.summary }]);
  });

  test('distinguishes unavailable office verification from revocation and never recalls a withdrawn version', async () => {
    const { memory, ownerId, sessionId, botId, model } = await fixture();
    const consent = await memory.account.saveSettings(ownerId, {
      expectedRevision: 0,
      chat: false,
      office: true,
      model,
    });
    const evidence: OfficeEvidence = {
      kind: 'document',
      sourceId: 'office:test:docx',
      version: '7',
      permissionVersion: randomUUID(),
      title: '客户演示准备',
      url: null,
      observedAt: '2026-12-05T00:00:00Z',
      modifiedAt: '2026-12-05T00:00:00Z',
      paragraphs: [
        { id: 'intro', text: '背景。'.repeat(2700) },
        { id: 'para', text: sourceChat },
      ],
    };
    let state: 'eligible' | 'ineligible' | 'unavailable' = 'unavailable';
    const office: OfficeLearning = {
      ...createOfficeLearning(db.pool, null),
      readSourceStamp: async () => 'office-stamp-7',
      listEvidence: async () => {
        if (state === 'unavailable') throw Error('temporary verification loss');
        return state === 'eligible' ? [evidence] : [];
      },
      readEvidence: async () => (state === 'eligible' ? evidence : null),
      verifyEvidence: async () => state,
      verifyLocalEvidence: async () => state !== 'ineligible',
    };
    let dispatches = 0;
    const extraction = transport(preference, 'para', '先讲这版改了什么', () => {
      dispatches++;
    });
    const factory: ModelTransportFactory = async (config) => ({
      ...(await extraction(config)),
      model: async function* (request, tools, signal, authorize) {
        if (
          typeof request.messages[1]?.content === 'string' &&
          request.messages[1].content.includes(sourceChat)
        ) {
          yield* (await extraction(config)).model(request, tools, signal, authorize);
          return;
        }
        await authorize!(() => {});
        yield {
          type: 'complete',
          reply: {
            message: { content: '{"memories":[]}', tool_calls: [] },
            usage: { total_tokens: 12 },
          },
        };
      },
    });
    const query = { ownerId, botId, binding: consent.binding, query: '客户演示' };
    await runAccountMemoryLearning(db.pool, { office, factory });
    expect(dispatches).toBe(0);
    state = 'eligible';
    await db.pool.query(
      'UPDATE account_memory_settings SET office_due_at=now() WHERE owner_id=$1',
      [ownerId],
    );
    await runAccountMemoryLearning(db.pool, { office, factory });
    const { entries } = await readSharedMemory(db.pool, query, office);
    expect(entries).toMatchObject([preference]);
    const { id, revision } = entries[0]!;
    const selection = { ...query, refs: [{ id, revision }] };
    state = 'unavailable';
    expect(await readSharedMemory(db.pool, query, office)).toEqual({
      status: 'partial',
      entries: [],
    });
    const independent = {
      ...evidence,
      sourceId: 'office:separate',
      title: '独立材料',
      paragraphs: [{ id: 'copy', text: '需要两份纸质文件。' }],
    };
    const svc = createProactiveService(
      db.pool,
      {
        ...office,
        listEvidence: async () => [independent],
        verifyEvidence: async (_owner, ref) =>
          ref.sourceId === independent.sourceId ? 'eligible' : state,
        verifyLocalSourceStamps: async () => true,
      },
      {
        readBinding: async () => consent.binding,
        infer: async (_pool, input) => {
          expect(input.material).not.toContain(preference.summary);
          expect(input.material).not.toContain(preference.title);
          const material = JSON.parse(input.material);
          if (material.drafts) return JSON.stringify({ verified: [material.drafts[0].index] });
          return JSON.stringify({
            decisions: [
              {
                key: 'independent',
                anchor: 0,
                botId,
                action: 'prepare',
                title: '准备文件',
                whyNow: '办理前备齐',
                summary: '打印两份',
                delivery: 'brief',
                affectsDeadline: false,
                material: true,
                deadline: null,
                reviewAt: null,
                waitingFor: null,
                draft: '打印两份纸质文件。',
                citations: [{ source: 0, paragraph: 0 }],
              },
            ],
          });
        },
      },
    );
    const actor = { ownerId, sessionId };
    await svc.saveSettings(actor, {
      destination: consent.binding,
      policy: {
        enabled: true,
        document: true,
        memory: true,
        calendar: false,
        draft: true,
        ordinary: 'evening',
        channel: 'along',
      },
    });
    await svc.tick();
    const { rows } = await db.pool.query(
      'SELECT id, draft_revision FROM proactive_matters WHERE owner_id=$1',
      [ownerId],
    );
    expect(rows).toHaveLength(1);
    const draft = await svc.download(actor, rows[0].id, rows[0].draft_revision);
    expect(draft).toContain('需要两份纸质文件。');
    expect(draft).not.toContain(preference.summary);
    await expect(verifySharedMemory(db.pool, selection, office)).rejects.toMatchObject({
      errorCode: 'NOT_READY',
    });
    state = 'ineligible';
    expect(await readSharedMemory(db.pool, query, office)).toEqual({
      status: 'available',
      entries: [],
    });
    await expect(verifySharedMemory(db.pool, selection, office)).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
    });
    expect(dispatches).toBe(1);
    const disabled = await memory.account.saveSettings(ownerId, {
      expectedRevision: consent.revision,
      chat: false,
      office: false,
      model: null,
    });
    await memory.account.saveSettings(ownerId, {
      expectedRevision: disabled.revision,
      chat: false,
      office: true,
      model,
    });
    state = 'eligible';
    evidence.permissionVersion = randomUUID();
    await runAccountMemoryLearning(db.pool, { office, factory });
    expect((await readSharedMemory(db.pool, query, office)).entries).toEqual([]);
    expect(dispatches).toBe(1);
  });
});
