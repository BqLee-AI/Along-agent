// D9: real PostgreSQL lock contention and provider calls; elapsed time and
// crashed processes are represented by isolated fixture changes, not SIGKILL.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import type { Pool, PoolClient } from 'pg';
import type { RecurringCommand, RecurringReminder, RecurringRule } from '@along/contracts';
import { closeSignalHub } from '../../src/db/signal-hub.js';
import { withOwnerTransaction, withTransaction } from '../../src/db/transaction.js';
import { createLocalInAppProvider } from '../../src/features/notifications/public.js';
import type { SendSummary } from '../../src/features/tasks/scheduler/send.js';
import {
  applyRecurringReminder,
  listRecurringReminders,
  advanceRecurringReminders,
  runClaimPhase,
  runSchedulePhase,
  runSendPhase,
} from '../../src/features/tasks/public.js';
import { loadTimeContext } from '../../src/features/time/public.js';
import { startWorkerLoop } from '../../src/worker/loop.js';
import { createSecondaryPool } from '../helpers/pg.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  setFixtureFireTime,
} from './setup.js';

const time = loadTimeContext('fixture-v1');
const rule: RecurringRule = {
  start_local_date: '2027-12-06',
  time: '09:00',
  timezone_id: 'Asia/Shanghai',
  frequency: 'weekly',
  weekdays: [1, 2, 3, 4, 5],
  fold: 'first',
};

