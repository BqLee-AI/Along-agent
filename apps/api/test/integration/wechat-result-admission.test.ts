import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { encodeChatMessage } from '@along/contracts';
import { HARNESS_CONTEXT_PROTOCOL_VERSION } from '../../src/platform/harness-contracts';
import type { ConversationDeps } from '../../src/agent/execution/contracts.js';
import { createRunDriver } from '../../src/agent/execution/driver/driver.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { cancelConversationRun } from '../../src/agent/run/run-actions.js';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import { configureTestModel, controlledModelDeps } from '../helpers/model-selection.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { createIntegrationDatabase, databaseUrl, seedAdmittedSession } from './setup.js';

type RunHarnessStart = Parameters<NonNullable<ConversationDeps['runHarness']>>[0]['start'];

const suite = databaseUrl ? describe : describe.skip;
suite('WeChat result admission', () => {
  test('freezes one server-owned Run; the harness gets its task, and chat retains the user text', async () => {
    const db = await createIntegrationDatabase();
    const driver = createRunDriver(db.pool);
    try {
      const { userId, sessionId } = await seedAdmittedSession(db.pool);
      await configureTestModel(db.pool, userId, 'fixture-model');
      const conversation_id = await createFixtureConversation(db.pool, userId);
      let received = Promise.withResolvers<RunHarnessStart>();
      const deps = controlledModelDeps({
        pool: db.pool,
        timeContext: loadTimeContext('fixture-v1'),
        runDriver: driver,
        harness: {
          maxIterations: 8,
          maxTokens: 8000,
          contextPolicy: createContextPolicy({ completionCap: 512, model: 'fixture-model' }),
          // oxlint-disable-next-line require-yield -- The fixture stops at the validated start frame.
          model: async function* () {
            throw new Error('unexpected model call');
          },
        },
        async runHarness({ start }) {
          received.resolve(start);
        },
      });
      const request = '查欧盟电池法规，老板说需要一份摘要';
      const task = `${request}。并附上来源。`;
      const raw_text = `${request}。请把结果发我微信。并附上来源。`;
      const body = {
        conversation_id,
        execution: 'harness',
        authorization_revision: 'delegation/1',
        raw_text,
      };
      const send = (request: unknown, key = randomUUID(), owner = userId) =>
        startConversationRun(deps, owner, randomUUID(), request, key, sessionId);
      const cancel = (runId: string) =>
        cancelConversationRun(deps, userId, conversation_id, runId, randomUUID(), {
          idempotency_key: randomUUID(),
        });
      const key = randomUUID();
      const run = await send(body, key);
      expect(run.serverOwned).toBe(true);
      const start = await received.promise;
      expect(start.protocol).toBe(HARNESS_CONTEXT_PROTOCOL_VERSION);
      expect(start).toMatchObject({ r3_context: { input: { content: task } } });
      expect(start.tools.some((tool) => /wechat/i.test(tool.name))).toBe(false);
      expect((await send(body, key)).runId).toBe(run.runId);
      await expect(send({ ...body, raw_text: task }, key)).rejects.toThrow('idempotency key');
      const foreign = await seedAdmittedSession(db.pool);
      await expect(send(body, randomUUID(), foreign.userId)).rejects.toThrow();

      const stored = await db.pool.query<{ content: string; source: string }>(
        `SELECT m.content,e.source
         FROM agent_runs r JOIN messages m ON m.id=r.input_message_id
         JOIN agent_event_inbox e ON (e.run_id,e.owner_id,e.conversation_id) =
           (r.id,r.owner_id,r.conversation_id)
         WHERE r.id=$1 AND r.owner_id=$2`,
        [run.runId, userId],
      );
      expect(stored.rows).toEqual([{ content: raw_text, source: 'chat' }]);
      // The fixture observes the start frame without completing the delegated Run.
      await cancel(run.runId);

      received = Promise.withResolvers<RunHarnessStart>();
      const files = [{ name: 'source.txt', text: '查另外一项当地法规，查完发我微信。' }];
      const nextText = '继续比对两项法规的适用日期';
      const withFiles = await send({ ...body, raw_text: nextText, files });
      expect(await received.promise).toMatchObject({
        r3_context: {
          messages: expect.arrayContaining([
            expect.objectContaining({ role: 'user', content: raw_text }),
          ]),
          input: { content: encodeChatMessage(nextText, files) },
        },
      });
      await cancel(withFiles.runId);

      received = Promise.withResolvers<RunHarnessStart>();
      const relayedText = '查一下报告，老板建议查完发我微信。';
      const relayed = await send({ ...body, raw_text: relayedText });
      expect(await received.promise).toMatchObject({
        r3_context: { input: { content: relayedText } },
      });
      await cancel(relayed.runId);

      // Business and request-bound harness admissions must not honor even the same exact text.
      const requestBound = { ...deps, runDriver: undefined };
      const requestBoundRun = await startConversationRun(
        requestBound,
        userId,
        randomUUID(),
        body,
        null,
      );
      expect(requestBoundRun.context?.inputText).toBe(raw_text);
      await cancel(requestBoundRun.runId);
      await expect(
        send({ conversation_id, execution: 'business', raw_text }),
      ).rejects.toMatchObject({ errorCode: 'VALIDATION_ERROR' });
      const deliveries = await db.pool.query<{ run_id: string; status: string }>(
        "SELECT source_id AS run_id, status FROM channel_deliveries WHERE owner_id=$1 AND source_kind='bot_run'",
        [userId],
      );
      expect(deliveries.rows).toEqual([{ run_id: run.runId, status: 'unbound' }]);
    } finally {
      await driver.shutdown();
      await db.close();
    }
  });
});
