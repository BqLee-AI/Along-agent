import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { expectApplicationRejection } from '../helpers/application-error.js';
import { readReminderTimeErrors } from '../../src/agent/tools/reminders/reminder-source.js';
import { configureTestModel } from '../helpers/model-selection.js';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GoalResult } from '@along/contracts';
import {
  acceptTargetContinuation,
  readCancellationScopeInput,
} from '../../src/agent/run/continuation/target.js';
import { acceptReminderDate } from '../../src/features/conversations/run/reminder-date-continuation.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import { utcSecondIso } from '../../src/features/time/public.js';
import {
  configureWorkspaceRegistry,
  resolveWorkspaceGrants,
} from '../../src/features/workspaces/public.js';
import {
  admitTestUser,
  createIntegrationDatabase,
  seedApproval,
  type IntegrationDatabase,
} from './setup.js';
import { invokeTool, reserveToolInvocation } from '../../src/agent/tools/gateway.js';
import { validateGoalResult } from '../../src/agent/execution/result/goal-result.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import {
  readShownCancellationCandidates,
  renderCancellationClarification,
} from '../../src/agent/tools/reminders/reminder-cancel-scope.js';

let db: IntegrationDatabase;
beforeAll(async () => {
  db = await createIntegrationDatabase();
});
afterAll(async () => {
  await db?.close();
});

interface DocumentGrant {
  workspace_id: string;
  owner_id: string;
  registration_digest: string;
  root_identity: string;
  output_directories?: Array<{ path: string; identity: string }>;
}

function documentGrant(ownerId: string): DocumentGrant {
  return {
    workspace_id: 'documents',
    owner_id: ownerId,
    registration_digest: 'a'.repeat(64),
    root_identity: 'root',
  };
}

async function fixture(
  allowlist = ['get_task', 'cancel_reminder'],
  options: {
    running?: boolean;
    noGoal?: boolean;
    scope?: boolean;
    text?: string;
    clarificationKind?: 'target_selection' | 'destination';
    workspaceGrants?: (ownerId: string) => DocumentGrant[];
    omitReminderDateSource?: boolean;
  } = {},
) {
  const ownerId = randomUUID(),
    conversationId = randomUUID(),
    runId = randomUUID(),
    messageId = randomUUID();
  await db.pool.query(
    "INSERT INTO users(id,auth_email,display_name) VALUES($1,$2,'target tester')",
    [ownerId, `${ownerId}@target.test`],
  );
  await admitTestUser(db.pool, ownerId);
  await configureTestModel(db.pool, ownerId, 'test');
  await createFixtureConversation(db.pool, ownerId, { id: conversationId });
  await db.pool.query(
    "INSERT INTO messages(id,owner_id,conversation_id,role,content,created_at) VALUES($1,$2,$3,'user',$4,clock_timestamp()-interval '1 minute')",
    [messageId, ownerId, conversationId, options.text ?? '取消提醒'],
  );
  const goal = {
    status: 'blocked',
    outcomes: [{ description: '取消提醒', status: 'blocked', receipt_refs: [] }],
    clarification: { kind: options.clarificationKind ?? 'target_selection', question: '哪一个？' },
    answer: '请选择提醒。',
  };
  await db.pool.query(
    `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,status,budget_max_iterations,budget_max_tokens,execution,tools_allowlist,frozen_context,input_message_id,goal_result) VALUES($1,$2,$3,'test','chat',$8,16,4096,'harness',$4::jsonb,$5::jsonb,$6,$7::jsonb)`,
    [
      runId,
      ownerId,
      conversationId,
      JSON.stringify(allowlist),
      JSON.stringify({
        authorization_revision: 'delegation/1',
        ...(options.scope ? { cancellationScopeRevision: 'scope/1' } : {}),
        anchorReceivedAtUtc: '2026-11-03T00:00:00Z',
        ...(options.omitReminderDateSource
          ? {}
          : { reminderDateSource: { version: 1, kind: 'new', inputMessageId: messageId } }),
        ...(options.workspaceGrants ? { workspaceGrants: options.workspaceGrants(ownerId) } : {}),
      }),
      messageId,
      options.noGoal || options.running ? null : JSON.stringify(goal),
      options.running ? 'running' : 'done',
    ],
  );
  return { ownerId, conversationId, runId, messageId };
}
const timeContext = loadTimeContext('fixture-v1');

test.each([
  { scope: true, text: '帮我取消“同名提醒”这条提醒。', normalized: true },
  { scope: true, text: '取消“同名提醒”11月5日那条。', normalized: true },
  { scope: false, text: '帮我取消“同名提醒”这条提醒。', normalized: false },
  { scope: true, text: '查询“同名提醒”有几条。', normalized: false },
])(
  'normalizes only a new same-name cancellation clarification: $text',
  async ({ scope, text, normalized }) => {
    const f = await fixture(undefined, {
      running: true,
      scope,
      text,
    });
    const ids = [randomUUID(), randomUUID()];
    for (const [index, id] of ids.entries()) {
      const source = await seedApproval(db.pool, { ownerId: f.ownerId, state: 'consumed' });
      const day = index === 0 ? '04' : '05';
      await db.pool.query(
        `INSERT INTO tasks(id,owner_id,original_note,fire_at_utc,wall_time,timezone_id,fold,
        resolved_utc_offset_seconds,tzdb_version,occurrence,state,state_version,source_approval_id)
       VALUES($1,$2,'同名提醒',$3,$4,'Asia/Shanghai',0,28800,'fixture-v1','once','scheduled',1,$5)`,
        [id, f.ownerId, `2027-11-${day}T01:20:00Z`, `2027-11-${day} 09:20`, source.id],
      );
    }
    const attemptId = randomUUID();
    await db.pool.query(
      'INSERT INTO run_attempts(id,owner_id,run_id,attempt_no) VALUES($1,$2,$3,1)',
      [attemptId, f.ownerId, f.runId],
    );
    const context = {
      ...f,
      attemptId,
      requestId: randomUUID(),
      allowlist: ['get_task', 'cancel_reminder'],
      authorizationRevision: 'delegation/1' as const,
      confirmedTimezone: 'Asia/Shanghai',
      anchorReceivedAtUtc: '2026-11-03T00:00:00Z',
      receivedAtUtc: '2026-11-03T00:00:00Z',
      foldChoice: 'none' as const,
      timeContext,
    };
    const supplied: GoalResult = {
      status: 'blocked',
      outcomes: [{ description: '取消提醒', status: 'blocked', receipt_refs: [] }],
      clarification: { kind: 'target_selection', question: '选哪条？' },
      answer: '请选择提醒。',
    };
    const client = await db.pool.connect();
    try {
      const goal = await validateGoalResult(client, context, supplied);
      if (normalized) {
        expect(
          readShownCancellationCandidates(goal.answer).map((candidate) => candidate.id),
        ).toEqual(text.includes('11月5日') ? [ids[1]] : ids);
        expect(goal.clarification?.question).toBe(goal.answer);
      } else {
        expect(goal).toEqual(supplied);
      }
    } finally {
      client.release();
    }
  },
);

