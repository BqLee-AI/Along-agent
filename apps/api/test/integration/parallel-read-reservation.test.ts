import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PoolClient } from 'pg';
import type { ConversationDeps } from '../../src/agent/execution/contracts.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { requestConversationPause } from '../../src/agent/run/pause.js';
import { cancelConversationRun } from '../../src/agent/run/run-actions.js';
import {
  invokeTool,
  reserveToolBatch,
  reserveToolInvocation,
} from '../../src/agent/tools/gateway.js';
import type { ToolContext } from '../../src/agent/tools/contracts.js';
import { executeReadOnlyInvocation } from '../../src/agent/tools/invocations/invocations.js';
import { runGetUserPrefs } from '../../src/agent/tools/preference-handlers.js';
import { withTransaction } from '../../src/db/transaction.js';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import { configureWorkspaceRegistry } from '../../src/features/workspaces/public.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { configureTestModel } from '../helpers/model-selection.js';
import { admitTestUser, createIntegrationDatabase, type IntegrationDatabase } from './setup.js';

const reads = (start = 1) => [
  { callKey: `harness/${start}`, toolId: 'list_tasks', args: {} },
  { callKey: `harness/${start + 1}`, toolId: 'get_user_prefs', args: {} },
  { callKey: `harness/${start + 2}`, toolId: 'list_tasks', args: { limit: 3 } },
];

