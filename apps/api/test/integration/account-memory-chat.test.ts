import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withOwnerTransaction } from '../../src/db/transaction.js';
import { createLocalInAppProvider } from '../../src/features/notifications/public.js';
import { runSchedulePhase } from '../../src/features/tasks/scheduler/schedule.js';
import { createSecondaryPool } from '../helpers/pg.js';
import { futureShanghaiWallTarget } from '../helpers/future-wall-time.js';
import { invokeTool, reserveToolInvocation } from '../../src/agent/tools/gateway.js';
import { driveClaimUntilLeased, driveSendUntilFired } from './scheduler-drivers.js';
import { createRunDriver } from '../../src/agent/execution/driver/driver.js';
import { prepareRunWechatResult } from '../../src/agent/execution/result/wechat-summary.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { interruptedGoalResult } from '../../src/agent/execution/result/goal-result.js';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import { createMemoryService } from '../../src/features/memory/public.js';
import { createPersonalSkill } from '../../src/features/skills/public.js';
import {
  addModel,
  createProvider,
  createConfiguredSdkStep,
  measureSdkContext,
  updateProvider,
  type ModelTransportFactory,
} from '../../src/features/model-providers/public.js';
import { loadTimeContext } from '../../src/features/time/public.js';
import { streamRun } from '../../src/features/conversations/run-event-response.js';
import { configureWorkspaceRegistry } from '../../src/features/workspaces/public.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  setFixtureFireTime,
} from './setup.js';
import { withDeepSeekSearchFixture } from './fixtures/deepseek-search.js';

