import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { RunContext } from '../../src/agent/execution/contracts.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { invokeTool, reserveToolInvocation } from '../../src/agent/tools/gateway.js';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { configureTestModel, controlledModelDeps } from '../helpers/model-selection.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;
const tools = [
  'list_recurring_reminders',
  'create_recurring_reminder',
  'update_recurring_reminder',
  'cancel_recurring_reminder',
  'list_tasks',
  'get_task',
  'cancel_reminder',
  'read_brief_cards',
];

maybe('recurring reminder gateway', () => {
  let db: IntegrationDatabase;
  beforeAll(async () => {
    db = await createIntegrationDatabase();
  });
  afterAll(async () => {
    await db?.close();
  });

  async function fixture() {
    const { pool } = db;
    const actor = await seedAdmittedSession(pool);
    await configureTestModel(pool, actor.userId, 'recurring-test');
    const deps = controlledModelDeps({
      pool,
      timeContext: loadTimeContext('fixture-v1'),
      harness: {
        maxIterations: 24,
        maxTokens: 8000,
        contextPolicy: createContextPolicy({ completionCap: 512, model: 'recurring-test' }),
        // oxlint-disable-next-line require-yield -- Exercise the actual gateway without model calls.
        model: async function* () {
          throw new Error('unexpected model call');
        },
      },
    });
    const conversationId = await createFixtureConversation(pool, actor.userId);
    await pool.query(
      `UPDATE personal_bots SET config=jsonb_set(config,'{tool_ids}',$2::jsonb) WHERE id=(SELECT bot_id FROM conversations WHERE id=$1)`,
      [conversationId, JSON.stringify(tools)],
    );
    async function start(
      rawText: string,
      clarificationOf?: string,
      foldChoice?: 'first' | 'second',
    ) {
      const started = await startConversationRun(
        deps,
        actor.userId,
        randomUUID(),
        {
          conversation_id: conversationId,
          execution: 'harness',
          authorization_revision: 'delegation/1',
          raw_text: rawText,
          ...(clarificationOf ? { clarification_of_run_id: clarificationOf } : {}),
          ...(foldChoice ? { fold_choice: foldChoice } : {}),
        },
        randomUUID(),
      );
      if (!started.context) throw new Error('missing run context');
      return started.context;
    }
    async function finish(ctx: RunContext, goal?: object) {
      await pool.query("UPDATE run_attempts SET status='done',ended_at=now() WHERE id=$1", [
        ctx.attemptId,
      ]);
      await pool.query(
        "UPDATE agent_runs SET status='done',ended_at=now(),goal_result=$2::jsonb WHERE id=$1",
        [ctx.runId, goal ? JSON.stringify(goal) : null],
      );
    }
    return { actor, start, finish };
  }
  async function call(ctx: RunContext, toolId: string, args: object, step = 1) {
    const reservation = await reserveToolInvocation(db.pool, ctx, {
      toolId,
      args,
      callKey: `harness/${step}`,
    });
    return invokeTool(db.pool, ctx, { ...reservation, toolId, args });
  }

  it('binds actual delegation, replays the accepted series, keeps reads inert and clarifies ambiguous cancellation', async () => {
    const f = await fixture();
    const quote = '从2027-01-04开始每个工作日上午9点按Asia/Shanghai提醒我核对账单';
    const args = {
      action: 'create',
      source_quote: quote,
      note: '核对账单',
      rule: {
        start_local_date: '2027-01-04',
        time: '09:00',
        timezone_id: 'Asia/Shanghai',
        frequency: 'weekly',
        weekdays: [1, 2, 3, 4, 5],
        fold: 'ask',
      },
    };
    const summaryOnly = await f.start('总结这段话');
    expect(await call(summaryOnly, 'create_recurring_reminder', args)).toMatchObject({
      status: 'ok',
      result: { kind: 'clarify' },
    });
    expect(await call(summaryOnly, 'list_recurring_reminders', {}, 2)).toMatchObject({
      status: 'ok',
      result: { items: [] },
    });
    await f.finish(summaryOnly);
    const create = await f.start(quote);
    const accepted = await call(create, 'create_recurring_reminder', args);
    if (accepted.status !== 'ok' || accepted.result.kind !== 'recurring_reminder_changed')
      throw new Error(JSON.stringify(accepted));
    expect(await call(create, 'create_recurring_reminder', args)).toEqual({
      ...accepted,
      replayed: true,
    });
    const reminder = accepted.result.reminder;
    const target = { series_id: reminder.series_id, revision: reminder.revision };
    expect(await call(create, 'list_recurring_reminders', {}, 2)).toMatchObject({
      status: 'ok',
      result: { items: [reminder] },
    });
    expect(await call(create, 'list_tasks', { limit: 1 }, 3)).toMatchObject({
      status: 'ok',
      result: { kind: 'list_tasks', tasks: [], has_more: false, next_cursor: null },
    });
    expect(
      await call(create, 'list_tasks', { after_task_id: reminder.current!.task_id }, 4),
    ).toMatchObject({
      status: 'ok',
      result: { kind: 'clarify', reason: 'INVALID_ARGS' },
    });
    expect(await call(create, 'get_task', { task_id: reminder.current!.task_id }, 5)).toMatchObject(
      {
        status: 'ok',
        result: {
          kind: 'task_detail',
          task: {
            task_id: reminder.current!.task_id,
            series_id: reminder.series_id,
            series_revision: reminder.revision,
            series_slot_key: expect.any(String),
          },
        },
      },
    );
    expect(await call(create, 'read_brief_cards', { date: '2027-01-04' }, 6)).toMatchObject({
      status: 'ok',
      result: {
        kind: 'brief',
        cards: [
          {
            card_id: reminder.current!.task_id,
            state: reminder.current!.state,
            series_id: reminder.series_id,
            series_revision: reminder.revision,
            series_slot_key: expect.any(String),
          },
        ],
      },
    });
    expect(
      (
        await db.pool.query(
          'SELECT record_kind,outcome_kind FROM tool_calls WHERE invocation_id=$1 ORDER BY created_at',
          [accepted.invocationId],
        )
      ).rows,
    ).toEqual([
      { record_kind: 'accepted', outcome_kind: 'success' },
      { record_kind: 'replayed', outcome_kind: 'success' },
    ]);
    await f.finish(create);
    const update = await f.start('只改这次核对账单提醒到10点');
    const moved = await call(update, 'update_recurring_reminder', {
      ...target,
      action: 'override',
      source_quote: '只改这次核对账单提醒到10点',
      original_slot_wall_time: reminder.current!.original_slot_wall_time,
      wall_time: '2027-01-04T10:00:00',
    });
    if (moved.status !== 'ok' || moved.result.kind !== 'recurring_reminder_changed')
      throw new Error(JSON.stringify(moved));
    expect(moved.result.reminder.current?.wall_time).toBe('2027-01-04T10:00:00');
    await f.finish(update);
    const unclear = await f.start('取消核对账单提醒');
    const cancelTarget = {
      series_id: reminder.series_id,
      revision: moved.result.reminder.revision,
    };
    const clarification = await call(unclear, 'cancel_recurring_reminder', {
      ...cancelTarget,
      action: 'stop',
      source_quote: '取消核对账单提醒',
    });
    if (clarification.status !== 'ok' || clarification.result.kind !== 'clarify')
      throw new Error(JSON.stringify(clarification));
    expect(clarification.result.reason).toBe('TARGET_SCOPE_UNCLEAR');
    expect(await call(unclear, 'list_recurring_reminders', {}, 2)).toMatchObject({
      status: 'ok',
      result: { items: [moved.result.reminder] },
    });
    await f.finish(unclear, {
      status: 'blocked',
      outcomes: [{ description: '取消提醒', status: 'blocked', receipt_refs: [] }],
      clarification: { kind: 'target_selection', question: clarification.result.text },
      answer: clarification.result.text,
    });
    const stop = await f.start('整组', unclear.runId);
    expect(stop.trustedExecutionContext?.continuation).toMatchObject({
      run_id: unclear.runId,
      original_text: '取消核对账单提醒',
    });
    expect(
      await call(stop, 'cancel_recurring_reminder', {
        series_id: reminder.series_id,
        revision: moved.result.reminder.revision,
        action: 'stop',
        source_quote: '整组',
      }),
    ).toMatchObject({
      status: 'ok',
      result: {
        kind: 'recurring_reminder_changed',
        reminder: { series_id: reminder.series_id, state: 'stopped' },
      },
    });
    await f.finish(stop);
    const ambiguous = '从2027-11-07起每天纽约当地01:30提醒我喝水';
    const foldRun = await f.start(ambiguous);
    const foldResult = await call(foldRun, 'create_recurring_reminder', {
      action: 'create',
      note: '喝水',
      source_quote: ambiguous,
      rule: {
        start_local_date: '2027-11-07',
        time: '01:30',
        timezone_id: 'America/New_York',
        frequency: 'daily',
        fold: 'ask',
      },
    });
    expect(foldResult).toMatchObject({
      status: 'ok',
      result: {
        kind: 'time_error',
        error: {
          code: 'AMBIGUOUS_LOCAL_TIME',
          details: {
            candidates: [
              { fold_choice: 'first', fire_at_utc: '2027-11-07T05:30:00Z' },
              { fold_choice: 'second', fire_at_utc: '2027-11-07T06:30:00Z' },
            ],
          },
        },
      },
    });
    expect(await call(foldRun, 'list_recurring_reminders', {}, 2)).toMatchObject({
      status: 'ok',
      result: { items: [{ series_id: reminder.series_id, state: 'stopped' }] },
    });
    await f.finish(foldRun, {
      status: 'blocked',
      outcomes: [{ description: '创建重复提醒', status: 'blocked', receipt_refs: [] }],
      clarification: { kind: 'time', question: '第一次还是第二次？' },
      answer: '第一次还是第二次？',
    });
    const foldChoice = await f.start('第二次', foldRun.runId, 'second');
    expect(foldChoice.trustedExecutionContext?.continuation).toMatchObject({
      run_id: foldRun.runId,
    });
    expect(
      await call(foldChoice, 'create_recurring_reminder', {
        action: 'create',
        source_quote: ambiguous,
        note: '喝水',
        rule: {
          start_local_date: '2027-11-07',
          time: '01:30',
          timezone_id: 'America/New_York',
          frequency: 'daily',
          fold: 'second',
        },
      }),
    ).toMatchObject({
      status: 'ok',
      result: {
        kind: 'recurring_reminder_changed',
        reminder: { current: { fold: 1, fire_at_utc: '2027-11-07T06:30:00Z' } },
      },
    });
    await f.finish(foldChoice);
    const incompleteText = '从2027-03-01起每天提醒我喝茶';
    const incomplete = await f.start(incompleteText);
    await f.finish(incomplete, {
      status: 'blocked',
      outcomes: [{ description: '创建喝茶提醒', status: 'blocked', receipt_refs: [] }],
      clarification: { kind: 'time', question: '每天几点，按哪个时区？' },
      answer: '每天几点，按哪个时区？',
    });
    const completedRule = await f.start('上午9点，上海时区', incomplete.runId);
    expect(completedRule.trustedExecutionContext?.continuation).toMatchObject({
      run_id: incomplete.runId,
    });
    expect(
      await call(completedRule, 'create_recurring_reminder', {
        action: 'create',
        source_quote: incompleteText,
        note: '喝茶',
        rule: {
          start_local_date: '2027-03-01',
          time: '09:00',
          timezone_id: 'Asia/Shanghai',
          frequency: 'daily',
          fold: 'ask',
        },
      }),
    ).toMatchObject({
      status: 'ok',
      result: { kind: 'recurring_reminder_changed', reminder: { note: '喝茶' } },
    });
    const other = await fixture();
    const crossOwner = await other.start('取消整组核对账单提醒');
    expect(await call(crossOwner, 'list_recurring_reminders', {})).toMatchObject({
      status: 'ok',
      result: { items: [] },
    });
    expect(
      await call(
        crossOwner,
        'cancel_recurring_reminder',
        { ...target, action: 'stop', source_quote: '取消整组核对账单提醒' },
        2,
      ),
    ).toMatchObject({ status: 'denied' });
  });
});
