import { expect, test } from 'bun:test';
import { loadTimeContext } from '../src/features/time/public.js';
import { editSlot, earliest } from '../src/features/tasks/recurring-plan.js';
import type { Locked } from '../src/features/tasks/recurring-store.js';
import { Client } from 'pg';

const time = loadTimeContext('fixture-v1');
function plan(clock: string): Locked {
  return {
    now: '2027-11-06T18:00:00Z',
    current: undefined,
    exceptions: new Map(),
    s: {
      id: 'series',
      owner_id: 'owner',
      revision: 1,
      note: 'test',
      state: 'active',
      current_task_id: null,
      cursor_wall_time: null,
      error: null,
      rule: {
        frequency: 'daily',
        start_local_date: '2027-11-06',
        timezone_id: 'America/New_York',
        time: clock,
        fold: 'ask',
      },
    },
  };
}

test('01:30 second (06:30Z) must wait for 01:45 first (05:45Z) despite wall order', async () => {
  const l = plan('01:45');
  const original = '2027-11-06T01:45:00';
  l.exceptions.set(original, {
    original_slot_wall_time: original,
    kind: 'override',
    status: 'pending',
    wall_time: '2027-11-07T01:30:00',
    fold: 'second',
    next_generation: 2,
    task_id: null,
    predecessor_task_id: 'prior',
  });
  // No expired exception in this plan: the planner must not attempt any database writes.
  const client = Object.assign(new Client(), {
    release() {
      throw new Error('planner must not release client');
    },
  });
  await expect(earliest(client, l, time, false)).rejects.toMatchObject({
    errorCode: 'AMBIGUOUS_LOCAL_TIME',
    details: {
      wall_time: '2027-11-07T01:45:00',
      candidates: [
        { fire_at_utc: '2027-11-07T05:45:00Z' },
        { fire_at_utc: '2027-11-07T06:45:00Z' },
      ],
    },
  });
});

for (const [wall, before, after] of [
  ['2027-11-07T01:30:00', '2027-11-07T06:00:00Z', '2027-11-07T06:30:00Z'],
  ['2027-03-14T02:30:00', '2027-03-14T06:59:59Z', '2027-03-14T07:00:00Z'],
] as const) {
  test(`expiry of ${wall} respects the last instant or local jump, except for a blocked slot`, () => {
    const l = plan(wall.slice(11, 16));
    l.s.rule.start_local_date = wall.slice(0, 10);
    const cmd = {
      action: 'skip' as const,
      series_id: l.s.id,
      revision: 1,
      idempotency_key: 'key',
      original_slot_wall_time: wall,
    };
    l.now = before;
    expect(editSlot(l, cmd, time).kind).toBe('skip');
    l.now = after;
    expect(() => editSlot(l, cmd, time)).toThrow('这次提醒已过期');
    l.s.state = 'schedule_error';
    l.s.error = {
      code: wall.includes('11-07') ? 'AMBIGUOUS_LOCAL_TIME' : 'NONEXISTENT_LOCAL_TIME',
      details: { wall_time: wall },
    };
    expect(editSlot(l, cmd, time).kind).toBe('skip');
  });
}
test('after the first instant settled another slot can still move into the second', () => {
  const l = plan('01:30');
  l.now = '2027-11-07T06:00:00Z';
  const wall = '2027-11-07T01:30:00';
  l.s.cursor_wall_time = wall;
  expect(
    editSlot(
      l,
      {
        action: 'override',
        series_id: l.s.id,
        revision: 1,
        idempotency_key: 'key',
        original_slot_wall_time: '2027-11-08T01:30:00',
        wall_time: wall,
        fold: 'second',
      },
      time,
    ),
  ).toMatchObject({ wall_time: wall, fold: 'second', status: 'pending' });
});
