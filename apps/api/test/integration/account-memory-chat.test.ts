import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRunDriver } from '../../src/agent/execution/driver/driver.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import {
  createContextPolicy,
  conversationMemorySources,
} from '../../src/features/conversations/public.js';
import { createMemoryService } from '../../src/features/memory/public.js';
import {
  addModel,
  createProvider,
  measureSdkContext,
  updateProvider,
  type ModelTransportFactory,
} from '../../src/features/model-providers/public.js';
import { loadTimeContext } from '../../src/features/time/public.js';
import { streamRun } from '../../src/features/conversations/run-event-response.js';
import { configureWorkspaceRegistry } from '../../src/features/workspaces/public.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { createIntegrationDatabase, databaseUrl, seedAdmittedSession } from './setup.js';

(databaseUrl ? test : test.skip)(
  'a fresh delegated chat uses the current shared revision and rechecks it at provider handoff',
  async () => {
    const db = await createIntegrationDatabase();
    const driver = createRunDriver(db.pool);
    const beforeHandoff = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const denied = Promise.withResolvers<void>();
    const replacement = Promise.withResolvers<void>();
    try {
      const { userId: ownerId, sessionId } = await seedAdmittedSession(db.pool);
      const { id: provider_id } = await createProvider(db.pool, ownerId, 'Presentation coach');
      await updateProvider(db.pool, ownerId, provider_id, { base_url: 'https://example.test/v1' });
      const model = { provider_id, model_id: 'presentation-coach' };
      await addModel(db.pool, ownerId, provider_id, model.model_id);
      const account = createMemoryService({
        pool: db.pool,
        sources: conversationMemorySources,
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
          expect(tools.map((tool) => tool.name)).not.toContain('learn_docs_search');
          if (summaries.length === 1) {
            beforeHandoff.resolve();
            await resume.promise;
          }
          try {
            await authorize!(() => {
              sent++;
            });
          } catch (error) {
            denied.resolve();
            throw error;
          }
          replacement.resolve();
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
      async function ask() {
        const conversation_id = await createFixtureConversation(db.pool, ownerId, {
          modelSelection: model,
        });
        return startConversationRun(
          {
            pool: db.pool,
            runDriver: driver,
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
            raw_text: '客户演示怎么开头？',
          },
          randomUUID(),
          sessionId,
        );
      }
      await ask();
      await beforeHandoff.promise;
      await account.change(ownerId, entry, { ...topic, summary: '先说客户面临的问题。' });
      resume.resolve();
      await denied.promise;
      expect(sent).toBe(0);
      await ask();
      await replacement.promise;
      expect(summaries[0]).toContain(topic.summary);
      expect(summaries[1]).toContain('先说客户面临的问题。');
      expect(summaries[1]).not.toContain(topic.summary);
      expect(sent).toBe(1);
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
        sources: conversationMemorySources,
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
            for (const name of [
              'create_reminder',
              'cancel_reminder',
              'workspace_read',
              'workspace_replace',
              'browser_search_public_web',
              'remember_memory',
            ])
              expect(names).not.toContain(name);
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
        expect(await stream.text()).toContain('thread.completed');
        const { rows } = await db.pool.query<{ tool_id: string; accepted_result: unknown }>(
          `SELECT tool_id, accepted_result FROM tool_invocations
           WHERE run_id=$1 ORDER BY call_key`,
          [started.runId],
        );
        expect(rows.map(({ tool_id }) => tool_id)).toEqual(calls.map(({ name }) => name));
        for (const row of rows) expect(row.accepted_result).toMatchObject({ status: 'ok' });
        expect(JSON.stringify(rows)).not.toContain(restricted);
      }

      advisory = true;
      await ask('客户演示怎么开头？');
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

      const path = join(root, 'memo.txt');
      await writeFile(path, 'draft\n');
      await configureWorkspaceRegistry([
        {
          workspace_id: 'demo',
          label: 'Demo',
          owner_id: ownerId,
          root,
          readable_paths: ['memo.txt'],
          writable_paths: ['memo.txt'],
        },
      ]);
      const readMemo = { name: 'workspace_read', args: { workspace_id: 'demo', path: 'memo.txt' } };
      await ask('读取 memo.txt', readMemo);
      // The production transactional writer requires Linux filesystem semantics.
      if (process.platform === 'linux') {
        await ask(
          '读取 memo.txt 并将 draft 改为 reviewed',
          readMemo,
          {
            name: 'workspace_replace',
            args: (read_invocation_id) => ({
              read_invocation_id,
              change: { kind: 'literal', old_text: 'draft', new_text: 'reviewed' },
            }),
          },
          readMemo,
        );
        expect(await readFile(path, 'utf8')).toBe('reviewed\n');
      }
      for (const prompt of providerPrompts) expect(prompt).not.toContain(restricted);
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
