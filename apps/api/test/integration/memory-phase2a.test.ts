import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createRunDriver } from '../../src/agent/execution/driver/driver.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { reserveToolInvocation } from '../../src/agent/tools/gateway.js';
import { deriveRunTaint, permitsRunTool } from '../../src/agent/tools/run-policy.js';
import { withOwnerTransaction } from '../../src/db/transaction.js';
import { getPersonalBot, updatePersonalBot } from '../../src/features/bots/public.js';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import {
  assertAccountMemoryScopeForRun,
  createMemoryService,
  enqueueLearningMessage,
  freezeAccountMemoryForRun,
  hasAccountMemoryForRun,
  readAccountMemoryForRun,
  readSharedMemory,
  runAccountMemoryLearning,
  syncDefaultAccountMemoryGrant,
  verifyAccountMemoryForRun,
} from '../../src/features/memory/public.js';
import type { RecallOffice } from '../../src/features/memory/account-evidence.js';
import {
  addModel,
  createProvider,
  lockOwner,
  measureSdkContext,
  resolveSelection,
  setDefault,
  updateProvider,
  type ModelTransportFactory,
} from '../../src/features/model-providers/public.js';
import { loadTimeContext } from '../../src/features/time/public.js';
import { createFixtureConversation, seedPersonalBot } from '../helpers/bot-conversation.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

