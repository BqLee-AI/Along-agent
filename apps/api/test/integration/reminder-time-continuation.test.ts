import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { GoalResult } from '@along/contracts';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import type { ToolContext } from '../../src/agent/tools/contracts.js';
import { invokeTool, reserveToolInvocation } from '../../src/agent/tools/gateway.js';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { configureTestModel } from '../helpers/model-selection.js';
import { admitTestUser, createIntegrationDatabase, type IntegrationDatabase } from './setup.js';

let db: IntegrationDatabase;
const originalAnchor = '2027-11-03T02:00:00Z';
const replyReceivedAt = '2027-11-03T02:02:00Z';
beforeAll(async () => {
  db = await createIntegrationDatabase();
  // Advance admission time without crossing the local midnight that requires a new date.
  await db.pool.query(`CREATE TABLE reminder_test_clock (at timestamptz NOT NULL);
    INSERT INTO reminder_test_clock VALUES ('${originalAnchor}');
    CREATE FUNCTION clock_timestamp() RETURNS timestamptz LANGUAGE sql AS
      'SELECT at FROM reminder_test_clock';`);
});
afterAll(async () => {
  await db?.close();
});

async function createReminder(ctx: ToolContext, callKey: string, rawTime: string, note: string) {
  const toolId = 'create_reminder';
  const args = { raw_time_text: rawTime, note, occurrence: 'once' };
  const binding = await reserveToolInvocation(db.pool, ctx, { callKey, toolId, args });
  return invokeTool(db.pool, ctx, { ...binding, toolId, args });
}

test('a timezone-only reply preserves both reminder times and the original local date anchor', async () => {
  const ownerId = randomUUID();
  await db.pool.query("INSERT INTO users(id,auth_email,display_name) VALUES($1,$2,'tester')", [
    ownerId,
    `${ownerId}@reminder-continuation.test`,
  ]);
  await admitTestUser(db.pool, ownerId);
  await configureTestModel(db.pool, ownerId, 'reminder-continuation');
  const conversationId = await createFixtureConversation(db.pool, ownerId);
  const deps = {
    pool: db.pool,
    timeContext: loadTimeContext('fixture-v1'),
    harness: {
      maxIterations: 8,
      maxTokens: 8000,
      contextPolicy: createContextPolicy({ completionCap: 512, model: 'reminder-continuation' }),
    },
    modelTransport: async () => {
      throw new Error('admit the Run and exercise its real tool gateway directly');
    },
  };
  const selections = [
    {
      rawTime: '明天15:00',
      note: '交报告',
      wall: '2027-11-04 15:00',
      utc: '2027-11-04T07:00:00.000Z',
    },
    {
      rawTime: '后天16:00',
      note: '取包裹',
      wall: '2027-11-05 16:00',
      utc: '2027-11-05T08:00:00.000Z',
    },
  ];
  const body = { conversation_id: conversationId, authorization_revision: 'delegation/1' };
  const { context: original } = await startConversationRun(
    deps,
    ownerId,
    randomUUID(),
    { ...body, raw_text: '明天15:00提醒我交报告，后天16:00提醒我取包裹。' },
    null,
  );
  if (!original) throw new Error('expected a fresh original Run');
  expect(original.anchorReceivedAtUtc).toBe(originalAnchor);
  for (const { rawTime, note } of selections) {
    expect(await createReminder(original, note, rawTime, note)).toMatchObject({
      status: 'ok',
      result: { kind: 'clarify', reason: 'TIMEZONE_MISSING' },
    });
  }
  expect((await db.pool.query('SELECT id FROM tasks WHERE owner_id=$1', [ownerId])).rows).toEqual(
    [],
  );
  const goal: GoalResult = {
    status: 'blocked',
    outcomes: selections.map(({ note }) => ({
      description: note,
      status: 'blocked',
      receipt_refs: [],
    })),
    clarification: { kind: 'timezone', question: '哪个时区？' },
    answer: '请补充时区。',
  };
  await db.pool.query(
    "UPDATE run_attempts SET status='done',ended_at=clock_timestamp() WHERE id=$1",
    [original.attemptId],
  );
  await db.pool.query(
    "UPDATE agent_runs SET status='done',ended_at=clock_timestamp(),goal_result=$2 WHERE id=$1",
    [original.runId, goal],
  );
  await db.pool.query('UPDATE reminder_test_clock SET at=$1', [replyReceivedAt]);

  const { context: next } = await startConversationRun(
    deps,
    ownerId,
    randomUUID(),
    { ...body, raw_text: '上海时间', clarification_of_run_id: original.runId },
    null,
  );
  if (!next) throw new Error('expected a fresh clarification Run');
  expect(next).toMatchObject({
    anchorReceivedAtUtc: originalAnchor,
    receivedAtUtc: replyReceivedAt,
    confirmedTimezone: 'Asia/Shanghai',
  });

  expect(await createReminder(next, 'changed', '后天17:00', '取包裹')).toMatchObject({
    status: 'ok',
    result: { kind: 'clarify', reason: 'DATE_SOURCE_UNCLEAR' },
  });
  const expected = [];
  for (const { rawTime, note, wall, utc } of selections) {
    const outcome = await createReminder(next, note, rawTime, note);
    const receipt = {
      kind: 'task_created',
      wall_time: wall,
      fire_at_utc: utc,
      timezone_id: 'Asia/Shanghai',
      original_note: note,
    };
    expect(outcome).toMatchObject({ status: 'ok', result: receipt });
    if (outcome.status !== 'ok' || outcome.result.kind !== 'task_created')
      throw new Error('expected a task receipt');
    expected.push({
      id: outcome.result.task_id,
      source_invocation_id: outcome.invocationId,
      source_approval_id: null,
      wall_time: wall,
      fire_at_utc: new Date(utc),
      timezone_id: 'Asia/Shanghai',
      original_note: note,
      events: ['created'],
      commands: [
        {
          kind: 'schedule',
          task_id: outcome.result.task_id,
          fire_at_utc: utc,
          timezone_id: 'Asia/Shanghai',
        },
      ],
      accepted_result: { status: 'ok', result: { ...receipt, task_id: outcome.result.task_id } },
    });
  }
  const { rows } = await db.pool.query(
    `SELECT t.id,t.source_invocation_id,t.source_approval_id,t.wall_time,t.fire_at_utc,t.timezone_id,t.original_note,
       ARRAY(SELECT e.type FROM task_events e WHERE e.task_id=t.id) AS events,
       ARRAY(SELECT o.command FROM outbox o WHERE o.task_id=t.id) AS commands,
       i.accepted_result
     FROM tasks t LEFT JOIN tool_invocations i ON i.invocation_id=t.source_invocation_id AND i.run_id=$2
     WHERE t.owner_id=$1 ORDER BY t.wall_time`,
    [ownerId, next.runId],
  );
  expect(rows).toMatchObject(expected);
});
