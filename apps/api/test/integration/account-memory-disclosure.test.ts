import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createRunDriver } from '../../src/agent/execution/driver/driver.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { getRunView } from '../../src/agent/run/public.js';
import { listMessageHistory } from '../../src/features/conversations/history/history-repository.js';
import { streamRun, subscribeRun } from '../../src/features/conversations/run-event-response.js';
import {
  conversationMemorySources,
  createContextPolicy,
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
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const memoryText = '合成演示资料：用青绿色图表对照两个版本。';
const privateAnswer = '建议选青绿色图表，版本差异一目了然。';
const nextAnswer = '可以先问听众最关心什么。';

(databaseUrl ? describe : describe.skip)('account-memory first disclosure', () => {
  let db: IntegrationDatabase;
  beforeAll(async () => {
    db = await createIntegrationDatabase();
  }, 30_000);
  afterAll(async () => {
    await db?.close();
  });

  describe.each(['inline', 'subscriber'] as const)('%s', (delivery) => {
    test.each([
      ['source revocation wins before handoff', 'source'],
      ['session revocation wins before handoff', 'session'],
      ['handed-off answer remains owner-visible only', 'after'],
    ] as const)(
      '%s',
      async (_scenario, revocation) => {
        const driver = delivery === 'subscriber' ? createRunDriver(db.pool) : undefined;
        let cancelReader: (() => Promise<void>) | undefined;
        try {
          const { userId: ownerId, sessionId } = await seedAdmittedSession(db.pool);
          const actor = { ownerId, sessionId, displayName: 'Fixture', timezoneId: 'Asia/Shanghai' };
          const { id: provider_id } = await createProvider(db.pool, ownerId, 'Synthetic model');
          await updateProvider(db.pool, ownerId, provider_id, {
            base_url: 'https://controlled-fixture.invalid/v1',
          });
          const model = { provider_id, model_id: 'memory-disclosure-fixture' };
          await addModel(db.pool, ownerId, provider_id, model.model_id);
          const conversationId = await createFixtureConversation(db.pool, ownerId, {
            modelSelection: model,
          });
          const { account } = createMemoryService({
            pool: db.pool,
            sources: conversationMemorySources,
          });
          const settings = await account.saveSettings(ownerId, {
            expectedRevision: 0,
            chat: false,
            office: false,
            model,
          });
          await account.create(ownerId, randomUUID(), {
            category: 'preference',
            title: '客户演示',
            scope: '客户演示',
            summary: memoryText,
          });
          const sent: { messages: string; tools: string[] }[] = [];
          const modelTransport: ModelTransportFactory = async () => ({
            measure: measureSdkContext,
            model: async function* (request, tools, _signal, authorize) {
              const messages = JSON.stringify(request.messages);
              await authorize!(() => sent.push({ messages, tools: tools.map(({ name }) => name) }));
              yield {
                type: 'complete',
                reply: {
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: 'goal',
                        type: 'function',
                        function: {
                          name: 'finish_goal',
                          arguments: JSON.stringify({
                            status: 'completed',
                            outcomes: [
                              { description: '演示建议', status: 'achieved', receipt_refs: [] },
                            ],
                            clarification: null,
                            answer: messages.includes(memoryText) ? privateAnswer : nextAnswer,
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
          const deps = {
            pool: db.pool,
            runDriver: driver,
            timeContext: loadTimeContext('fixture-v1'),
            modelTransport,
            harness: {
              maxIterations: 8,
              maxTokens: 8000,
              contextPolicy: createContextPolicy({ completionCap: 512, model: model.model_id }),
            },
          };
          const ask = (raw_text: string, key: string) =>
            startConversationRun(
              deps,
              ownerId,
              randomUUID(),
              {
                conversation_id: conversationId,
                execution: 'harness',
                authorization_revision: 'delegation/1',
                raw_text,
              },
              key,
              sessionId,
            );
          const question = '客户演示怎么开头？';
          const key = randomUUID();
          const run = await ask(question, key);
          const view = () => getRunView(deps, ownerId, conversationId, run.runId, false, sessionId);
          const response = await streamRun(deps, run, actor, randomUUID());
          const reader = response.body!.getReader();
          cancelReader = () => reader.cancel();
          const decoder = new TextDecoder();
          expect(decoder.decode((await reader.read()).value)).toContain('thread.started');
          // The stream grants one handoff per read. The private terminal answer can commit
          // while the sink has no demand, which makes revocation order independent of timing.
          const deadline = Date.now() + 4_000;
          let pending = await view();
          while (pending.status === 'running' && Date.now() < deadline) {
            await delay(10);
            pending = await view();
          }
          expect(pending).toMatchObject({ status: 'done', goal_result: null });
          expect(sent[0]?.messages).toContain(memoryText);
          // Learn forms its own isolated query. Private memory only bars
          // model-controlled egress; it must still be masked on revocation below.
          expect(sent[0]?.tools).toContain('learn_docs_search');
          expect(sent[0]?.tools).not.toContain('browser_search_public_web');
          expect(sent[0]?.tools).not.toContain('browser_research_public_web');
          const revoke = () =>
            account.saveSettings(ownerId, {
              expectedRevision: settings.revision,
              chat: false,
              office: false,
              model: null,
            });
          if (revocation === 'source') await revoke();
          if (revocation === 'session') {
            await db.pool.query('UPDATE sessions SET revoked_at=clock_timestamp() WHERE id=$1', [
              sessionId,
            ]);
          }
          let tail = '';
          for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
            tail += decoder.decode(chunk.value);
          }
          if (revocation !== 'after') expect(tail).not.toContain(privateAnswer);
          else {
            expect(tail).toContain(privateAnswer);
            await revoke();
          }
          const history = await listMessageHistory(db.pool, {
            ownerId,
            conversationId,
            cursor: null,
            limit: 20,
          });
          if (revocation === 'session') {
            expect(JSON.stringify(history)).not.toContain(privateAnswer);
            const { rows } = await db.pool.query<{ id: string }>(
              `INSERT INTO sessions (user_id,token_hash,expires_at)
               VALUES ($1,$2,now()+interval '1 day') RETURNING id`,
              [ownerId, randomUUID()],
            );
            const recovered = await subscribeRun(
              deps,
              { ...actor, sessionId: rows[0]!.id },
              conversationId,
              run.runId,
              randomUUID(),
              null,
            );
            expect(await recovered.text()).toContain(privateAnswer);
            return;
          }
          const replay = await streamRun(deps, await ask(question, key), actor, randomUUID());
          const subscription = await subscribeRun(
            deps,
            actor,
            conversationId,
            run.runId,
            randomUUID(),
            null,
          );
          const displays = [
            JSON.stringify(history),
            await replay.text(),
            await subscription.text(),
            JSON.stringify(await view()),
          ];
          for (const display of displays) {
            if (revocation === 'source') expect(display).not.toContain(privateAnswer);
            else expect(display).toContain(privateAnswer);
          }
          const next = await streamRun(
            deps,
            await ask('再给一条客户演示建议。', randomUUID()),
            actor,
            randomUUID(),
          );
          expect(await next.text()).toContain(nextAnswer);
          expect(sent[1]?.messages).toContain(question);
          expect(sent[1]?.messages).not.toContain(memoryText);
          expect(sent[1]?.messages).not.toContain(privateAnswer);
        } finally {
          try {
            await cancelReader?.();
          } finally {
            await driver?.shutdown();
          }
        }
      },
      15_000,
    );
  });
});