(databaseUrl ? describe : describe.skip)(
  'Phase 2A unified memory recall and disclosure scope',
  () => {
    let db: IntegrationDatabase;
    beforeAll(async () => {
      db = await createIntegrationDatabase();
    });
    afterAll(async () => {
      await db?.close();
    });

    async function seedAccountFixture(
      memory: ReturnType<typeof createMemoryService>,
      opts: { label: string; chat?: boolean; office?: boolean; role?: string },
    ) {
      const owner = await seedAdmittedSession(db.pool);
      const { id: provider_id } = await createProvider(db.pool, owner.userId, `${opts.label} Prov`);
      await updateProvider(db.pool, owner.userId, provider_id, {
        base_url: `https://${opts.label.toLowerCase()}.example.test/v1`,
      });
      const model = { provider_id, model_id: `${opts.label.toLowerCase()}-model` };
      await addModel(db.pool, owner.userId, provider_id, model.model_id);
      const settings = await memory.account.saveSettings(owner.userId, {
        expectedRevision: 0,
        chat: opts.chat ?? false,
        office: opts.office ?? false,
        model,
      });
      const botId = await seedPersonalBot(db.pool, owner.userId, {
        modelSelection: model,
        ...(opts.role ? { config: { role: opts.role } } : {}),
      });
      const binding = await withOwnerTransaction(db.pool, owner.userId, (client) =>
        resolveSelection(client, owner.userId, model),
      );
      const {
        rows: [epochs],
      } = await db.pool.query<{ chat_epoch: string | null; office_epoch: string | null }>(
        'SELECT chat_epoch, office_epoch FROM account_memory_settings WHERE owner_id=$1',
        [owner.userId],
      );
      return { owner, model, settings, botId, binding, epochs: epochs! };
    }

    async function seedFreezeRun(ownerId: string, runId: string) {
      const conversationId = await createFixtureConversation(db.pool, ownerId);
      await withOwnerTransaction(db.pool, ownerId, (client) =>
        client.query(
          `INSERT INTO agent_runs(id, owner_id, conversation_id, agent_revision, mode, execution, status, budget_max_iterations, budget_max_tokens)
           VALUES ($1, $2, $3, 'test-rev', 'chat', 'business', 'running', 4, 4096)`,
          [runId, ownerId, conversationId],
        ),
      );
    }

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

    test.each([
      { name: 'pure local preference', disclosureScope: 'work_preference', mixed: null },
      { name: 'legacy local preference', disclosureScope: undefined, mixed: null },
      { name: 'mixed primary', disclosureScope: undefined, mixed: 'primary' },
      { name: 'mixed recent background', disclosureScope: undefined, mixed: 'background' },
      { name: 'mixed catalog', disclosureScope: undefined, mixed: 'catalog' },
    ] as const)('locked memory authority projection: $name', async ({ disclosureScope, mixed }) => {
      const memory = createMemoryService({ pool: db.pool });
      const { owner, botId, binding, epochs, model } = await seedAccountFixture(memory, {
        label: 'Projection',
        office: true,
      });
      const ownerId = owner.userId;
      const conversationId = randomUUID();
      await db.pool.query(
        'INSERT INTO conversations(id, owner_id, bot_id, title) VALUES ($1,$2,$3,$4)',
        [conversationId, ownerId, botId, 'Projection'],
      );
      const { runId, context } = await startConversationRun(
        {
          pool: db.pool,
          timeContext: loadTimeContext('fixture-v1'),
          harness: {
            maxIterations: 8,
            maxTokens: 8000,
            contextPolicy: createContextPolicy({ completionCap: 512, model: model.model_id }),
          },
          modelTransport: async () => {
            throw new Error('unexpected model dispatch');
          },
        },
        ownerId,
        randomUUID(),
        { conversation_id: conversationId, raw_text: '三分钟后提醒我核对报告' },
        randomUUID(),
      );
      if (!context) throw new Error('missing projection Run');
      const local = await memory.account.create(
        ownerId,
        randomUUID(),
        { category: 'preference', title: 'Style', summary: 'Concise responses', scope: 'Work' },
        { disclosureScope: 'work_preference' },
      );
      const mixedId = randomUUID();
      if (mixed) {
        await db.pool.query(
          `INSERT INTO account_memory_items(id, owner_id, topic_key, current_revision, forgotten)
           VALUES ($1, $2, 'mixed-projection', 1, false)`,
          [mixedId, ownerId],
        );
        await db.pool.query(
          `INSERT INTO account_memory_revisions(owner_id, item_id, revision, category, title, summary, scope, disclosure_scope, evidence)
           VALUES ($1, $2, 1, 'project', 'Mixed', 'Mixed source summary', 'Work', 'private_readonly', $3)`,
          [
            ownerId,
            mixedId,
            JSON.stringify([
              {
                kind: 'webpage',
                title: 'Local support',
                url: 'https://example.test/local',
                epoch: 'manual',
                sourceKey: 'webpage:local',
                observedAt: '2026-01-01T00:00:00Z',
              },
              {
                kind: 'office',
                sourceId: 'mixed-office',
                version: 'v1',
                permissionVersion: 'p1',
                epoch: epochs.office_epoch,
                sourceKey: 'office:mixed-office:v1:p1',
                observedAt: '2026-01-01T00:00:00Z',
              },
            ]),
          ],
        );
      }
      const mixedRef = { id: mixedId, revision: 1 };
      const office: RecallOffice = {
        // The local webpage supports this revision, but office evidence is no longer
        // eligible. Classification must still account for the original office provenance.
        eligibleLocalEvidence: async () => [],
        verifyLocalEvidence: async () => false,
        verifyEvidence: async () => 'ineligible',
      };
      const scope = await withOwnerTransaction(db.pool, ownerId, async (client) => {
        expect(await assertAccountMemoryScopeForRun(client, { ownerId, runId }, office)).toBeNull();
        const { rows } = await client.query<{ binding_epoch: string }>(
          'SELECT binding_epoch FROM account_memory_settings WHERE owner_id=$1',
          [ownerId],
        );
        await client.query('UPDATE agent_runs SET memory_context=$3 WHERE id=$1 AND owner_id=$2', [
          runId,
          ownerId,
          {
            botId,
            binding,
            bindingEpoch: rows[0]!.binding_epoch,
            refs: mixed === 'primary' || mixed === 'background' ? [local, mixedRef] : [local],
            matchedCount: mixed === 'background' ? 1 : mixed === 'primary' ? 2 : 1,
            ...(mixed === 'catalog' ? { catalogRefs: [mixedRef] } : {}),
            ...(disclosureScope ? { disclosureScope } : {}),
          },
        ]);
        return assertAccountMemoryScopeForRun(client, { ownerId, runId }, office);
      });
      expect(scope).toEqual({
        disclosureScope: disclosureScope ?? 'private_readonly',
        hasOfficeEvidence: mixed !== null,
      });

      const sources = deriveRunTaint(context, [], scope);
      for (const name of ['browser_search_public_web', 'browser_research_public_web']) {
        expect(permitsRunTool(name, sources)).toBe(!mixed && disclosureScope === 'work_preference');
      }
      const withPage = { ...sources, taint: new Set(sources.taint).add('external_untrusted') };
      for (const name of [
        'workspace_create',
        'workspace_propose_replace',
        'workspace_apply_replace',
        'create_reminder',
      ]) {
        expect(permitsRunTool(name, withPage)).toBe(!mixed);
      }
      for (const name of [
        'workspace_replace',
        'cancel_reminder',
        'cancel_followup',
        'set_user_timezone',

        'register_followup',
      ]) {
        expect(permitsRunTool(name, withPage)).toBe(false);
      }
      // Revocable office provenance must deny reservation before any sequence,
      // task, exception or outgoing notification could be written.
      for (const toolId of [
        'create_recurring_reminder',
        'update_recurring_reminder',
        'cancel_recurring_reminder',
      ]) {
        const slot = reserveToolInvocation(db.pool, context, { toolId, callKey: toolId, args: {} });
        if (
          mixed ||
          (toolId !== 'create_recurring_reminder' && disclosureScope !== 'work_preference')
        )
          await expect(slot).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
        else await expect(slot).resolves.toMatchObject({ invocationId: expect.any(String) });
      }
      if (mixed) {
        const { rows } = await db.pool.query<{ count: number }>(
          'SELECT count(*)::int AS count FROM recurring_reminder_series WHERE owner_id=$1',
          [ownerId],
        );
        expect(rows[0]!.count).toBe(0);
      }
      for (const toolId of ['create_reminder', 'set_user_timezone']) {
        const slot = reserveToolInvocation(db.pool, context, { toolId, callKey: toolId, args: {} });
        if (mixed || (!disclosureScope && toolId === 'set_user_timezone'))
          await expect(slot).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
        else await expect(slot).resolves.toMatchObject({ invocationId: expect.any(String) });
      }
      if (disclosureScope === 'work_preference') {
        // An absent preference alone contributes the same empty source set.
        // A prior verified binding must still fail closed, even before Bot locks.
        await withOwnerTransaction(db.pool, ownerId, async (client) => {
          await client.query('SAVEPOINT removed_projection');
          await client.query('UPDATE agent_runs SET memory_context=NULL WHERE id=$1', [runId]);
          await expect(
            assertAccountMemoryScopeForRun(client, {
              ownerId,
              runId,
              requiredMemoryScope: disclosureScope,
            }),
          ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
          await client.query('ROLLBACK TO SAVEPOINT removed_projection');
        });
      }
      // A changed frozen revision must refuse the projection, not become 'no memory'.
      await memory.account.change(ownerId, local, null);
      await expect(
        withOwnerTransaction(db.pool, ownerId, (client) =>
          assertAccountMemoryScopeForRun(client, { ownerId, runId }, office),
        ),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
    });

    test('a frozen work_preference reservation waits behind Bot revocation without a deadlock', async () => {
      const memory = createMemoryService({ pool: db.pool });
      const { owner, botId, model } = await seedAccountFixture(memory, { label: 'LockOrder' });
      const { userId: ownerId, sessionId } = owner;
      const bot = await getPersonalBot(db.pool, ownerId, botId);
      await memory.account.create(
        ownerId,
        randomUUID(),
        { category: 'preference', title: '客户演示', summary: '先讲版本变化', scope: '客户演示' },
        { disclosureScope: 'work_preference' },
      );
      const conversationId = randomUUID();
      await db.pool.query(
        'INSERT INTO conversations(id, owner_id, bot_id, title) VALUES ($1,$2,$3,$4)',
        [conversationId, ownerId, botId, 'Lock order'],
      );
      const { context } = await startConversationRun(
        {
          pool: db.pool,
          timeContext: loadTimeContext('fixture-v1'),
          harness: {
            maxIterations: 8,
            maxTokens: 8000,
            contextPolicy: createContextPolicy({ completionCap: 512, model: model.model_id }),
          },
          modelTransport: async () => {
            throw new Error('unexpected model dispatch');
          },
        },
        ownerId,
        randomUUID(),
        {
          conversation_id: conversationId,
          raw_text: '按我平时的客户演示习惯，帮我查找一下最新行业数据',
        },
        randomUUID(),
        sessionId,
      );
      if (!context) throw new Error('missing tool Run');
      const toolId = 'get_user_prefs';
      expect(context.allowlist).toContain(toolId);
      expect(bot.config.tool_ids).toContain(toolId);
      expect(
        await withOwnerTransaction(db.pool, ownerId, (client) =>
          assertAccountMemoryScopeForRun(client, context),
        ),
      ).toEqual({ disclosureScope: 'work_preference', hasOfficeEvidence: false });

      // Queue the writer first on the real exclusive owner lock. Only release once PG
      // sees both waiters: a reservation already holding Bot FOR SHARE now deadlocks.
      const contenders: Promise<unknown>[] = [];
      let results: PromiseSettledResult<unknown>[];
      try {
        await withOwnerTransaction(db.pool, ownerId, async (client) => {
          await lockOwner(client, ownerId);
          async function waitForQueue(size: number) {
            const deadline = Date.now() + 5_000;
            do {
              const { rows } = await client.query(
                `SELECT pid FROM pg_locks WHERE locktype='advisory' AND NOT granted
                   AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
              );
              if (rows.length === size) return;
              await delay(10);
            } while (Date.now() < deadline);
            throw new Error(`expected ${size} owner lock waiters`);
          }
          const actor = {
            ownerId,
            sessionId,
            displayName: 'Seed User',
            timezoneId: 'Asia/Shanghai',
          };
          contenders.push(
            updatePersonalBot(db.pool, actor, botId, bot.revision, {
              ...bot.config,
              tool_ids: bot.config.tool_ids.filter((id) => id !== toolId),
            }),
          );
          await waitForQueue(1);
          contenders.push(
            reserveToolInvocation(db.pool, context, { toolId, callKey: 'prefs', args: {} }),
          );
          await waitForQueue(2);
        });
      } finally {
        results = await Promise.allSettled(contenders);
      }
      for (const result of results) {
        if (result.status === 'rejected') expect(result.reason.code).not.toBe('40P01');
      }
      expect(results).toMatchObject([
        { status: 'fulfilled', value: { revision: bot.revision + 1 } },
        { status: 'rejected', reason: { errorCode: 'FORBIDDEN' } },
      ]);
      expect(
        (await db.pool.query('SELECT 1 FROM tool_invocations WHERE run_id=$1', [context.runId]))
          .rowCount,
      ).toBe(0);
    });

    test('tool-capable runs receive work_preference without stripping tools while isolating private_readonly and enforcing downgrade revocation', async () => {
      const { userId: ownerId, sessionId } = await seedAdmittedSession(db.pool);
      const { id: provider_id } = await createProvider(db.pool, ownerId, 'Phase 2A Provider');
      await updateProvider(db.pool, ownerId, provider_id, {
        base_url: 'https://p2a.example.test/v1',
      });
      const model = { provider_id, model_id: 'p2a-model' };
      await addModel(db.pool, ownerId, provider_id, model.model_id);

      const memory = createMemoryService({ pool: db.pool });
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
        expect(seenTools).toContain('set_user_timezone');

        // Verify scope before downgrade
        const beforeDowngrade = await withOwnerTransaction(db.pool, ownerId, (client) =>
          assertAccountMemoryScopeForRun(client, { ownerId, runId: started.runId }),
        );
        expect(beforeDowngrade).toEqual({
          disclosureScope: 'work_preference',
          hasOfficeEvidence: false,
        });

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
      const memory = createMemoryService({ pool: db.pool });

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
      await seedFreezeRun(ownerId, fallbackRunId);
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
      const readBeforeMat = await readAccountMemoryForRun(db.pool, {
        ownerId,
        runId: fallbackRunId,
      });
      expect(readBeforeMat?.disclosureScope).toBe('work_preference');
      expect(readBeforeMat?.text).toContain('先讲核心改动');

      // Materialize default account memory grant for the first time and reverify the SAME frozen Run!
      await syncDefaultAccountMemoryGrant(db.pool, ownerId);
      const afterMat = await db.pool.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM account_memory_settings WHERE owner_id=$1',
        [ownerId],
      );
      expect(Number(afterMat.rows[0]?.count)).toBe(1);
      const readAfterMat = await readAccountMemoryForRun(db.pool, {
        ownerId,
        runId: fallbackRunId,
      });
      expect(readAfterMat?.disclosureScope).toBe('work_preference');
      expect(readAfterMat?.text).toContain('先讲核心改动');

      // 1b. Provider projection separates empty direct matches from recent_background (P1-3)
      let capturedProjection: Record<string, unknown> | null = null;
      const bgProjectionDriver = createRunDriver(db.pool);
      try {
        const bgConvId = await createFixtureConversation(db.pool, ownerId, {
          modelSelection: model,
        });
        const bgTransport: ModelTransportFactory = async () => ({
          measure: measureSdkContext,
          model: async function* (request, _tools, _signal, authorize) {
            const msg = request.messages.find(
              (m) => typeof m.content === 'string' && m.content.startsWith('{"account_memory":'),
            );
            if (msg)
              capturedProjection = JSON.parse(String(msg.content)) as Record<string, unknown>;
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
      await seedFreezeRun(ownerId, legacyRunId);
      await withOwnerTransaction(db.pool, ownerId, async (client) => {
        await client.query(`UPDATE agent_runs SET memory_context=$3 WHERE id=$1 AND owner_id=$2`, [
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
        ]);
        const scope = await assertAccountMemoryScopeForRun(client, { ownerId, runId: legacyRunId });
        expect(scope).toEqual({ disclosureScope: 'private_readonly', hasOfficeEvidence: false });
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

    test('Gen-3 pure-PG retrieval: trigger_hints task-card hits & rewrite reset, dynamic IDF ranking, R9 hard-negative rejection, and scoped memory_catalog', async () => {
      const { userId: ownerId, sessionId } = await seedAdmittedSession(db.pool);
      const { id: provId } = await createProvider(db.pool, ownerId, 'Gen3 Prov');
      await updateProvider(db.pool, ownerId, provId, { base_url: 'https://gen3.test/v1' });
      const model = { provider_id: provId, model_id: 'gen3-model' };
      await addModel(db.pool, ownerId, provId, model.model_id);
      await setDefault(db.pool, ownerId, model);

      const memory = createMemoryService({ pool: db.pool });
      await memory.account.saveSettings(ownerId, {
        expectedRevision: 0,
        chat: false,
        office: false,
        model,
      });

      // Seed ubiquitous "sand" rows sharing high-DF words ("家里", "评审", "个人")
      for (let i = 0; i < 8; i++) {
        await memory.account.create(ownerId, randomUUID(), {
          category: 'project',
          title: `日常事项 #${i + 1}`,
          scope: '个人家里事务',
          summary: `家里日常维护与个人例行评审记录 #${i + 1}`,
        });
      }

      // 1. Trigger-hint task-card recall on zero-lexical-overlap query (both stores)
      const allergyAcc = await memory.account.create(
        ownerId,
        randomUUID(),
        {
          category: 'preference',
          title: '饮食过敏史',
          scope: '餐饮安全',
          summary: '对花生和海鲜严重过敏，不能碰虾蟹贝类。',
        },
        { triggerHints: ['聚餐点菜', '饮食忌口', '外卖过敏'] },
      );

      const hintHit = await memory.searchUnified(ownerId, { query: '今晚聚餐点菜有什么饮食忌口' });
      expect(hintHit.items).toHaveLength(1);
      expect(hintHit.items[0]?.refs).toContainEqual({
        store: 'account',
        id: allergyAcc.id,
        revision: allergyAcc.revision,
      });

      // Rewriting account memory WITHOUT triggerHints resets stale cues (fail-closed)
      await memory.account.change(ownerId, allergyAcc, {
        category: 'preference',
        title: '饮食习惯更新',
        scope: '餐饮',
        summary: '最近改吃清淡蒸煮。',
      });
      const afterReset = await memory.searchUnified(ownerId, {
        query: '今晚聚餐点菜有什么饮食忌口',
        allowedStores: ['account'],
      });
      expect(afterReset.items).toEqual([]);

      // 2. Dynamic IDF + coverage floor rejects R9-style single stray sand-word false positives
      await memory.account.create(ownerId, randomUUID(), {
        category: 'person',
        title: '家里两只猫',
        scope: '家庭生活',
        summary: '家里养了两只布偶猫叫年糕和团子，出差要约上门喂猫。',
      });
      const dogNegative = await memory.searchUnified(ownerId, {
        query: '家里养的拉布拉多犬什么时候去打狂犬疫苗',
      });
      expect(dogNegative.items).toEqual([]);

      // Dynamic IDF ranks rare "gold" term ("税号") above high-DF "sand" terms ("家里")
      // EVEN WHEN the rare record is OLDER than the common records (F3 reverse-timestamp proof)
      // across both note-only and Bot-scoped account unified search!
      const rareGoldAcc = await memory.account.create(ownerId, randomUUID(), {
        category: 'project',
        title: '开票信息',
        scope: '财务',
        summary: '星河智算科技税号 91310115MA1K49882X',
      });
      await db.pool.query(
        'UPDATE account_memory_revisions SET created_at=$1 WHERE owner_id=$2 AND item_id=$3 AND revision=$4',
        ['2025-01-01T00:00:00Z', ownerId, rareGoldAcc.id, rareGoldAcc.revision],
      );
      const gen3BotId = await seedPersonalBot(db.pool, ownerId, { modelSelection: model });
      const gen3Binding = await withOwnerTransaction(db.pool, ownerId, (client) =>
        resolveSelection(client, ownerId, model),
      );
      const idfBotRes = await memory.searchUnified(ownerId, {
        query: '家里 税号',
        allowedStores: ['account'],
        botScope: { botId: gen3BotId, binding: gen3Binding },
      });
      expect(idfBotRes.items[0]?.ref.id).toBe(rareGoldAcc.id);

      // F4: Boundary-safe trigger hints must NOT bypass identifier/short-token boundaries
      await memory.account.create(
        ownerId,
        randomUUID(),
        {
          category: 'project',
          title: '边界测试',
          scope: '测试',
          summary: '边界提示词测试条目',
        },
        { triggerHints: ['XQ-4792', 'PR', 'Go'] },
      );
      expect((await memory.searchUnified(ownerId, { query: 'XQ-47920' })).items).toEqual([]);
      expect((await memory.searchUnified(ownerId, { query: 'Pro' })).items).toEqual([]);
      expect((await memory.searchUnified(ownerId, { query: 'Google' })).items).toEqual([]);

      // F8 & trigger-only dual-store parity (verified separately per store with distinct
      // contents so cross-store dedup cannot mask a miss in either store)
      const followAcc = await memory.account.create(
        ownerId,
        randomUUID(),
        {
          category: 'project',
          title: '合同待办',
          scope: '销售',
          summary: '销售报价单确认进展',
        },
        { triggerHints: ['跟进'] },
      );
      const followAccOnly = await memory.searchUnified(ownerId, {
        query: '跟进',
        allowedStores: ['account'],
      });
      expect(followAccOnly.items.map((item) => item.ref.id)).toContain(followAcc.id);

      // Stop-filtered trigger-only query ("什么时候" -> 0 lexical terms) must still hit both stores independently
      const triggerOnlyAcc = await memory.account.create(
        ownerId,
        randomUUID(),
        {
          category: 'preference',
          title: '每周例会',
          scope: '日常协作',
          summary: '每周例会安排在周五下午三点',
        },
        { triggerHints: ['什么时候'] },
      );
      expect(
        (
          await memory.searchUnified(ownerId, {
            query: '什么时候',
            allowedStores: ['account'],
          })
        ).items.map((item) => item.ref.id),
      ).toContain(triggerOnlyAcc.id);

      // R3: Multi-topic conjunction query ("预算或税号") must recall BOTH distinct topics across
      // Note, Owner-scope Account, and Bot-scope Account without minTermMatches blocking single-topic rows
      const {
        owner: r3Owner,
        botId: r3BotId,
        binding: r3Binding,
      } = await seedAccountFixture(memory, { label: 'R3' });
      const budgetAcc = await memory.account.create(r3Owner.userId, randomUUID(), {
        category: 'project',
        title: '年度预算',
        scope: '财务',
        summary: '年度预算为 50 万元。',
      });
      const taxAcc = await memory.account.create(r3Owner.userId, randomUUID(), {
        category: 'project',
        title: '企业税号',
        scope: '财务',
        summary: '公司税号为指定编号。',
      });
      const r3OwnerAccIds = (
        await memory.searchUnified(r3Owner.userId, {
          query: '预算或税号',
          allowedStores: ['account'],
        })
      ).items.map((item) => item.ref.id);
      expect(r3OwnerAccIds).toEqual(expect.arrayContaining([budgetAcc.id, taxAcc.id]));
      const r3BotAccIds = (
        await memory.searchUnified(r3Owner.userId, {
          query: '预算或税号',
          allowedStores: ['account'],
          botScope: { botId: r3BotId, binding: r3Binding },
        })
      ).items.map((item) => item.ref.id);
      expect(r3BotAccIds).toEqual(expect.arrayContaining([budgetAcc.id, taxAcc.id]));

      // R2: Explicit self-referential profile questions ("你认识我吗？", "帮我梳理今天最重要的三件事")
      // MUST still freeze personal account memories even with zero lexical overlap against stored facts
      for (const personalQ of ['你认识我吗？', '你知道我什么？', '帮我梳理今天最重要的三件事']) {
        const pRunId = randomUUID();
        await seedFreezeRun(r3Owner.userId, pRunId);
        await withOwnerTransaction(db.pool, r3Owner.userId, (client) =>
          freezeAccountMemoryForRun(client, {
            ownerId: r3Owner.userId,
            runId: pRunId,
            botId: r3BotId,
            binding: r3Binding,
            query: personalQ,
          }),
        );
        expect(
          await withOwnerTransaction(db.pool, r3Owner.userId, (client) =>
            hasAccountMemoryForRun(client, { ownerId: r3Owner.userId, runId: pRunId }),
          ),
        ).toBe(true);
      }

      // F7: Technical questions containing "memory" / "profile" / "计划" must NOT freeze personal context
      for (const techQ of [
        'What is memory fragmentation?',
        'PostgreSQL 查询计划是如何生成的？',
        'Spring Boot profile 的加载顺序是什么？',
      ]) {
        const techRunId = randomUUID();
        await seedFreezeRun(ownerId, techRunId);
        await withOwnerTransaction(db.pool, ownerId, (client) =>
          freezeAccountMemoryForRun(client, {
            ownerId,
            runId: techRunId,
            botId: gen3BotId,
            binding: gen3Binding,
            query: techQ,
          }),
        );
        const frozen = await withOwnerTransaction(db.pool, ownerId, (client) =>
          hasAccountMemoryForRun(client, { ownerId, runId: techRunId }),
        );
        expect(frozen).toBe(false);
      }

      // 3. Scope-safe memory_catalog: tool-capable Run only sees work_preference catalog titles,
      //    never private_readonly titles; read-only Run sees eligible private catalog titles.
      const wpPrimary = await memory.account.create(
        ownerId,
        randomUUID(),
        {
          category: 'preference',
          title: '汇报结构偏好',
          scope: '对外演示',
          summary: '对外汇报先讲结论再展开细节。',
        },
        { disclosureScope: 'work_preference' },
      );
      const wpCatalog = await memory.account.create(
        ownerId,
        randomUUID(),
        {
          category: 'preference',
          title: '代码注释规范',
          scope: '工程协作',
          summary: '复杂并发锁序必须写设计原因注释。',
        },
        { disclosureScope: 'work_preference' },
      );
      // Add 3 newer work_preference entries so `recent_background` (limit 4 including primary)
      // fills up and `wpCatalog` overflows cleanly into `memory_catalog`.
      for (let i = 0; i < 3; i++) {
        await memory.account.create(
          ownerId,
          randomUUID(),
          {
            category: 'preference',
            title: `通用协作习惯 #${i + 1}`,
            scope: '团队协作',
            summary: `日常工作偏好记录 #${i + 1}。`,
          },
          { disclosureScope: 'work_preference' },
        );
      }
      const privateCatalog = await memory.account.create(ownerId, randomUUID(), {
        category: 'person',
        title: '绝密私人体检指标',
        scope: '个人隐私健康',
        summary: '私密体检复查记录，绝不能漏给工具型任务。',
      });

      let capturedWorkPrefPayload = '';
      const transport: ModelTransportFactory = async () => ({
        measure: measureSdkContext,
        model: async function* (request, _tools, _signal, authorize) {
          const msg = request.messages.find(
            (m) =>
              typeof m.content === 'string' && m.content.startsWith('{"work_preference_memory":'),
          );
          capturedWorkPrefPayload = msg ? String(msg.content) : '';
          await authorize?.(() => {});
          yield {
            type: 'complete',
            reply: {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: 'fin_gen3',
                    type: 'function',
                    function: {
                      name: 'finish_goal',
                      arguments: JSON.stringify({
                        status: 'completed',
                        outcomes: [{ description: 'done', status: 'achieved', receipt_refs: [] }],
                        clarification: null,
                        answer: 'ok',
                      }),
                    },
                  },
                ],
              },
              usage: { total_tokens: 15 },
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
            raw_text: '按我的对外汇报结构偏好，帮我搜索一下行业最新报告',
          },
          randomUUID(),
          sessionId,
        );
        expect(await waitTerminal(ownerId, started.runId)).toBe('done');
        expect(capturedWorkPrefPayload).toContain(wpPrimary.id ? '对外汇报先讲结论' : '');
        expect(capturedWorkPrefPayload).toContain('"memory_catalog"');
        expect(capturedWorkPrefPayload).toContain('代码注释规范');
        expect(capturedWorkPrefPayload).not.toContain('绝密私人体检指标');

        // F2: Downgrading a frozen catalog item mid-run must fail consistently across ALL
        //     three stages: readAccountMemoryForRun, verifyAccountMemoryForRun, and assertAccountMemoryScopeForRun.
        await memory.account.change(ownerId, wpCatalog, {
          category: 'preference',
          title: '代码注释规范',
          scope: '工程协作',
          summary: '改为含私人内容的版本。',
        });
        await expect(
          readAccountMemoryForRun(db.pool, { ownerId, runId: started.runId }),
        ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
        await expect(
          verifyAccountMemoryForRun(db.pool, { ownerId, runId: started.runId }),
        ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
        await expect(
          withOwnerTransaction(db.pool, ownerId, (client) =>
            assertAccountMemoryScopeForRun(client, { ownerId, runId: started.runId }),
          ),
        ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
        expect(privateCatalog.id).toBeTruthy();

        // F2b: Mixed-source (chat + office) catalog entry must fail closed once chat consent
        //      is disabled, NEVER substituting unverified office evidence.
        const {
          owner: mixedOwner,
          model: mixModel,
          settings: savedMixSettings,
          epochs: mixEpochs,
          botId: mixBotId,
          binding: mixBinding,
        } = await seedAccountFixture(memory, { label: 'Mix', chat: true, office: true });
        const {
          rows: [mixConv],
        } = await db.pool.query<{ id: string }>(
          `INSERT INTO conversations (id, owner_id, bot_id, title) VALUES (gen_random_uuid(), $1, $2, '') RETURNING id`,
          [mixedOwner.userId, mixBotId],
        );
        const mixConvId = mixConv!.id;
        const mixMsgId = randomUUID();
        await db.pool.query(
          `INSERT INTO messages (id, conversation_id, owner_id, role, content) VALUES ($1, $2, $3, 'user', 'mixed catalog source')`,
          [mixMsgId, mixConvId, mixedOwner.userId],
        );
        const mixItemId = randomUUID();
        await db.pool.query(
          `INSERT INTO account_memory_items(id, owner_id, topic_key, current_revision, forgotten) VALUES ($1, $2, 'mix:cat', 1, false)`,
          [mixItemId, mixedOwner.userId],
        );
        await db.pool.query(
          `INSERT INTO account_memory_revisions(owner_id, item_id, revision, category, title, summary, scope, disclosure_scope, evidence)
         VALUES ($1, $2, 1, 'project', '混合来源目录项', '同时有聊天和办公来源', '范围', 'private_readonly', $3)`,
          [
            mixedOwner.userId,
            mixItemId,
            JSON.stringify([
              {
                kind: 'chat',
                conversationId: mixConvId,
                messageId: mixMsgId,
                epoch: mixEpochs!.chat_epoch,
                sourceKey: `chat:${mixConvId}:${mixMsgId}`,
                observedAt: new Date().toISOString(),
              },
              {
                kind: 'office',
                sourceId: 'doc-mix-1',
                version: 'v1',
                permissionVersion: 'p1',
                epoch: mixEpochs!.office_epoch,
                sourceKey: 'office:doc-mix-1:v1:p1',
                observedAt: new Date().toISOString(),
              },
            ]),
          ],
        );
        await db.pool.query(
          `UPDATE account_memory_revisions SET created_at='2025-01-01T00:00:00Z' WHERE owner_id=$1 AND item_id=$2`,
          [mixedOwner.userId, mixItemId],
        );
        for (let i = 0; i < 4; i++) {
          await memory.account.create(mixedOwner.userId, randomUUID(), {
            category: 'project',
            title: `主匹配项目 #${i + 1}`,
            scope: 'MIXCAT-4792',
            summary: `MIXCAT-4792 常规条目 #${i + 1}`,
          });
        }
        const mixRunId = randomUUID();
        await seedFreezeRun(mixedOwner.userId, mixRunId);
        const mixOffice: RecallOffice = {
          eligibleLocalEvidence: async (_c, _o, docs) => [...docs],
          verifyLocalEvidence: async () => true,
          verifyEvidence: async () => 'eligible',
        };
        await withOwnerTransaction(db.pool, mixedOwner.userId, (client) =>
          freezeAccountMemoryForRun(
            client,
            {
              ownerId: mixedOwner.userId,
              runId: mixRunId,
              botId: mixBotId,
              binding: mixBinding,
              query: 'MIXCAT-4792',
            },
            mixOffice,
          ),
        );
        const beforeChatOff = await readAccountMemoryForRun(
          db.pool,
          { ownerId: mixedOwner.userId, runId: mixRunId },
          mixOffice,
        );
        expect(beforeChatOff?.catalogText).toContain('混合来源目录项');

        // Disable chat learning while keeping office & model binding unchanged (binding_epoch preserved!)
        await memory.account.saveSettings(mixedOwner.userId, {
          expectedRevision: savedMixSettings.revision,
          chat: false,
          office: true,
          model: mixModel,
        });
        await expect(
          readAccountMemoryForRun(
            db.pool,
            { ownerId: mixedOwner.userId, runId: mixRunId },
            mixOffice,
          ),
        ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
        await expect(
          withOwnerTransaction(db.pool, mixedOwner.userId, (client) =>
            assertAccountMemoryScopeForRun(
              client,
              { ownerId: mixedOwner.userId, runId: mixRunId },
              mixOffice,
            ),
          ),
        ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });

        // R1: Partial source revocation across A/B/C learning sources must drop inherited trigger hints
        // once prior support set shrinks (so A's unique hint 'XQ-4792' cannot survive into rev 3).
        const {
          owner: revOwner,
          botId: revBotId,
          binding: revBinding,
        } = await seedAccountFixture(memory, { label: 'Rev', chat: true });
        const learnFromChat = async (text: string, triggerHints: string[]) => {
          const convId = randomUUID();
          const msgId = randomUUID();
          await withOwnerTransaction(db.pool, revOwner.userId, async (client) => {
            await client.query(
              `INSERT INTO conversations(id, owner_id, bot_id) VALUES ($1, $2, $3)`,
              [convId, revOwner.userId, revBotId],
            );
            await client.query(
              `INSERT INTO messages(id, owner_id, conversation_id, role, content) VALUES ($1, $2, $3, 'user', $4)`,
              [msgId, revOwner.userId, convId, text],
            );
            await enqueueLearningMessage(client, {
              ownerId: revOwner.userId,
              conversationId: convId,
              messageId: msgId,
            });
          });
          const factory: ModelTransportFactory = async () => ({
            measure: measureSdkContext,
            model: async function* (_req, _tools, _signal, authorize) {
              await authorize!(() => {});
              yield {
                type: 'complete',
                reply: {
                  message: {
                    tool_calls: [],
                    content: JSON.stringify({
                      memories: [
                        {
                          key: 'starlight-sync',
                          category: 'project',
                          title: '星辰同步机制',
                          scope: '项目协作',
                          summary: '星辰项目采用周三同步机制。',
                          triggerHints,
                          citations: [{ paragraphId: 'message', quote: text }],
                        },
                      ],
                    }),
                  },
                  usage: { total_tokens: 20 },
                },
              };
            },
          });
          await runAccountMemoryLearning(db.pool, { factory });
          return { convId, msgId };
        };
        // Source A contributes unique hint 'XQ-4792'
        const sourceA = await learnFromChat('星辰项目编号 XQ-4792 周三同步', ['XQ-4792']);
        // Source B confirms equivalent fact with '周三例会' -> both A & B intact, rev 2 keeps both hints
        await learnFromChat('星辰项目周三例会同步确认', ['周三例会']);
        // Both Owner-scope and Bot-scope recall hit via 'XQ-4792' while A & B are both valid
        expect(
          (
            await memory.searchUnified(revOwner.userId, {
              query: 'XQ-4792',
              allowedStores: ['account'],
            })
          ).items,
        ).toHaveLength(1);
        expect(
          (
            await memory.searchUnified(revOwner.userId, {
              query: 'XQ-4792',
              allowedStores: ['account'],
              botScope: { botId: revBotId, binding: revBinding },
            })
          ).items,
        ).toHaveLength(1);
        expect(
          (
            await readSharedMemory(db.pool, {
              ownerId: revOwner.userId,
              botId: revBotId,
              binding: revBinding,
              query: 'XQ-4792',
            })
          ).entries,
        ).toHaveLength(1);

        // Revoke Source A (delete conversation A and its messages), keeping Source B valid
        await db.pool.query('DELETE FROM messages WHERE conversation_id=$1 AND owner_id=$2', [
          sourceA.convId,
          revOwner.userId,
        ]);
        await db.pool.query('DELETE FROM conversations WHERE id=$1 AND owner_id=$2', [
          sourceA.convId,
          revOwner.userId,
        ]);

        // IMMEDIATELY after revoking A (BEFORE Source C ever runs):
        // 1) 'XQ-4792' (hint-only match) must return 0 hits across Owner-scope, Bot-scope, and readSharedMemory;
        // 2) The valid fact still supported by Source B MUST still recall via its core summary/title!
        expect(
          (
            await memory.searchUnified(revOwner.userId, {
              query: 'XQ-4792',
              allowedStores: ['account'],
            })
          ).items,
        ).toEqual([]);
        expect(
          (
            await memory.searchUnified(revOwner.userId, {
              query: 'XQ-4792',
              allowedStores: ['account'],
              botScope: { botId: revBotId, binding: revBinding },
            })
          ).items,
        ).toEqual([]);
        expect(
          (
            await readSharedMemory(db.pool, {
              ownerId: revOwner.userId,
              botId: revBotId,
              binding: revBinding,
              query: 'XQ-4792',
            })
          ).entries,
        ).toEqual([]);
        expect(
          (
            await memory.searchUnified(revOwner.userId, {
              query: '星辰项目 周三同步',
              allowedStores: ['account'],
            })
          ).items,
        ).toHaveLength(1);
        expect(
          (
            await memory.searchUnified(revOwner.userId, {
              query: '星辰项目 周三同步',
              allowedStores: ['account'],
              botScope: { botId: revBotId, binding: revBinding },
            })
          ).items,
        ).toHaveLength(1);
        expect(
          (
            await readSharedMemory(db.pool, {
              ownerId: revOwner.userId,
              botId: revBotId,
              binding: revBinding,
              query: '星辰项目 周三同步',
            })
          ).entries,
        ).toHaveLength(1);

        // Source C confirms equivalent fact with '项目同步' -> prior support shrank (A gone),
        // so rev 3 must NOT inherit A's unique hint 'XQ-4792', while '项目同步' recalls rev 3
        await learnFromChat('星辰项目同步机制保持周三', ['项目同步']);
        expect(
          (
            await memory.searchUnified(revOwner.userId, {
              query: 'XQ-4792',
              allowedStores: ['account'],
            })
          ).items,
        ).toEqual([]);
        expect(
          (
            await memory.searchUnified(revOwner.userId, {
              query: 'XQ-4792',
              allowedStores: ['account'],
              botScope: { botId: revBotId, binding: revBinding },
            })
          ).items,
        ).toEqual([]);
        expect(
          (
            await memory.searchUnified(revOwner.userId, {
              query: '项目同步',
              allowedStores: ['account'],
            })
          ).items,
        ).toMatchObject([{ ref: { store: 'account', revision: 3 } }]);
        expect(
          (
            await memory.searchUnified(revOwner.userId, {
              query: '项目同步',
              allowedStores: ['account'],
              botScope: { botId: revBotId, binding: revBinding },
            })
          ).items,
        ).toMatchObject([{ ref: { store: 'account', revision: 3 } }]);

        // Remote partial-revocation ranking regression on `readSharedMemory` + `searchUnified`:
        // When M1 has [officeA, officeB] with hint 'XQ-4792' + weak body '同步', revoking officeA
        // remotely must strip M1's ID-hint tier so strong title hits (M2..M5) outrank M1 and M1
        // cannot keep a top-4 slot via the revoked hint.
        const {
          owner: rankOwner,
          botId: rankBotId,
          binding: rankBinding,
          epochs: rankEpochs,
        } = await seedAccountFixture(memory, { label: 'Rank', office: true });
        const m1Id = randomUUID();
        await db.pool.query(
          `INSERT INTO account_memory_items(id, owner_id, topic_key, current_revision, forgotten)
         VALUES ($1, $2, 'rank:m1', 1, false)`,
          [m1Id, rankOwner.userId],
        );
        await db.pool.query(
          `INSERT INTO account_memory_revisions(owner_id, item_id, revision, category, title, summary, scope, disclosure_scope, trigger_hints, evidence)
         VALUES ($1, $2, 1, 'project', '备忘条目', '常规同步记录说明', '杂项', 'private_readonly', $3, $4)`,
          [
            rankOwner.userId,
            m1Id,
            ['XQ-4792'],
            JSON.stringify([
              {
                kind: 'office',
                sourceId: 'doc-rank-a',
                version: 'v1',
                permissionVersion: 'p1',
                epoch: rankEpochs!.office_epoch,
                sourceKey: 'office:doc-rank-a:v1:p1',
                observedAt: new Date().toISOString(),
              },
              {
                kind: 'office',
                sourceId: 'doc-rank-b',
                version: 'v1',
                permissionVersion: 'p1',
                epoch: rankEpochs!.office_epoch,
                sourceKey: 'office:doc-rank-b:v1:p1',
                observedAt: new Date().toISOString(),
              },
            ]),
          ],
        );
        for (let i = 1; i <= 4; i++) {
          await memory.account.create(rankOwner.userId, randomUUID(), {
            category: 'project',
            title: `同步方案 #${i}`,
            scope: '同步机制',
            summary: `核心同步策略说明 #${i}`,
          });
        }
        const allEligibleOffice: RecallOffice = {
          eligibleLocalEvidence: async (_c, _o, docs) => [...docs],
          verifyLocalEvidence: async () => true,
          verifyEvidence: async () => 'eligible',
        };
        const partialRevokedOffice: RecallOffice = {
          eligibleLocalEvidence: async (_c, _o, docs) => [...docs],
          verifyLocalEvidence: async () => true,
          verifyEvidence: async (_o, source) =>
            source.sourceId === 'doc-rank-a' ? 'ineligible' : 'eligible',
        };
        // Baseline (both docs eligible): M1 wins #1 via exact ID hint 'XQ-4792'
        const beforePartial = await readSharedMemory(
          db.pool,
          {
            ownerId: rankOwner.userId,
            botId: rankBotId,
            binding: rankBinding,
            query: 'XQ-4792 同步',
          },
          allEligibleOffice,
        );
        expect(beforePartial.entries[0]?.title).toBe('备忘条目');

        // After doc-rank-a is remotely revoked (doc-rank-b still eligible):
        // M1 loses its ID-hint tier, gets re-sorted below all 4 strong title hits,
        // and cannot crowd any of the 4 strong title hits out of PUBLIC_MEMORY_RECALL_LIMIT (4).
        const afterPartialShared = await readSharedMemory(
          db.pool,
          {
            ownerId: rankOwner.userId,
            botId: rankBotId,
            binding: rankBinding,
            query: 'XQ-4792 同步',
          },
          partialRevokedOffice,
        );
        expect(afterPartialShared.entries).toHaveLength(4);
        expect(afterPartialShared.entries.every((e) => e.title.startsWith('同步方案 #'))).toBe(
          true,
        );
        expect(afterPartialShared.entries.some((e) => e.title === '备忘条目')).toBe(false);

        // Same ranking downgrade holds in `searchUnified` (top 4 are strong title hits, M1 ranked 5th)
        const afterPartialUnified = await memory.searchUnified(rankOwner.userId, {
          query: 'XQ-4792 同步',
          allowedStores: ['account'],
          botScope: { botId: rankBotId, binding: rankBinding },
          office: partialRevokedOffice,
          limit: 5,
        });
        expect(afterPartialUnified.items).toHaveLength(5);
        expect(
          afterPartialUnified.items.slice(0, 4).every((i) => i.title?.startsWith('同步方案 #')),
        ).toBe(true);
        expect(afterPartialUnified.items[4]?.title).toBe('备忘条目');
        expect(afterPartialUnified.items[4]?.matchKind).toBe('literal');

        // Unified Bot-scope branch-and-bound regression (> fetchLimit candidates with Bot
        // tiebreak skew): limit=1 -> fetchLimit=5; M1 has revoked ID hint, M2..M6 carry a
        // Bot role keyword (bot_tiebreak=1) with older timestamps, and M7 is the newest row
        // without the Bot keyword (bot_tiebreak=0). Unified must still return M7 as #1!
        const {
          owner: bbOwner,
          botId: bbBotId,
          binding: bbBinding,
          epochs: bbEpochs,
        } = await seedAccountFixture(memory, { label: 'BB', office: true, role: '财务审计专家' });
        const bbM1Id = randomUUID();
        await db.pool.query(
          `INSERT INTO account_memory_items(id, owner_id, topic_key, current_revision, forgotten)
         VALUES ($1, $2, 'bb:m1', 1, false)`,
          [bbM1Id, bbOwner.userId],
        );
        await db.pool.query(
          `INSERT INTO account_memory_revisions(owner_id, item_id, revision, category, title, summary, scope, disclosure_scope, trigger_hints, evidence, created_at)
         VALUES ($1, $2, 1, 'project', '记录一', '普通同步事项', '常规', 'private_readonly', $3, $4, '2026-05-05T00:00:00Z')`,
          [
            bbOwner.userId,
            bbM1Id,
            ['XQ-4792'],
            JSON.stringify([
              {
                kind: 'office',
                sourceId: 'doc-rank-a',
                version: 'v1',
                permissionVersion: 'p1',
                epoch: bbEpochs!.office_epoch,
                sourceKey: 'office:doc-rank-a:v1:p1',
                observedAt: new Date().toISOString(),
              },
              {
                kind: 'office',
                sourceId: 'doc-rank-b',
                version: 'v1',
                permissionVersion: 'p1',
                epoch: bbEpochs!.office_epoch,
                sourceKey: 'office:doc-rank-b:v1:p1',
                observedAt: new Date().toISOString(),
              },
            ]),
          ],
        );
        // M2..M6 carry Bot role word '审计' (bot_tiebreak > 0) and older timestamps than M7
        for (let i = 2; i <= 6; i++) {
          const created = await memory.account.create(bbOwner.userId, randomUUID(), {
            category: 'project',
            title: `记录${i}`,
            scope: '常规',
            summary: `审计同步事项 #${i}`,
          });
          await db.pool.query(
            `UPDATE account_memory_revisions SET created_at=$1 WHERE owner_id=$2 AND item_id=$3`,
            [`2026-05-0${7 - i}T00:00:00Z`, bbOwner.userId, created.id],
          );
        }
        // M7 has NO Bot role word (bot_tiebreak = 0) but the NEWEST timestamp -> must win #1 in Unified
        const bbM7 = await memory.account.create(bbOwner.userId, randomUUID(), {
          category: 'project',
          title: '最新目标M7',
          scope: '常规',
          summary: '普通同步事项最新',
        });
        await db.pool.query(
          `UPDATE account_memory_revisions SET created_at='2026-06-01T00:00:00Z' WHERE owner_id=$1 AND item_id=$2`,
          [bbOwner.userId, bbM7.id],
        );
        const bbUnified = await memory.searchUnified(bbOwner.userId, {
          query: 'XQ-4792 同步',
          allowedStores: ['account'],
          botScope: { botId: bbBotId, binding: bbBinding },
          office: partialRevokedOffice,
          limit: 1,
        });
        expect(bbUnified.items).toHaveLength(1);
        expect(bbUnified.items[0]?.ref.id).toBe(bbM7.id);
        expect(bbUnified.items[0]?.title).toBe('最新目标M7');

        // Refactor equivalence regressions:
        // (1) P1: In `readSharedMemory`, when remote partial revocation downgrades M1 so 5
        //     candidates pass remote check (M2..M5 + M1), forgetting one Top-4 item before final
        //     revalidation must still return 4 items (promoting M1 rather than truncating to 3).
        let forgotDuringRemote = false;
        const top4Ids: string[] = [];
        {
          const { rows: syncRows } = await db.pool.query<{ id: string }>(
            `SELECT m.id FROM account_memory_items m
           JOIN account_memory_revisions r ON (r.owner_id,r.item_id,r.revision)=(m.owner_id,m.id,m.current_revision)
           WHERE m.owner_id=$1 AND r.title LIKE '同步方案 #%' ORDER BY r.created_at DESC`,
            [rankOwner.userId],
          );
          for (const r of syncRows) top4Ids.push(r.id);
        }
        const raceForgetOffice: RecallOffice = {
          eligibleLocalEvidence: async (_c, _o, docs) => [...docs],
          verifyLocalEvidence: async () => true,
          verifyEvidence: async (_o, source) => {
            if (source.sourceId === 'doc-rank-a') {
              if (!forgotDuringRemote && top4Ids[0]) {
                forgotDuringRemote = true;
                await db.pool.query(
                  `UPDATE account_memory_items SET forgotten=true WHERE owner_id=$1 AND id=$2`,
                  [rankOwner.userId, top4Ids[0]],
                );
              }
              return 'ineligible';
            }
            return 'eligible';
          },
        };
        const afterRaceForget = await readSharedMemory(
          db.pool,
          {
            ownerId: rankOwner.userId,
            botId: rankBotId,
            binding: rankBinding,
            query: 'XQ-4792 同步',
          },
          raceForgetOffice,
        );
        expect(afterRaceForget.entries).toHaveLength(4);
        expect(afterRaceForget.entries.some((e) => e.title === '备忘条目')).toBe(true);

        // (2) P2: Sub-millisecond PostgreSQL `timestamptz` order is preserved on equal-score rows
        const subMs = await seedAccountFixture(memory, { label: 'SubMs' });
        const subOlder = await memory.account.create(subMs.owner.userId, randomUUID(), {
          category: 'project',
          title: '精微时间测试',
          scope: '时序',
          summary: '微秒精度排序验证条目甲',
        });
        const subNewer = await memory.account.create(subMs.owner.userId, randomUUID(), {
          category: 'project',
          title: '精微时间测试',
          scope: '时序',
          summary: '微秒精度排序验证条目乙',
        });
        await db.pool.query(
          `UPDATE account_memory_revisions SET created_at='2026-06-01T12:00:00.123100Z' WHERE owner_id=$1 AND item_id=$2`,
          [subMs.owner.userId, subOlder.id],
        );
        await db.pool.query(
          `UPDATE account_memory_revisions SET created_at='2026-06-01T12:00:00.123900Z' WHERE owner_id=$1 AND item_id=$2`,
          [subMs.owner.userId, subNewer.id],
        );
        const subMsRes = await readSharedMemory(db.pool, {
          ownerId: subMs.owner.userId,
          botId: subMs.botId,
          binding: subMs.binding,
          query: '精微时间测试',
        });
        expect(subMsRes.entries.map((e) => e.id).slice(0, 2)).toEqual([subNewer.id, subOlder.id]);
      } finally {
        await driver.shutdown();
      }
    });
  },
);
