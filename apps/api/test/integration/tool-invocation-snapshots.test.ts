import { futureShanghaiWallTarget } from '../helpers/future-wall-time.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { admitTestUser } from './setup.js';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { invokeTool, reserveToolInvocation } from '../../src/agent/tools/gateway.js';
import {
  executeNonTransactionalInvocation,
  readInvocationSnapshots,
  reserveInvocation,
} from '../../src/agent/tools/invocations/invocations.js';
import { readRunInvocationStates } from '../../src/agent/tools/invocations/run-state.js';
import type { ToolContext, ToolOutcome, ToolResult } from '../../src/agent/tools/contracts.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import { configureTestModel, controlledModelDeps } from '../helpers/model-selection.js';
import { createIntegrationDatabase, databaseUrl, type IntegrationDatabase } from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;
const tools = ['create_reminder', 'get_user_prefs'];
const futureWallTime = futureShanghaiWallTarget(new Date(), 7, 9, 20).wallTime;

maybe('read-only accepted invocation bootstrap', () => {
  let database: IntegrationDatabase;
  let pool: Pool;
  beforeAll(async () => {
    database = await createIntegrationDatabase();
    pool = database.pool;
  });
  afterAll(async () => {
    await database?.close();
  });

  async function fresh(ownerId: string = randomUUID()): Promise<ToolContext> {
    await pool.query(
      `INSERT INTO users(id,auth_email,display_name,timezone_id) VALUES($1,$2,'tester','Asia/Shanghai')
       ON CONFLICT(id) DO NOTHING`,
      [ownerId, `${ownerId}@fixture.test`],
    );
    await admitTestUser(pool, ownerId);
    await configureTestModel(pool, ownerId, 'snapshot-fixture');
    const started = await startConversationRun(
      controlledModelDeps({
        pool,
        timeContext: loadTimeContext('fixture-v1'),
        harness: {
          maxIterations: 8,
          maxTokens: 8000,
          contextPolicy: createContextPolicy({ completionCap: 512, model: 'snapshot-fixture' }),
          // oxlint-disable-next-line require-yield -- Snapshot tests never invoke a model.
          model: async function* () {
            throw new Error('snapshot test must not invoke model');
          },
        },
      }),
      ownerId,
      randomUUID(),
      {
        conversation_id: await createFixtureConversation(pool, ownerId),
        raw_text: `${futureWallTime}提醒我喝水`,
        confirmed_timezone: 'Asia/Shanghai',
      },
      randomUUID(),
    );
    if (!started.context) throw new Error('expected a fresh run');
    return { ...started.context, allowlist: tools };
  }

  async function accepted(ctx: ToolContext, toolId = 'get_user_prefs', args: unknown = {}) {
    const { invocationId } = await reserveToolInvocation(pool, ctx, {
      callKey: randomUUID(),
      toolId,
      args,
    });
    const outcome = await invokeTool(pool, ctx, { invocationId, toolId, args });
    return { invocationId, toolId, outcome };
  }

  function resultOf(outcome: ToolOutcome): ToolResult {
    return outcome.status === 'ok'
      ? { status: outcome.status, result: outcome.result }
      : { status: outcome.status, error: outcome.error };
  }

  it('returns ordered immutable accepted observations without effects or audit writes, even after task state changes', async () => {
    const ctx = await fresh();
    const prefs = await accepted(ctx);
    const created = await accepted(ctx, 'create_reminder', {
      raw_time_text: futureWallTime,
      note: '喝水',
      occurrence: 'once',
    });
    if (created.outcome.status !== 'ok' || created.outcome.result.kind !== 'task_created')
      throw new Error('expected task_created');
    await pool.query("UPDATE users SET timezone_id='Europe/Paris' WHERE id=$1", [ctx.ownerId]);
    await pool.query("UPDATE run_attempts SET status='done' WHERE id=$1", [ctx.attemptId]);
    await pool.query("UPDATE agent_runs SET status='done' WHERE id=$1", [ctx.runId]);
    const before = await pool.query(
      'SELECT * FROM tool_invocations WHERE run_id=$1 ORDER BY invocation_id',
      [ctx.runId],
    );
    const auditBefore = await pool.query('SELECT * FROM tool_calls WHERE run_id=$1 ORDER BY id', [
      ctx.runId,
    ]);
    const client = await pool.connect();
    try {
      for (const state of ['scheduled', 'cancel_pending', 'cancelled']) {
        await pool.query('UPDATE tasks SET state=$2 WHERE id=$1', [
          created.outcome.result.task_id,
          state,
        ]);
        await client.query('BEGIN READ ONLY');
        try {
          expect(
            await readInvocationSnapshots(
              client,
              { ...ctx, timeContext: loadTimeContext(undefined) },
              [created.invocationId, prefs.invocationId],
            ),
          ).toEqual([
            {
              invocation_id: created.invocationId,
              tool_id: created.toolId,
              result: resultOf(created.outcome),
            },
            {
              invocation_id: prefs.invocationId,
              tool_id: prefs.toolId,
              result: resultOf(prefs.outcome),
            },
          ]);
          expect(await readInvocationSnapshots(client, ctx, [])).toEqual([]);
        } finally {
          await client.query('ROLLBACK');
        }
      }
    } finally {
      client.release();
    }
    expect(
      (
        await pool.query('SELECT * FROM tool_invocations WHERE run_id=$1 ORDER BY invocation_id', [
          ctx.runId,
        ])
      ).rows,
    ).toEqual(before.rows);
    expect(
      (await pool.query('SELECT * FROM tool_calls WHERE run_id=$1 ORDER BY id', [ctx.runId])).rows,
    ).toEqual(auditBefore.rows);
    expect(
      (await pool.query('SELECT count(*)::int AS n FROM tasks WHERE owner_id=$1', [ctx.ownerId]))
        .rows[0],
    ).toEqual({ n: 1 });
    expect(
      (
        await pool.query('SELECT count(*)::int AS n FROM approvals WHERE owner_id=$1', [
          ctx.ownerId,
        ])
      ).rows[0],
    ).toEqual({ n: 0 });
  });

  it('masks revoked tools without rewriting accepted facts or upgrading an originally denied result', async () => {
    const ctx = await fresh();
    const prefs = await accepted(ctx);
    const proposal = { toolId: 'get_user_prefs', args: {}, callKey: randomUUID() };
    const input = { ...proposal, ...(await reserveToolInvocation(pool, ctx, proposal)) };
    const denied = { ...input, outcome: await invokeTool(pool, { ...ctx, allowlist: [] }, input) };
    expect(denied.outcome).toMatchObject({ status: 'denied', error: { code: 'TOOL_DENIED' } });
    const client = await pool.connect();
    try {
      expect(
        await readInvocationSnapshots(client, { ...ctx, allowlist: [] }, [prefs.invocationId]),
      ).toEqual([
        {
          invocation_id: prefs.invocationId,
          tool_id: prefs.toolId,
          result: {
            status: 'denied',
            error: { code: 'TOOL_DENIED', message: 'tool not in allowlist' },
          },
        },
      ]);
      expect(
        await readInvocationSnapshots(client, ctx, [prefs.invocationId, denied.invocationId]),
      ).toEqual([
        {
          invocation_id: prefs.invocationId,
          tool_id: prefs.toolId,
          result: resultOf(prefs.outcome),
        },
        {
          invocation_id: denied.invocationId,
          tool_id: denied.toolId,
          result: resultOf(denied.outcome),
        },
      ]);
    } finally {
      client.release();
    }
  });

  it('rejects missing, foreign-owner, foreign-conversation, foreign-Run and incomplete references', async () => {
    const ctx = await fresh();
    const otherOwner = await fresh();
    const otherRun = await fresh(ctx.ownerId);
    const fact = await accepted(ctx);
    const reserved = await reserveToolInvocation(pool, ctx, {
      callKey: 'pending/1',
      toolId: 'get_user_prefs',
      args: {},
    });
    const unknown = await reserveInvocation(pool, ctx, {
      callKey: 'unknown/1',
      toolId: 'get_user_prefs',
      args: {},
      executionKind: 'non_transactional',
    });
    await executeNonTransactionalInvocation(
      pool,
      ctx,
      { invocationId: unknown.invocationId, toolId: 'get_user_prefs', args: {} },
      {
        execute: async () => {
          throw new Error('lost effect answer');
        },
      },
    );
    const client = await pool.connect();
    try {
      for (const reader of [otherOwner, otherRun]) {
        await expect(
          readInvocationSnapshots(client, reader, [fact.invocationId]),
        ).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
        expect(await readRunInvocationStates(client, reader)).toEqual([]);
      }
      for (const reader of [
        { ...ctx, conversationId: otherRun.conversationId },
        { ...ctx, runId: otherRun.runId },
        { ...ctx, ownerId: otherOwner.ownerId },
      ]) {
        await expect(
          readInvocationSnapshots(client, reader, [fact.invocationId]),
        ).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
        await expect(readInvocationSnapshots(client, reader, [])).rejects.toMatchObject({
          errorCode: 'FORBIDDEN',
        });
        await expect(readRunInvocationStates(client, reader)).rejects.toMatchObject({
          errorCode: 'FORBIDDEN',
        });
      }
      await client.query('BEGIN READ ONLY');
      try {
        const states = await readRunInvocationStates(client, ctx);
        expect(states).toHaveLength(3);
        expect(states).toContainEqual({
          invocation_id: fact.invocationId,
          call_key: expect.any(String),
          tool_id: fact.toolId,
          approval_ref: null,
          state: 'completed',
          outcome_kind: 'success',
          approval_id: null,
        });
        expect(states).toContainEqual({
          invocation_id: reserved.invocationId,
          call_key: 'pending/1',
          tool_id: 'get_user_prefs',
          approval_ref: null,
          state: 'reserved',
          outcome_kind: null,
          approval_id: null,
        });
        expect(states).toContainEqual({
          invocation_id: unknown.invocationId,
          call_key: 'unknown/1',
          tool_id: 'get_user_prefs',
          approval_ref: null,
          state: 'unknown',
          outcome_kind: null,
          approval_id: null,
        });
      } finally {
        await client.query('ROLLBACK');
      }
      await expect(
        readInvocationSnapshots(client, ctx, [fact.invocationId, randomUUID()]),
      ).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
      for (const { invocationId } of [reserved, unknown]) {
        await expect(
          readInvocationSnapshots(client, { ...ctx, allowlist: [] }, [invocationId]),
        ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
      }
    } finally {
      client.release();
    }
    expect(
      (
        await pool.query(
          'SELECT state,accepted_result FROM tool_invocations WHERE invocation_id=$1',
          [unknown.invocationId],
        )
      ).rows[0],
    ).toEqual({ state: 'unknown', accepted_result: null });
  });
});