test.each([true, false])(
  'ordinal candidate source must match actual owned candidates: %s',
  async (forged) => {
    const f = await fixture(undefined, { running: true, scope: true, text: '取消第二条' });
    const entries = [];
    for (const [index, note] of ['喝水', '喝水', '吃药'].entries()) {
      const id = randomUUID();
      const source = await seedApproval(db.pool, { ownerId: f.ownerId, state: 'consumed' });
      const wall = `2027-11-05 ${String(index + 9).padStart(2, '0')}:00`;
      await db.pool.query(
        `INSERT INTO tasks(id,owner_id,original_note,fire_at_utc,wall_time,timezone_id,fold,
       resolved_utc_offset_seconds,tzdb_version,occurrence,state,state_version,source_approval_id)
       VALUES($1,$2,$3,$4,$5,'Asia/Shanghai',0,28800,'fixture-v1','once','scheduled',1,$6)`,
        [id, f.ownerId, note, `2027-11-05T0${index + 1}:00:00Z`, wall, source.id],
      );
      entries.push({ id, wall_time: wall, timezone_id: 'Asia/Shanghai' });
    }
    const answer = renderCancellationClarification([entries[0]!, entries[forged ? 2 : 1]!]);
    const goal = {
      status: 'blocked',
      outcomes: [{ description: '取消喝水提醒', status: 'blocked', receipt_refs: [] }],
      clarification: { kind: 'target_selection', question: answer },
      answer,
    };
    await db.pool.query(
      'UPDATE agent_runs SET cancellation_scope_candidates=$2::jsonb WHERE id=$1',
      [
        f.runId,
        JSON.stringify({
          original: '取消“喝水”11月5日那条',
          question: renderCancellationClarification(entries.slice(0, 2)),
        }),
      ],
    );
    const runId = randomUUID(),
      messageId = randomUUID();
    await db.pool.query(
      "INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user','取消第二条')",
      [messageId, f.ownerId, f.conversationId],
    );
    await db.pool.query(
      `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,budget_max_iterations,budget_max_tokens,execution,tools_allowlist,frozen_context,input_message_id)
     VALUES($1,$2,$3,'test','chat',16,4096,'harness','["get_task","cancel_reminder"]',$4::jsonb,$5)`,
      [
        runId,
        f.ownerId,
        f.conversationId,
        JSON.stringify({
          cancellationScopeRevision: 'scope/1',
          trustedExecutionContext: {
            continuation: {
              run_id: f.runId,
              original_text: '取消“喝水”11月5日那条',
              goal_result: goal,
            },
          },
        }),
        messageId,
      ],
    );
    const client = await db.pool.connect();
    try {
      const scope = await readCancellationScopeInput(client, { ...f, runId });
      expect(scope.shownCandidates).toEqual(forged ? [] : entries.slice(0, 2));
    } finally {
      client.release();
    }
  },
);

