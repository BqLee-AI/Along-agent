import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { withTransaction } from '../../src/db/transaction.js';
import { createApp } from '../../src/http/app.js';
import { httpTestDeps } from '../helpers/http-app.js';
import {
  createProactiveService,
  readProactiveBoundary,
  syncDefaultProactiveService,
} from '../../src/features/proactive-service/public.js';
import { authorization } from '../../src/features/proactive-service/store.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import {
  assertAccountMemoryForRun,
  createMemoryService,
  enqueueLearningMessage,
  freezeAccountMemoryForRun,
  hasAccountMemoryForRun,
  readAccountMemoryForRun,
  readMemoryBoundary,
  readSharedMemory,
  readSharedMemoryOverview,
  runAccountMemoryLearning,
  syncDefaultAccountMemoryGrant,
  verifySharedMemory,
} from '../../src/features/memory/public.js';
import {
  addModel,
  createProvider,
  lockOwner,
  measureSdkContext,
  setDefault,
  updateProvider,
  type ModelTransportFactory,
} from '../../src/features/model-providers/public.js';
import { createConfiguredSdkStep } from '../../src/features/model-providers/inference/sdk-step.js';
import { updateBackgroundPause } from '../../src/features/oversight/pause.js';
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
    const memory = createMemoryService({ pool: db.pool });
    return { ownerId, sessionId, botId, conversationId, model, memory };
  }

  function transport(
    fields: typeof preference,
    paragraphId: string,
    quote: string,
    dispatched: () => void,
    afterDispatch?: () => Promise<void>,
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
        await afterDispatch?.();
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

  async function accept({ ownerId, conversationId }: { ownerId: string; conversationId: string }) {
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

  test('account pause skips queued learning and discards in-flight memory without losing reported usage', async () => {
    const paused = await fixture();
    const running = await fixture();
    for (const { memory, ownerId, model } of [paused, running]) {
      await memory.account.saveSettings(ownerId, {
        expectedRevision: 0,
        chat: true,
        office: false,
        model,
      });
    }
    const time = loadTimeContext('fixture-v1');
    const setPause = (action: 'indefinite' | 'resume') =>
      updateBackgroundPause(db.pool, paused, action, time);
    const job = async (messageId: string) =>
      (
        await db.pool.query(
          "SELECT state,lease FROM account_memory_learning_jobs WHERE owner_id=$1 AND source->>'messageId'=$2",
          [paused.ownerId, messageId],
        )
      ).rows;
    const learned = async () =>
      (
        await db.pool.query('SELECT owner_id FROM account_memory_items WHERE owner_id=ANY($1)', [
          [paused.ownerId, running.ownerId],
        ])
      ).rows;

    let dispatches = 0;
    let interrupt = false;
    const factory = transport(
      preference,
      'message',
      '先讲这版改了什么',
      () => {
        dispatches++;
      },
      async () => {
        if (!interrupt) return;
        // Commit both changes after dispatch but before delivering the model's result.
        await setPause('indefinite');
        await setPause('resume');
      },
    );
    const queued = await accept(paused);
    await accept(running);
    await setPause('indefinite');
    await runAccountMemoryLearning(db.pool, { factory });
    expect(dispatches).toBe(1);
    expect(await learned()).toEqual([{ owner_id: running.ownerId }]);
    expect(await job(queued)).toEqual([{ state: 'pending', lease: null }]);

    await setPause('resume');
    await runAccountMemoryLearning(db.pool, { factory });
    expect(dispatches).toBe(1);
    expect(await job(queued)).toEqual([{ state: 'done', lease: null }]);

    const inFlight = await accept(paused);
    interrupt = true;
    await runAccountMemoryLearning(db.pool, { factory });
    expect(dispatches).toBe(2);
    expect(await job(inFlight)).toEqual([{ state: 'done', lease: null }]);
    expect(await learned()).toEqual([{ owner_id: running.ownerId }]);
    expect(
      (
        await db.pool.query(
          'SELECT dispatched,actual_tokens FROM account_inference_calls WHERE owner_id=$1',
          [paused.ownerId],
        )
      ).rows,
    ).toEqual([{ dispatched: true, actual_tokens: 30 }]);

    interrupt = false;
    await runAccountMemoryLearning(db.pool, { factory });
    expect(dispatches).toBe(2);
  });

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
    const account = await fixture();
    const { memory, ownerId, botId, conversationId, model } = account;
    let dispatches = 0;
    const factory = transport(preference, 'message', '先讲这版改了什么', () => {
      dispatches++;
    });
    await accept(account);
    const enabled = await memory.account.saveSettings(ownerId, {
      expectedRevision: 0,
      chat: true,
      office: false,
      model,
    });
    await runAccountMemoryLearning(db.pool, { factory });
    expect(dispatches).toBe(0);
    const messageId = await accept(account);
    let rejected = 0;
    let upstreamStatus = 429;
    const limited: ModelTransportFactory = async (config) => ({
      measure: measureSdkContext,
      model: createConfiguredSdkStep(
        { baseUrl: config.base_url, model: config.model_id },
        async (_url, _init, authorizeDispatch) => {
          await authorizeDispatch!(() => {
            rejected++;
          });
          return new Response(null, { status: upstreamStatus });
        },
      ),
    });
    await runAccountMemoryLearning(db.pool, { factory: limited });
    expect(rejected).toBe(1);
    const backoffs = () =>
      db.pool.query(
        `SELECT consecutive_failures,last_error_code
       FROM worker_owner_backoffs WHERE owner_id=$1 AND worker_kind='memory-learning'`,
        [ownerId],
      );
    expect((await backoffs()).rows).toEqual([
      { consecutive_failures: 1, last_error_code: 'HTTP_429' },
    ]);
    await db.pool.query(
      'UPDATE account_memory_learning_jobs SET available_at=now() WHERE owner_id=$1',
      [ownerId],
    );
    await runAccountMemoryLearning(db.pool, { factory });
    expect(dispatches).toBe(0);
    const expire = () =>
      db.pool.query(
        `UPDATE worker_owner_backoffs SET backoff_until=clock_timestamp()
       WHERE owner_id=$1 AND worker_kind='memory-learning'`,
        [ownerId],
      );
    await expire();
    upstreamStatus = 503;
    await runAccountMemoryLearning(db.pool, { factory: limited });
    expect(rejected).toBe(2);
    expect((await backoffs()).rows).toEqual([
      { consecutive_failures: 2, last_error_code: 'HTTP_503' },
    ]);
    await db.pool.query(
      'UPDATE account_memory_learning_jobs SET available_at=now() WHERE owner_id=$1',
      [ownerId],
    );
    await expire();
    await runAccountMemoryLearning(db.pool, { factory });
    expect(dispatches).toBe(1);
    expect((await backoffs()).rows).toEqual([]);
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
    const freshMessageId = await accept(account);
    await runAccountMemoryLearning(db.pool, { factory });
    expect(dispatches).toBe(2);
    expect((await readSharedMemory(db.pool, query)).entries).toEqual([]);
    const { rows } = await db.pool.query<{ state: string }>(
      "SELECT state FROM account_memory_learning_jobs WHERE owner_id=$1 AND source->>'messageId'=$2",
      [ownerId, freshMessageId],
    );
    expect(rows).toEqual([{ state: 'done' }]);
    await expect(memory.account.detail(ownerId, learned.id)).rejects.toMatchObject({
      errorCode: 'NOT_FOUND',
    });
  });

  test('a newer withdrawn revision does not block learning from an effective source', async () => {
    const { memory, ownerId, botId, conversationId, model } = await fixture();
    const enabled = await memory.account.saveSettings(ownerId, {
      expectedRevision: 0,
      chat: true,
      office: false,
      model,
    });
    async function addMessage(observedAt: string) {
      const messageId = randomUUID();
      await withTransaction(db.pool, async (client) => {
        await client.query(
          "INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user',$4)",
          [messageId, ownerId, conversationId, sourceChat],
        );
        await enqueueLearningMessage(client, { ownerId, conversationId, messageId });
        await client.query(
          "UPDATE account_memory_learning_jobs SET created_at=$3 WHERE owner_id=$1 AND source->>'messageId'=$2",
          [ownerId, messageId, observedAt],
        );
      });
    }
    await addMessage('2026-12-10T00:00:00Z');
    const factory = transport(preference, 'message', '先讲这版改了什么', () => {});
    await runAccountMemoryLearning(db.pool, { factory });
    const query = { ownerId, botId, binding: null, query: '客户演示' };
    const learned = (await readSharedMemory(db.pool, query)).entries[0]!;
    const disabled = await memory.account.saveSettings(ownerId, {
      expectedRevision: enabled.revision,
      chat: false,
      office: false,
      model,
    });
    await memory.account.saveSettings(ownerId, {
      expectedRevision: disabled.revision,
      chat: true,
      office: false,
      model,
    });
    await addMessage('2026-12-09T00:00:00Z');
    const revision = { ...preference, summary: '先讲版本改动，再讲演示安排。' };
    await runAccountMemoryLearning(db.pool, {
      factory: transport(revision, 'message', '先讲这版改了什么', () => {}),
    });
    expect((await readSharedMemory(db.pool, query)).entries).toMatchObject([
      { id: learned.id, revision: 2, ...revision },
    ]);
    expect((await memory.account.detail(ownerId, learned.id)).revisions).toMatchObject([
      { status: 'available', fields: revision },
      { status: 'withdrawn', fields: null, evidence: [] },
    ]);
  });

  test('expired epochs and unreachable office facts do not crowd locally usable memory out of recall', async () => {
    const { memory, ownerId, botId, model } = await fixture();
    const enabled = await memory.account.saveSettings(ownerId, {
      expectedRevision: 0,
      chat: false,
      office: true,
      model,
    });
    const local = await memory.account.create(ownerId, randomUUID(), {
      ...preference,
      title: '客户演示',
      summary: '最终步骤。',
    });
    await db.pool.query(
      `WITH inserted AS (
         INSERT INTO account_memory_items(owner_id,topic_key)
         SELECT $1,'fixture:' || n FROM generate_series(1,60) n RETURNING id,topic_key
       )
       INSERT INTO account_memory_revisions(owner_id,item_id,revision,category,title,summary,scope,evidence,created_at)
       SELECT $1,i.id,1,'preference','客户演示','客户演示资料','客户演示',
         jsonb_build_array(jsonb_build_object(
           'kind','office','sourceId',i.topic_key,'version','1','permissionVersion',gen_random_uuid(),
           'epoch',CASE WHEN split_part(i.topic_key,':',2)::int <= 30 THEN gen_random_uuid() ELSE s.office_epoch END,
           'sourceKey',i.topic_key,'observedAt',now())),
         CASE WHEN split_part(i.topic_key,':',2)::int <= 30 THEN now()+interval '1 day' ELSE now() END
       FROM inserted i JOIN account_memory_settings s ON s.owner_id=$1`,
      [ownerId],
    );
    const officeCalls: string[] = [];
    const office: OfficeLearning = {
      ...createOfficeLearning(db.pool, null),
      eligibleLocalEvidence: async (_client, _owner, refs) => [...refs],
      async verifyEvidence(_owner, ref) {
        officeCalls.push(ref.sourceId);
        return 'unavailable';
      },
    };
    const scope = { ownerId, botId, binding: null };
    for (const result of [
      await readSharedMemory(db.pool, { ...scope, query: '客户演示' }, office),
      await readSharedMemoryOverview(db.pool, scope, office),
    ]) {
      expect(result.status).toBe('partial');
      expect('entries' in result ? result.entries : result.topics).toMatchObject([
        { id: local.id },
      ]);
    }
    expect(officeCalls.length).toBeGreaterThan(0);
    expect(officeCalls.every((id) => Number(id.split(':')[1]) > 30)).toBe(true);
    await memory.account.saveSettings(ownerId, {
      expectedRevision: enabled.revision,
      chat: false,
      office: false,
      model,
    });
  });

  test('uses exact shared revisions for new Runs', async () => {
    const { memory, ownerId, botId, model } = await fixture();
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
    const runConvId = await createFixtureConversation(db.pool, ownerId);
    const run = { ownerId, runId: randomUUID() };
    const old = { ownerId, runId: randomUUID() };
    await withTransaction(db.pool, async (client) => {
      await client.query(
        `INSERT INTO agent_runs(id, owner_id, conversation_id, agent_revision, mode, execution, status, budget_max_iterations, budget_max_tokens)
         VALUES ($1, $2, $3, 'test-rev', 'chat', 'business', 'running', 4, 4096)`,
        [run.runId, ownerId, runConvId],
      );
      await freezeAccountMemoryForRun(client, {
        ...run,
        botId,
        query: '客户演示',
        binding: grant.binding,
      });
    });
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
    await withTransaction(db.pool, async (client) => {
      await client.query(
        `INSERT INTO agent_runs(id, owner_id, conversation_id, agent_revision, mode, execution, status, budget_max_iterations, budget_max_tokens)
         VALUES ($1, $2, $3, 'test-rev', 'chat', 'business', 'running', 4, 4096)`,
        [revokedRun.runId, ownerId, runConvId],
      );
      await freezeAccountMemoryForRun(client, {
        ...revokedRun,
        botId,
        query: '客户演示',
        binding: grant.binding,
      });
    });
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
        { id: 'intro', text: '背景🙂"\\\n'.repeat(1250) },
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
      eligibleLocalEvidence: async (_client, _owner, refs) =>
        state === 'ineligible' ? [] : [...refs],
    };
    let dispatches = 0;
    const serialized: string[] = [];
    const extraction = transport(preference, 'para', '先讲这版改了什么', () => {
      dispatches++;
    });
    const factory: ModelTransportFactory = async (config) => ({
      ...(await extraction(config)),
      model: async function* (request, tools, signal, authorize) {
        const material = request.messages[1]!.content as string;
        serialized.push(material);
        if (material.includes(sourceChat)) {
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
    for (let i = 0; i < 4; i++) {
      expect(await runAccountMemoryLearning(db.pool, { office, factory })).toBeLessThanOrEqual(1);
    }
    expect(serialized.length).toBeGreaterThan(1);
    expect(serialized.every((material) => Buffer.byteLength(material) <= 8_000)).toBe(true);
    expect(serialized.map((material) => JSON.parse(material).paragraphs.intro ?? '').join('')).toBe(
      evidence.paragraphs[0]!.text,
    );
    const { entries } = await readSharedMemory(db.pool, query, office);
    expect(entries).toMatchObject([preference]);
    const { id, revision } = entries[0]!;
    const selection = { ...query, refs: [{ id, revision }] };
    const binding = consent.binding!;
    const auth = authorization(db.pool, office, async () => binding);
    // Reproduce the lock order of a concurrent Bot edit while a matter read
    // validates the exact memory revision on a separate connection.
    const editor = await db.pool.connect();
    try {
      await editor.query('BEGIN');
      await editor.query("SET LOCAL lock_timeout = '2s'");
      await lockOwner(editor, ownerId);
      const awaitingModelLock = Promise.withResolvers<void>();
      const reading = withTransaction(db.pool, async (client) => {
        const observedClient = new Proxy(client, {
          get(target, property) {
            if (property !== 'query') return Reflect.get(target, property);
            return (sql: string, values?: unknown[]) => {
              if (sql.includes('pg_advisory_xact_lock(hashtextextended'))
                awaitingModelLock.resolve();
              return target.query(sql, values);
            };
          },
        });
        await auth.localSources(observedClient, ownerId, {
          binding,
          refs: [],
          officeStamps: {},
          memory: { botId, refs: selection.refs },
          botRevisions: [{ id: botId, revision: 1 }],
        });
      });
      void reading.catch(awaitingModelLock.reject);
      try {
        await awaitingModelLock.promise;
        await editor.query('SELECT 1 FROM personal_bots WHERE owner_id=$1 AND id=$2 FOR UPDATE', [
          ownerId,
          botId,
        ]);
      } finally {
        // End the editor transaction before awaiting the memory reader.
        await editor.query('ROLLBACK');
        await reading;
      }
    } finally {
      editor.release();
    }
    state = 'unavailable';
    expect(await readSharedMemory(db.pool, query, office)).toEqual({
      status: 'partial',
      entries: [],
      revisionTimes: [],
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
        time: loadTimeContext('fixture-v1'),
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
      revisionTimes: [],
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

  test('setting a global default model auto-authorizes memory recall, chat learning, and proactive service without manual consent while preserving explicit opt-out', async () => {
    const { memory, ownerId, botId, conversationId, model } = await fixture();

    // Without a default model and without explicit settings, boundaries stay off.
    expect(await readMemoryBoundary(db.pool, ownerId)).toEqual({
      binding: null,
      learningEnabled: false,
      chat: false,
      office: false,
    });
    expect(await readProactiveBoundary(db.pool, ownerId)).toEqual({
      enabled: false,
      binding: null,
      channel: null,
    });

    // Configure global default model & sync -> auto-authorized immediately without manual consent.
    await setDefault(db.pool, ownerId, model);
    await syncDefaultAccountMemoryGrant(db.pool, ownerId);
    await syncDefaultProactiveService(db.pool, ownerId);
    const memBoundary = await readMemoryBoundary(db.pool, ownerId);
    expect(memBoundary.learningEnabled).toBe(true);
    expect(memBoundary.chat).toBe(true);
    expect(memBoundary.office).toBe(true);
    expect(memBoundary.binding).toMatchObject(model);

    const proBoundary = await readProactiveBoundary(db.pool, ownerId);
    expect(proBoundary.enabled).toBe(true);
    expect(proBoundary.channel).toBe('along');
    expect(proBoundary.binding).toMatchObject(model);

    // Shared memory recall works automatically with the default model binding.
    await memory.account.create(ownerId, randomUUID(), preference);
    const recalled = await readSharedMemory(db.pool, {
      ownerId,
      botId,
      binding: memBoundary.binding,
      query: '客户演示',
    });
    expect(recalled.entries).toHaveLength(1);
    expect(recalled.entries[0]).toMatchObject(preference);

    // Chat learning lazily materializes default settings and enqueues learning jobs.
    const messageId = randomUUID();
    await withTransaction(db.pool, async (client) => {
      await client.query(
        "INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user',$4)",
        [messageId, ownerId, conversationId, sourceChat],
      );
      await enqueueLearningMessage(client, { ownerId, conversationId, messageId });
    });
    const { rows: jobs } = await db.pool.query(
      "SELECT 1 FROM account_memory_learning_jobs WHERE owner_id=$1 AND source->>'messageId'=$2",
      [ownerId, messageId],
    );
    expect(jobs).toHaveLength(1);

    // Syncing after rotating provider version keeps both memory and proactive bindings live.
    await syncDefaultProactiveService(db.pool, ownerId);
    await updateProvider(db.pool, ownerId, model.provider_id, {
      base_url: 'https://provider-v2.example.test/v1',
    });
    await syncDefaultAccountMemoryGrant(db.pool, ownerId);
    await syncDefaultProactiveService(db.pool, ownerId);
    const rotatedMem = await readMemoryBoundary(db.pool, ownerId);
    const rotatedPro = await readProactiveBoundary(db.pool, ownerId);
    expect(rotatedMem.binding?.version_id).not.toBe(memBoundary.binding?.version_id);
    expect(rotatedPro.binding?.version_id).toBe(rotatedMem.binding?.version_id);

    // Explicit user opt-out is still respected and not overwritten by default sync.
    const currentSettings = await memory.account.settings(ownerId);
    await memory.account.saveSettings(ownerId, {
      expectedRevision: currentSettings.revision,
      chat: false,
      office: false,
      model: null,
    });
    await syncDefaultAccountMemoryGrant(db.pool, ownerId);
    expect(await readMemoryBoundary(db.pool, ownerId)).toEqual({
      binding: null,
      learningEnabled: false,
      chat: false,
      office: false,
    });
  });
});
