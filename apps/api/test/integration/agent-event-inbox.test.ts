import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { cancelConversationRun } from '../../src/agent/run/run-actions.js';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import { configureTestModel, controlledModelDeps } from '../helpers/model-selection.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;
const timeContext = loadTimeContext('fixture-v1');

maybe('agent event inbox admission', () => {
  let database: IntegrationDatabase;
  beforeAll(async () => {
    database = await createIntegrationDatabase();
  });
  afterAll(async () => {
    await database?.close();
  });

  function admissionDeps(pool: IntegrationDatabase['pool']) {
    return controlledModelDeps({
      pool,
      timeContext,
      harness: {
        maxIterations: 8,
        maxTokens: 8000,
        contextPolicy: createContextPolicy({ completionCap: 512, model: 'inbox-fixture' }),
        // oxlint-disable-next-line require-yield -- Admission-only test never executes the model.
        model: async function* () {
          throw new Error('admission test must not execute model');
        },
      },
    });
  }

  it('durably deduplicates chat across independent PG sessions and rejects key reuse with other data', async () => {
    const { pool } = database;
    const other = database.connect();
    try {
      const { userId } = await seedAdmittedSession(pool);
      await configureTestModel(pool, userId, 'inbox-fixture');
      const conversationId = await createFixtureConversation(pool, userId);
      const key = randomUUID();
      const body = { conversation_id: conversationId, raw_text: '你好' };
      const depsPool = admissionDeps(pool);
      const depsOther = admissionDeps(other);
      const results = await Promise.all([
        startConversationRun(depsPool, userId, randomUUID(), body, key),
        startConversationRun(depsOther, userId, randomUUID(), body, key),
      ]);
      const fresh = results.find((item) => item.context);
      const replay = results.find((item) => !item.context);
      expect(fresh?.context).not.toBeNull();
      expect(replay?.runId).toBe(fresh?.runId);
      expect(replay?.replay).toEqual([]);
      const binding = await pool.query(
        `SELECT e.run_id,e.handed_off_at,m.content,a.attempt_no
          FROM agent_event_inbox e
          JOIN agent_runs r ON r.id=e.run_id
          JOIN messages m ON m.id=r.input_message_id
          JOIN run_attempts a ON a.run_id=r.id
          WHERE e.owner_id=$1 AND e.source='chat'`,
        [userId],
      );
      expect(binding.rows).toEqual([
        {
          run_id: fresh?.runId,
          handed_off_at: expect.any(Date),
          content: body.raw_text,
          attempt_no: 1,
        },
      ]);

      if (!fresh?.context) throw new Error('chat did not start');
      expect(await startConversationRun(depsPool, userId, randomUUID(), body, key)).toMatchObject({
        runId: fresh?.runId,
        context: null,
      });
      await expect(
        startConversationRun(
          depsPool,
          userId,
          randomUUID(),
          { ...body, raw_text: '其他正文' },
          key,
        ),
      ).rejects.toMatchObject({
        errorCode: 'STATE_CONFLICT',
        message: 'idempotency key reused with a different body',
      });

      await pool.query(
        "UPDATE idempotency_keys SET expires_at=clock_timestamp() - interval '1 day' WHERE owner_id=$1 AND scope='conversation_run'",
        [userId],
      );
      const nextConversation = await createFixtureConversation(pool, userId);
      const next = await startConversationRun(
        depsPool,
        userId,
        randomUUID(),
        { conversation_id: nextConversation, raw_text: '新正文' },
        key,
      );
      expect(next.context).not.toBeNull();
      expect(next.runId).not.toBe(fresh.runId);
      const retained = await pool.query(
        `SELECT source_key,run_id FROM agent_event_inbox
          WHERE owner_id=$1 AND source='chat' ORDER BY created_at,id`,
        [userId],
      );
      expect(retained.rows).toEqual([
        { source_key: JSON.stringify([key, fresh.runId]), run_id: fresh.runId },
        { source_key: JSON.stringify([key, next.runId]), run_id: next.runId },
      ]);
    } finally {
      await other.end();
    }
  });

  it('serializes delegated chat sources and leaves the losing input uncommitted', async () => {
    const { pool } = database;
    const { userId } = await seedAdmittedSession(pool);
    const conversationId = await createFixtureConversation(pool, userId);
    const model = 'inbox-fixture';
    await configureTestModel(pool, userId, model);
    const deps = controlledModelDeps({
      pool,
      timeContext,
      harness: {
        maxIterations: 8,
        maxTokens: 8000,
        contextPolicy: createContextPolicy({ completionCap: 512, model }),
        model() {
          throw new Error('admission and cancellation must not call the model');
        },
      },
    });
    const chat = {
      conversation_id: conversationId,
      execution: 'harness',
      authorization_revision: 'delegation/1',
    };
    const first = { ...chat, raw_text: '第一条' };
    const second = { ...chat, raw_text: '第二条' };
    const replies = await Promise.allSettled([
      startConversationRun(deps, userId, randomUUID(), first, 'first'),
      startConversationRun(deps, userId, randomUUID(), second, 'second'),
    ]);
    const successIndex = replies.findIndex((reply) => reply.status === 'fulfilled');
    const success = replies[successIndex];
    expect(success?.status).toBe('fulfilled');
    expect(replies[1 - successIndex]).toMatchObject({
      status: 'rejected',
      reason: { errorCode: 'STATE_CONFLICT', message: 'conversation has a running Run' },
    });
    const counts = await pool.query(
      `SELECT (SELECT count(*)::int FROM messages WHERE conversation_id=$1 AND role='user') AS messages,
              (SELECT count(*)::int FROM agent_runs WHERE conversation_id=$1) AS runs,
              (SELECT count(*)::int FROM agent_event_inbox WHERE conversation_id=$1) AS events`,
      [conversationId],
    );
    expect(counts.rows[0]).toEqual({ messages: 1, runs: 1, events: 1 });
    if (success?.status !== 'fulfilled' || !success.value.context)
      throw new Error('chat did not start');
    await cancelConversationRun(deps, userId, conversationId, success.value.runId, randomUUID(), {
      idempotency_key: randomUUID(),
    });
    const retry = await startConversationRun(
      deps,
      userId,
      randomUUID(),
      successIndex === 0 ? second : first,
      successIndex === 0 ? 'second' : 'first',
    );
    expect(retry.context?.userMessageId).toBeDefined();
    expect(retry.runId).not.toBe(success.value.runId);
  });

  it('rolls back the user input, Run and attempt when handoff cannot commit', async () => {
    const { pool } = database;
    const { userId } = await seedAdmittedSession(pool);
    await configureTestModel(pool, userId, 'inbox-fixture');
    const conversationId = await createFixtureConversation(pool, userId);
    await pool.query(`
      CREATE FUNCTION fail_test_inbox_handoff() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'integration handoff fault';
      END;
      $$;
      CREATE TRIGGER fail_test_inbox_handoff BEFORE UPDATE OF run_id ON agent_event_inbox
      FOR EACH ROW EXECUTE FUNCTION fail_test_inbox_handoff();
    `);
    const deps = admissionDeps(pool);
    const body = { conversation_id: conversationId, raw_text: '原始输入' };
    await expect(
      startConversationRun(deps, userId, randomUUID(), body, 'same-key'),
    ).rejects.toThrow('integration handoff fault');
    const counts = await pool.query(
      `SELECT (SELECT count(*)::int FROM messages WHERE conversation_id=$1) AS messages,
              (SELECT count(*)::int FROM agent_runs WHERE conversation_id=$1) AS runs,
              (SELECT count(*)::int FROM run_attempts WHERE owner_id=$2) AS attempts,
              (SELECT count(*)::int FROM agent_event_inbox WHERE conversation_id=$1) AS events`,
      [conversationId, userId],
    );
    expect(counts.rows[0]).toEqual({ messages: 0, runs: 0, attempts: 0, events: 0 });

    await pool.query('DROP TRIGGER fail_test_inbox_handoff ON agent_event_inbox');
    expect(
      (await startConversationRun(deps, userId, randomUUID(), body, 'same-key')).context,
    ).not.toBeNull();
  });
});