(databaseUrl ? test : test.skip)(
  'a fresh delegated chat uses the current shared revision and rechecks it at provider handoff',
  async () => {
    const db = await createIntegrationDatabase();
    const driver = createRunDriver(db.pool);
    const beforeHandoff = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const denied = Promise.withResolvers<string>();
    const phases: string[] = [];
    const replacement = Promise.withResolvers<void>();
    const pureMemory = Promise.withResolvers<void>();
    try {
      const { userId: ownerId, sessionId } = await seedAdmittedSession(db.pool);
      const { id: provider_id } = await createProvider(db.pool, ownerId, 'Presentation coach');
      await updateProvider(db.pool, ownerId, provider_id, { base_url: 'https://example.test/v1' });
      const model = { provider_id, model_id: 'presentation-coach' };
      await addModel(db.pool, ownerId, provider_id, model.model_id);
      const account = createMemoryService({
        pool: db.pool,
      }).account;
      await account.saveSettings(ownerId, {
        expectedRevision: 0,
        chat: false,
        office: false,
        model,
      });
      const topic = {
        category: 'preference' as const,
        title: '客户演示',
        scope: '客户演示',
        summary: '先展示版本变化。',
      };
      const entry = await account.create(ownerId, randomUUID(), topic);
      const summaries: string[] = [];
      const skill = await createPersonalSkill(
        db.pool,
        { ownerId, sessionId, displayName: 'Fixture', timezoneId: 'Asia/Shanghai' },
        randomUUID(),
        { name: 'presentation', description: 'Help with presentations', body: 'Organize ideas.' },
      );
      let sent = 0;
      const modelTransport: ModelTransportFactory = async () => ({
        measure: measureSdkContext,
        model: async function* (request, tools, _signal, authorize) {
          const material = request.messages.find(
            (message) =>
              typeof message.content === 'string' &&
              message.content.startsWith('{"account_memory":'),
          );
          summaries.push(String(material?.content));
          const names = tools.map((tool) => tool.name);
          if (summaries.length === 3) {
            expect(names).toContain('load_skill');
            expect(names).not.toContain('learn_docs_search');
          } else {
            expect(names).toContain('learn_docs_search');
            expect(names).not.toContain('load_skill');
          }
          expect(names).not.toContain('browser_search_public_web');
          expect(names).not.toContain('browser_research_public_web');
          if (summaries.length === 1) {
            beforeHandoff.resolve();
            await resume.promise;
            const sdk = createConfiguredSdkStep(
              { baseUrl: 'https://controlled-fixture.invalid/v1', model: model.model_id },
              async (_url, _init, check) => {
                await check!(() => {
                  sent++;
                });
                throw new Error('revoked dispatch was queued');
              },
            );
            yield* sdk(request, tools, _signal, authorize);
            return;
          }
          await authorize!(() => {
            sent++;
          });
          replacement.resolve();
          if (summaries.length === 3) pureMemory.resolve();
          yield {
            type: 'complete',
            reply: {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: 'decision',
                    type: 'function',
                    function: {
                      name: 'finish_goal',
                      arguments: JSON.stringify({
                        status: 'completed',
                        outcomes: [
                          { description: '演示建议', status: 'achieved', receipt_refs: [] },
                        ],
                        clarification: null,
                        answer: '先说客户面临的问题。',
                      }),
                    },
                  },
                ],
              },
              usage: { total_tokens: 30 },
            },
          };
        },
      });
      async function ask(readOnlySkill = false) {
        const conversation_id = await createFixtureConversation(db.pool, ownerId, {
          modelSelection: model,
        });
        if (readOnlySkill) {
          await db.pool.query(
            `UPDATE personal_bots SET config=config || $2::jsonb
             WHERE id=(SELECT bot_id FROM conversations WHERE id=$1)`,
            [conversation_id, { tool_ids: ['list_tasks'], skill_ids: [skill.id] }],
          );
        }
        return startConversationRun(
          {
            pool: db.pool,
            runDriver: driver,
            onContextDiagnostic: (event) => {
              phases.push(event.phase);
              if (event.phase === 'rejected') denied.resolve(event.reason);
            },
            timeContext: loadTimeContext('fixture-v1'),
            modelTransport,
            harness: {
              maxIterations: 8,
              maxTokens: 8000,
              contextPolicy: createContextPolicy({ completionCap: 512, model: model.model_id }),
            },
          },
          ownerId,
          randomUUID(),
          {
            conversation_id,
            execution: 'harness',
            authorization_revision: 'delegation/1',
            // A bare topic is not the advice classifier's special case. The
            // read-only tool set plus a loader must still enable full recall.
            raw_text: readOnlySkill ? '客户演示' : '客户演示怎么开头？',
          },
          randomUUID(),
          sessionId,
        );
      }
      await ask();
      await beforeHandoff.promise;
      await account.change(ownerId, entry, { ...topic, summary: '先说客户面临的问题。' });
      resume.resolve();
      expect(await denied.promise).toBe('conflict');
      expect(phases).not.toContain('usage');
      expect(phases).not.toContain('dispatched');
      expect(sent).toBe(0);
      await ask();
      await replacement.promise;
      expect(summaries[0]).toContain(topic.summary);
      expect(summaries[1]).toContain('先说客户面临的问题。');
      expect(summaries[1]).not.toContain(topic.summary);
      expect(sent).toBe(1);
      await ask(true);
      await pureMemory.promise;
      expect(summaries[2]).toContain('先说客户面临的问题。');
      expect(sent).toBe(2);
    } finally {
      resume.resolve();
      try {
        await driver.shutdown();
      } finally {
        await db.close();
      }
    }
  },
  30_000,
);

