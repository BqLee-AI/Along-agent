import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { withTransaction } from '../../src/db/transaction.js';
import { conversationMemorySources } from '../../src/features/conversations/public.js';
import {
  createMemoryService,
  enqueueLearningMessage,
  readMemoryBoundary,
  runAccountMemoryLearning,
} from '../../src/features/memory/public.js';
import {
  addModel,
  createProvider,
  measureSdkContext,
  updateProvider,
  type ModelTransportFactory,
} from '../../src/features/model-providers/public.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { createIntegrationDatabase, databaseUrl, seedAdmittedSession } from './setup.js';

const run = databaseUrl ? test : test.skip;
run(
  'account pause blocks queued model learning and keeps an in-flight receipt without applying memory',
  async () => {
    const { pool, close } = await createIntegrationDatabase();
    try {
      const { userId: paused } = await seedAdmittedSession(pool);
      const { userId: running } = await seedAdmittedSession(pool);
      const memory = createMemoryService({ pool, sources: conversationMemorySources });
      const conversations = new Map<string, string>();
      async function enqueue(ownerId: string) {
        const conversationId = conversations.get(ownerId)!;
        const messageId = randomUUID();
        await withTransaction(pool, async (client) => {
          await client.query(
            "INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user',$4)",
            [messageId, ownerId, conversationId, '给客户演示时，我希望先讲这版改了什么。'],
          );
          await enqueueLearningMessage(client, { ownerId, conversationId, messageId });
        });
      }
      for (const ownerId of [paused, running]) {
        const { id: provider_id } = await createProvider(pool, ownerId, 'Approved destination');
        await updateProvider(pool, ownerId, provider_id, {
          base_url: 'https://provider.example.test/v1',
        });
        await addModel(pool, ownerId, provider_id, 'test');
        expect(await readMemoryBoundary(pool, ownerId)).toEqual({
          binding: null,
          learningEnabled: false,
          chat: false,
          office: false,
        });
        const settings = await memory.account.saveSettings(ownerId, {
          expectedRevision: 0,
          chat: true,
          office: false,
          model: { provider_id, model_id: 'test' },
        });
        expect(await readMemoryBoundary(pool, ownerId)).toEqual({
          binding: settings.binding,
          learningEnabled: true,
          chat: true,
          office: false,
        });
        conversations.set(ownerId, await createFixtureConversation(pool, ownerId));
        await enqueue(ownerId);
      }
      const pause = () =>
        pool.query(
          `INSERT INTO account_background_pauses(owner_id,paused_since,updated_at)
       VALUES($1,clock_timestamp(),clock_timestamp())
       ON CONFLICT(owner_id) DO UPDATE SET paused_since=clock_timestamp(),updated_at=clock_timestamp(),resumed_at=NULL`,
          [paused],
        );
      const resume = () =>
        pool.query(
          'UPDATE account_background_pauses SET resumed_at=clock_timestamp() WHERE owner_id=$1',
          [paused],
        );
      const calls = async () => {
        const { rows } = await pool.query<{ owner_id: string; actual_tokens: number }>(
          `SELECT owner_id, actual_tokens FROM account_inference_calls
         WHERE owner_id=ANY($1::uuid[]) AND dispatched=true ORDER BY started_at`,
          [[paused, running]],
        );
        return rows;
      };
      let dispatched = 0;
      let interrupt = false;
      const factory: ModelTransportFactory = async () => ({
        measure: measureSdkContext,
        model: async function* (_request, _tools, _signal, authorize) {
          await authorize!(() => {
            dispatched++;
          });
          if (interrupt) {
            await pause();
            await resume();
          }
          const content = JSON.stringify({
            memories: [
              {
                key: 'demo',
                category: 'preference',
                title: '客户演示',
                summary: '客户演示时先讲这版改了什么。',
                scope: '经常做的客户演示',
                citations: [{ paragraphId: 'message', quote: '先讲这版改了什么' }],
              },
            ],
          });
          yield {
            type: 'complete',
            reply: { message: { content, tool_calls: [] }, usage: { total_tokens: 30 } },
          };
        },
      });
      await pause();
      await runAccountMemoryLearning(pool, { factory });
      expect(dispatched).toBe(1);
      expect(await calls()).toEqual([{ owner_id: running, actual_tokens: 30 }]);
      await resume();
      await runAccountMemoryLearning(pool, { factory });
      expect(dispatched).toBe(1);
      await enqueue(paused);
      interrupt = true;
      await runAccountMemoryLearning(pool, { factory });
      expect(dispatched).toBe(2);
      expect(await calls()).toEqual([
        { owner_id: running, actual_tokens: 30 },
        { owner_id: paused, actual_tokens: 30 },
      ]);
      expect((await pool.query('SELECT owner_id FROM account_memory_items')).rows).toEqual([
        { owner_id: running },
      ]);
      interrupt = false;
      await runAccountMemoryLearning(pool, { factory });
      expect(dispatched).toBe(2);
      expect(
        (
          await pool.query('SELECT state FROM account_memory_learning_jobs WHERE owner_id=$1', [
            paused,
          ])
        ).rows,
      ).toEqual([{ state: 'done' }, { state: 'done' }]);
    } finally {
      await close();
    }
  },
);
