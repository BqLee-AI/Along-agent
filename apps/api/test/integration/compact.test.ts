import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { withOwnerTransaction } from '../../src/db/transaction.js';
import {
  freezeR3Context,
  readConversationCompactState,
  readLatestSummary,
  readR3Context,
} from '../../src/features/conversations/public.js';
import { compactConversation } from '../../src/agent/compact/compact-conversation.js';
import { loadTimeContext } from '../../src/features/time/public.js';
import type { ModelTransportFactory } from '../../src/features/model-providers/public.js';
import { createRlsTestDatabase } from '../helpers/pg.js';
import { databaseUrl, seedAdmittedSession } from './setup.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { configureTestModel } from '../helpers/model-selection.js';

const integration = databaseUrl ? describe : describe.skip;

integration('simplified single-table conversation compaction on PG16', () => {
  const dbPromise = createRlsTestDatabase(databaseUrl!);
  afterAll(async () => {
    await (await dbPromise).close();
  });

  const stubTransport =
    (summaryText: string): ModelTransportFactory =>
    async () => ({
      measure: () => {
        throw new Error('unexpected measure');
      },
      model: async function* () {
        yield {
          type: 'complete',
          reply: {
            message: { role: 'assistant', content: summaryText, tool_calls: [] },
            finish_reason: 'stop',
            usage: { total_tokens: 42 },
          },
        };
      },
    });

  test('compacts uncovered messages into conversation_summaries and feeds frozen R3 context on subsequent turns', async () => {
    const db = await dbPromise;
    const session = await seedAdmittedSession(db.pool);
    await configureTestModel(db.pool, session.userId, 'compact-test-model');
    const conversationId = await createFixtureConversation(db.pool, session.userId, {
      title: 'Compact Test',
    });
    const m1 = randomUUID();
    const m2 = randomUUID();
    const m3 = randomUUID();

    await withOwnerTransaction(db.pool, session.userId, async (client) => {
      await client.query(
        `INSERT INTO messages(id, owner_id, conversation_id, role, content, created_at)
         VALUES ($1, $2, $3, 'user', 'First question', now() - interval '2 seconds'),
                ($4, $2, $3, 'assistant', 'First answer', now() - interval '1 second')`,
        [m1, session.userId, conversationId, m2],
      );
    });

    const deps = {
      pool: db.pool,
      timeContext: loadTimeContext('fixture-v1'),
      modelTransport: stubTransport('Concise summary of turn 1.'),
    };

    const res1 = await compactConversation(deps, session.userId, conversationId);
    expect(res1).toMatchObject({ status: 'published', revision: 1, covered_count: 2 });

    // Repeating with no new messages returns no_content.
    const resEmpty = await compactConversation(deps, session.userId, conversationId);
    expect(resEmpty).toEqual({
      status: 'no_content',
      summary_id: null,
      revision: null,
      covered_count: 0,
    });

    // Next turn freezes summary + only the new message on agent_runs.r3_context.
    const runId = randomUUID();
    await withOwnerTransaction(db.pool, session.userId, async (client) => {
      await client.query(
        `INSERT INTO messages(id, owner_id, conversation_id, role, content)
         VALUES ($1, $2, $3, 'user', 'Follow-up turn')`,
        [m3, session.userId, conversationId],
      );
      await client.query(
        `INSERT INTO agent_runs(id, owner_id, conversation_id, agent_revision, input_message_id, mode, execution, status, budget_max_iterations, budget_max_tokens)
         VALUES ($1, $2, $3, 'test-rev', $4, 'chat', 'business', 'running', 4, 4096)`,
        [runId, session.userId, conversationId, m3],
      );
      const frozen = await freezeR3Context(client, {
        ownerId: session.userId,
        conversationId,
        runId,
        userMessageId: m3,
      });
      expect(frozen.summary).toEqual({
        id: res1.summary_id!,
        revision: '1',
        text: 'Concise summary of turn 1.',
        message_ids: [m1, m2],
      });
      expect(frozen.messages).toEqual([]);
      expect(frozen.input).toEqual({ type: 'user', message_id: m3, content: 'Follow-up turn' });

      const readBack = await readR3Context(client, {
        ownerId: session.userId,
        conversationId,
        runId,
        userMessageId: m3,
      });
      expect(readBack).toEqual(frozen);

      const latest = await readLatestSummary(client, session.userId, conversationId);
      expect(latest?.revision).toBe('1');

      const state = await readConversationCompactState(client, session.userId, conversationId);
      expect(state.uncovered.map((m) => m.id)).toEqual([m3]);
    });
  });

  test('rejects compaction while a Run is active and isolates summaries across owners via RLS', async () => {
    const db = await dbPromise;
    const ownerA = await seedAdmittedSession(db.pool);
    const ownerB = await seedAdmittedSession(db.pool);
    await configureTestModel(db.pool, ownerA.userId, 'compact-test-model');
    const conversationId = await createFixtureConversation(db.pool, ownerA.userId, {
      title: 'Active',
    });
    const runId = randomUUID();

    await withOwnerTransaction(db.pool, ownerA.userId, async (client) => {
      await client.query(
        `INSERT INTO messages(id, owner_id, conversation_id, role, content)
         VALUES ($1, $2, $3, 'user', 'Hello')`,
        [randomUUID(), ownerA.userId, conversationId],
      );
      await client.query(
        `INSERT INTO agent_runs(id, owner_id, conversation_id, agent_revision, mode, execution, status, budget_max_iterations, budget_max_tokens)
         VALUES ($1, $2, $3, 'test-rev', 'chat', 'business', 'running', 4, 4096)`,
        [runId, ownerA.userId, conversationId],
      );
    });

    const deps = {
      pool: db.pool,
      timeContext: loadTimeContext('fixture-v1'),
      modelTransport: stubTransport('Should not run'),
    };
    await expect(compactConversation(deps, ownerA.userId, conversationId)).rejects.toThrow(
      /active Run/,
    );
    await expect(compactConversation(deps, ownerB.userId, conversationId)).rejects.toThrow(
      /conversation unavailable/,
    );
  });
});