(databaseUrl ? test : test.skip)(
  'a Bot role match cannot disable reminders, managed workspace access, or public search',
  async () => {
    const db = await createIntegrationDatabase();
    const driver = createRunDriver(db.pool);
    const root = await mkdtemp(join(tmpdir(), 'along-memory-tool-scope-'));
    const queries: string[] = [];
    const search = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const query = (await request.formData()).get('q');
        expect(typeof query).toBe('string');
        if (typeof query === 'string') queries.push(query);
        return Response.json({ results: [] });
      },
    });
    const searchEnv = {
      DEEPSEEK_SEARCH_API_KEY: '',
      WEB_SEARCH_BAIDU_URL: '',
      WEB_SEARCH_FREE_URL: '',
      WEB_SEARCH_URL: new URL('/search', search.url).href,
      BROWSER_RUNNER_SOCKET: '/unused-for-empty-search-results',
    };
    const savedEnv = Object.entries(searchEnv).map(([key]) => [key, process.env[key]] as const);
    Object.assign(process.env, searchEnv);
    try {
      const { userId: ownerId, sessionId } = await seedAdmittedSession(db.pool);
      const actor = { ownerId, sessionId, displayName: 'Fixture', timezoneId: 'Asia/Shanghai' };
      const { id: provider_id } = await createProvider(db.pool, ownerId, 'Tool-capable fixture');
      await updateProvider(db.pool, ownerId, provider_id, { base_url: 'https://example.test/v1' });
      const model = { provider_id, model_id: 'memory-tool-scope' };
      await addModel(db.pool, ownerId, provider_id, model.model_id);
      const conversationId = await createFixtureConversation(db.pool, ownerId, {
        modelSelection: model,
      });
      await db.pool.query(
        `UPDATE personal_bots SET config = config || jsonb_build_object(
           'role','客户演示', 'workspace_ids','["demo"]'::jsonb,
           'tool_ids',(config->'tool_ids') || '["browser_search_public_web_contextual"]'::jsonb)
         WHERE id=(SELECT bot_id FROM conversations WHERE id=$1)`,
        [conversationId],
      );
      const { account } = createMemoryService({
        pool: db.pool,
      });
      const restricted = '仅供本人参考的演示口令是紫湖青舟。';
      await account.saveSettings(ownerId, {
        expectedRevision: 0,
        chat: false,
        office: false,
        model,
      });
      await account.create(ownerId, randomUUID(), {
        category: 'preference',
        title: '客户演示',
        scope: '客户演示',
        summary: restricted,
      });

      type Call = { name: string; args: object | ((previousReceipt: string) => object) };
      let pending: Call[] = [];
      let advisory = false;
      const providerPrompts: string[] = [];
      const modelTransport: ModelTransportFactory = async () => ({
        measure: measureSdkContext,
        model: async function* (request, tools, _signal, authorize) {
          await authorize!(() => providerPrompts.push(JSON.stringify(request.messages)));
          const observations = request.messages.flatMap((message) => {
            if (message.role !== 'tool' || typeof message.content !== 'string') return [];
            return [JSON.parse(message.content) as { invocation_id: string }];
          });
          const next = pending.shift();
          const names = tools.map(({ name }) => name);
          if (advisory) {
            // Advice-only memory may not be turned into persistent business effects.
            expect(names).not.toContain('browser_search_public_web');
            expect(names).not.toContain('browser_research_public_web');
            expect(names).not.toContain('create_reminder');
            expect(names).not.toContain('workspace_create');
            expect(names).not.toContain('workspace_replace');
            expect(names).toContain('learn_docs_search');
          }
          if (next) expect(names).toContain(next.name);
          yield {
            type: 'complete',
            reply: {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: `call-${observations.length + 1}`,
                    type: 'function',
                    function: {
                      name: next?.name ?? 'finish_goal',
                      arguments: JSON.stringify(
                        next
                          ? typeof next.args === 'function'
                            ? next.args(observations.at(-1)!.invocation_id)
                            : next.args
                          : {
                              status: 'completed',
                              outcomes: [
                                {
                                  description: '完成请求',
                                  status: 'achieved',
                                  receipt_refs: observations.map((item) => item.invocation_id),
                                },
                              ],
                              clarification: null,
                              answer: advisory ? restricted : '已处理。',
                            },
                      ),
                    },
                  },
                ],
              },
              usage: { total_tokens: 30 },
            },
          };
        },
      });
      const deps = {
        pool: db.pool,
        timeContext: loadTimeContext('fixture-v1'),
        runDriver: driver,
        modelTransport,
        harness: {
          maxIterations: 8,
          maxTokens: 8000,
          contextPolicy: createContextPolicy({ completionCap: 512, model: model.model_id }),
        },
      };

      async function ask(raw_text: string, ...calls: Call[]) {
        pending = [...calls];
        const started = await startConversationRun(
          deps,
          ownerId,
          randomUUID(),
          {
            conversation_id: conversationId,
            execution: 'harness',
            authorization_revision: 'delegation/1',
            raw_text,
          },
          randomUUID(),
          sessionId,
        );
        const stream = await streamRun(deps, started, actor, randomUUID());
        const delivered = await stream.text();
        expect(delivered).toContain('thread.completed');
        // No private derived effects were accepted in any of these runs.
        expect(delivered).not.toContain('删除原记忆不会自动');
        const { rows } = await db.pool.query<{ tool_id: string; accepted_result: unknown }>(
          `SELECT tool_id, accepted_result FROM tool_invocations
           WHERE run_id=$1 ORDER BY call_key`,
          [started.runId],
        );
        expect(rows.map(({ tool_id }) => tool_id)).toEqual(calls.map(({ name }) => name));
        for (const row of rows) expect(row.accepted_result).toMatchObject({ status: 'ok' });
        expect(JSON.stringify(rows)).not.toContain(restricted);
      }

      const path = join(root, 'memo.txt');
      await writeFile(path, 'draft\n');
      const secondPath = join(root, 'notes.txt');
      await writeFile(secondPath, 'draft notes\n');
      await configureWorkspaceRegistry([
        {
          workspace_id: 'demo',
          label: 'Demo',
          owner_id: ownerId,
          root,
          readable_paths: ['memo.txt', 'notes.txt'],
          writable_paths: ['memo.txt', 'notes.txt'],
        },
      ]);

      advisory = true;
      await ask('客户演示怎么开头？');
      expect(await readFile(path, 'utf8')).toBe('draft\n');
      expect(await readFile(secondPath, 'utf8')).toBe('draft notes\n');
      expect(
        (await db.pool.query('SELECT 1 FROM tasks WHERE owner_id=$1', [ownerId])).rowCount,
      ).toBe(0);
      expect(providerPrompts.splice(0)).toEqual([expect.stringContaining(restricted)]);
      advisory = false;

      const publicQuery = '查找公共图书馆开放时间';
      await ask('客户演示怎么开头？顺便查找公共图书馆开放时间', {
        name: 'browser_search_public_web',
        args: { query: publicQuery },
      });
      expect(queries).toEqual([publicQuery]);

      const reminder = '三分钟后提醒我核对报告';
      await ask(reminder, {
        name: 'create_reminder',
        args: {
          raw_time_text: reminder,
          note: '核对报告',
          occurrence: 'once',
          time_kind: 'elapsed',
          duration_seconds: 180,
        },
      });
      const {
        rows: [task],
      } = await db.pool.query<{
        id: string;
        original_note: string;
        wall_time: string | null;
        timezone_id: string | null;
      }>('SELECT id, original_note, wall_time, timezone_id FROM tasks WHERE owner_id=$1', [
        ownerId,
      ]);
      expect(task?.original_note).toBe('核对报告');
      await ask('取消核对报告的提醒', {
        name: 'cancel_reminder',
        args: {
          task_id: task!.id,
          expected_note: task!.original_note,
          ...(task!.wall_time ? { expected_wall_time: task!.wall_time } : {}),
          ...(task!.timezone_id ? { expected_timezone_id: task!.timezone_id } : {}),
        },
      });
      const cancelled = await db.pool.query('SELECT state FROM tasks WHERE id=$1', [task!.id]);
      expect(cancelled.rows[0]!.state).toBe('cancel_pending');

      const readMemo = { name: 'workspace_read', args: { workspace_id: 'demo', path: 'memo.txt' } };
      const preference = await account.create(
        ownerId,
        randomUUID(),
        {
          category: 'preference',
          title: '客户演示',
          scope: '工作偏好',
          summary: '使用分点格式。',
        },
        { disclosureScope: 'work_preference' },
      );
      await ask(
        '客户演示需要查找公共图书馆开放时间，然后读取 memo.txt',
        {
          name: 'browser_search_public_web',
          args: { query: publicQuery },
        },
        readMemo,
      );
      expect(queries).toEqual([publicQuery, publicQuery]);
      expect(providerPrompts.some((prompt) => prompt.includes('使用分点格式。'))).toBe(true);
      await withDeepSeekSearchFixture(
        undefined,
        () =>
          Response.json({
            results: [
              { url: 'https://example.com/library', title: '公共图书馆', snippet: '开放时间' },
            ],
          }),
        async (calls) => {
          await ask('客户演示只需列出公共图书馆开放时间的来源链接', {
            name: 'browser_research_public_web',
            args: { query: publicQuery, purpose: 'find_sources' },
          });
          expect(calls.map((call) => call.body)).toEqual([
            expect.objectContaining({ query: publicQuery }),
          ]);
          expect(JSON.stringify(calls[0]!.body)).not.toContain('使用分点格式。');
        },
      );
      await ask('读取 memo.txt', readMemo);
      // The production transactional writer requires Linux filesystem semantics.
      if (process.platform === 'linux') {
        const replace: Call = {
          name: 'workspace_replace',
          args: (read_invocation_id) => ({
            read_invocation_id,
            change: { kind: 'literal', old_text: 'draft', new_text: 'reviewed' },
          }),
        };
        const readNotes = {
          name: 'workspace_read',
          args: { workspace_id: 'demo', path: 'notes.txt' },
        };
        await ask(
          '将客户演示的 memo.txt 和 notes.txt 中的 draft 都改为 reviewed',
          readMemo,
          replace,
          readMemo,
          readNotes,
          replace,
          readNotes,
        );
        expect(await readFile(path, 'utf8')).toBe('reviewed\n');
        expect(await readFile(secondPath, 'utf8')).toBe('reviewed notes\n');
        expect(
          (await db.pool.query('SELECT 1 FROM document_approvals WHERE owner_id=$1', [ownerId]))
            .rowCount,
        ).toBe(0);
      }
      for (const prompt of providerPrompts) expect(prompt).not.toContain(restricted);
      // A private workspace read already contributes P. Losing a work preference
      // must still stop a pre-reserved action, even though the source union is unchanged.
      const { context } = await startConversationRun(
        { pool: db.pool, timeContext: deps.timeContext, modelTransport, harness: deps.harness },
        ownerId,
        randomUUID(),
        {
          conversation_id: conversationId,
          raw_text: '按我的客户演示偏好读取 memo.txt 和 notes.txt',
        },
        randomUUID(),
        sessionId,
      );
      if (!context) throw new Error('missing request-bound context');
      const reserveRead = async (path: string) => {
        const request = {
          callKey: path,
          toolId: 'workspace_read',
          args: { workspace_id: 'demo', path },
        };
        return { ...request, ...(await reserveToolInvocation(db.pool, context, request)) };
      };
      expect(await invokeTool(db.pool, context, await reserveRead('memo.txt'))).toMatchObject({
        status: 'ok',
      });
      const next = await reserveRead('notes.txt');
      await account.change(ownerId, preference, null);
      await expect(invokeTool(db.pool, context, next)).rejects.toMatchObject({
        errorCode: 'STATE_CONFLICT',
      });
      expect(
        (
          await db.pool.query(
            'SELECT state,accepted_result FROM tool_invocations WHERE invocation_id=$1',
            [next.invocationId],
          )
        ).rows,
      ).toEqual([{ state: 'reserved', accepted_result: null }]);
    } finally {
      for (const [key, value] of savedEnv)
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      search.stop(true);
      try {
        await driver.shutdown();
      } finally {
        await configureWorkspaceRegistry([]);
        await rm(root, { recursive: true, force: true });
        await db.close();
      }
    }
  },
  30_000,
);

