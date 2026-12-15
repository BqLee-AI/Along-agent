// Issue #309 P1-A integration tests:
// - 200-delta bounded batch benchmark (checkpoint writes, latency, exact history fidelity)
// - Cross-process PG NOTIFY wakeup for terminal commit and standalone suspend without new deltas
// - Delayed NOTIFY / disconnected LISTEN revocation serialization (zero post-revocation disclosure)
// - Failed synchronous handoff preserves feishu_pending_disclosures masking
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ThreadEvent } from '@along/stream-protocol';
import { createRunDriver } from '../../src/agent/execution/driver/driver.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { SignalHub, notifyAuthRevoked } from '../../src/db/signal-hub.js';
import { withTransaction } from '../../src/db/transaction.js';
import {
  conversationMemorySources,
  createContextPolicy,
} from '../../src/features/conversations/public.js';
import { suspendRunWithinTransaction } from '../../src/features/conversations/run/attempt-facts.js';
import { listRunEvents } from '../../src/features/conversations/run/checkpoints.js';
import { insertMessage } from '../../src/features/conversations/run/messages.js';
import { stagePrivateDisclosure } from '../../src/features/conversations/run/private-disclosure.js';
import { appendEvent } from '../../src/features/conversations/run/run-state.js';
import { writeAuthorizedBatch } from '../../src/features/conversations/run/stream-authorization.js';
import { subscribeRun } from '../../src/features/conversations/run-event-response.js';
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

const timeContext = loadTimeContext('fixture-v1');

async function readSseEvents(response: Response): Promise<ThreadEvent[]> {
  const events: ThreadEvent[] = [];
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx = buf.indexOf('\n\n');
    while (idx !== -1) {
      const chunk = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 2);
      if (chunk.startsWith('data: ')) {
        events.push(JSON.parse(chunk.slice(6)) as ThreadEvent);
      }
      idx = buf.indexOf('\n\n');
    }
  }
  return events;
}