describe('atomic parallel read reservation', () => {
  let db: IntegrationDatabase;
  let deps: ConversationDeps;
  beforeAll(async () => {
    db = await createIntegrationDatabase();
    deps = {
      pool: db.pool,
      timeContext: loadTimeContext('fixture-v1'),
      harness: {
        maxIterations: 8,
        maxTokens: 8000,
        contextPolicy: createContextPolicy({ completionCap: 512, model: 'batch-test-model' }),
      },
      modelTransport: async () => {
        throw new Error('model transport unused');
      },
    };
  });
  afterAll(async () => {
    await db?.close();
  });

  async function fresh(prepare?: (ownerId: string) => Promise<void>) {
    const ownerId = randomUUID();
    await db.pool.query(
      "INSERT INTO users(id,auth_email,display_name,timezone_id) VALUES($1,$2,'tester','Asia/Shanghai')",
      [ownerId, `${ownerId}@fixture.test`],
    );
    await admitTestUser(db.pool, ownerId);
    await configureTestModel(db.pool, ownerId, 'batch-test-model');
    await prepare?.(ownerId);
    const started = await startConversationRun(
      deps,
      ownerId,
      randomUUID(),
      {
        conversation_id: await createFixtureConversation(db.pool, ownerId),
        raw_text: '列出我的提醒和当前设置',
        confirmed_timezone: 'Asia/Shanghai',
      },
      randomUUID(),
    );
    if (!started.context) throw new Error('expected a fresh Run');
    return started.context;
  }

  function reserve(ctx: ToolContext, inputs: Parameters<typeof reserveToolBatch>[2] = reads()) {
    return reserveToolBatch(db.pool, ctx, inputs, { deferOnPause: true });
  }

  async function ids(ctx: ToolContext, inputs = reads()) {
    const result = await reserve(ctx, inputs);
    if (!('invocationIds' in result)) throw new Error('reservation paused unexpectedly');
    return result.invocationIds;
  }

  async function rows(ctx: ToolContext) {
    return (
      await db.pool.query(
        `SELECT call_key, invocation_id, state, outcome_kind FROM tool_invocations
       WHERE run_id=$1 ORDER BY split_part(call_key,'/',2)::int`,
        [ctx.runId],
      )
    ).rows;
  }

  function pause(ctx: ToolContext) {
    return requestConversationPause(
      deps,
      ctx.ownerId,
      ctx.conversationId,
      ctx.runId,
      { reason: 'user', purpose: 'none' },
      randomUUID(),
    );
  }

  function stop(ctx: ToolContext) {
    return cancelConversationRun(deps, ctx.ownerId, ctx.conversationId, ctx.runId, randomUUID(), {
      idempotency_key: randomUUID(),
    });
  }

  async function blockedBy(pid: number): Promise<number> {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const waiter = (
        await db.pool.query<{ pid: number }>(
          'SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',
          [pid],
        )
      ).rows[0];
      if (waiter) return waiter.pid;
      const { promise, resolve } = Promise.withResolvers<void>();
      setImmediate(resolve);
      await promise;
    }
    throw new Error(`expected PostgreSQL lock waiter on backend ${pid}`);
  }

  // Suspend a real writer inside its transaction; the competing public API
  // must wait on that writer, not simply run after an artificial timer.
  async function insertBarrier(
    ctx: ToolContext,
    table: 'harness_pauses' | 'idempotency_keys' | 'tool_invocations',
    action: (pid: number, release: () => Promise<void>) => Promise<void>,
  ) {
    const blocker = await db.pool.connect();
    const key = Number.parseInt(ctx.runId.slice(0, 7), 16);
    const name = `barrier_${ctx.runId.replaceAll('-', '')}`;
    const whenClause =
      table === 'idempotency_keys'
        ? `NEW.scope='harness_cancel' AND (NEW.payload->>'run_id')='${ctx.runId}'`
        : `NEW.run_id='${ctx.runId}'::uuid${table === 'tool_invocations' ? " AND NEW.call_key='harness/3'" : ''}`;
    try {
      await blocker.query('SELECT pg_advisory_lock(397,$1)', [key]);
      const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
        .pid;
      await db.pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_advisory_xact_lock(397,${key}); RETURN NEW; END $$;
        CREATE TRIGGER ${name} BEFORE INSERT ON ${table} FOR EACH ROW
        WHEN (${whenClause}) EXECUTE FUNCTION ${name}()`);
      await action(pid, async () => {
        await blocker.query('SELECT pg_advisory_unlock(397,$1)', [key]);
      });
    } finally {
      await blocker.query('SELECT pg_advisory_unlock_all()');
      blocker.release();
      await db.pool.query(`DROP FUNCTION IF EXISTS ${name}() CASCADE`);
    }
  }

  it('rejects a conflicting last slot, malformed arguments or non-parallel tool without a prefix', async () => {
    const ctx = await fresh();
    const last = await reserveToolInvocation(db.pool, ctx, { ...reads()[2]!, args: { limit: 5 } });
    await expect(reserve(ctx)).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
    expect(await rows(ctx)).toEqual([
      {
        call_key: 'harness/3',
        invocation_id: last.invocationId,
        state: 'reserved',
        outcome_kind: null,
      },
    ]);

    const other = await fresh();
    await expect(
      reserve(other, [...reads().slice(0, 2), { ...reads()[2]!, args: { limit: 51 } }]),
    ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
    await expect(
      reserve(other, [
        ...reads().slice(0, 2),
        { ...reads()[2]!, toolId: 'set_user_timezone', args: { timezone_id: 'UTC' } },
      ]),
    ).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    expect(await rows(other)).toEqual([]);
  });

  it('rolls back valid prefix inserts if final workspace binding fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'along-read-batch-'));
    try {
      const ctx = await fresh(async (ownerId) => {
        await configureWorkspaceRegistry([
          {
            owner_id: ownerId,
            workspace_id: 'docs',
            label: 'Docs',
            root,
            readable_paths: ['memo.txt'],
            writable_paths: [],
          },
        ]);
      });
      expect(ctx.allowlist).toContain('workspace_read');
      await expect(
        reserve(ctx, [
          ...reads().slice(0, 2),
          {
            callKey: 'harness/3',
            toolId: 'workspace_read',
            args: { workspace_id: 'not-granted', path: 'memo.txt' },
          },
        ]),
      ).rejects.toThrow();
      expect(await rows(ctx)).toEqual([]);
      expect(await ids(ctx)).toHaveLength(3);
    } finally {
      await configureWorkspaceRegistry([]);
      await rm(root, { recursive: true, force: true });
    }
  });

  it('enforces effective directory, ordered slots and batch size without coalescing identical reads', async () => {
    const ctx = await fresh();
    const repeated = Array.from({ length: 7 }, (_, i) => ({
      callKey: `harness/${i + 1}`,
      toolId: 'list_tasks',
      args: {},
    }));
    await expect(reserve(ctx, repeated)).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
    await expect(reserve(ctx, repeated.slice(0, 1))).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
    });
    await expect(reserve(ctx, [repeated[0]!, repeated[2]!])).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
    });
    await expect(reserve(ctx, [repeated[0]!, repeated[0]!])).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
    });
    await expect(
      reserve({ ...ctx, allowlist: ['list_tasks'] }, repeated.slice(0, 2)),
    ).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    expect(await rows(ctx)).toEqual([]);

    const first = await reserveToolInvocation(db.pool, ctx, repeated[0]!);
    expect(await invokeTool(db.pool, ctx, { ...repeated[0]!, ...first })).toMatchObject({
      status: 'ok',
    });
    const invocationIds = await ids(ctx, repeated.slice(1));
    expect(new Set(invocationIds).size).toBe(6);
    expect((await rows(ctx)).map((row) => row.invocation_id)).toEqual([
      first.invocationId,
      ...invocationIds,
    ]);
    await expect(reserveToolInvocation(db.pool, ctx, repeated[1]!)).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
    });
  });

  it('replays only the original ordered batch and refuses overlap or an unfinished predecessor', async () => {
    const ctx = await fresh();
    const inputs = reads();
    const invocationIds = await ids(ctx, inputs);
    expect(await reserve(ctx, inputs)).toEqual({ invocationIds });
    await expect(reserve(ctx, inputs.slice(0, 2))).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
    });
    await expect(reserve(ctx, reads(3))).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
    await expect(reserve(ctx, reads(4))).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
    await expect(reserveToolInvocation(db.pool, ctx, reads(4)[0]!)).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
    });
    await expect(reserve(ctx, [...inputs].reverse())).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
    });
    await expect(
      reserve(ctx, [...inputs.slice(0, 2), { ...inputs[2]!, args: { limit: 4 } }]),
    ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
    expect((await rows(ctx)).map((row) => row.invocation_id)).toEqual(invocationIds);

    const outcomes = await Promise.all(
      inputs.map((input, i) =>
        invokeTool(db.pool, ctx, { ...input, invocationId: invocationIds[i]! }),
      ),
    );
    expect(outcomes.map((outcome) => outcome.status)).toEqual(['ok', 'ok', 'ok']);
    const nextIds = await ids(ctx, reads(4));
    expect(await reserve(ctx, inputs)).toEqual({ invocationIds });
    expect(await reserve(ctx, reads(4))).toEqual({ invocationIds: nextIds });
    await expect(reserve(ctx, [...inputs, ...reads(4)])).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
    });
    const replay = await invokeTool(db.pool, ctx, {
      ...inputs[0]!,
      invocationId: invocationIds[0]!,
    });
    expect(replay).toEqual({ ...outcomes[0], replayed: true });
  });

  it('defers the whole batch when pause registration commits first', async () => {
    const ctx = await fresh();
    await insertBarrier(ctx, 'harness_pauses', async (pid, release) => {
      const pausing = pause(ctx);
      void pausing.catch(() => {});
      let reserving: ReturnType<typeof reserve> | undefined;
      try {
        const writer = await blockedBy(pid);
        reserving = reserve(ctx);
        void reserving.catch(() => {});
        await blockedBy(writer);
        expect(await rows(ctx)).toEqual([]);
        await release();
        expect(await pausing).toMatchObject({ status: 'pending' });
        expect(await reserving).toEqual({ pauseRequested: true });
        expect(await rows(ctx)).toEqual([]);
      } finally {
        await release();
        await Promise.allSettled([pausing, reserving]);
      }
    });
  });

  it('commits all slots before a waiting pause and lets every reserved peer finish', async () => {
    const ctx = await fresh();
    await insertBarrier(ctx, 'tool_invocations', async (pid, release) => {
      const reserving = ids(ctx);
      void reserving.catch(() => {});
      let pausing: Promise<unknown> | undefined;
      try {
        const writer = await blockedBy(pid);
        pausing = pause(ctx);
        void pausing.catch(() => {});
        await blockedBy(writer);
        expect(await rows(ctx)).toEqual([]);
        await release();
        const invocationIds = await reserving;
        expect(await pausing).toMatchObject({ status: 'pending' });
        expect((await rows(ctx)).map((row) => row.invocation_id)).toEqual(invocationIds);
        expect(await reserve(ctx)).toEqual({ invocationIds });
        const outcomes = await Promise.all(
          reads().map((input, i) =>
            invokeTool(db.pool, ctx, { ...input, invocationId: invocationIds[i]! }),
          ),
        );
        expect(outcomes.map((outcome) => outcome.status)).toEqual(['ok', 'ok', 'ok']);
        expect((await rows(ctx)).map((row) => row.state)).toEqual([
          'completed',
          'completed',
          'completed',
        ]);
        expect(await reserve(ctx, reads(4))).toEqual({ pauseRequested: true });
      } finally {
        await release();
        await Promise.allSettled([reserving, pausing]);
      }
    });
  });

  it('a real stop writer fences new batches and reserved peers', async () => {
    const ctx = await fresh();
    const invocationIds = await ids(ctx);
    const accepted = await invokeTool(db.pool, ctx, {
      ...reads()[0]!,
      invocationId: invocationIds[0]!,
    });
    expect(accepted.status).toBe('ok');
    await insertBarrier(ctx, 'idempotency_keys', async (pid, release) => {
      const observed = await withTransaction(db.pool, (client) => runGetUserPrefs(client, ctx, {}));
      const entered = Promise.withResolvers<void>();
      const releaseIO = Promise.withResolvers<void>();
      const invoking = executeReadOnlyInvocation(
        db.pool,
        ctx,
        {
          ...reads()[1]!,
          invocationId: invocationIds[1]!,
        },
        async () => {
          entered.resolve();
          await releaseIO.promise;
          return { status: 'ok', result: observed.payload };
        },
      );
      void invoking.catch(() => {});
      await Promise.race([
        entered.promise,
        invoking.then(() => {
          throw new Error('read never reached IO');
        }),
      ]);
      const stopping = stop(ctx);
      void stopping.catch(() => {});
      try {
        const writer = await blockedBy(pid);
        releaseIO.resolve();
        await blockedBy(writer);
        await release();
        expect(await stopping).toMatchObject({ status: 'cancelled' });
        expect(await invoking).toMatchObject({ status: 'denied' });
        await expect(reserve(ctx, reads(4))).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
        expect((await rows(ctx)).map((row) => row.state)).toEqual([
          'completed',
          'reserved',
          'reserved',
        ]);
      } finally {
        await release();
        releaseIO.resolve();
        await Promise.allSettled([stopping, invoking]);
      }
    });
  });

  async function revoke(client: PoolClient, ctx: ToolContext) {
    await client.query(
      `UPDATE personal_bots SET config=jsonb_set(config,'{tool_ids}',(config->'tool_ids') - 'get_user_prefs')
      WHERE id=(SELECT bot_id FROM conversations WHERE id=$1)`,
      [ctx.conversationId],
    );
  }

  it('waits for the live Bot grant and refuses reservation or disclosure after revocation', async () => {
    for (const reserved of [false, true]) {
      const ctx = await fresh();
      const invocationIds = reserved ? await ids(ctx) : [];
      const revoker = await db.pool.connect();
      let pending: Promise<unknown> | undefined;
      const releaseIO = Promise.withResolvers<void>();
      try {
        if (reserved) {
          const observed = await withTransaction(db.pool, (client) =>
            runGetUserPrefs(client, ctx, {}),
          );
          const entered = Promise.withResolvers<void>();
          const invoking = executeReadOnlyInvocation(
            db.pool,
            ctx,
            {
              ...reads()[1]!,
              invocationId: invocationIds[1]!,
            },
            async () => {
              entered.resolve();
              await releaseIO.promise;
              return { status: 'ok', result: observed.payload };
            },
          );
          pending = invoking;
          void invoking.catch(() => {});
          await Promise.race([
            entered.promise,
            invoking.then(() => {
              throw new Error('read never reached IO');
            }),
          ]);
        }
        await revoker.query('BEGIN');
        const pid = (await revoker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
          .rows[0]!.pid;
        await revoke(revoker, ctx);
        if (reserved) releaseIO.resolve();
        else {
          pending = reserve(ctx);
          void pending.catch(() => {});
        }
        await blockedBy(pid);
        await revoker.query('COMMIT');
        if (reserved) {
          expect(await pending).toMatchObject({ status: 'denied', error: { code: 'TOOL_DENIED' } });
          await expect(reserve(ctx)).rejects.toThrow();
          // list_tasks remains granted. A live permission stop settles its slot,
          // but a later cancellation takes precedence over that same denial.
          for (const i of [0, 2]) {
            if (i === 2) await stop(ctx);
            expect(
              await invokeTool(db.pool, ctx, { ...reads()[i]!, invocationId: invocationIds[i]! }),
            ).toMatchObject({
              status: 'denied',
              error: { code: 'TOOL_FORBIDDEN' },
            });
          }
          expect(await rows(ctx)).toMatchObject([
            { state: 'completed', outcome_kind: 'denied' },
            { state: 'completed', outcome_kind: 'denied' },
            { state: 'reserved', outcome_kind: null },
          ]);
        } else {
          await expect(pending).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
          expect(await rows(ctx)).toEqual([]);
        }
      } finally {
        await revoker.query('ROLLBACK');
        revoker.release();
        releaseIO.resolve();
        if (pending) await Promise.allSettled([pending]);
      }
    }
  });
});