test.each([
  { verbatim: true, dated: false, change: 'none' },
  { verbatim: false, dated: false, change: 'none' },
  { verbatim: true, dated: true, change: 'none' },
  { verbatim: true, dated: false, change: 'added' },
  { verbatim: true, dated: false, change: 'removed' },
])(
  'ordinal requires verified candidates: $verbatim, dated: $dated, change: $change',
  async ({ verbatim, dated, change }) => {
    const f = await fixture(undefined, {
      running: true,
      scope: true,
      text: dated ? '取消“同名提醒”11月5日那条。' : '帮我取消“同名提醒”这条提醒。',
    });
    const ids = [randomUUID(), randomUUID()];
    for (const [index, id] of ids.entries()) {
      const source = await seedApproval(db.pool, { ownerId: f.ownerId, state: 'consumed' });
      const day = dated ? '05' : index === 0 ? '04' : '05';
      const hour = dated && index === 1 ? '10' : '09';
      await db.pool.query(
        `INSERT INTO tasks(id,owner_id,original_note,fire_at_utc,wall_time,timezone_id,fold,
        resolved_utc_offset_seconds,tzdb_version,occurrence,state,state_version,source_approval_id)
       VALUES($1,$2,'同名提醒',$3,$4,'Asia/Shanghai',0,28800,'fixture-v1','once','scheduled',1,$5)`,
        [
          id,
          f.ownerId,
          `2027-11-${day}T0${Number(hour) - 8}:20:00Z`,
          `2027-11-${day} ${hour}:20`,
          source.id,
        ],
      );
    }
    const attemptId = randomUUID();
    await db.pool.query(
      'INSERT INTO run_attempts(id,owner_id,run_id,attempt_no) VALUES($1,$2,$3,1)',
      [attemptId, f.ownerId, f.runId],
    );
    const context = {
      ...f,
      attemptId,
      requestId: randomUUID(),
      allowlist: ['get_task', 'cancel_reminder'],
      authorizationRevision: 'delegation/1' as const,
      confirmedTimezone: 'Asia/Shanghai',
      anchorReceivedAtUtc: '2026-11-03T00:00:00Z',
      receivedAtUtc: '2026-11-03T00:00:00Z',
      foldChoice: 'none' as const,
      timeContext,
    };
    const args = (index: number) => ({
      task_id: ids[index]!,
      expected_note: '同名提醒',
      expected_wall_time: dated
        ? `2027-11-05 ${index === 1 ? '10' : '09'}:20`
        : `2027-11-0${index + 4} 09:20`,
      expected_timezone_id: 'Asia/Shanghai',
    });
    const toolId = 'cancel_reminder';
    const firstBinding = await reserveToolInvocation(db.pool, context, {
      callKey: 'ambiguous',
      toolId,
      args: args(1),
    });
    const first = await invokeTool(db.pool, context, { ...firstBinding, toolId, args: args(1) });
    if (first.status !== 'ok' || first.result.kind !== 'clarify')
      throw new Error('expected clarification');
    expect(first.result.reason).toBe('TARGET_SCOPE_UNCLEAR');
    const goal: GoalResult = {
      status: 'blocked',
      outcomes: [{ description: '取消提醒', status: 'blocked', receipt_refs: [] }],
      clarification: { kind: 'target_selection', question: first.result.text },
      answer: verbatim ? first.result.text : '请选择第二条或者第一条。',
    };
    if (verbatim) {
      const validatingClient = await db.pool.connect();
      try {
        expect(await validateGoalResult(validatingClient, context, goal)).toEqual(goal);
      } finally {
        validatingClient.release();
      }
    }
    await db.pool.query("UPDATE agent_runs SET status='done',goal_result=$2::jsonb WHERE id=$1", [
      f.runId,
      JSON.stringify(goal),
    ]);
    if (change === 'added') {
      const source = await seedApproval(db.pool, { ownerId: f.ownerId, state: 'consumed' });
      await db.pool.query(
        `INSERT INTO tasks(id,owner_id,original_note,fire_at_utc,wall_time,timezone_id,fold,
          resolved_utc_offset_seconds,tzdb_version,occurrence,state,state_version,source_approval_id)
         VALUES($1,$2,'同名提醒','2027-11-06T01:20:00Z','2027-11-06 09:20','Asia/Shanghai',0,28800,'fixture-v1','once','scheduled',1,$3)`,
        [randomUUID(), f.ownerId, source.id],
      );
    }
    if (change === 'removed') {
      await db.pool.query(
        "UPDATE tasks SET state='cancelled',state_version=state_version+1 WHERE id=$1",
        [ids[0]],
      );
    }
    const messageId = randomUUID(),
      runId = randomUUID(),
      nextAttempt = randomUUID();
    await db.pool.query(
      "INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user','第二条')",
      [messageId, f.ownerId, f.conversationId],
    );
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM conversations WHERE id=$1 FOR UPDATE', [f.conversationId]);
      const accepted = await acceptTargetContinuation(client, {
        ...f,
        inputMessageId: messageId,
        sourceRunId: f.runId,
        timeContext,
      });
      expect(accepted?.continuation.source_result).toBeNull();
      await client.query(
        `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,budget_max_iterations,budget_max_tokens,execution,tools_allowlist,frozen_context,input_message_id)
       VALUES($1,$2,$3,'test','chat',16,4096,'harness',$4::jsonb,$5::jsonb,$6)`,
        [
          runId,
          f.ownerId,
          f.conversationId,
          JSON.stringify(context.allowlist),
          JSON.stringify({
            authorization_revision: 'delegation/1',
            cancellationScopeRevision: 'scope/1',
            trustedExecutionContext: { continuation: accepted!.continuation },
          }),
          messageId,
        ],
      );
      await client.query(
        'INSERT INTO run_attempts(id,owner_id,run_id,attempt_no) VALUES($1,$2,$3,1)',
        [nextAttempt, f.ownerId, runId],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    const next = { ...context, runId, attemptId: nextAttempt };
    if (change !== 'removed') {
      const wrongBinding = await reserveToolInvocation(db.pool, next, {
        callKey: 'wrong',
        toolId,
        args: args(0),
      });
      expect(
        await invokeTool(db.pool, next, { ...wrongBinding, toolId, args: args(0) }),
      ).toMatchObject({ status: 'ok', result: { kind: 'clarify' } });
    }
    const rightBinding = await reserveToolInvocation(db.pool, next, {
      callKey: 'right',
      toolId,
      args: args(1),
    });
    const right = await invokeTool(db.pool, next, { ...rightBinding, toolId, args: args(1) });
    if (verbatim) {
      expect(right).toMatchObject({
        status: 'ok',
        result: { kind: 'reminder_cancelled', task_id: ids[1], state: 'cancel_pending' },
      });
      expect(
        await invokeTool(db.pool, next, { ...rightBinding, toolId, args: args(1) }),
      ).toMatchObject({
        status: 'ok',
        replayed: true,
        result: { kind: 'reminder_cancelled', task_id: ids[1] },
      });
    } else {
      expect(right).toMatchObject({ status: 'ok', result: { kind: 'clarify' } });
    }
    const states = await db.pool.query('SELECT id,state FROM tasks WHERE id=ANY($1::uuid[])', [
      ids,
    ]);
    expect(new Map(states.rows.map((row) => [row.id, row.state]))).toEqual(
      new Map([
        [ids[0], change === 'removed' ? 'cancelled' : 'scheduled'],
        [ids[1], verbatim ? 'cancel_pending' : 'scheduled'],
      ]),
    );
  },
);

test('unverifiable source asks for the relationship without admitting an effect', async () => {
  const f = await fixture(undefined, { noGoal: true });
  const before = await db.pool.query(
    'SELECT count(*)::int n FROM messages WHERE conversation_id=$1',
    [f.conversationId],
  );
  const deps = {
    pool: db.pool,
    timeContext,
    harness: {
      maxIterations: 8,
      maxTokens: 8000,
      contextPolicy: createContextPolicy({ completionCap: 512, model: 'test' }),
      // oxlint-disable-next-line require-yield -- Failure-only provider intentionally emits no events.
      model: async function* () {
        throw new Error('must not execute');
      },
    },
  };
  await expectApplicationRejection(
    startConversationRun(
      deps,
      f.ownerId,
      randomUUID(),
      {
        raw_text: '第一个',
        conversation_id: f.conversationId,
        execution: 'harness',
        authorization_revision: 'delegation/1',
        clarification_of_run_id: f.runId,
      },
      null,
    ),
    { status: 400, message: expect.stringContaining('请说明') },
  );
  expect(
    (
      await db.pool.query('SELECT count(*)::int n FROM messages WHERE conversation_id=$1', [
        f.conversationId,
      ])
    ).rows[0].n,
  ).toBe(before.rows[0].n);
});

test('conversation admission lock permits only one successor of a real target gap', async () => {
  const f = await fixture();
  async function admit() {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM conversations WHERE id=$1 FOR UPDATE', [f.conversationId]);
      const inputMessageId = randomUUID();
      await client.query(
        "INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user','第一个')",
        [inputMessageId, f.ownerId, f.conversationId],
      );
      const accepted = await acceptTargetContinuation(client, {
        ...f,
        inputMessageId,
        sourceRunId: f.runId,
        timeContext,
      });
      if (accepted) {
        await client.query(
          `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,budget_max_iterations,budget_max_tokens,execution,tools_allowlist,frozen_context,input_message_id) VALUES($1,$2,$3,'test','chat',16,4096,'harness',$4::jsonb,$5::jsonb,$6)`,
          [
            randomUUID(),
            f.ownerId,
            f.conversationId,
            JSON.stringify(['get_task', 'cancel_reminder']),
            JSON.stringify({ trustedExecutionContext: { continuation: accepted.continuation } }),
            inputMessageId,
          ],
        );
      }
      await client.query('COMMIT');
      return accepted;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  const results = await Promise.all([admit(), admit()]);
  expect(results.filter(Boolean)).toHaveLength(1);
  const continuation = results.find(Boolean)!.continuation;
  expect(continuation).toMatchObject({
    run_id: f.runId,
    invocation_id: null,
    original_input_message_id: f.messageId,
    original_text: '取消提醒',
    receipts: [],
    source_result: null,
  });
});

test('an older unanswered target gap prevents an ambiguous continuation', async () => {
  const f = await fixture();
  const oldMessageId = randomUUID();
  await db.pool.query(
    "INSERT INTO messages(id,owner_id,conversation_id,role,content,created_at) VALUES($1,$2,$3,'user','另一个问题',clock_timestamp()-interval '2 minutes')",
    [oldMessageId, f.ownerId, f.conversationId],
  );
  await db.pool.query(
    `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,status,budget_max_iterations,budget_max_tokens,execution,tools_allowlist,frozen_context,input_message_id,goal_result)
     SELECT $1,owner_id,conversation_id,agent_revision,mode,status,budget_max_iterations,budget_max_tokens,execution,tools_allowlist,frozen_context,$2,goal_result
     FROM agent_runs WHERE id=$3`,
    [randomUUID(), oldMessageId, f.runId],
  );
  const inputMessageId = randomUUID();
  await db.pool.query(
    "INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user','第一个')",
    [inputMessageId, f.ownerId, f.conversationId],
  );
  const client = await db.pool.connect();
  try {
    const continuation = await acceptTargetContinuation(client, {
      ...f,
      inputMessageId,
      sourceRunId: f.runId,
      timeContext,
    });
    expect(continuation).toBeNull();
  } finally {
    client.release();
  }
});

test('old profiles and unrelated intervening inputs cannot authorize a continuation', async () => {
  for (const old of [true, false]) {
    const f = await fixture(old ? ['list_tasks'] : ['get_task', 'cancel_reminder']);
    if (!old)
      await db.pool.query(
        "INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user','另一个新目标')",
        [randomUUID(), f.ownerId, f.conversationId],
      );
    const inputMessageId = randomUUID();
    await db.pool.query(
      "INSERT INTO messages(id,owner_id,conversation_id,role,content,created_at) VALUES($1,$2,$3,'user','第一个',clock_timestamp()+interval '1 second')",
      [inputMessageId, f.ownerId, f.conversationId],
    );
    const client = await db.pool.connect();
    try {
      expect(
        await acceptTargetContinuation(client, {
          ...f,
          inputMessageId,
          sourceRunId: f.runId,
          timeContext,
        }),
      ).toBeNull();
    } finally {
      client.release();
    }
  }
});

test('an independent same-text delegation is a new input without a source reference', async () => {
  const f = await fixture();
  const inputMessageId = randomUUID();
  await db.pool.query(
    "INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user','取消提醒')",
    [inputMessageId, f.ownerId, f.conversationId],
  );
  const client = await db.pool.connect();
  try {
    const source = await acceptReminderDate(
      client,
      {
        ...f,
        inputMessageId,
        text: '取消提醒',
        receivedAtUtc: '2026-11-03T01:00:00Z',
        foldChoice: 'none',
        confirmedTimezone: null,
        directCreation: true,
      },
      { readReminderTimeErrors },
    );
    expect(source.source).toEqual({ version: 1, kind: 'new', inputMessageId });
  } finally {
    client.release();
  }
});

test('a foreign owner or an absent structured gap cannot provide authority', async () => {
  const f = await fixture(undefined, { noGoal: true });
  const inputMessageId = randomUUID();
  await db.pool.query(
    "INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user','第一个')",
    [inputMessageId, f.ownerId, f.conversationId],
  );
  const client = await db.pool.connect();
  try {
    expect(
      await acceptTargetContinuation(client, {
        ...f,
        ownerId: randomUUID(),
        inputMessageId,
        sourceRunId: f.runId,
        timeContext,
      }),
    ).toBeNull();
    expect(
      await acceptTargetContinuation(client, {
        ...f,
        inputMessageId,
        sourceRunId: f.runId,
        timeContext,
      }),
    ).toBeNull();
  } finally {
    client.release();
  }
});

test('accepted effects are carried as receipts and must remain in the successor result', async () => {
  const f = await fixture(['get_task', 'cancel_reminder', 'set_user_timezone'], { running: true });
  const attemptId = randomUUID();
  await db.pool.query(
    'INSERT INTO run_attempts(id,owner_id,run_id,attempt_no) VALUES($1,$2,$3,1)',
    [attemptId, f.ownerId, f.runId],
  );
  const ctx = {
    ...f,
    attemptId,
    requestId: randomUUID(),
    allowlist: ['get_task', 'cancel_reminder', 'set_user_timezone'],
    authorizationRevision: 'delegation/1' as const,
    confirmedTimezone: null,
    anchorReceivedAtUtc: '2026-11-03T00:00:00Z',
    receivedAtUtc: '2026-11-03T00:00:00Z',
    foldChoice: 'none' as const,
    timeContext,
  };
  const args = { timezone_id: 'Asia/Shanghai' };
  const reserved = await reserveToolInvocation(db.pool, ctx, {
    callKey: 'setting/1',
    toolId: 'set_user_timezone',
    args,
  });
  const result = await invokeTool(db.pool, ctx, { ...reserved, toolId: 'set_user_timezone', args });
  expect(result.status).toBe('ok');
  const goal = {
    status: 'partial',
    outcomes: [
      { description: '已保存时区', status: 'achieved', receipt_refs: [reserved.invocationId] },
      { description: '取消提醒', status: 'blocked', receipt_refs: [] },
    ],
    clarification: { kind: 'target_selection', question: '哪一个？' },
    answer: '请选择。',
  };
  await db.pool.query(`UPDATE agent_runs SET status='done',goal_result=$2::jsonb WHERE id=$1`, [
    f.runId,
    JSON.stringify(goal),
  ]);
  const nextMessage = randomUUID(),
    nextRun = randomUUID();
  await db.pool.query(
    "INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user','第一个')",
    [nextMessage, f.ownerId, f.conversationId],
  );
  const client = await db.pool.connect();
  try {
    const accepted = await acceptTargetContinuation(client, {
      ...f,
      sourceRunId: f.runId,
      inputMessageId: nextMessage,
      timeContext,
    });
    expect(accepted?.continuation.receipts).toMatchObject([
      {
        invocation_id: reserved.invocationId,
        tool_id: 'set_user_timezone',
        result: { status: 'ok' },
      },
    ]);
    await client.query(
      `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,budget_max_iterations,budget_max_tokens,execution,tools_allowlist,frozen_context,input_message_id) VALUES($1,$2,$3,'test','chat',16,4096,'harness',$4::jsonb,$5::jsonb,$6)`,
      [
        nextRun,
        f.ownerId,
        f.conversationId,
        JSON.stringify(ctx.allowlist),
        JSON.stringify({
          authorization_revision: 'delegation/1',
          trustedExecutionContext: { continuation: accepted!.continuation },
        }),
        nextMessage,
      ],
    );
    const nextCtx = { ...ctx, runId: nextRun, attemptId: randomUUID() };
    const omitted = {
      status: 'completed' as const,
      outcomes: [{ description: '已处理', status: 'achieved' as const, receipt_refs: [] }],
      clarification: null,
      answer: '已处理。',
    };
    await expect(validateGoalResult(client, nextCtx, omitted)).rejects.toThrow();
    const preserved = {
      ...omitted,
      outcomes: [
        {
          description: '已保存时区',
          status: 'achieved' as const,
          receipt_refs: [reserved.invocationId],
        },
      ],
    };
    expect(await validateGoalResult(client, nextCtx, preserved)).toEqual(preserved);
  } finally {
    client.release();
  }
});

test.each(['target_selection', 'destination'] as const)(
  'continues an owned document $kind gap with its frozen scope',
  async (kind) => {
    const f = await fixture(['workspace_read'], {
      text: '修改这份资料',
      clarificationKind: kind,
      workspaceGrants: (ownerId) => [documentGrant(ownerId)],
      omitReminderDateSource: true,
    });
    const grant = documentGrant(f.ownerId);
    const inputMessageId = randomUUID();
    await db.pool.query(
      "INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user','第二个')",
      [inputMessageId, f.ownerId, f.conversationId],
    );
    const client = await db.pool.connect();
    try {
      const accepted = await acceptTargetContinuation(client, {
        ...f,
        inputMessageId,
        sourceRunId: f.runId,
        timeContext,
        kind,
      });
      expect(accepted?.workspaceGrants).toEqual([grant]);
      expect(accepted?.workspaceCreateAllowed).toBe(false);
      expect(accepted?.continuation).toMatchObject({
        run_id: f.runId,
        original_input_message_id: f.messageId,
        original_text: '修改这份资料',
        receipts: [],
        source_result: null,
      });
      expect(
        await acceptTargetContinuation(client, {
          ...f,
          ownerId: randomUUID(),
          inputMessageId,
          sourceRunId: f.runId,
          timeContext,
          kind,
        }),
      ).toBeNull();
    } finally {
      client.release();
    }
  },
);

test('a destination continuation preserves the predecessor creation eligibility', async () => {
  const f = await fixture(['workspace_read', 'workspace_create'], {
    clarificationKind: 'destination',
    workspaceGrants: (ownerId) => [
      {
        ...documentGrant(ownerId),
        output_directories: [{ path: 'outputs', identity: 'directory' }],
      },
    ],
  });
  const inputMessageId = randomUUID();
  await db.pool.query(
    "INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user','输出目录')",
    [inputMessageId, f.ownerId, f.conversationId],
  );
  const client = await db.pool.connect();
  try {
    const accepted = await acceptTargetContinuation(client, {
      ...f,
      inputMessageId,
      sourceRunId: f.runId,
      timeContext,
      kind: 'destination',
    });
    expect(accepted?.workspaceCreateAllowed).toBe(true);
    expect(accepted?.workspaceGrants?.[0]?.output_directories).toEqual([
      { path: 'outputs', identity: 'directory' },
    ]);
  } finally {
    client.release();
  }
});

test('a document destination and an older target gap are ambiguous', async () => {
  const f = await fixture(['workspace_read'], {
    clarificationKind: 'destination',
    workspaceGrants: (ownerId) => [documentGrant(ownerId)],
  });
  const olderMessage = randomUUID();
  await db.pool.query(
    "INSERT INTO messages(id,owner_id,conversation_id,role,content,created_at) VALUES($1,$2,$3,'user','旧问题',clock_timestamp()-interval '2 minutes')",
    [olderMessage, f.ownerId, f.conversationId],
  );
  await db.pool.query(
    `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,status,budget_max_iterations,budget_max_tokens,execution,tools_allowlist,frozen_context,input_message_id,goal_result)
     SELECT $1,owner_id,conversation_id,agent_revision,mode,status,budget_max_iterations,budget_max_tokens,execution,tools_allowlist,frozen_context,$2,
       jsonb_set(goal_result,'{clarification,kind}','"target_selection"'::jsonb)
     FROM agent_runs WHERE id=$3`,
    [randomUUID(), olderMessage, f.runId],
  );
  const inputMessageId = randomUUID();
  await db.pool.query(
    "INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user','第二个')",
    [inputMessageId, f.ownerId, f.conversationId],
  );
  const client = await db.pool.connect();
  try {
    expect(
      await acceptTargetContinuation(client, {
        ...f,
        inputMessageId,
        sourceRunId: f.runId,
        timeContext,
        kind: 'destination',
      }),
    ).toBeNull();
  } finally {
    client.release();
  }
});

test('workspace tools alone or a foreign frozen grant cannot authorize a document gap', async () => {
  for (const grants of [
    [],
    [
      {
        workspace_id: 'documents',
        owner_id: randomUUID(),
        registration_digest: 'a'.repeat(64),
        root_identity: 'root',
      },
    ],
  ]) {
    const f = await fixture(['workspace_read'], { workspaceGrants: () => grants });
    const inputMessageId = randomUUID();
    await db.pool.query(
      "INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user','第二个')",
      [inputMessageId, f.ownerId, f.conversationId],
    );
    const client = await db.pool.connect();
    try {
      expect(
        await acceptTargetContinuation(client, {
          ...f,
          inputMessageId,
          sourceRunId: f.runId,
          timeContext,
        }),
      ).toBeNull();
    } finally {
      client.release();
    }
  }
});

test('startConversationRun admits a document-only Bot destination continuation without reminder permissions and rejects cross-capability escalation', async () => {
  const ownerId = randomUUID();
  const root = await mkdtemp(join(tmpdir(), 'along-doc-continuation-'));
  try {
    await writeFile(join(root, 'memo.txt'), 'draft\n', { mode: 0o600 });
    await mkdir(join(root, 'outputs'), { mode: 0o700 });
    await configureWorkspaceRegistry([
      {
        workspace_id: 'documents',
        owner_id: ownerId,
        label: 'Managed docs',
        root,
        readable_paths: ['memo.txt'],
        writable_paths: [],
        output_directories: ['outputs'],
      },
    ]);
    const [grant] = resolveWorkspaceGrants(ownerId, ['documents']).grants;
    expect(grant?.output_directories).toHaveLength(1);
    expect(grant?.output_directories?.[0]?.path).toBe('outputs');
    await db.pool.query(
      "INSERT INTO users(id,auth_email,display_name) VALUES($1,$2,'doc-only tester')",
      [ownerId, `${ownerId}@target.test`],
    );
    await admitTestUser(db.pool, ownerId);
    await configureTestModel(db.pool, ownerId, 'test');

    // Minimal-privilege document-only Bot: zero reminder permissions.
    const botId = (
      await db.pool.query<{ id: string }>(
        'INSERT INTO personal_bots(owner_id,config) VALUES($1,$2) RETURNING id',
        [
          ownerId,
          {
            name: 'Doc Only Bot',
            introduction: '',
            role: '',
            instructions: '',
            model_selection: null,
            tool_ids: ['workspace_read', 'workspace_create'],
            workspace_ids: ['documents'],
          },
        ],
      )
    ).rows[0]!.id;
    const conversationId = randomUUID();
    await db.pool.query(
      `INSERT INTO conversations(id,owner_id,bot_id,title) VALUES($1,$2,$3,'docs')`,
      [conversationId, ownerId, botId],
    );

    const deps = {
      pool: db.pool,
      timeContext,
      harness: {
        maxIterations: 8,
        maxTokens: 8000,
        contextPolicy: createContextPolicy({ completionCap: 512, model: 'test' }),
        // oxlint-disable-next-line require-yield -- Admission-only test never executes the model.
        model: async function* () {
          throw new Error('must not execute');
        },
      },
    };
    const turn1 = await startConversationRun(
      deps,
      ownerId,
      randomUUID(),
      {
        raw_text: '生成周报草稿',
        conversation_id: conversationId,
        execution: 'harness',
        authorization_revision: 'delegation/1',
        workspace_ids: ['documents'],
      },
      null,
    );
    expect(turn1.context).not.toBeNull();
    const goal: GoalResult = {
      status: 'blocked',
      outcomes: [{ description: '生成周报草稿', status: 'blocked', receipt_refs: [] }],
      clarification: { kind: 'destination', question: '要保存到哪个输出目录？' },
      answer: '请确认保存目录。',
    };
    await db.pool.query(`UPDATE agent_runs SET status='done', goal_result=$2::jsonb WHERE id=$1`, [
      turn1.runId,
      JSON.stringify(goal),
    ]);

    const turn2 = await startConversationRun(
      deps,
      ownerId,
      randomUUID(),
      {
        raw_text: '放到 outputs 目录',
        conversation_id: conversationId,
        execution: 'harness',
        authorization_revision: 'delegation/1',
        workspace_ids: ['documents'],
        clarification_of_run_id: turn1.runId,
      },
      null,
    );
    expect(turn2.context).not.toBeNull();
    expect(turn2.context!.allowlist).toEqual(['workspace_read', 'workspace_create']);
    expect(turn2.context!.allowlist).not.toContain('get_task');
    expect(turn2.context!.allowlist).not.toContain('cancel_reminder');
    expect(turn2.context!.workspaceGrants?.[0]?.output_directories).toEqual(
      grant!.output_directories,
    );
    expect(turn2.context!.trustedExecutionContext?.continuation).toMatchObject({
      run_id: turn1.runId,
      original_input_message_id: turn1.context!.userMessageId,
      original_text: '生成周报草稿',
      goal_result: goal,
      receipts: [],
    });

    // Negative check: a document-only Bot must NOT continue a reminder-cancel-only target_selection gap.
    const reminderConvId = randomUUID();
    const reminderMsgId = randomUUID();
    const reminderRunId = randomUUID();
    const anchor = utcSecondIso(
      (await db.pool.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now,
    );
    await db.pool.query(
      `INSERT INTO conversations(id,owner_id,bot_id,title,anchor_received_at_utc) VALUES($1,$2,$3,'cancel',$4)`,
      [reminderConvId, ownerId, botId, anchor],
    );
    await db.pool.query(
      "INSERT INTO messages(id,owner_id,conversation_id,role,content,created_at) VALUES($1,$2,$3,'user','取消提醒',clock_timestamp()-interval '1 minute')",
      [reminderMsgId, ownerId, reminderConvId],
    );
    await db.pool.query(
      `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,status,budget_max_iterations,budget_max_tokens,execution,tools_allowlist,frozen_context,input_message_id,goal_result)
       VALUES($1,$2,$3,'test','chat','done',16,4096,'harness',$4::jsonb,$5::jsonb,$6,$7::jsonb)`,
      [
        reminderRunId,
        ownerId,
        reminderConvId,
        JSON.stringify(['get_task', 'cancel_reminder']),
        JSON.stringify({
          authorization_revision: 'delegation/1',
          anchorReceivedAtUtc: anchor,
          reminderDateSource: { version: 1, kind: 'new', inputMessageId: reminderMsgId },
        }),
        reminderMsgId,
        JSON.stringify({
          status: 'blocked',
          outcomes: [{ description: '取消提醒', status: 'blocked', receipt_refs: [] }],
          clarification: { kind: 'target_selection', question: '取消哪一条？' },
          answer: '请选择提醒。',
        }),
      ],
    );
    await expectApplicationRejection(
      startConversationRun(
        deps,
        ownerId,
        randomUUID(),
        {
          raw_text: '第一条',
          conversation_id: reminderConvId,
          execution: 'harness',
          authorization_revision: 'delegation/1',
          clarification_of_run_id: reminderRunId,
        },
        null,
      ),
      { status: 400, message: expect.stringContaining('请说明') },
    );
  } finally {
    await configureWorkspaceRegistry([]);
    await rm(root, { recursive: true, force: true });
  }
});

test('startConversationRun admits a create_reminder-only Bot partial timezone continuation and preserves inherited receipts', async () => {
  const ownerId = randomUUID();
  await db.pool.query(
    "INSERT INTO users(id,auth_email,display_name) VALUES($1,$2,'reminder-only tester')",
    [ownerId, `${ownerId}@target.test`],
  );
  await admitTestUser(db.pool, ownerId);
  await configureTestModel(db.pool, ownerId, 'test');

  // Minimal-privilege create_reminder-only Bot: zero get_task/cancel_reminder/workspace tools.
  const botId = (
    await db.pool.query<{ id: string }>(
      'INSERT INTO personal_bots(owner_id,config) VALUES($1,$2) RETURNING id',
      [
        ownerId,
        {
          name: 'Reminder Create Only Bot',
          introduction: '',
          role: '',
          instructions: '',
          model_selection: null,
          tool_ids: ['create_reminder'],
          workspace_ids: [],
        },
      ],
    )
  ).rows[0]!.id;
  const conversationId = randomUUID();
  await db.pool.query(
    `INSERT INTO conversations(id,owner_id,bot_id,title) VALUES($1,$2,$3,'reminders')`,
    [conversationId, ownerId, botId],
  );
  const deps = {
    pool: db.pool,
    timeContext,
    harness: {
      maxIterations: 8,
      maxTokens: 8000,
      contextPolicy: createContextPolicy({ completionCap: 512, model: 'test' }),
      // oxlint-disable-next-line require-yield -- Admission-only test never executes the model.
      model: async function* () {
        throw new Error('must not execute');
      },
    },
  };
  const originalText = '十分钟后提醒我喝水，明天上午九点提醒我开会';
  const turn1 = await startConversationRun(
    deps,
    ownerId,
    randomUUID(),
    {
      raw_text: originalText,
      conversation_id: conversationId,
      execution: 'harness',
      authorization_revision: 'delegation/1',
    },
    null,
  );
  expect(turn1.context).not.toBeNull();
  const priorCtx = {
    ownerId,
    conversationId,
    runId: turn1.runId,
    attemptId: turn1.context!.attemptId,
    requestId: turn1.context!.requestId,
    allowlist: turn1.context!.allowlist,
    authorizationRevision: 'delegation/1' as const,
    confirmedTimezone: turn1.context!.confirmedTimezone,
    anchorReceivedAtUtc: turn1.context!.anchorReceivedAtUtc,
    receivedAtUtc: turn1.context!.receivedAtUtc,
    foldChoice: turn1.context!.foldChoice,
    timeContext,
  };
  const createArgs = {
    raw_time_text: '十分钟后提醒我喝水',
    note: '喝水',
    occurrence: 'once' as const,
    time_kind: 'elapsed' as const,
    duration_seconds: 600,
  };
  const reserved = await reserveToolInvocation(db.pool, priorCtx, {
    callKey: 'reminder/1',
    toolId: 'create_reminder',
    args: createArgs,
  });
  const created = await invokeTool(db.pool, priorCtx, {
    ...reserved,
    toolId: 'create_reminder',
    args: createArgs,
  });
  expect(created.status).toBe('ok');
  const partialGoal: GoalResult = {
    status: 'partial',
    outcomes: [
      {
        description: '十分钟后喝水提醒',
        status: 'achieved',
        receipt_refs: [reserved.invocationId],
      },
      { description: '明天上午九点开会提醒', status: 'blocked', receipt_refs: [] },
    ],
    clarification: { kind: 'timezone', question: '请提供明天开会提醒的时区' },
    answer: '已记录喝水提醒；请提供明天开会提醒的时区。',
  };
  await db.pool.query(`UPDATE agent_runs SET status='done', goal_result=$2::jsonb WHERE id=$1`, [
    turn1.runId,
    JSON.stringify(partialGoal),
  ]);

  const turn2 = await startConversationRun(
    deps,
    ownerId,
    randomUUID(),
    {
      raw_text: '北京时间',
      conversation_id: conversationId,
      execution: 'harness',
      authorization_revision: 'delegation/1',
      clarification_of_run_id: turn1.runId,
    },
    null,
  );
  expect(turn2.context).not.toBeNull();
  expect(turn2.context!.allowlist).toEqual(['create_reminder']);
  expect(turn2.context!.trustedExecutionContext?.continuation).toMatchObject({
    run_id: turn1.runId,
    original_input_message_id: turn1.context!.userMessageId,
    original_text: originalText,
    goal_result: partialGoal,
    receipts: [
      {
        invocation_id: reserved.invocationId,
        tool_id: 'create_reminder',
        result: { status: 'ok' },
      },
    ],
  });

  // Verify validateGoalResult enforces preserving the inherited achieved reminder receipt.
  const client = await db.pool.connect();
  try {
    const nextCtx = {
      ...priorCtx,
      runId: turn2.runId,
      attemptId: turn2.context!.attemptId,
      confirmedTimezone: turn2.context!.confirmedTimezone,
    };
    const omitted: GoalResult = {
      status: 'completed',
      outcomes: [{ description: '全部完成', status: 'achieved', receipt_refs: [] }],
      clarification: null,
      answer: '已处理。',
    };
    await expect(validateGoalResult(client, nextCtx, omitted)).rejects.toThrow();
    const preserved: GoalResult = {
      status: 'completed',
      outcomes: [
        {
          description: '十分钟后喝水提醒',
          status: 'achieved',
          receipt_refs: [reserved.invocationId],
        },
      ],
      clarification: null,
      answer: '已保留原喝水提醒。',
    };
    expect(await validateGoalResult(client, nextCtx, preserved)).toEqual(preserved);
  } finally {
    client.release();
  }
});

test('startConversationRun rejects mixed-capability cancellation target_selection after reminder-cancel revocation without consuming the gap', async () => {
  const ownerId = randomUUID();
  const root = await mkdtemp(join(tmpdir(), 'along-mixed-cap-continuation-'));
  try {
    await writeFile(join(root, 'memo.txt'), 'draft\n', { mode: 0o600 });
    await configureWorkspaceRegistry([
      {
        workspace_id: 'documents',
        owner_id: ownerId,
        label: 'Managed docs',
        root,
        readable_paths: ['memo.txt'],
        writable_paths: [],
      },
    ]);
    await db.pool.query(
      "INSERT INTO users(id,auth_email,display_name) VALUES($1,$2,'mixed-cap tester')",
      [ownerId, `${ownerId}@target.test`],
    );
    await admitTestUser(db.pool, ownerId);
    await configureTestModel(db.pool, ownerId, 'test');

    // Start with BOTH workspace_read and reminder-cancel permissions.
    const botId = (
      await db.pool.query<{ id: string }>(
        'INSERT INTO personal_bots(owner_id,config) VALUES($1,$2) RETURNING id',
        [
          ownerId,
          {
            name: 'Mixed Cap Bot',
            introduction: '',
            role: '',
            instructions: '',
            model_selection: null,
            tool_ids: ['workspace_read', 'get_task', 'cancel_reminder'],
            workspace_ids: ['documents'],
          },
        ],
      )
    ).rows[0]!.id;
    const conversationId = randomUUID();
    await db.pool.query(
      `INSERT INTO conversations(id,owner_id,bot_id,title) VALUES($1,$2,$3,'mixed')`,
      [conversationId, ownerId, botId],
    );
    const deps = {
      pool: db.pool,
      timeContext,
      harness: {
        maxIterations: 8,
        maxTokens: 8000,
        contextPolicy: createContextPolicy({ completionCap: 512, model: 'test' }),
        // oxlint-disable-next-line require-yield -- Admission-only test never executes the model.
        model: async function* () {
          throw new Error('must not execute');
        },
      },
    };
    const turn1 = await startConversationRun(
      deps,
      ownerId,
      randomUUID(),
      {
        raw_text: '帮我取消“同名提醒”这条提醒。',
        conversation_id: conversationId,
        execution: 'harness',
        authorization_revision: 'delegation/1',
      },
      null,
    );
    expect(turn1.context).not.toBeNull();
    expect(turn1.context!.allowlist).toContain('workspace_read');
    expect(turn1.context!.allowlist).toContain('cancel_reminder');

    const question = '请确认要取消哪一条提醒：\n1. 2026-11-05 09:00（同名提醒）';
    await db.pool.query(
      `UPDATE agent_runs SET status='done', goal_result=$2::jsonb, cancellation_scope_candidates=$3::jsonb WHERE id=$1`,
      [
        turn1.runId,
        JSON.stringify({
          status: 'blocked',
          outcomes: [{ description: '取消提醒', status: 'blocked', receipt_refs: [] }],
          clarification: { kind: 'target_selection', question },
          answer: question,
        }),
        JSON.stringify({ original: '帮我取消“同名提醒”这条提醒。', question }),
      ],
    );

    // Revoke get_task and cancel_reminder while keeping workspace_read + documents.
    await db.pool.query(
      `UPDATE personal_bots SET config = jsonb_set(config, '{tool_ids}', '["workspace_read"]'::jsonb) WHERE id=$1`,
      [botId],
    );

    await expectApplicationRejection(
      startConversationRun(
        deps,
        ownerId,
        randomUUID(),
        {
          raw_text: '第一条',
          conversation_id: conversationId,
          execution: 'harness',
          authorization_revision: 'delegation/1',
          clarification_of_run_id: turn1.runId,
        },
        null,
      ),
      { status: 400, message: expect.stringContaining('请说明') },
    );

    const runCount = (
      await db.pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM agent_runs WHERE conversation_id=$1',
        [conversationId],
      )
    ).rows[0]!.n;
    expect(runCount).toBe(1);
  } finally {
    await configureWorkspaceRegistry([]);
    await rm(root, { recursive: true, force: true });
  }
});

test('startConversationRun rejects document destination continuation when original workspace A is revoked even if workspace B remains allowed', async () => {
  const ownerId = randomUUID();
  const rootA = await mkdtemp(join(tmpdir(), 'along-doc-ws-a-'));
  const rootB = await mkdtemp(join(tmpdir(), 'along-doc-ws-b-'));
  try {
    await writeFile(join(rootA, 'a.txt'), 'alpha\n', { mode: 0o600 });
    await mkdir(join(rootA, 'outputs'), { mode: 0o700 });
    await writeFile(join(rootB, 'b.txt'), 'beta\n', { mode: 0o600 });
    await mkdir(join(rootB, 'outputs'), { mode: 0o700 });
    await configureWorkspaceRegistry([
      {
        workspace_id: 'workspace-a',
        owner_id: ownerId,
        label: 'Workspace A',
        root: rootA,
        readable_paths: ['a.txt'],
        writable_paths: [],
        output_directories: ['outputs'],
      },
      {
        workspace_id: 'workspace-b',
        owner_id: ownerId,
        label: 'Workspace B',
        root: rootB,
        readable_paths: ['b.txt'],
        writable_paths: [],
        output_directories: ['outputs'],
      },
    ]);
    await db.pool.query(
      "INSERT INTO users(id,auth_email,display_name) VALUES($1,$2,'ws-revoke tester')",
      [ownerId, `${ownerId}@target.test`],
    );
    await admitTestUser(db.pool, ownerId);
    await configureTestModel(db.pool, ownerId, 'test');

    const botId = (
      await db.pool.query<{ id: string }>(
        'INSERT INTO personal_bots(owner_id,config) VALUES($1,$2) RETURNING id',
        [
          ownerId,
          {
            name: 'Doc Bot A',
            introduction: '',
            role: '',
            instructions: '',
            model_selection: null,
            tool_ids: ['workspace_read', 'workspace_create'],
            workspace_ids: ['workspace-a'],
          },
        ],
      )
    ).rows[0]!.id;
    const conversationId = randomUUID();
    await db.pool.query(
      `INSERT INTO conversations(id,owner_id,bot_id,title) VALUES($1,$2,$3,'doc-revoke')`,
      [conversationId, ownerId, botId],
    );
    const deps = {
      pool: db.pool,
      timeContext,
      harness: {
        maxIterations: 8,
        maxTokens: 8000,
        contextPolicy: createContextPolicy({ completionCap: 512, model: 'test' }),
        // oxlint-disable-next-line require-yield -- Admission-only test never executes the model.
        model: async function* () {
          throw new Error('must not execute');
        },
      },
    };
    const turn1 = await startConversationRun(
      deps,
      ownerId,
      randomUUID(),
      {
        raw_text: '生成分析草稿',
        conversation_id: conversationId,
        execution: 'harness',
        authorization_revision: 'delegation/1',
        workspace_ids: ['workspace-a'],
      },
      null,
    );
    expect(turn1.context).not.toBeNull();
    await db.pool.query(`UPDATE agent_runs SET status='done', goal_result=$2::jsonb WHERE id=$1`, [
      turn1.runId,
      JSON.stringify({
        status: 'blocked',
        outcomes: [{ description: '生成分析草稿', status: 'blocked', receipt_refs: [] }],
        clarification: { kind: 'destination', question: '要保存到哪个目录？' },
        answer: '请选择目录。',
      }),
    ]);

    // Revoke workspace-a from Bot, keeping workspace-b and workspace_read valid.
    await db.pool.query(
      `UPDATE personal_bots SET config = jsonb_set(config, '{workspace_ids}', '["workspace-b"]'::jsonb) WHERE id=$1`,
      [botId],
    );

    // Ordinary chat reply without workspace_ids must NOT consume workspace-a's destination gap.
    await expectApplicationRejection(
      startConversationRun(
        deps,
        ownerId,
        randomUUID(),
        {
          raw_text: '放到 outputs',
          conversation_id: conversationId,
          execution: 'harness',
          authorization_revision: 'delegation/1',
          clarification_of_run_id: turn1.runId,
        },
        null,
      ),
      { status: 400, message: expect.stringContaining('请说明') },
    );

    const runCount = (
      await db.pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM agent_runs WHERE conversation_id=$1',
        [conversationId],
      )
    ).rows[0]!.n;
    expect(runCount).toBe(1);
  } finally {
    await configureWorkspaceRegistry([]);
    await rm(rootA, { recursive: true, force: true });
    await rm(rootB, { recursive: true, force: true });
  }
});

test('startConversationRun rejects revoked cancel_reminder TARGET_SCOPE_UNCLEAR clarification even without cancellation_scope_candidates snapshot', async () => {
  const ownerId = randomUUID();
  const root = await mkdtemp(join(tmpdir(), 'along-cancel-tool-clarify-'));
  try {
    await writeFile(join(root, 'memo.txt'), 'draft\n', { mode: 0o600 });
    await configureWorkspaceRegistry([
      {
        workspace_id: 'documents',
        owner_id: ownerId,
        label: 'Managed docs',
        root,
        readable_paths: ['memo.txt'],
        writable_paths: [],
      },
    ]);
    await db.pool.query(
      "INSERT INTO users(id,auth_email,display_name) VALUES($1,$2,'cancel-clarify tester')",
      [ownerId, `${ownerId}@target.test`],
    );
    await admitTestUser(db.pool, ownerId);
    await configureTestModel(db.pool, ownerId, 'test');

    // Seed two active same-note tasks so cancel_reminder returns TARGET_SCOPE_UNCLEAR.
    const taskIds = [randomUUID(), randomUUID()];
    for (const [index, id] of taskIds.entries()) {
      const source = await seedApproval(db.pool, { ownerId, state: 'consumed' });
      const day = index === 0 ? '04' : '05';
      await db.pool.query(
        `INSERT INTO tasks(id,owner_id,original_note,fire_at_utc,wall_time,timezone_id,fold,
        resolved_utc_offset_seconds,tzdb_version,occurrence,state,state_version,source_approval_id)
       VALUES($1,$2,'喝水',$3,$4,'Asia/Shanghai',0,28800,'fixture-v1','once','scheduled',1,$5)`,
        [id, ownerId, `2027-11-${day}T01:20:00Z`, `2027-11-${day} 09:20`, source.id],
      );
    }

    const botId = (
      await db.pool.query<{ id: string }>(
        'INSERT INTO personal_bots(owner_id,config) VALUES($1,$2) RETURNING id',
        [
          ownerId,
          {
            name: 'Mixed Cancel Clarify Bot',
            introduction: '',
            role: '',
            instructions: '',
            model_selection: null,
            tool_ids: ['workspace_read', 'get_task', 'cancel_reminder'],
            workspace_ids: ['documents'],
          },
        ],
      )
    ).rows[0]!.id;
    const conversationId = randomUUID();
    await db.pool.query(
      `INSERT INTO conversations(id,owner_id,bot_id,title) VALUES($1,$2,$3,'cancel-clarify')`,
      [conversationId, ownerId, botId],
    );
    const deps = {
      pool: db.pool,
      timeContext,
      harness: {
        maxIterations: 8,
        maxTokens: 8000,
        contextPolicy: createContextPolicy({ completionCap: 512, model: 'test' }),
        // oxlint-disable-next-line require-yield -- Admission-only test never executes the model.
        model: async function* () {
          throw new Error('must not execute');
        },
      },
    };
    // Phrasing intentionally outside isBoundedCancellationForNote so validateGoalResult
    // leaves cancellation_scope_candidates NULL while cancel_reminder returns TARGET_SCOPE_UNCLEAR.
    const turn1 = await startConversationRun(
      deps,
      ownerId,
      randomUUID(),
      {
        raw_text: '帮我取消喝水提醒，我不需要了。',
        conversation_id: conversationId,
        execution: 'harness',
        authorization_revision: 'delegation/1',
      },
      null,
    );
    expect(turn1.context).not.toBeNull();
    const priorCtx = {
      ownerId,
      conversationId,
      runId: turn1.runId,
      attemptId: turn1.context!.attemptId,
      requestId: turn1.context!.requestId,
      allowlist: turn1.context!.allowlist,
      authorizationRevision: 'delegation/1' as const,
      workspaceGrants: turn1.context!.workspaceGrants,
      confirmedTimezone: turn1.context!.confirmedTimezone,
      anchorReceivedAtUtc: turn1.context!.anchorReceivedAtUtc,
      receivedAtUtc: turn1.context!.receivedAtUtc,
      foldChoice: turn1.context!.foldChoice,
      timeContext,
    };
    const cancelArgs = {
      task_id: taskIds[0]!,
      expected_note: '喝水',
      expected_wall_time: '2027-11-04 09:20',
      expected_timezone_id: 'Asia/Shanghai',
    };
    const reserved = await reserveToolInvocation(db.pool, priorCtx, {
      callKey: 'cancel/1',
      toolId: 'cancel_reminder',
      args: cancelArgs,
    });
    const outcome = await invokeTool(db.pool, priorCtx, {
      ...reserved,
      toolId: 'cancel_reminder',
      args: cancelArgs,
    });
    expect(outcome.status).toBe('ok');
    if (outcome.status !== 'ok' || outcome.result.kind !== 'clarify')
      throw new Error('expected cancel_reminder TARGET_SCOPE_UNCLEAR clarification');
    expect(outcome.result.reason).toBe('TARGET_SCOPE_UNCLEAR');
    const clarifyText = outcome.result.text;

    const suppliedGoal: GoalResult = {
      status: 'blocked',
      outcomes: [{ description: '取消喝水提醒', status: 'blocked', receipt_refs: [] }],
      clarification: { kind: 'target_selection', question: clarifyText },
      answer: clarifyText,
    };
    const client = await db.pool.connect();
    let validatedGoal: GoalResult;
    try {
      validatedGoal = await validateGoalResult(client, priorCtx, suppliedGoal);
    } finally {
      client.release();
    }
    // Confirm cancellation_scope_candidates was NOT written by validateGoalResult.
    const snapshotRow = (
      await db.pool.query<{ cancellation_scope_candidates: unknown }>(
        'SELECT cancellation_scope_candidates FROM agent_runs WHERE id=$1',
        [turn1.runId],
      )
    ).rows[0]!;
    expect(snapshotRow.cancellation_scope_candidates).toBeNull();

    await db.pool.query(`UPDATE agent_runs SET status='done', goal_result=$2::jsonb WHERE id=$1`, [
      turn1.runId,
      JSON.stringify(validatedGoal),
    ]);

    // Revoke get_task and cancel_reminder while retaining workspace_read + documents.
    await db.pool.query(
      `UPDATE personal_bots SET config = jsonb_set(config, '{tool_ids}', '["workspace_read"]'::jsonb) WHERE id=$1`,
      [botId],
    );

    await expectApplicationRejection(
      startConversationRun(
        deps,
        ownerId,
        randomUUID(),
        {
          raw_text: '第一条',
          conversation_id: conversationId,
          execution: 'harness',
          authorization_revision: 'delegation/1',
          clarification_of_run_id: turn1.runId,
        },
        null,
      ),
      { status: 400, message: expect.stringContaining('请说明') },
    );

    const runCount = (
      await db.pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM agent_runs WHERE conversation_id=$1',
        [conversationId],
      )
    ).rows[0]!.n;
    expect(runCount).toBe(1);
  } finally {
    await configureWorkspaceRegistry([]);
    await rm(root, { recursive: true, force: true });
  }
});