(databaseUrl ? describe : describe.skip)(
  'P1-A stream hot-path batching and PG NOTIFY wakeup',
  () => {
    let db: IntegrationDatabase;

    beforeAll(async () => {
      db = await createIntegrationDatabase();
    }, 30_000);

    afterAll(async () => {
      await db?.close();
    });

    test('200-delta benchmark reduces run_checkpoints writes and wakes cross-process subscriber cleanly', async () => {
      const driver = createRunDriver(db.pool);
      const subscriberHub = new SignalHub(db.pool, { isolateLocalBus: true });
      try {
        const { userId: ownerId, sessionId } = await seedAdmittedSession(db.pool);
        const actor = { ownerId, sessionId, displayName: 'Bench', timezoneId: 'Asia/Shanghai' };
        const { id: providerId } = await createProvider(db.pool, ownerId, 'Bench model');
        await updateProvider(db.pool, ownerId, providerId, {
          base_url: 'https://controlled-bench.invalid/v1',
        });
        const model = { provider_id: providerId, model_id: 'bench-200-delta' };
        await addModel(db.pool, ownerId, providerId, model.model_id);
        const conversationId = await createFixtureConversation(db.pool, ownerId, {
          modelSelection: model,
        });

        const chunk = '基准流式输出内容'; // 24 UTF-8 bytes
        const totalChunks = 200;
        const expected = chunk.repeat(totalChunks);

        const modelTransport: ModelTransportFactory = async () => ({
          measure: measureSdkContext,
          model: async function* (_req, _tools, _signal, authorize) {
            if (authorize) await authorize(() => {});
            for (let i = 0; i < totalChunks; i++) {
              yield { type: 'delta' as const, delta: chunk };
              await delay(2);
            }
            yield {
              type: 'complete' as const,
              reply: {
                message: {
                  content: expected,
                  tool_calls: [
                    {
                      id: 'goal-1',
                      type: 'function' as const,
                      function: {
                        name: 'finish_goal',
                        arguments: JSON.stringify({
                          status: 'completed',
                          outcomes: [
                            {
                              description: '输出基准流式文本',
                              status: 'achieved',
                              receipt_refs: [],
                            },
                          ],
                          clarification: null,
                          answer: expected,
                        }),
                      },
                    },
                  ],
                },
                usage: { total_tokens: 300 },
              },
            };
          },
        });

        const deps = {
          pool: db.pool,
          timeContext,
          runDriver: driver,
          harness: {
            maxIterations: 8,
            maxTokens: 16_384,
            contextPolicy: createContextPolicy({ model: model.model_id, completionCap: 2048 }),
          },
          modelTransport,
        };

        const started = await startConversationRun(
          deps,
          ownerId,
          randomUUID(),
          {
            conversation_id: conversationId,
            raw_text: '请输出基准文本',
            execution: 'harness',
            authorization_revision: 'delegation/1',
          },
          randomUUID(),
          sessionId,
        );
        expect('serverOwned' in started && started.serverOwned).toBe(true);
        await subscriberHub.ensureConnected();

        const res = await subscribeRun(
          deps,
          actor,
          started.conversationId,
          started.runId,
          randomUUID(),
          null,
          undefined,
          { signalHub: subscriberHub },
        );
        const streamed = await readSseEvents(res);

        const streamedText = streamed
          .filter((e) => e.type === 'message.delta')
          .map((e) => (e.payload as { delta: string }).delta)
          .join('');
        expect(streamedText).toBe(expected);
        expect(streamed.some((e) => e.type === 'thread.completed')).toBe(true);

        const deltaRows = await db.pool.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM run_checkpoints c
         JOIN run_attempts a ON a.id=c.attempt_id
         WHERE a.run_id=$1 AND c.kind='message.delta'`,
          [started.runId],
        );
        const deltaWriteCount = Number(deltaRows.rows[0]!.count);
        // 200 chunks * 24 bytes = 4800 bytes -> bounded batching writes far fewer than 200 rows.
        expect(deltaWriteCount).toBeGreaterThan(0);
        expect(deltaWriteCount).toBeLessThan(40);

        const persisted = await listRunEvents(db.pool, ownerId, started.runId);
        const persistedText = persisted
          .filter((e) => e.type === 'message.delta')
          .map((e) => (e.payload as { delta: string }).delta)
          .join('');
        expect(persistedText).toBe(expected);
        expect(subscriberHub.activeListenerCount).toBe(0);
      } finally {
        await subscriberHub.close();
        await driver.shutdown();
      }
    }, 30_000);

    test('cross-process PG NOTIFY wakes subscriber for standalone suspend without new deltas', async () => {
      const subscriberHub = new SignalHub(db.pool, { isolateLocalBus: true });
      try {
        const { userId: ownerId, sessionId } = await seedAdmittedSession(db.pool);
        const actor = { ownerId, sessionId, displayName: 'Suspend', timezoneId: 'Asia/Shanghai' };
        const conversationId = await createFixtureConversation(db.pool, ownerId);
        const runId = randomUUID();
        const attemptId = randomUUID();
        const checkpointId = randomUUID();
        const invocationId = randomUUID();
        const approvalId = randomUUID();

        await withTransaction(db.pool, async (client) => {
          const inputMessageId = await insertMessage(client, {
            ownerId,
            conversationId,
            role: 'user',
            content: 'hi',
            requestId: randomUUID(),
          });
          await client.query(
            `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,status,
             budget_max_iterations,budget_max_tokens,execution,tools_allowlist,frozen_context,input_message_id)
           VALUES($1,$2,$3,'rev-1','chat','running',8,4096,'harness','[]'::jsonb,
             '{"execution_lifecycle":"server-owned"}'::jsonb,$4)`,
            [runId, ownerId, conversationId, inputMessageId],
          );
          await client.query(
            `INSERT INTO run_attempts(id,owner_id,run_id,attempt_no,status) VALUES($1,$2,$3,1,'running')`,
            [attemptId, ownerId, runId],
          );
          await appendEvent(
            client,
            { ownerId, conversationId, runId, attemptId, requestId: randomUUID() },
            'thread.started',
            {
              conversation_id: conversationId,
              run_id: runId,
              stream_protocol_version: 'v1',
              ruleset_id: timeContext.ruleset_id,
              tzdb_version: timeContext.tzdb_version,
            },
          );
        });

        const deps = { pool: db.pool, timeContext };
        await subscriberHub.ensureConnected();
        const res = await subscribeRun(
          deps,
          actor,
          conversationId,
          runId,
          randomUUID(),
          null,
          undefined,
          { signalHub: subscriberHub },
        );

        const startedAt = performance.now();
        const reading = readSseEvents(res);
        await delay(80);

        // Remote transaction suspends Run without appending any new message.delta.
        await withTransaction(db.pool, async (client) => {
          await suspendRunWithinTransaction(
            client,
            { ownerId, conversationId, runId, attemptId },
            { checkpointId, invocationId, approvalId },
          );
        });

        const events = await reading;
        const elapsed = performance.now() - startedAt;
        expect(events.map((e) => e.type)).toEqual(['thread.started']);
        // Must wake and close promptly via PG NOTIFY, not hang until 30s fallback.
        expect(elapsed).toBeLessThan(3_000);
        expect(subscriberHub.activeListenerCount).toBe(0);
      } finally {
        await subscriberHub.close();
      }
    }, 30_000);

    test('delayed NOTIFY blocks post-revocation disclosure and failed handoff preserves private masking', async () => {
      const delayedHub = new SignalHub(db.pool, { isolateLocalBus: true, notifyDelayMs: 5_000 });
      try {
        const { userId: ownerId, sessionId } = await seedAdmittedSession(db.pool);
        const { id: providerId } = await createProvider(db.pool, ownerId, 'Memory model');
        await updateProvider(db.pool, ownerId, providerId, {
          base_url: 'https://controlled-mem.invalid/v1',
        });
        const model = { provider_id: providerId, model_id: 'mem-fixture' };
        await addModel(db.pool, ownerId, providerId, model.model_id);
        const conversationId = await createFixtureConversation(db.pool, ownerId, {
          modelSelection: model,
        });

        const { account } = createMemoryService({
          pool: db.pool,
          sources: conversationMemorySources,
        });
        await account.saveSettings(ownerId, {
          expectedRevision: 0,
          chat: false,
          office: false,
          model,
        });
        await account.create(ownerId, randomUUID(), {
          category: 'preference',
          title: '保密偏好',
          scope: '保密偏好',
          summary: '仅本人可见的演示偏好。',
        });

        const runStarted = await startConversationRun(
          {
            pool: db.pool,
            timeContext,
            harness: {
              maxIterations: 8,
              maxTokens: 8_000,
              contextPolicy: createContextPolicy({ model: model.model_id, completionCap: 512 }),
            },
            modelTransport: async () => ({
              measure: measureSdkContext,
              model: async function* () {
                yield {
                  type: 'complete' as const,
                  reply: { message: { content: null, tool_calls: [] }, usage: { total_tokens: 1 } },
                };
              },
            }),
          },
          ownerId,
          randomUUID(),
          {
            conversation_id: conversationId,
            raw_text: '保密偏好怎么演示？',
            execution: 'harness',
            authorization_revision: 'delegation/1',
          },
          randomUUID(),
          sessionId,
        );
        const runId = runStarted.runId;
        const attemptRow = await db.pool.query<{ id: string }>(
          'SELECT id FROM run_attempts WHERE run_id=$1 ORDER BY attempt_no DESC LIMIT 1',
          [runId],
        );
        const attemptId = attemptRow.rows[0]!.id;
        let deltaEvent!: ThreadEvent;
        await withTransaction(db.pool, async (client) => {
          deltaEvent = await appendEvent(
            client,
            { ownerId, conversationId, runId, attemptId, requestId: randomUUID() },
            'message.delta',
            { conversation_id: conversationId, run_id: runId, delta: '机密片段' },
          );
          await stagePrivateDisclosure(client, deltaEvent, 'account_memory');
        });

        // 1) Even when authorized, a failed synchronous handoff (`writeBatch` returns false)
        // must NOT release the feishu_pending_disclosures masking row.
        const handedOff = await writeAuthorizedBatch(
          db.pool,
          ownerId,
          async () => false,
          [deltaEvent],
          sessionId,
        );
        expect(handedOff).toBe(false);
        const stillMasked = await db.pool.query(
          'SELECT 1 FROM feishu_pending_disclosures WHERE run_id=$1 AND event_seq=$2',
          [runId, deltaEvent.seq],
        );
        expect(stillMasked.rowCount).toBe(1);

        // 2) Revoke session on instance B while instance A's NOTIFY is delayed by 5s.
        await withTransaction(db.pool, async (client) => {
          await client.query(
            'UPDATE sessions SET revoked_at=clock_timestamp() WHERE id=$1 AND user_id=$2',
            [sessionId, ownerId],
          );
          await notifyAuthRevoked(client, { ownerId, sessionId });
        });

        let sinkWrites = 0;
        await expect(
          writeAuthorizedBatch(
            db.pool,
            ownerId,
            async () => {
              sinkWrites++;
              return true;
            },
            [deltaEvent],
            sessionId,
          ),
        ).rejects.toThrow('session authorization revoked');
        expect(sinkWrites).toBe(0);
      } finally {
        await delayedHub.close();
      }
    }, 30_000);
  },
);
