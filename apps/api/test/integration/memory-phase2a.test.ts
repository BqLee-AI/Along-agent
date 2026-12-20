import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createRunDriver } from '../../src/agent/execution/driver/driver.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { withOwnerTransaction } from '../../src/db/transaction.js';
import {
  conversationMemorySources,
  createContextPolicy,
} from '../../src/features/conversations/public.js';
import {
  assertAccountMemoryScopeForRun,
  createMemoryService,
  freezeAccountMemoryForRun,
  readAccountMemoryForRun,
  syncDefaultAccountMemoryGrant,
  validateMemoryRevisions,
} from '../../src/features/memory/public.js';
import type { RecallOffice } from '../../src/features/memory/account-evidence.js';
import {
  addModel,
  createProvider,
  measureSdkContext,
  resolveSelection,
  setDefault,
  updateProvider,
  type ModelTransportFactory,
} from '../../src/features/model-providers/public.js';
import { loadTimeContext } from '../../src/features/time/public.js';
import { createApp } from '../../src/http/app.js';
import { createFixtureConversation, seedPersonalBot } from '../helpers/bot-conversation.js';
import { httpTestDeps } from '../helpers/http-app.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

(databaseUrl ? describe : describe.skip)('Phase 2A unified memory recall and disclosure scope', () => {
  let db: IntegrationDatabase;
  beforeAll(async () => {
    db = await createIntegrationDatabase();
  });
  afterAll(async () => {
    await db?.close();
  });

  async function waitTerminal(ownerId: string, runId: string) {
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      const { rows } = await db.pool.query<{ status: string }>(
        'SELECT status FROM agent_runs WHERE id=$1 AND owner_id=$2',
        [runId, ownerId],
      );
      if (rows[0] && rows[0].status !== 'running') return rows[0].status;
      await delay(25);
    }
    throw new Error('run timed out');
  }

  test('unified recall merges both stores, deduplicates refs, separates recent background, and isolates owners', async () => {
    const owner = await seedAdmittedSession(db.pool);
    const foreign = await seedAdmittedSession(db.pool);
    const memory = createMemoryService({ pool: db.pool, sources: conversationMemorySources });

    const noteOnly = await memory.createManual(owner.userId, {
      category: 'project',
      content: 'UNIFIED-NOTE-4101 合同条款核对完成。',
      idempotencyKey: randomUUID(),
    });
    const accOnly = await memory.account.create(
      owner.userId,
      randomUUID(),
      {
        category: 'preference',
        title: 'UNIFIED-ACC-4202',
        scope: '研发协作规范',
        summary: 'UNIFIED-ACC-4202 代码评审默认先看安全边界。',
      },
      { disclosureScope: 'work_preference' },
    );

    // Same exact factual text in both stores -> single display item carrying both authoritative refs
    const sharedText = 'UNIFIED-DUP-4303 每周五下午同步周报。';
    const dupNote = await memory.createManual(owner.userId, {
      category: 'project',
      content: sharedText,
      idempotencyKey: randomUUID(),
    });
    const dupAcc = await memory.account.create(owner.userId, randomUUID(), {
      category: 'responsibility',
      title: '周报同步',
      scope: 'UNIFIED-DUP-4303',
      summary: sharedText,
    });

    // Foreign owner entry with identical identifier must never leak
    await memory.createManual(foreign.userId, {
      category: 'project',
      content: 'UNIFIED-NOTE-4101 跨租户机密不应出现。',
      idempotencyKey: randomUUID(),
    });

    // Stopped note & forgotten account memory must never appear
    const stopped = await memory.createManual(owner.userId, {
      category: 'preference',
      content: 'UNIFIED-STOPPED-4404 不应被召回。',
      idempotencyKey: randomUUID(),
    });
    await memory.stopRecall(owner.userId, stopped.id, stopped.revision);
    const forgotten = await memory.account.create(owner.userId, randomUUID(), {
      category: 'preference',
      title: 'UNIFIED-FORGOTTEN-4405',
      scope: '已遗忘',
      summary: 'UNIFIED-FORGOTTEN-4405 不应被召回。',
    });
    await memory.account.change(owner.userId, forgotten, null);

    // 1. Cross-store hits via service
    const resNote = await memory.searchUnified(owner.userId, { query: 'UNIFIED-NOTE-4101' });
    expect(resNote.items).toHaveLength(1);
    expect(resNote.items[0]?.ref).toEqual({
      store: 'note',
      id: noteOnly.id,
      revision: noteOnly.revision,
    });
    expect(resNote.items[0]?.matchKind).toBe('exact_id');

    const resAcc = await memory.searchUnified(owner.userId, { query: 'UNIFIED-ACC-4202' });
    expect(resAcc.items).toHaveLength(1);
    expect(resAcc.items[0]?.ref).toEqual({
      store: 'account',
      id: accOnly.id,
      revision: accOnly.revision,
    });
    expect(resAcc.items[0]?.disclosureScope).toBe('work_preference');

    // 2. Deduplication preserves both authoritative refs even when limit=1 AND the note
    //    duplicate is buried behind 6 newer same-identifier notes outside fetchLimit (P1-1).
    await db.pool.query('UPDATE r3_memories SET updated_at=$1 WHERE id=$2', [
      '2026-01-01T00:00:00Z',
      dupNote.id,
    ]);
    for (let i = 0; i < 6; i++) {
      const competitor = await memory.createManual(owner.userId, {
        category: 'project',
        content: `UNIFIED-DUP-4303 干扰说明 #${i + 1}`,
        idempotencyKey: randomUUID(),
      });
      await db.pool.query('UPDATE r3_memories SET updated_at=$1 WHERE id=$2', [
        new Date(Date.parse('2026-12-01T00:00:00Z') + i * 60_000).toISOString(),
        competitor.id,
      ]);
    }
    await db.pool.query(
      'UPDATE account_memory_revisions SET created_at=$1 WHERE owner_id=$2 AND item_id=$3 AND revision=$4',
      ['2026-12-15T00:00:00Z', owner.userId, dupAcc.id, dupAcc.revision],
    );
    const resDup = await memory.searchUnified(owner.userId, {
      query: 'UNIFIED-DUP-4303',
      limit: 1,
    });
    expect(resDup.items).toHaveLength(1);
    expect(resDup.items[0]?.refs).toHaveLength(2);
    expect(resDup.items[0]?.refs).toContainEqual({
      store: 'note',
      id: dupNote.id,
      revision: dupNote.revision,
    });
    expect(resDup.items[0]?.refs).toContainEqual({
      store: 'account',
      id: dupAcc.id,
      revision: dupAcc.revision,
    });

    // 3. No-answer query returns empty `items` (never pollutes `items` with recent fallback)
    const noHit = await memory.searchUnified(owner.userId, { query: '完全不存在的宇宙飞船型号' });
    expect(noHit.items).toEqual([]);
    expect(noHit.recentBackground).toEqual([]);

    // 4. Explicit `includeRecentBackground` keeps recent context strictly separated from `items`
    const withBg = await memory.searchUnified(owner.userId, {
      query: '完全不存在的宇宙飞船型号',
      includeRecentBackground: true,
    });
    expect(withBg.items).toEqual([]);
    expect(withBg.recentBackground.length).toBeGreaterThan(0);
    expect(withBg.recentBackground.every((item) => item.matchKind === 'recent_context')).toBe(true);

    // 5. Stopped & forgotten entries stay strictly excluded
    expect(
      (await memory.searchUnified(owner.userId, { query: 'UNIFIED-STOPPED-4404' })).items,
    ).toEqual([]);
    expect(
      (await memory.searchUnified(owner.userId, { query: 'UNIFIED-FORGOTTEN-4405' })).items,
    ).toEqual([]);

    // 6. HTTP GET /api/v1/memories/search respects stores & disclosureScope filters
    const app = createApp(httpTestDeps({ pool: db.pool, tzdbVersion: 'fixture-v1' }));
    const httpRes = await app.handle(
      new Request(
        'http://local.test/api/v1/memories/search?q=UNIFIED-ACC-4202&stores=account&disclosureScope=work_preference',
        { headers: { cookie: `better-auth.session_token=${owner.token}` } },
      ),
    );
    expect(httpRes.status).toBe(200);
    const json = (await httpRes.json()) as {
      data: {
        items: Array<{ ref: { store: string; id: string }; disclosureScope: string }>;
        omittedStores: Array<{ store: string; reason: string }>;
      };
    };
    expect(json.data.items).toHaveLength(1);
    expect(json.data.items[0]).toMatchObject({
      ref: { store: 'account', id: accOnly.id },
      disclosureScope: 'work_preference',
    });
    expect(json.data.omittedStores).toEqual([{ store: 'note', reason: 'policy_blocked' }]);

    // Reject duplicate query params consistently with GET /api/v1/memories
    const dupParamRes = await app.handle(
      new Request('http://local.test/api/v1/memories/search?q=a&q=b', {
        headers: { cookie: `better-auth.session_token=${owner.token}` },
      }),
    );
    expect(dupParamRes.status).toBe(400);

    // 7. Unified recentBackground enforces live office verification (NEW-P1-1)
    const officeOwner = await seedAdmittedSession(db.pool);
    const { id: offProv } = await createProvider(db.pool, officeOwner.userId, 'Office Bg Prov');
    await updateProvider(db.pool, officeOwner.userId, offProv, { base_url: 'https://bg.test/v1' });
    await addModel(db.pool, officeOwner.userId, offProv, 'bg-model');
    await memory.account.saveSettings(officeOwner.userId, {
      expectedRevision: 0,
      chat: false,
      office: true,
      model: { provider_id: offProv, model_id: 'bg-model' },
    });
    const { rows: [officeSet] } = await db.pool.query<{ office_epoch: string }>(
      'SELECT office_epoch FROM account_memory_settings WHERE owner_id=$1',
      [officeOwner.userId],
    );
    const officeItemId = randomUUID();
    await db.pool.query(
      `INSERT INTO account_memory_items(id, owner_id, topic_key, current_revision, forgotten)
       VALUES ($1, $2, 'office:bg-test', 1, false)`,
      [officeItemId, officeOwner.userId],
    );
    await db.pool.query(
      `INSERT INTO account_memory_revisions(owner_id, item_id, revision, category, title, summary, scope, disclosure_scope, evidence)
       VALUES ($1, $2, 1, 'project', '机密办公纪要', '机密办公结论不应绕过实时核验', '项目背景', 'private_readonly', $3)`,
      [
        officeOwner.userId,
        officeItemId,
        JSON.stringify([
          {
            kind: 'office',
            sourceId: 'doc-bg-1',
            version: 'v1',
            permissionVersion: 'p1',
            epoch: officeSet!.office_epoch,
            sourceKey: 'office:doc-bg-1:v1:p1',
            observedAt: new Date().toISOString(),
          },
        ]),
      ],
    );
    const makeMockOffice = (status: 'eligible' | 'ineligible' | 'unavailable'): RecallOffice => ({
      eligibleLocalEvidence: async (_client, _owner, docs) => [...docs],
      verifyLocalEvidence: async () => true,
      verifyEvidence: async () => status,
    });
    const bgIneligible = await memory.searchUnified(officeOwner.userId, {
      query: '不存在的词',
      allowedStores: ['account'],
      includeRecentBackground: true,
      office: makeMockOffice('ineligible'),
    });
    expect(bgIneligible.recentBackground).toEqual([]);
    const bgUnavailable = await memory.searchUnified(officeOwner.userId, {
      query: '不存在的词',
      allowedStores: ['account'],
      includeRecentBackground: true,
      office: makeMockOffice('unavailable'),
    });
    expect(bgUnavailable.recentBackground).toEqual([]);
    expect(bgUnavailable.completeness).toBe('incomplete');
  });

  test('tool-capable runs receive work_preference without stripping tools while isolating private_readonly and enforcing downgrade revocation', async () => {
    const { userId: ownerId, sessionId } = await seedAdmittedSession(db.pool);
    const { id: provider_id } = await createProvider(db.pool, ownerId, 'Phase 2A Provider');
    await updateProvider(db.pool, ownerId, provider_id, { base_url: 'https://p2a.example.test/v1' });
    const model = { provider_id, model_id: 'p2a-model' };
    await addModel(db.pool, ownerId, provider_id, model.model_id);

    const memory = createMemoryService({ pool: db.pool, sources: conversationMemorySources });
    await memory.account.saveSettings(ownerId, {
      expectedRevision: 0,
      chat: false,
      office: false,
      model,
    });

    const workPrefMarker = 'WORK-PREF-先讲版本变化再讲收益';
    const privateMarker = 'PRIVATE-SECRET-合同底价九折';
    const workPref = await memory.account.create(
      ownerId,
      randomUUID(),
      {
        category: 'preference',
        title: '客户演示风格',
        scope: '客户演示',
        summary: `客户演示统一遵循 ${workPrefMarker}。`,
      },
      { disclosureScope: 'work_preference' },
    );
    await memory.account.create(ownerId, randomUUID(), {
      category: 'project',
      title: '客户演示内部底价',
      scope: '客户演示',
      summary: `内部敏感底线：${privateMarker}。`,
    });

    // DB constraint must reject office-evidenced revisions marked as work_preference.
    await expect(
      db.pool.query(
        `INSERT INTO account_memory_revisions(owner_id,item_id,revision,category,title,summary,scope,disclosure_scope,evidence)
         VALUES ($1,$2,99,'project','office','office fact','scope','work_preference','[{"kind":"office","sourceId":"doc1"}]'::jsonb)`,
        [ownerId, workPref.id],
      ),
    ).rejects.toThrow();

    let seenWorkPrefMessage = '';
    let seenAccountMessage = '';
    let seenTools: string[] = [];
    const modelTransport: ModelTransportFactory = async () => ({
      measure: measureSdkContext,
      model: async function* (request, tools, _signal, authorize) {
        seenTools = tools.map((t) => t.name);
        const wp = request.messages.find(
          (m) =>
            typeof m.content === 'string' && m.content.startsWith('{"work_preference_memory":'),
        );
        const ac = request.messages.find(
          (m) => typeof m.content === 'string' && m.content.startsWith('{"account_memory":'),
        );
        seenWorkPrefMessage = wp ? String(wp.content) : '';
        seenAccountMessage = ac ? String(ac.content) : '';
        await authorize?.(() => {});
        yield {
          type: 'complete',
          reply: {
            message: {
              content: null,
              tool_calls: [
                {
                  id: 'finish_wp',
                  type: 'function',
                  function: {
                    name: 'finish_goal',
                    arguments: JSON.stringify({
                      status: 'completed',
                      outcomes: [{ description: 'done', status: 'achieved', receipt_refs: [] }],
                      clarification: null,
                      answer: '已完成查询。',
                    }),
                  },
                },
              ],
            },
            usage: { total_tokens: 20 },
          },
        };
      },
    });

    const driver = createRunDriver(db.pool);
    try {
      const conversationId = await createFixtureConversation(db.pool, ownerId, {
        modelSelection: model,
      });
      const started = await startConversationRun(
        {
          pool: db.pool,
          runDriver: driver,
          timeContext: loadTimeContext('fixture-v1'),
          modelTransport,
          harness: {
            maxIterations: 4,
            maxTokens: 8000,
            contextPolicy: createContextPolicy({ completionCap: 512, model: model.model_id }),
          },
        },
        ownerId,
        randomUUID(),
        {
          conversation_id: conversationId,
          execution: 'harness',
          authorization_revision: 'delegation/1',
          raw_text: '按我平时的客户演示习惯，帮我查找一下最新行业数据',
        },
        randomUUID(),
        sessionId,
      );
      expect(await waitTerminal(ownerId, started.runId)).toBe('done');

      // Work preference delivered, private secret strictly excluded, business tools retained!
      expect(seenWorkPrefMessage).toContain(workPrefMarker);
      expect(seenWorkPrefMessage).not.toContain(privateMarker);
      expect(seenAccountMessage).toBe('');
      expect(seenTools).toContain('learn_docs_search');
      expect(seenTools).toContain('remember_memory');

      // Verify scope before downgrade
      const beforeDowngrade = await withOwnerTransaction(db.pool, ownerId, (client) =>
        assertAccountMemoryScopeForRun(client, { ownerId, runId: started.runId }),
      );
      expect(beforeDowngrade).toBe('work_preference');

      // Correcting WITHOUT explicit disclosureScope MUST fail-closed back to private_readonly (NEW-P1-3).
      const implicitReset = await memory.account.change(ownerId, workPref, {
        category: 'preference',
        title: '客户演示风格',
        scope: '客户演示',
        summary: '改为含私人细节的新版本。',
      });
      const detailAfterImplicit = await memory.account.detail(ownerId, workPref.id);
      expect(detailAfterImplicit.revisions[0]?.revision).toBe(implicitReset.revision);
      expect(detailAfterImplicit.revisions[0]?.disclosureScope).toBe('private_readonly');

      // Rechecking the frozen work_preference Run after implicit downgrade MUST fail with STATE_CONFLICT!
      await expect(
        readAccountMemoryForRun(db.pool, { ownerId, runId: started.runId }),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });

      // Explicit opt-in on correction preserves work_preference.
      const explicitKeep = await memory.account.change(
        ownerId,
        implicitReset,
        {
          category: 'preference',
          title: '客户演示风格',
          scope: '客户演示',
          summary: `客户演示统一遵循 ${workPrefMarker}。`,
        },
        { disclosureScope: 'work_preference' },
      );
      const detailAfterExplicit = await memory.account.detail(ownerId, workPref.id);
      expect(detailAfterExplicit.revisions[0]?.revision).toBe(explicitKeep.revision);
      expect(detailAfterExplicit.revisions[0]?.disclosureScope).toBe('work_preference');
    } finally {
      await driver.shutdown();
    }
  });

  test('validateMemoryRevisions enforces post-lock expiry and case-insensitive UUID matching', async () => {
    const { userId: ownerId } = await seedAdmittedSession(db.pool);
    const botId = await seedPersonalBot(db.pool, ownerId);
    const { rows: conv } = await db.pool.query<{ id: string }>(
      `INSERT INTO conversations (id, owner_id, bot_id, title) VALUES (gen_random_uuid(), $1, $2, '') RETURNING id`,
      [ownerId, botId],
    );
    const msgId = randomUUID();
    await db.pool.query(
      `INSERT INTO messages (id, conversation_id, owner_id, role, content) VALUES ($1, $2, $3, 'user', 'expiring note')`,
      [msgId, conv[0]!.id, ownerId],
    );
    const memory = createMemoryService({ pool: db.pool, sources: conversationMemorySources });
    const active = await memory.createManual(ownerId, {
      category: 'project',
      content: 'UPPERCASE-UUID-CHECK',
      idempotencyKey: randomUUID(),
    });
    // Uppercase UUID input must still validate cleanly after normalization.
    await withOwnerTransaction(db.pool, ownerId, (client) =>
      validateMemoryRevisions(client, conversationMemorySources, ownerId, [
        { id: active.id.toUpperCase(), revision: active.revision },
      ]),
    );
    // Already-expired revision must fail post-lock expiry check.
    const expired = await memory.remember(ownerId, {
      conversationId: conv[0]!.id,
      messageIds: [msgId],
      content: 'expired note',
      idempotencyKey: randomUUID(),
      expiresAt: '2025-01-01T00:00:00Z',
    });
    await expect(
      withOwnerTransaction(db.pool, ownerId, (client) =>
        validateMemoryRevisions(client, conversationMemorySources, ownerId, [
          { id: expired.id, revision: expired.revision },
        ]),
      ),
    ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });

    // Real concurrency with exact per-PID DB lock-wait barrier (P1-4):
    // Tx A holds FOR UPDATE while Postgres clock is strictly BEFORE expires_at, proves via
    // `pg_blocking_pids(waiter_pid)` that THIS exact waiter backend is blocked on THIS exact
    // holder backend BEFORE expiry, waits until Postgres `clock_timestamp() > expires_at`,
    // then commits unmodified.
    const {
      rows: [{ expires_at: expiresAt }],
    } = await db.pool.query<{ expires_at: string }>(
      `SELECT (clock_timestamp() + interval '700 milliseconds')::text AS expires_at`,
    );
    const soon = await memory.remember(ownerId, {
      conversationId: conv[0]!.id,
      messageIds: [msgId],
      content: 'expires while waiting on lock',
      idempotencyKey: randomUUID(),
      expiresAt,
    });
    const lockAcquired = Promise.withResolvers<void>();
    const waiterPidReady = Promise.withResolvers<number>();
    let waiterBlockedOnHolderBeforeExpiry = false;
    const holder = withOwnerTransaction(db.pool, ownerId, async (client) => {
      const {
        rows: [{ pid: holderPid }],
      } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await client.query('SELECT id FROM r3_memories WHERE owner_id=$1 AND id=$2 FOR UPDATE', [
        ownerId,
        soon.id,
      ]);
      lockAcquired.resolve();
      const waiterPid = await waiterPidReady.promise;
      const waitDeadline = Date.now() + 2_000;
      while (Date.now() < waitDeadline) {
        const {
          rows: [probe],
        } = await client.query<{ blocked_by_holder: boolean; still_unexpired: boolean }>(
          `SELECT (array_position(pg_blocking_pids($1::int), $2::int) IS NOT NULL) AS blocked_by_holder,
                  (clock_timestamp() < $3::timestamptz) AS still_unexpired`,
          [waiterPid, holderPid, expiresAt],
        );
        if (probe?.blocked_by_holder) {
          waiterBlockedOnHolderBeforeExpiry = probe.still_unexpired;
          break;
        }
        await delay(15);
      }
      // Hold lock until PostgreSQL's own clock has crossed expires_at.
      while (true) {
        const {
          rows: [{ past }],
        } = await client.query<{ past: boolean }>(
          'SELECT clock_timestamp() > $1::timestamptz AS past',
          [expiresAt],
        );
        if (past) break;
        await delay(25);
      }
    });
    await lockAcquired.promise;
    const waiter = expect(
      withOwnerTransaction(db.pool, ownerId, async (client) => {
        const {
          rows: [{ pid: waiterPid }],
        } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        waiterPidReady.resolve(waiterPid);
        await validateMemoryRevisions(client, conversationMemorySources, ownerId, [
          { id: soon.id, revision: soon.revision },
        ]);
      }),
    ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
    await Promise.all([holder, waiter]);
    expect(waiterBlockedOnHolderBeforeExpiry).toBe(true);
  });

  test('mid-run work_preference downgrade blocks active provider handoff, legacy snapshots fail closed, and fallback default binding epoch stays stable', async () => {
    const { userId: ownerId, sessionId } = await seedAdmittedSession(db.pool);
    const { id: provider_id } = await createProvider(db.pool, ownerId, 'Default Epoch Provider');
    await updateProvider(db.pool, ownerId, provider_id, { base_url: 'https://p2a-def.test/v1' });
    const model = { provider_id, model_id: 'p2a-def-model' };
    await addModel(db.pool, ownerId, provider_id, model.model_id);
    // Use global default model WITHOUT calling account.saveSettings -> exercises unmaterialized default binding epoch (P1-2).
    await setDefault(db.pool, ownerId, model);
    const selected = await withOwnerTransaction(db.pool, ownerId, (client) =>
      resolveSelection(client, ownerId, model),
    );
    const botId = await seedPersonalBot(db.pool, ownerId, { modelSelection: model });
    const memory = createMemoryService({ pool: db.pool, sources: conversationMemorySources });

    const wp = await memory.account.create(
      ownerId,
      randomUUID(),
      {
        category: 'preference',
        title: '默认绑定演示偏好',
        scope: '演示风格',
        summary: '演示时先讲核心改动再讲细节。',
      },
      { disclosureScope: 'work_preference' },
    );

    // 1. Fallback default binding freeze + survive first materialization without STATE_CONFLICT (P1-2 / P1-4)
    const beforeMat = await db.pool.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM account_memory_settings WHERE owner_id=$1',
      [ownerId],
    );
    expect(Number(beforeMat.rows[0]?.count)).toBe(0);
    const fallbackRunId = randomUUID();
    await withOwnerTransaction(db.pool, ownerId, (client) =>
      freezeAccountMemoryForRun(client, {
        ownerId,
        runId: fallbackRunId,
        botId,
        binding: selected,
        query: '演示风格',
        disclosureScope: 'work_preference',
      }),
    );
    const readBeforeMat = await readAccountMemoryForRun(db.pool, { ownerId, runId: fallbackRunId });
    expect(readBeforeMat?.disclosureScope).toBe('work_preference');
    expect(readBeforeMat?.text).toContain('先讲核心改动');

    // Materialize default account memory grant for the first time and reverify the SAME frozen Run!
    await syncDefaultAccountMemoryGrant(db.pool, ownerId);
    const afterMat = await db.pool.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM account_memory_settings WHERE owner_id=$1',
      [ownerId],
    );
    expect(Number(afterMat.rows[0]?.count)).toBe(1);
    const readAfterMat = await readAccountMemoryForRun(db.pool, { ownerId, runId: fallbackRunId });
    expect(readAfterMat?.disclosureScope).toBe('work_preference');
    expect(readAfterMat?.text).toContain('先讲核心改动');

    // 1b. Provider projection separates empty direct matches from recent_background (P1-3)
    let capturedProjection: Record<string, unknown> | null = null;
    const bgProjectionDriver = createRunDriver(db.pool);
    try {
      const bgConvId = await createFixtureConversation(db.pool, ownerId, { modelSelection: model });
      const bgTransport: ModelTransportFactory = async () => ({
        measure: measureSdkContext,
        model: async function* (request, _tools, _signal, authorize) {
          const msg = request.messages.find(
            (m) => typeof m.content === 'string' && m.content.startsWith('{"account_memory":'),
          );
          if (msg) capturedProjection = JSON.parse(String(msg.content)) as Record<string, unknown>;
          await authorize?.(() => {});
          yield {
            type: 'complete',
            reply: {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: 'finish_bg',
                    type: 'function',
                    function: {
                      name: 'finish_goal',
                      arguments: JSON.stringify({
                        status: 'completed',
                        outcomes: [{ description: 'ok', status: 'achieved', receipt_refs: [] }],
                        clarification: null,
                        answer: '已回答。',
                      }),
                    },
                  },
                ],
              },
              usage: { total_tokens: 10 },
            },
          };
        },
      });
      const bgRun = await startConversationRun(
        {
          pool: db.pool,
          runDriver: bgProjectionDriver,
          timeContext: loadTimeContext('fixture-v1'),
          modelTransport: bgTransport,
          harness: {
            maxIterations: 4,
            maxTokens: 8000,
            contextPolicy: createContextPolicy({ completionCap: 512, model: model.model_id }),
          },
        },
        ownerId,
        randomUUID(),
        {
          conversation_id: bgConvId,
          execution: 'harness',
          authorization_revision: 'delegation/1',
          raw_text: '你对我有什么了解？',
        },
        randomUUID(),
        sessionId,
      );
      expect(await waitTerminal(ownerId, bgRun.runId)).toBe('done');
      expect(capturedProjection).not.toBeNull();
      expect(capturedProjection!['account_memory']).toBe('[]');
      expect(String(capturedProjection!['recent_background'])).toContain('先讲核心改动');
    } finally {
      await bgProjectionDriver.shutdown();
    }

    // 2. Legacy pre-Phase-2A snapshot (omitting disclosureScope) must fail-closed to private_readonly
    const legacyRunId = randomUUID();
    await withOwnerTransaction(db.pool, ownerId, async (client) => {
      await client.query(
        `INSERT INTO account_memory_run_context(run_id, owner_id, refs) VALUES ($1, $2, $3)`,
        [
          legacyRunId,
          ownerId,
          {
            botId,
            binding: {
              provider_id: selected.provider_id,
              model_id: selected.model_id,
              version_id: selected.version_id,
            },
            refs: [{ id: wp.id, revision: wp.revision }],
          },
        ],
      );
      const scope = await assertAccountMemoryScopeForRun(client, { ownerId, runId: legacyRunId });
      expect(scope).toBe('private_readonly');
    });

    // 3. Mid-run downgrade while model handoff is paused blocks provider authorization before sending
    const beforeHandoff = Promise.withResolvers<void>();
    const resumeHandoff = Promise.withResolvers<void>();
    let dispatched = 0;
    let handoffRejected = false;
    const transport: ModelTransportFactory = async () => ({
      measure: measureSdkContext,
      model: async function* (_req, _tools, _signal, authorize) {
        beforeHandoff.resolve();
        await resumeHandoff.promise;
        try {
          await authorize!(() => {
            dispatched++;
          });
        } catch (err) {
          handoffRejected = true;
          throw err;
        }
        yield {
          type: 'complete',
          reply: {
            message: { content: null, tool_calls: [] },
            usage: { total_tokens: 1 },
          },
        };
      },
    });
    const driver = createRunDriver(db.pool);
    try {
      const convId = await createFixtureConversation(db.pool, ownerId, { modelSelection: model });
      const started = await startConversationRun(
        {
          pool: db.pool,
          runDriver: driver,
          timeContext: loadTimeContext('fixture-v1'),
          modelTransport: transport,
          harness: {
            maxIterations: 4,
            maxTokens: 8000,
            contextPolicy: createContextPolicy({ completionCap: 512, model: model.model_id }),
          },
        },
        ownerId,
        randomUUID(),
        {
          conversation_id: convId,
          execution: 'harness',
          authorization_revision: 'delegation/1',
          raw_text: '按我的演示风格，帮我搜索一下行业最新数据',
        },
        randomUUID(),
        sessionId,
      );
      await beforeHandoff.promise;
      // Downgrade while Run is actively in-flight before authorize!()
      await memory.account.change(
        ownerId,
        wp,
        {
          category: 'preference',
          title: '默认绑定演示偏好',
          scope: '演示风格',
          summary: '演示时先讲核心改动再讲细节。',
        },
        { disclosureScope: 'private_readonly' },
      );
      resumeHandoff.resolve();
      const terminal = await waitTerminal(ownerId, started.runId);
      expect(terminal).toBe('failed');
      expect(handoffRejected).toBe(true);
      expect(dispatched).toBe(0);
    } finally {
      await driver.shutdown();
    }
  });
});
