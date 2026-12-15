import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { HARNESS_CONTEXT_PROTOCOL_VERSION } from '@along/contracts';
import type { ConversationDeps, HarnessServices } from '../../src/agent/execution/contracts.js';
import { createHarnessSession } from '../../src/agent/execution/attempt/session.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { withTransaction } from '../../src/db/transaction.js';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import { listRunEvents } from '../../src/features/conversations/run/checkpoints.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { configureTestModel, controlledModelDeps } from '../helpers/model-selection.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession as seedSession,
  type IntegrationDatabase,
} from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;
maybe('harness trusted pre-model answer boundary and legacy routing checkpoints', () => {
  let database: IntegrationDatabase;
  let deps: ConversationDeps;
  beforeAll(async () => {
    database = await createIntegrationDatabase();
    deps = controlledModelDeps({
      pool: database.pool,
      timeContext: loadTimeContext('fixture-v1'),
      harness: {
        maxIterations: 8,
        maxTokens: 8000,
        contextPolicy: createContextPolicy({
          completionCap: 512,
          model: 'premodel-answer-test',
        }),
        // oxlint-disable-next-line require-yield -- Failure-only provider intentionally emits no events.
        model: async function* () {
          throw new Error('provider must not be called');
        },
      } satisfies HarnessServices,
    });
  });
  afterAll(async () => {
    await database?.close();
  });

  it('rejects native pre-model answer without accepting or disclosing any delta and writes zero routing checkpoints', async () => {
    const actor = await seedSession(database.pool, {});
    await configureTestModel(database.pool, actor.userId, 'premodel-answer-test');
    const started = await startConversationRun(
      deps,
      actor.userId,
      randomUUID(),
      {
        conversation_id: await createFixtureConversation(database.pool, actor.userId),
        execution: 'harness',
        raw_text: '/timezone',
        idempotency_key: randomUUID(),
      },
      null,
    );
    if (!started.context) throw new Error('fresh context missing');
    const routingRows = await database.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM run_checkpoints c JOIN run_attempts a ON a.id=c.attempt_id
       WHERE a.run_id=$1 AND c.kind LIKE 'harness_routing_%'`,
      [started.runId],
    );
    expect(routingRows.rows[0]?.n).toBe(0);

    const disclosed: unknown[] = [];
    const session = await createHarnessSession(
      deps,
      started.context,
      async (event) => {
        disclosed.push(event);
        return true;
      },
      new AbortController().signal,
    );
    try {
      expect(
        await session.handleRequest({
          protocol: HARNESS_CONTEXT_PROTOCOL_VERSION,
          type: 'pause_probe',
          request_ref: randomUUID(),
        }),
      ).toEqual({ pending: false });
      await expect(
        session.handleRequest({
          protocol: HARNESS_CONTEXT_PROTOCOL_VERSION,
          type: 'answer',
          request_ref: randomUUID(),
          delta: '伪造已完成且未经 provider 接受的答案',
        }),
      ).rejects.toThrow('native answer must match the accepted model delta');
      expect(disclosed).toEqual([]);
      expect(await listRunEvents(database.pool, actor.userId, started.runId)).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it('safely ignores historical harness_routing_* checkpoints when listing Run events', async () => {
    const actor = await seedSession(database.pool, {});
    const conversationId = await createFixtureConversation(database.pool, actor.userId);
    const [messageId, runId, attemptId] = [randomUUID(), randomUUID(), randomUUID()];
    // Seed a real historical 0020 routing policy checkpoint in the same transaction
    // as the Run and attempt so the immutable 0020 trigger accepts it cleanly.
    await withTransaction(database.pool, async (client) => {
      await client.query(
        `INSERT INTO messages(id, owner_id, conversation_id, role, content)
         VALUES ($1, $2, $3, 'user', '历史检查点兼容检查')`,
        [messageId, actor.userId, conversationId],
      );
      await client.query(
        `INSERT INTO agent_runs(id, owner_id, conversation_id, input_message_id, agent_revision, mode, execution, status, budget_max_iterations, budget_max_tokens)
         VALUES ($1, $2, $3, $4, 'assistant/r1', 'chat', 'harness', 'done', 4, 4000)`,
        [runId, actor.userId, conversationId, messageId],
      );
      await client.query(
        `INSERT INTO run_attempts(id, owner_id, run_id, attempt_no, status)
         VALUES ($1, $2, $3, 1, 'done')`,
        [attemptId, actor.userId, runId],
      );
      await client.query(
        `INSERT INTO run_checkpoints(owner_id, attempt_id, step_no, kind, payload)
         VALUES ($1, $2, 0, 'harness_routing_policy', $3::jsonb)`,
        [
          actor.userId,
          attemptId,
          JSON.stringify({
            owner_id: actor.userId,
            run_id: runId,
            attempt_id: attemptId,
            message_id: messageId,
            policy: { revision: 'r2b/1', mode: 'off' },
          }),
        ],
      );
    });
    expect(await listRunEvents(database.pool, actor.userId, runId)).toEqual([]);
  });
});