test('startConversationRun rejects workspace continuation on same-ID root swap or path expansion and preserves only unchanged grants in multi-workspace continuation', async () => {
  const ownerId = randomUUID();
  const rootA1 = await mkdtemp(join(tmpdir(), 'along-ws-rereg-a1-'));
  const rootA2 = await mkdtemp(join(tmpdir(), 'along-ws-rereg-a2-'));
  const rootB = await mkdtemp(join(tmpdir(), 'along-ws-rereg-b-'));
  try {
    await writeFile(join(rootA1, 'a.txt'), 'alpha-1\n', { mode: 0o600 });
    await writeFile(join(rootA1, 'secret.txt'), 'secret-1\n', { mode: 0o600 });
    await mkdir(join(rootA1, 'outputs'), { mode: 0o700 });
    await writeFile(join(rootA2, 'a.txt'), 'alpha-2\n', { mode: 0o600 });
    await mkdir(join(rootA2, 'outputs'), { mode: 0o700 });
    await writeFile(join(rootB, 'b.txt'), 'beta\n', { mode: 0o600 });
    await mkdir(join(rootB, 'outputs'), { mode: 0o700 });

    const baseRegA = {
      workspace_id: 'workspace-a',
      owner_id: ownerId,
      label: 'Workspace A',
      root: rootA1,
      readable_paths: ['a.txt'],
      writable_paths: [],
      output_directories: ['outputs'],
    };
    const baseRegB = {
      workspace_id: 'workspace-b',
      owner_id: ownerId,
      label: 'Workspace B',
      root: rootB,
      readable_paths: ['b.txt'],
      writable_paths: [],
      output_directories: ['outputs'],
    };
    await configureWorkspaceRegistry([baseRegA, baseRegB]);
    await db.pool.query(
      "INSERT INTO users(id,auth_email,display_name) VALUES($1,$2,'ws-rereg tester')",
      [ownerId, `${ownerId}@target.test`],
    );
    await admitTestUser(db.pool, ownerId);
    await configureTestModel(db.pool, ownerId, 'test');

    const botId = (
      await db.pool.query<{ id: string }>(
        'INSERT INTO personal_bots(owner_id,config) VALUES($1,$2) RETURNING id',
        [
          ownerId,
          {
            name: 'Doc Bot Rereg',
            introduction: '',
            role: '',
            instructions: '',
            model_selection: null,
            tool_ids: ['workspace_read', 'workspace_create'],
            workspace_ids: ['workspace-a', 'workspace-b'],
          },
        ],
      )
    ).rows[0]!.id;
    const deps = {
      pool: db.pool,
      timeContext,
      harness: {
        maxIterations: 8,
        maxTokens: 8000,
        contextPolicy: createContextPolicy({ completionCap: 512, model: 'test' }),
        // oxlint-disable-next-line require-yield -- Admission-only test never executes the model.
        model: async function* () {
          throw new Error('must not execute');
        },
      },
    };
    const makeConversation = async (title: string) => {
      const id = randomUUID();
      await db.pool.query(
        `INSERT INTO conversations(id,owner_id,bot_id,title) VALUES($1,$2,$3,$4)`,
        [id, ownerId, botId, title],
      );
      return id;
    };
    const seedDestinationClarify = async (conversationId: string, workspaceIds: string[]) => {
      const turn = await startConversationRun(
        deps,
        ownerId,
        randomUUID(),
        {
          raw_text: '生成分析草稿',
          conversation_id: conversationId,
          workspace_ids: workspaceIds,
        },
        null,
      );
      expect(turn.context).not.toBeNull();
      await db.pool.query(
        `UPDATE agent_runs SET status='done', goal_result=$2::jsonb WHERE id=$1`,
        [
          turn.runId,
          JSON.stringify({
            status: 'blocked',
            outcomes: [{ description: '生成分析草稿', status: 'blocked', receipt_refs: [] }],
            clarification: { kind: 'destination', question: '要保存到哪个目录？' },
            answer: '请选择目录。',
          }),
        ],
      );
      return turn;
    };

    // 1. Same workspace_id re-registered to a different root must reject continuation.
    const convSwap = await makeConversation('ws-root-swap');
    const turnSwap = await seedDestinationClarify(convSwap, ['workspace-a']);
    await configureWorkspaceRegistry([{ ...baseRegA, root: rootA2 }, baseRegB]);
    await expectApplicationRejection(
      startConversationRun(
        deps,
        ownerId,
        randomUUID(),
        {
          raw_text: '放到 outputs',
          conversation_id: convSwap,
          clarification_of_run_id: turnSwap.runId,
        },
        null,
      ),
      { status: 400, message: expect.stringContaining('请说明') },
    );

    // 2. Same workspace_id re-registered with expanded readable_paths must reject continuation.
    await configureWorkspaceRegistry([baseRegA, baseRegB]);
    const convExpand = await makeConversation('ws-path-expand');
    const turnExpand = await seedDestinationClarify(convExpand, ['workspace-a']);
    await configureWorkspaceRegistry([
      { ...baseRegA, readable_paths: ['a.txt', 'secret.txt'] },
      baseRegB,
    ]);
    await expectApplicationRejection(
      startConversationRun(
        deps,
        ownerId,
        randomUUID(),
        {
          raw_text: '放到 outputs',
          conversation_id: convExpand,
          clarification_of_run_id: turnExpand.runId,
        },
        null,
      ),
      { status: 400, message: expect.stringContaining('请说明') },
    );

    // 3. Multi-workspace {A, B}: when A changes registration while B stays unchanged,
    // continuation succeeds with ONLY B's original grant and never substitutes A's new grant.
    await configureWorkspaceRegistry([baseRegA, baseRegB]);
    const convMulti = await makeConversation('ws-partial-invalid');
    const turnMulti = await seedDestinationClarify(convMulti, ['workspace-a', 'workspace-b']);
    const priorGrantB = turnMulti.context!.workspaceGrants!.find(
      (grant) => grant.workspace_id === 'workspace-b',
    )!;
    await configureWorkspaceRegistry([{ ...baseRegA, root: rootA2 }, baseRegB]);
    const continued = await startConversationRun(
      deps,
      ownerId,
      randomUUID(),
      {
        raw_text: '放到 workspace-b 的 outputs',
        conversation_id: convMulti,
        clarification_of_run_id: turnMulti.runId,
      },
      null,
    );
    expect(continued.context?.workspaceGrants).toEqual([priorGrantB]);
  } finally {
    await configureWorkspaceRegistry([]);
    await rm(rootA1, { recursive: true, force: true });
    await rm(rootA2, { recursive: true, force: true });
    await rm(rootB, { recursive: true, force: true });
  }
});
