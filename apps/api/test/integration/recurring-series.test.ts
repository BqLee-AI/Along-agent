import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { RecurringCommand, RecurringReminder, RecurringRule } from '@along/contracts';
import { withOwnerTransaction } from '../../src/db/transaction.js';
import * as tasks from '../../src/features/tasks/public.js';
import { loadTimeContext } from '../../src/features/time/public.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

(databaseUrl ? describe : describe.skip)('durable recurring slots', () => {
  let db: IntegrationDatabase;
  let owner: string;
  const time = loadTimeContext('fixture-v1');
  const rule: RecurringRule = {
    frequency: 'weekly',
    weekdays: [1, 3, 5],
    start_local_date: '2027-12-06',
    time: '09:00',
    timezone_id: 'Asia/Shanghai',
    fold: 'ask',
    count: 3,
  };
  const slot = (day: number) => `2027-12-${String(day).padStart(2, '0')}T09:00:00`;
  beforeAll(async () => {
    db = await createIntegrationDatabase();
    owner = (await seedAdmittedSession(db.pool)).userId;
  });
  afterAll(async () => {
    await db?.close();
  });
  const apply = (command: RecurringCommand, context = time) =>
    withOwnerTransaction(db.pool, owner, (c) =>
      tasks.applyRecurringReminder(c, owner, command, context),
    );
  const create = (r = rule) =>
    apply({ action: 'create', note: '账单', rule: r, idempotency_key: randomUUID() });
  const target = (s: RecurringReminder) => ({
    series_id: s.series_id,
    revision: s.revision,
    idempotency_key: randomUUID(),
  });
  const read = async (s: RecurringReminder) =>
    withOwnerTransaction(db.pool, owner, async (c) =>
      (await tasks.listRecurringReminders(c, owner)).items.find(
        (item) => item.series_id === s.series_id,
      )!,
    );
  // Simulate the commit before the worker crashed; real delivery is exercised by the fence suite.
  async function finish(s: RecurringReminder) {
    await db.pool.query(
      "UPDATE tasks SET state='fired',state_version=state_version+1 WHERE id=$1",
      [s.current!.task_id],
    );
    await Promise.all([
      tasks.advanceRecurringReminders(db.pool, time),
      tasks.advanceRecurringReminders(db.pool, time),
    ]);
    return read(s);
  }
  test('early Friday displaces Wednesday, then rebuilds Wednesday exactly once', async () => {
    const s = await create({ ...rule, start_local_date: '2027-12-08', count: 2 });
    const cmd = {
      ...target(s),
      action: 'override' as const,
      original_slot_wall_time: slot(10),
      wall_time: slot(7),
    };
    const moved = await apply(cmd);
    expect(moved.current?.wall_time).toBe(slot(7));
    expect(await apply(cmd)).toEqual(moved);
    await expect(apply({ ...cmd, wall_time: slot(6) })).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
    });
    const restored = await finish(moved);
    expect(restored.current?.wall_time).toBe(slot(8));
    const rows = await db.pool.query(
      "SELECT recreated_from_task_id FROM tasks WHERE series_id=$1 AND wall_time=$2 AND state='saved'",
      [s.series_id, slot(8)],
    );
    expect(rows.rows).toEqual([{ recreated_from_task_id: s.current!.task_id }]);
    expect((await finish(restored)).state).toBe('completed');
  });
  test('count exhaustion waits for deferred Monday; pause/resume preserves immediate predecessor', async () => {
    const s = await create({ ...rule, count: 2 });
    const moved = await apply({
      ...target(s),
      action: 'override',
      original_slot_wall_time: slot(6),
      wall_time: slot(9),
    });
    expect(moved.current?.wall_time).toBe(slot(8));
    const last = await finish(moved);
    expect(last.current?.wall_time).toBe(slot(9));
    const paused = await apply({ ...target(last), action: 'pause' });
    expect(paused.current).toBeNull();
    const resumed = await apply({ ...target(paused), action: 'resume' });
    expect(resumed.current?.original_slot_wall_time).toBe(slot(6));
    expect(
      (
        await db.pool.query('SELECT recreated_from_task_id FROM tasks WHERE id=$1', [
          resumed.current!.task_id,
        ])
      ).rows[0].recreated_from_task_id,
    ).toBe(last.current!.task_id);
    expect((await finish(resumed)).state).toBe('completed');
  });
  test('skip survives unavailable rules; recovery and stale cancellations never retarget', async () => {
    const s = await create();
    const body = { idempotency_key: randomUUID() };
    const deps = { pool: db.pool, timeContext: loadTimeContext(undefined) };
    const id = s.current!.task_id;
    expect(await tasks.requestCancel(deps, owner, id, body)).toMatchObject({
      task_id: id,
      state: 'cancel_pending',
    });
    expect(await read(s)).toMatchObject({
      state: 'schedule_error',
      error: { code: 'TZDB_UNAVAILABLE' },
      current: null,
    });
    await tasks.advanceRecurringReminders(db.pool, time);
    const recovered = await read(s);
    expect(recovered.current?.wall_time).toBe(slot(8));
    await tasks.runCancelPhase(db.pool);
    expect(await tasks.requestCancel(deps, owner, id, body)).toEqual({
      task_id: id,
      state: 'cancelled',
      duplicate: true,
    });
    await expect(
      tasks.requestCancel(deps, owner, id, { idempotency_key: randomUUID() }),
    ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
    expect(await read(s)).toEqual(recovered);
  });
  test('only the new revision can advance; stop is final even on recovery', async () => {
    const s = await create();
    const changed = await apply({
      ...target(s),
      action: 'replace',
      note: '新时间',
      rule: { ...rule, time: '10:00', timezone_id: 'America/New_York' },
    });
    expect(changed).toMatchObject({
      revision: 2,
      current: { wall_time: '2027-12-06T10:00:00', fire_at_utc: '2027-12-06T15:00:00Z' },
    });
    await expect(apply({ ...target(s), action: 'stop' })).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
    });
    const stopped = await apply({ ...target(changed), action: 'stop' }, loadTimeContext(undefined));
    await expect(apply({ ...target(stopped), action: 'resume' })).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
    });
    await tasks.advanceRecurringReminders(db.pool, time);
    expect(await read(s)).toMatchObject({ state: 'stopped', current: null });
  });
  const dstDays = [
    {
      start: '2027-11-06',
      date: '2027-11-07',
      after: '2027-11-08',
      clock: '01:30',
      error: 'AMBIGUOUS_LOCAL_TIME',
    },
    {
      start: '2027-03-13',
      date: '2027-03-14',
      after: '2027-03-15',
      clock: '02:30',
      error: 'NONEXISTENT_LOCAL_TIME',
    },
  ] as const;
  for (const { start, date, after, clock, error } of dstDays) {
    const dstRule: RecurringRule = {
      frequency: 'daily',
      time: clock,
      start_local_date: start,
      timezone_id: 'America/New_York',
      fold: 'ask',
      skip_nonexistent: false,
      count: 3,
    };
    const wall = `${date}T${clock}:00`;
    test(`active series can skip or move a future ${error} before reaching it`, async () => {
      const s = await create(dstRule);
      const skipped = await apply({ ...target(s), action: 'skip', original_slot_wall_time: wall });
      expect(skipped.current).toEqual(s.current);
      expect((await finish(skipped)).current?.wall_time).toBe(`${after}T${clock}:00`);
      const another = await create(dstRule);
      const moved = await apply({
        ...target(another),
        action: 'override',
        original_slot_wall_time: wall,
        wall_time: `${date}T09:00:00`,
      });
      expect(moved.current).toEqual(another.current);
      expect((await finish(moved)).current).toMatchObject({
        original_slot_wall_time: wall,
        wall_time: `${date}T09:00:00`,
      });
    });
    test(`moving past ${error} commits the edit and points recovery at the blocked slot`, async () => {
      const s = await create(dstRule);
      const original = s.current!.original_slot_wall_time;
      const later = `${after}T09:00:00`;
      const blocked = await apply({
        ...target(s),
        action: 'override',
        original_slot_wall_time: original,
        wall_time: later,
      });
      expect(blocked).toMatchObject({
        state: 'schedule_error',
        current: null,
        error: { code: error, details: { wall_time: wall } },
        exceptions: [{ kind: 'override', original_slot_wall_time: original, wall_time: later }],
      });
      expect(
        (await db.pool.query('SELECT state FROM tasks WHERE id=$1', [s.current!.task_id])).rows[0]
          .state,
      ).toBe('cancel_pending');
      const resumed = await apply({ ...target(s), action: 'skip', original_slot_wall_time: wall });
      expect(resumed.current?.wall_time).toBe(`${after}T${clock}:00`);
      expect((await finish(resumed)).current).toMatchObject({
        original_slot_wall_time: original,
        wall_time: later,
      });
    });
  }
  test('ask reserves both instants until settlement; an explicit second fold may be chosen in advance', async () => {
    const s = await create({
      frequency: 'daily',
      start_local_date: '2027-11-06',
      time: '01:30',
      timezone_id: 'America/New_York',
      fold: 'ask',
    });
    const wall = '2027-11-07T01:30:00';
    for (const fold of ['first', 'second'] as const) {
      await expect(
        apply({
          ...target(s),
          action: 'override',
          original_slot_wall_time: s.current!.original_slot_wall_time,
          wall_time: wall,
          fold,
        }),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
      expect(await read(s)).toEqual(s);
    }
    const chosen = await apply({
      ...target(s),
      action: 'override',
      original_slot_wall_time: wall,
      wall_time: wall,
      fold: 'second',
    });
    expect((await finish(chosen)).current?.fire_at_utc).toBe('2027-11-07T06:30:00Z');
  });
  test('unresolved fold blocks automatic advancement; an explicit choice consumes only that slot', async () => {
    const s = await create({
      frequency: 'daily',
      start_local_date: '2027-11-06',
      time: '01:30',
      timezone_id: 'America/New_York',
      fold: 'ask',
      count: 2,
    });
    const blocked = await finish(s);
    expect(blocked).toMatchObject({
      state: 'schedule_error',
      error: {
        code: 'AMBIGUOUS_LOCAL_TIME',
        details: {
          candidates: [
            { fire_at_utc: '2027-11-07T05:30:00Z' },
            { fire_at_utc: '2027-11-07T06:30:00Z' },
          ],
        },
      },
    });
    const wall = '2027-11-07T01:30:00';
    const chosen = await apply({
      ...target(s),
      action: 'override',
      original_slot_wall_time: wall,
      wall_time: wall,
      fold: 'second',
    });
    expect(chosen.current?.fold).toBe(1);
    expect((await finish(chosen)).state).toBe('completed');
  });
  test('pending edit keeps its generation; a second withdrawal follows the latest task', async () => {
    const s = await create();
    const cmd = {
      ...target(s),
      action: 'override' as const,
      original_slot_wall_time: slot(6),
      wall_time: slot(9),
    };
    const wed = await apply(cmd);
    const edited = await apply({ ...cmd, idempotency_key: randomUUID(), wall_time: slot(11) });
    expect(edited.current).toEqual(wed.current);
    const friday = await finish(edited);
    const delayed = await finish(friday);
    expect(delayed.current?.wall_time).toBe(slot(11));
    const again = await apply({ ...cmd, idempotency_key: randomUUID(), wall_time: slot(12) });
    const { rows } = await db.pool.query(
      'SELECT series_slot_key,recreated_from_task_id FROM tasks WHERE series_id=$1 AND recreated_from_task_id IS NOT NULL ORDER BY series_slot_key',
      [s.series_id],
    );
    expect(rows).toEqual([
      { series_slot_key: `1/${slot(6)}/2`, recreated_from_task_id: s.current!.task_id },
      { series_slot_key: `1/${slot(6)}/3`, recreated_from_task_id: delayed.current!.task_id },
    ]);
    expect((await finish(again)).state).toBe('completed');
  });
  test('failed rule replacement rolls back the old cancellation and its future exception', async () => {
    const s = await create();
    const changed = await apply({
      ...target(s),
      action: 'skip',
      original_slot_wall_time: slot(10),
    });
    const cmd = {
      ...target(s),
      action: 'replace' as const,
      note: '越界',
      rule: { ...rule, start_local_date: '2028-01-01' },
    };
    await expect(apply(cmd)).rejects.toMatchObject({ errorCode: 'TZDB_UNAVAILABLE' });
    expect(await read(s)).toEqual(changed);
    expect(
      (await db.pool.query('SELECT state FROM tasks WHERE series_id=$1', [s.series_id])).rows,
    ).toEqual([{ state: 'saved' }]);
  });
  test('local cutoff, collision and transactional rollback at every write boundary', async () => {
    const s = await create({ ...rule, count: undefined, until_local_date: '2027-12-09' });
    const cmd = {
      ...target(s),
      action: 'override' as const,
      original_slot_wall_time: slot(6),
      wall_time: slot(9),
    };
    await expect(apply({ ...cmd, wall_time: slot(10) })).rejects.toMatchObject({ code: 422 });
    await expect(apply({ ...cmd, wall_time: slot(8) })).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
    });
    for (const table of ['recurring_reminder_exceptions', 'task_events', 'tasks', 'outbox']) {
      await db.pool.query(
        `CREATE OR REPLACE FUNCTION reject_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected failure'; END $$; CREATE TRIGGER fail_write BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION reject_write()`,
      );
      try {
        await expect(apply(cmd)).rejects.toThrow('injected failure');
        expect(await read(s)).toEqual(s);
      } finally {
        await db.pool.query(`DROP TRIGGER fail_write ON ${table}`);
      }
    }
    expect((await apply(cmd)).current?.wall_time).toBe(slot(8));
  });
});