async function backendPid(pool: Pool): Promise<number> {
  return (await pool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
}

async function waitBlocked(pool: Pool, waiter: number, blocker: number): Promise<void> {
  // Poll PG's lock graph, not elapsed time or a JS promise's pending status.
  // Include transitive blockers: a later waiter can queue behind the first waiter.
  for (let i = 0; i < 500; i++) {
    const { rows } = await pool.query<{ blocked: boolean }>(
      `WITH RECURSIVE blockers(pid) AS (
         SELECT unnest(pg_blocking_pids($1))
         UNION SELECT unnest(pg_blocking_pids(pid)) FROM blockers
       ) SELECT EXISTS(SELECT 1 FROM blockers WHERE pid=$2) AS blocked`,
      [waiter, blocker],
    );
    if (rows[0]!.blocked) return;
  }
  throw new Error('expected independent PostgreSQL backend to wait on the lock barrier');
}

async function createFenceFixture() {
  const db = await createIntegrationDatabase();
  const { pool } = db;
  const receivePool = createSecondaryPool(pool);
  const senderPool = createSecondaryPool(pool);
  const mutationPool = createSecondaryPool(pool);
  const localProvider = createLocalInAppProvider(receivePool);

  async function close() {
    try {
      await closeSignalHub(senderPool);
    } finally {
      try {
        await Promise.all([receivePool.end(), senderPool.end(), mutationPool.end()]);
      } finally {
        await db.close();
      }
    }
  }

  let owner: string;
  try {
    owner = (await seedAdmittedSession(pool)).userId;
  } catch (error) {
    await close();
    throw error;
  }

  const apply = (command: RecurringCommand, targetPool = pool) =>
    withOwnerTransaction(targetPool, owner, (client) =>
      applyRecurringReminder(client, owner, command, time),
    );
  const create = (r = rule) =>
    apply({ action: 'create', note: '核对账单', rule: r, idempotency_key: randomUUID() });
  const target = (s: RecurringReminder) => ({
    series_id: s.series_id,
    revision: s.revision,
    idempotency_key: randomUUID(),
  });
  const read = (s: RecurringReminder) =>
    withOwnerTransaction(pool, owner, async (client) =>
      (await listRecurringReminders(client, owner)).items.find(
        (item) => item.series_id === s.series_id,
      )!,
    );

  async function facts(taskId: string) {
    return (
      await pool.query<{
        state: string;
        state_version: number;
        notices: number;
        fired: number;
        missed: number;
        breaches: number;
      }>(
        `SELECT state,state_version,
       (SELECT count(*)::int FROM notifications WHERE task_id=t.id) AS notices,
       (SELECT count(*)::int FROM task_events WHERE task_id=t.id AND type='fired') AS fired,
       (SELECT count(*)::int FROM task_events WHERE task_id=t.id AND type='missed') AS missed,
       (SELECT count(*)::int FROM security_audit_events WHERE resource_id=t.id::text AND event_type='task.cancel_breach') AS breaches
       FROM tasks t WHERE id=$1`,
        [taskId],
      )
    ).rows[0]!;
  }

  async function arm(s: RecurringReminder, secondsAgo = 10) {
    const id = s.current!.task_id;
    await runSchedulePhase(pool);
    expect((await facts(id)).state).toBe('scheduled');
    const armed = await setFixtureFireTime(pool, id, secondsAgo);
    await runClaimPhase(pool, 'worker-before-outage');
    const { rows } = await pool.query(
      'SELECT lease_owner,expected_state_version FROM task_leases WHERE task_id=$1',
      [id],
    );
    expect(rows).toEqual([
      {
        lease_owner: 'worker-before-outage',
        expected_state_version: armed.state_version,
      },
    ]);
    return armed;
  }

  async function tickTwice() {
    const workerId = randomUUID();
    const ticks = channel('along.scheduler.tick');
    const completed: unknown[] = [];
    const errors: unknown[] = [];
    const observeTick = (message: unknown) => {
      if (
        message &&
        typeof message === 'object' &&
        'workerId' in message &&
        message.workerId === workerId
      ) {
        completed.push(message);
      }
    };
    const worker = startWorkerLoop({
      pool: senderPool,
      workerId,
      timeContext: time,
      intervalMs: 60_000,
      onError: (_phase, error) => errors.push(error),
    });
    ticks.subscribe(observeTick);
    try {
      await worker.tick();
      await worker.tick();
      expect(errors).toEqual([]);
      expect(completed).toEqual([
        { workerId, success: true },
        { workerId, success: true },
      ]);
    } finally {
      ticks.unsubscribe(observeTick);
      await worker.stop();
    }
  }

  return {
    pool,
    owner,
    senderPool,
    mutationPool,
    localProvider,
    apply,
    create,
    target,
    read,
    facts,
    arm,
    tickTwice,
    close,
  };
}

(databaseUrl ? describe : describe.skip)('recurring reminder delivery fence (D9)', () => {
  // The provider channel is process-global and only supplies a task ID. Use
  // one subscriber and attribute calls by the unique IDs from each database.
  const calls = new Map<string, number>();
  const providers = channel('along.notifications.provider-call');
  const observeCall = (message: unknown) => {
    if (
      message &&
      typeof message === 'object' &&
      'taskId' in message &&
      typeof message.taskId === 'string'
    ) {
      calls.set(message.taskId, (calls.get(message.taskId) ?? 0) + 1);
    }
  };

  beforeAll(() => {
    providers.subscribe(observeCall);
  });
  afterAll(() => {
    providers.unsubscribe(observeCall);
    calls.clear();
  });

  const withFixture =
    (run: (fixture: Awaited<ReturnType<typeof createFenceFixture>>) => Promise<void>) =>
    async () => {
      const fixture = await createFenceFixture();
      try {
        await run(fixture);
      } finally {
        await fixture.close();
      }
    };

  for (const action of ['skip', 'override', 'replace', 'stop'] as const) {
    test.concurrent(
      `${action}: cancellation wins the task lock before a stale leased send`,
      withFixture(
        async ({
          pool,
          senderPool,
          mutationPool,
          localProvider,
          apply,
          create,
          target,
          read,
          facts,
          arm,
          tickTwice,
        }) => {
          const series = await create();
          const original = series.current!;
          const taskId = original.task_id;
          // Place the fixture near the end of the real dispatch window. Its fire
          // instant is never moved again, so the post-commit cutoff is measurable.
          const armed = await arm(series, 892);
          const command: RecurringCommand =
            action === 'skip'
              ? {
                  ...target(series),
                  action,
                  original_slot_wall_time: original.original_slot_wall_time,
                }
              : action === 'override'
                ? {
                    ...target(series),
                    action,
                    original_slot_wall_time: original.original_slot_wall_time,
                    wall_time: '2027-12-06T10:00:00',
                  }
                : action === 'replace'
                  ? { ...target(series), action, note: '新节律', rule: { ...rule, time: '10:00' } }
                  : { ...target(series), action };

          const mutatorPid = await backendPid(mutationPool);
          const senderPid = await backendPid(senderPool);
          const barrier = await pool.connect();
          let mutation: Promise<RecurringReminder> | undefined;
          let sending: Promise<SendSummary> | undefined;
          try {
            await barrier.query('BEGIN');
            const pid = (await barrier.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
              .rows[0]!.pid;
            await barrier.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE', [taskId]);
            mutation = apply(command, mutationPool);
            // Attach rejection handlers immediately; the lock is released in finally.
            void mutation.catch(() => undefined);
            await waitBlocked(pool, mutatorPid, pid);
            sending = runSendPhase(senderPool, localProvider);
            void sending.catch(() => undefined);
            await waitBlocked(pool, senderPid, pid);
            expect(calls.get(taskId) ?? 0).toBe(0);
          } finally {
            try {
              await barrier.query('ROLLBACK');
            } finally {
              barrier.release();
              await Promise.allSettled([mutation, sending]);
            }
          }
          const changed = await mutation!;
          await sending!;
          expect(await facts(taskId)).toEqual({
            state: 'cancel_pending',
            state_version: armed.state_version + 1,
            notices: 0,
            fired: 0,
            missed: 0,
            breaches: 0,
          });
          expect(calls.get(taskId) ?? 0).toBe(0);
          if (action === 'stop') {
            expect(changed.state).toBe('stopped');
            expect(changed.current).toBeNull();
          } else {
            expect(changed.current!.task_id).not.toBe(taskId);
            if (action === 'skip')
              expect(changed.current!.original_slot_wall_time).toBe('2027-12-07T09:00:00');
            if (action === 'override')
              expect(changed.current!.wall_time).toBe('2027-12-06T10:00:00');
            if (action === 'replace') expect(changed.revision).toBe(series.revision + 1);
          }
          // No receipt may be invented by the accepting transaction.
          expect(
            (
              await pool.query(
                `SELECT provider_receipt_id FROM outbox WHERE task_id=$1 AND command->>'kind'='cancel'`,
                [taskId],
              )
            ).rows,
          ).toEqual([{ provider_receipt_id: null }]);

          // Replay the actual old send command while still inside its window.
          // Its original binding is unchanged; the old worker cannot renew a
          // revoked lease or reacquire delivery permission.
          await pool.query(
            `UPDATE outbox SET status='dispatched',last_attempt_at=NULL WHERE task_id=$1 AND command->>'kind'='send'`,
            [taskId],
          );
          await runClaimPhase(pool, 'worker-after-outage');
          await runSendPhase(senderPool, localProvider);
          expect(calls.get(taskId) ?? 0).toBe(0);
          expect(
            (
              await pool.query(
                `SELECT status FROM outbox WHERE task_id=$1 AND command->>'kind'='send'`,
                [taskId],
              )
            ).rows,
          ).toEqual([{ status: 'superseded' }]);

          // Positive control in the same window, on the same real provider/worker.
          const positive = await create({ ...rule, count: 1 });
          const positiveId = positive.current!.task_id;
          const positiveArm = await arm(positive);
          // Retake the dead worker's expired lease. The actual send command is
          // still unique, and its one permitted call demonstrates the detector.
          await pool.query(
            `UPDATE task_leases SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE task_id=$1`,
            [positiveId],
          );
          await runClaimPhase(pool, 'worker-after-outage');
          expect(
            (
              await pool.query(
                'SELECT lease_owner,expected_state_version FROM task_leases WHERE task_id=$1',
                [positiveId],
              )
            ).rows,
          ).toEqual([
            {
              lease_owner: 'worker-after-outage',
              expected_state_version: positiveArm.state_version,
            },
          ]);
          await tickTwice();
          expect(calls.get(positiveId)).toBe(1);
          expect(await facts(positiveId)).toMatchObject({ state: 'fired', notices: 1, fired: 1 });
          const receipt = (
            await pool.query(
              `SELECT provider_receipt_id FROM outbox WHERE task_id=$1 AND command->>'kind'='cancel'`,
              [taskId],
            )
          ).rows[0]!.provider_receipt_id;
          expect(receipt).toEqual(expect.any(String));
          expect(
            (
              await pool.query(
                `SELECT evidence_ref FROM task_events WHERE task_id=$1 AND type='cancelled'`,
                [taskId],
              )
            ).rows,
          ).toEqual([{ evidence_ref: receipt }]);

          // Wait and assert on the same clock: the host timer can run ahead of the PG container.
          await pool.query(
            "SELECT pg_sleep_until($1::timestamptz + interval '15 minutes 1 millisecond')",
            [armed.fire_at_utc],
          );
          expect(
            (
              await pool.query(
                "SELECT clock_timestamp() > $1::timestamptz + interval '15 minutes' AS past",
                [armed.fire_at_utc],
              )
            ).rows,
          ).toEqual([{ past: true }]);
          await tickTwice();
          expect(await facts(taskId)).toMatchObject({
            state: 'cancelled',
            notices: 0,
            fired: 0,
            missed: 0,
            breaches: 0,
          });
          expect(calls.get(taskId) ?? 0).toBe(0);
          expect(calls.get(positiveId)).toBe(1);
          expect(
            (await pool.query('SELECT 1 FROM task_leases WHERE task_id=$1', [taskId])).rows,
          ).toEqual([]);
          expect((await read(series)).current?.task_id).toBe(changed.current?.task_id);
          if (action === 'stop') {
            expect(await apply(command)).toEqual(changed);
            await expect(apply({ ...target(changed), action: 'resume' })).rejects.toThrow();
            expect(
              (await pool.query('SELECT id FROM tasks WHERE series_id=$1', [series.series_id]))
                .rows,
            ).toEqual([{ id: taskId }]);
          } else {
            await apply({ ...target(changed), action: 'stop' });
            await tickTwice();
          }
        },
      ),
    );
  }

  test(
    'stop after a send permit is committed still fences the provider on restart',
    withFixture(
      async ({
        pool,
        senderPool,
        mutationPool,
        localProvider,
        apply,
        create,
        target,
        facts,
        arm,
        tickTwice,
      }) => {
        const series = await create();
        const taskId = series.current!.task_id;
        await arm(series);
        const gate = await pool.connect();
        const gatePid = (await gate.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
          .rows[0]!.pid;
        const sendPid = await backendPid(senderPool);
        const stopPid = await backendPid(mutationPool);
        // Gate the real permit transaction while it still holds the task lock.
        // The real stop operation must wait on that lock, not a mocked Promise.
        await pool.query(`
      CREATE FUNCTION fence_permit_barrier() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.command->>'kind'='send' AND NEW.status='acked_unknown' AND OLD.status='dispatched' THEN
          PERFORM pg_advisory_xact_lock(hashtextextended(current_schema(),840029));
        END IF;
        RETURN NEW;
      END; $$;
      CREATE TRIGGER fence_permit_barrier AFTER UPDATE ON outbox
        FOR EACH ROW EXECUTE FUNCTION fence_permit_barrier()
    `);
        const permitEvents = channel('along.scheduler.delivery-checkpoint');
        const checkpoints: unknown[] = [];
        const observe = (message: unknown) => {
          if (
            message &&
            typeof message === 'object' &&
            'taskId' in message &&
            message.taskId === taskId
          ) {
            checkpoints.push(message);
          }
        };
        permitEvents.subscribe(observe);
        let sending: Promise<SendSummary> | undefined;
        let stopping: Promise<RecurringReminder> | undefined;
        try {
          try {
            await gate.query('BEGIN');
            await gate.query(
              'SELECT pg_advisory_xact_lock(hashtextextended(current_schema(),840029))',
            );
            sending = runSendPhase(senderPool, localProvider);
            void sending.catch(() => undefined);
            await waitBlocked(pool, sendPid, gatePid);
            stopping = apply({ ...target(series), action: 'stop' }, mutationPool);
            void stopping.catch(() => undefined);
            await waitBlocked(pool, stopPid, sendPid);
            expect(checkpoints).toEqual([]);
          } finally {
            await gate.query('ROLLBACK');
            gate.release();
          }
          expect(await stopping!).toMatchObject({ state: 'stopped', current: null });
          await sending!;
          // The permit really committed, but the stop queued on its lock won the
          // subsequent dispatch gate. Reopening worker pools cannot spend it again.
          expect(checkpoints).toEqual([{ stage: 'permit_committed', taskId }]);
          expect(await facts(taskId)).toMatchObject({
            state: 'cancel_pending',
            notices: 0,
            fired: 0,
          });
          expect(calls.get(taskId) ?? 0).toBe(0);
        } finally {
          await Promise.allSettled([sending, stopping]);
          permitEvents.unsubscribe(observe);
          await pool.query(
            'DROP TRIGGER fence_permit_barrier ON outbox; DROP FUNCTION fence_permit_barrier()',
          );
        }
        await tickTwice();
        expect(await facts(taskId)).toMatchObject({
          state: 'cancelled',
          notices: 0,
          fired: 0,
          breaches: 0,
        });
        expect(calls.get(taskId) ?? 0).toBe(0);
      },
    ),
  );

  test(
    'an inconsistent in-flight cancellation is recorded as a security breach',
    withFixture(
      async ({ pool, owner, senderPool, localProvider, create, target, facts, arm, tickTwice }) => {
        const series = await create();
        const taskId = series.current!.task_id;
        await arm(series);
        // Inject the impossible ordinary-flow state change on the sender's own
        // transaction: a different backend cannot update a task it has locked.
        // Ambiguous ordering must fail closed and append the security event.
        let sender: PoolClient | undefined;
        const acquire = (client: PoolClient) => {
          sender = client;
        };
        senderPool.on('acquire', acquire);
        try {
          const result = await runSendPhase(senderPool, async (notice) => {
            const received = await localProvider(notice);
            if (notice.taskId === taskId) {
              await applyRecurringReminder(
                sender!,
                owner,
                { ...target(series), action: 'stop' },
                time,
              );
            }
            return received;
          });
          expect(result.breaches).toBe(1);
        } finally {
          senderPool.off('acquire', acquire);
        }
        expect(calls.get(taskId)).toBe(1);
        expect(await facts(taskId)).toMatchObject({
          state: 'cancel_pending',
          breaches: 1,
          notices: 1,
          fired: 0,
        });
        expect(
          (
            await pool.query(
              `SELECT owner_id, metadata->>'evidence_ref' AS evidence_ref FROM security_audit_events WHERE resource_id=$1::text AND event_type='task.cancel_breach'`,
              [taskId],
            )
          ).rows,
        ).toEqual([{ owner_id: owner, evidence_ref: expect.any(String) }]);
        await tickTwice();
        expect(calls.get(taskId)).toBe(1);
        expect(await facts(taskId)).toMatchObject({
          state: 'cancelled',
          breaches: 1,
          notices: 1,
          fired: 0,
        });
      },
    ),
  );

  test(
    'recovery after multiple elapsed slots does not create or replay historical reminders',
    withFixture(async ({ pool, apply, create, target, read, facts, tickTwice }) => {
      // A coherent old on-disk snapshot: the scheduler had registered one slot,
      // then stopped for a week. Keep the public rule and its anchor unchanged.
      const {
        rows: [clock],
      } = await pool.query<{ anchor: string; time: string }>(
        `SELECT to_char((clock_timestamp() AT TIME ZONE 'Asia/Shanghai') - interval '7 days','YYYY-MM-DD') AS anchor,
              to_char((clock_timestamp() AT TIME ZONE 'Asia/Shanghai') + interval '1 hour','HH24:MI') AS time`,
      );
      const series = await create({
        start_local_date: clock!.anchor,
        time: clock!.time,
        timezone_id: 'Asia/Shanghai',
        frequency: 'daily',
        fold: 'first',
      });
      const first = series.current!;
      await runSchedulePhase(pool);
      expect((await facts(first.task_id)).state).toBe('scheduled');
      const oldSlot = `${clock!.anchor}T${clock!.time}:00`;
      await withTransaction(pool, async (client) => {
        await client.query('ALTER TABLE tasks DISABLE TRIGGER tasks_frozen_fields_guard');
        await client.query(
          `UPDATE tasks SET wall_time=$2::text,series_slot_key=$3,fire_at_utc=($2::text::timestamp AT TIME ZONE 'Asia/Shanghai') WHERE id=$1`,
          [first.task_id, oldSlot, `1/${oldSlot}/1`],
        );
        await client.query('ALTER TABLE tasks ENABLE TRIGGER tasks_frozen_fields_guard');
        // Move the registration's slot identity as well; otherwise the fixture
        // would spuriously collide with the legitimate next slot's schedule key.
        await client.query(
          `UPDATE outbox o SET idempotency_key=$2,
          command=command || jsonb_build_object('idempotency_key',$2::text,
            'fire_at_utc',to_char(t.fire_at_utc AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
         FROM tasks t WHERE o.task_id=t.id AND t.id=$1 AND o.command->>'kind'='schedule'`,
          [first.task_id, `schedule:${series.series_id}:1/${oldSlot}/1`],
        );
      });
      await tickTwice();
      await Promise.all([
        advanceRecurringReminders(pool, time),
        advanceRecurringReminders(pool, time),
      ]);
      const recovered = await read(series);
      expect(recovered.state).toBe('active');
      expect(recovered.current).toMatchObject({
        original_slot_wall_time: first.original_slot_wall_time,
        fire_at_utc: first.fire_at_utc,
        state: 'scheduled',
      });
      expect(recovered.current!.task_id).not.toBe(first.task_id);
      expect(
        (
          await pool.query(
            'SELECT series_slot_key FROM tasks WHERE series_id=$1 ORDER BY series_slot_key',
            [series.series_id],
          )
        ).rows,
      ).toEqual([
        { series_slot_key: `1/${oldSlot}/1` },
        { series_slot_key: `1/${first.original_slot_wall_time}/1` },
      ]);
      expect(await facts(first.task_id)).toMatchObject({
        state: 'missed',
        notices: 0,
        fired: 0,
        missed: 1,
      });
      expect(calls.get(first.task_id) ?? 0).toBe(0);
      expect(calls.get(recovered.current!.task_id) ?? 0).toBe(0);
      await apply({ ...target(recovered), action: 'stop' });
      await tickTwice();
    }),
  );
});
