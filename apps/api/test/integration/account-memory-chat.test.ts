import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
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