(databaseUrl && process.platform === 'linux' ? test : test.skip)(
  'frozen local private memory can produce real delegated writes with truthful deletion disclosure and later in-app delivery',
  async () => {
    const db = await createIntegrationDatabase();
    const receivePool = createSecondaryPool(db.pool, 1);
    const root = await mkdtemp(join(tmpdir(), 'along-private-derived-'));
    const privateText = '用青绿色图表对照两个版本';
    const filenames = ['memo.txt', 'notes.txt'];
    try {
      const { userId: ownerId, sessionId } = await seedAdmittedSession(db.pool);
      const actor = { ownerId, sessionId, displayName: 'Fixture', timezoneId: 'Asia/Shanghai' };
      await Promise.all(filenames.map((filename) => writeFile(join(root, filename), 'draft\n')));
      await configureWorkspaceRegistry([
        {
          workspace_id: 'demo',
          label: 'Demo',
          owner_id: ownerId,
          root,
          readable_paths: filenames,
          writable_paths: filenames,
        },
      ]);
      const { id: provider_id } = await createProvider(db.pool, ownerId, 'Private fixture');
      await updateProvider(db.pool, ownerId, provider_id, { base_url: 'https://example.test/v1' });
      const model = { provider_id, model_id: 'private-derived' };
      await addModel(db.pool, ownerId, provider_id, model.model_id);
      const conversationId = await createFixtureConversation(db.pool, ownerId, {
        modelSelection: model,
      });
      const account = createMemoryService({
        pool: db.pool,
      }).account;
      const settings = await account.saveSettings(ownerId, {
        expectedRevision: 0,
        chat: false,
        office: false,
        model,
      });
      const entry = await account.create(ownerId, randomUUID(), {
        category: 'preference',
        title: '客户演示',
        scope: '客户演示',
        summary: privateText,
      });
      // Use a wall task for the scheduler fixture: elapsed anchors and fire times
      // are immutable, even to a test advancing the due time after scheduling.
      const target = futureShanghaiWallTarget(new Date(), 2, 9, 20);
      const reminder = `${target.wallTime} 提醒我按客户演示偏好核对报告`;
      const catalogChecks: { requested: string; visible: boolean; forbidden: string[] }[] = [];
      const modelTransport: ModelTransportFactory = async () => ({
        measure: measureSdkContext,
        model: async function* (request, tools, _signal, authorize) {
          await authorize!(() => {
            expect(JSON.stringify(request.messages)).toContain(privateText);
          });
          const observations = request.messages.flatMap((message) => {
            if (message.role !== 'tool' || typeof message.content !== 'string') return [];
            return [JSON.parse(message.content) as { invocation_id: string }];
          });
          const index = observations.length;
          let name: string;
          let args: object;
          if (index < 6) {
            const path = filenames[Math.floor(index / 3)]!;
            if (index % 3 === 1) {
              name = 'workspace_replace';
              args = {
                read_invocation_id: observations.at(-1)!.invocation_id,
                change: { kind: 'literal', old_text: 'draft', new_text: privateText },
              };
            } else {
              name = 'workspace_read';
              args = { workspace_id: 'demo', path };
            }
          } else if (index === 6) {
            name = 'create_reminder';
            args = {
              raw_time_text: target.wallTime,
              note: privateText,
              occurrence: 'once',
            };
          } else {
            name = 'finish_goal';
            args = {
              status: 'completed',
              outcomes: [
                {
                  description: '完成请求',
                  status: 'achieved',
                  receipt_refs: observations.map((item) => item.invocation_id),
                },
              ],
              clarification: null,
              answer: '文件已修改，提醒已记录。',
            };
          }
          const names = tools.map((tool) => tool.name);
          catalogChecks.push({
            requested: name,
            visible: names.includes(name),
            forbidden: names.filter((tool) =>
              [
                'browser_search_public_web',
                'browser_research_public_web',
                'remember_memory',
              ].includes(tool),
            ),
          });
          yield {
            type: 'complete',
            reply: {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: `call-${index + 1}`,
                    type: 'function',
                    function: { name, arguments: JSON.stringify(args) },
                  },
                ],
              },
              usage: { total_tokens: 30 },
            },
          };
        },
      });
      // Request-bound admission lets us supply a valid legacy frozen projection before
      // any model call. Tool requests still do not automatically recall private memory.
      const deps = {
        pool: db.pool,
        timeContext: loadTimeContext('fixture-v1'),
        modelTransport,
        harness: {
          maxIterations: 10,
          maxTokens: 8000,
          contextPolicy: createContextPolicy({ completionCap: 512, model: model.model_id }),
        },
      };
      const started = await startConversationRun(
        deps,
        ownerId,
        randomUUID(),
        {
          conversation_id: conversationId,
          execution: 'harness',
          authorization_revision: 'delegation/1',
          confirmed_timezone_id: 'Asia/Shanghai',
          raw_text: `根据我的客户演示偏好，把 memo.txt 和 notes.txt 中的 draft 改成该偏好。${reminder}。`,
        },
        randomUUID(),
        sessionId,
      );
      await withOwnerTransaction(db.pool, ownerId, async (client) => {
        const { rows } = await client.query<{ bot_id: string; binding_epoch: string }>(
          `SELECT c.bot_id, s.binding_epoch FROM conversations c
           JOIN account_memory_settings s ON s.owner_id=c.owner_id
           WHERE c.id=$1 AND c.owner_id=$2`,
          [conversationId, ownerId],
        );
        await client.query('UPDATE agent_runs SET memory_context=$3 WHERE id=$1 AND owner_id=$2', [
          started.runId,
          ownerId,
          {
            botId: rows[0]!.bot_id,
            binding: settings.binding,
            bindingEpoch: rows[0]!.binding_epoch,
            refs: [entry],
            // Pre-disclosure-scope rows default to private_readonly.
          },
        ]);
      });

      const stream = await streamRun(deps, started, actor, randomUUID());
      const delivered = await stream.text();
      const { rows: accepted } = await db.pool.query(
        `SELECT tool_id,state,outcome_kind FROM tool_invocations WHERE run_id=$1 ORDER BY call_key`,
        [started.runId],
      );
      expect(accepted.map((row) => row.tool_id)).toEqual([
        'workspace_read',
        'workspace_replace',
        'workspace_read',
        'workspace_read',
        'workspace_replace',
        'workspace_read',
        'create_reminder',
      ]);
      for (const row of accepted)
        expect(row).toMatchObject({ state: 'completed', outcome_kind: 'success' });
      expect(delivered).toContain('thread.completed');
      expect(delivered).toContain('删除原记忆不会自动删除已写入的工作区内容');
      expect(delivered).toContain('不会自动取消已创建的提醒');
      expect(catalogChecks).toEqual(
        [
          'workspace_read',
          'workspace_replace',
          'workspace_read',
          'workspace_read',
          'workspace_replace',
          'workspace_read',
          'create_reminder',
          'finish_goal',
        ].map((requested) => ({ requested, visible: true, forbidden: [] })),
      );
      const externalResult = await withOwnerTransaction(db.pool, ownerId, (client) =>
        prepareRunWechatResult(
          client,
          { ownerId, conversationId, runId: started.runId },
          'Fixture Bot',
        ),
      );
      expect(externalResult).toBeNull();

      const {
        rows: [task],
      } = await db.pool.query<{ id: string; original_note: string }>(
        'SELECT id,original_note FROM tasks WHERE owner_id=$1',
        [ownerId],
      );
      expect(task?.original_note).toBe(privateText);
      expect(
        (await db.pool.query('SELECT 1 FROM document_approvals WHERE owner_id=$1', [ownerId]))
          .rowCount,
      ).toBe(0);
      expect(
        (await db.pool.query('SELECT type FROM task_events WHERE task_id=$1', [task!.id])).rows,
      ).toEqual([{ type: 'created' }]);
      expect(
        (
          await db.pool.query(
            "SELECT 1 FROM outbox WHERE task_id=$1 AND command->>'kind'='schedule'",
            [task!.id],
          )
        ).rowCount,
      ).toBe(1);

      await account.change(ownerId, entry, null);
      const interrupted = await withOwnerTransaction(db.pool, ownerId, (client) =>
        interruptedGoalResult(
          client,
          { ownerId, conversationId, runId: started.runId },
          'cancelled',
        ),
      );
      expect(interrupted.answer).toContain('删除原记忆不会自动删除已写入的工作区内容');
      expect(interrupted.answer).toContain('不会自动取消已创建的提醒');
      expect(JSON.stringify(interrupted)).not.toContain(privateText);
      for (const filename of filenames)
        expect(await readFile(join(root, filename), 'utf8')).toBe(`${privateText}\n`);
      expect((await db.pool.query('SELECT state FROM tasks WHERE id=$1', [task!.id])).rows).toEqual(
        [{ state: 'saved' }],
      );

      // Deleting the originating memory does not cancel the actual reminder.
      // Exercise the actual scheduled in-app receipt after deletion (no wall-clock waits).
      await runSchedulePhase(db.pool);
      await setFixtureFireTime(db.pool, task!.id, 10);
      await driveClaimUntilLeased(db.pool, task!.id, 'private-derived');
      await driveSendUntilFired(db.pool, createLocalInAppProvider(receivePool), task!.id, ownerId);
      const { rows: notices } = await db.pool.query(
        'SELECT channel,body FROM notifications WHERE task_id=$1',
        [task!.id],
      );
      expect(notices).toEqual([{ channel: 'inapp', body: expect.stringContaining(privateText) }]);
      expect(
        (await db.pool.query('SELECT 1 FROM channel_deliveries WHERE owner_id=$1', [ownerId]))
          .rowCount,
      ).toBe(0);
    } finally {
      try {
        await configureWorkspaceRegistry([]);
        await rm(root, { recursive: true, force: true });
        await receivePool.end();
      } finally {
        await db.close();
      }
    }
  },
  30_000,
);
