import { describe, expect, it } from 'bun:test';
import {
  FIXTURE_V1,
  isOriginalSlot,
  nextWallOccurrence,
  type FoldChoice,
  type WallCadence,
} from '../src/index.js';

const ny = 'America/New_York';
const daily = (clock: string) => ({ frequency: 'daily' as const, time: clock });
function occurrence(after: string, cadence: WallCadence, fold: FoldChoice = 'none', zone = ny) {
  return nextWallOccurrence(after, cadence, zone, fold, FIXTURE_V1);
}

const recurring = {
  start_local_date: '2027-03-13',
  time: '09:00',
  frequency: 'daily' as 'daily' | 'weekly' | 'monthly',
  timezone_id: ny,
  fold: 'ask' as const,
};

type Rule = typeof recurring & {
  interval?: number;
  weekdays?: number[];
  day?: number;
  count?: number;
  until_local_date?: string;
  skip_nonexistent?: boolean;
};

function next(
  after: string,
  rule: Rule,
  options: { first: boolean; exclude: ReadonlySet<string>; cursor?: string } = {
    first: false,
    exclude: new Set(),
  },
  fold: FoldChoice = 'none',
) {
  return nextWallOccurrence(after, rule, rule.timezone_id, fold, FIXTURE_V1, options);
}

describe('anchored recurring reminders', () => {
  it('keeps daily and alternate-day local time across the spring change and restart', () => {
    expect(next('2027-03-13T14:00:00Z', recurring)).toMatchObject({
      kind: 'ok',
      wall_time: '2027-03-14T09:00:00',
      fire_at_utc: '2027-03-14T13:00:00Z',
    });
    expect(next('2027-03-13T14:00:00Z', { ...recurring, interval: 2 })).toMatchObject({
      kind: 'ok',
      wall_time: '2027-03-15T09:00:00',
      fire_at_utc: '2027-03-15T13:00:00Z',
    });
    expect(next('2027-03-14T14:00:00Z', { ...recurring, interval: 2 })).toMatchObject({
      kind: 'ok',
      wall_time: '2027-03-15T09:00:00',
      fire_at_utc: '2027-03-15T13:00:00Z',
    });
  });

  it('anchors weeks on Monday, omits pre-anchor weekdays, and keeps the same executing weeks', () => {
    const rule: Rule = {
      ...recurring,
      start_local_date: '2027-03-10',
      frequency: 'weekly',
      weekdays: [1, 3],
      interval: 2,
      count: 3,
    };
    expect(next('2027-03-09T00:00:00Z', rule)).toMatchObject({
      wall_time: '2027-03-10T09:00:00',
    });
    expect(next('2027-03-17T14:00:00Z', rule)).toMatchObject({
      wall_time: '2027-03-22T09:00:00',
    });
    expect(next('2027-03-22T13:00:00Z', rule)).toMatchObject({
      wall_time: '2027-03-24T09:00:00',
    });
    expect(next('2027-03-24T13:00:00Z', rule)).toEqual({ kind: 'ended' });
    expect(isOriginalSlot(rule, '2027-03-08T09:00:00')).toBe(false);
    expect(isOriginalSlot(rule, '2027-03-17T09:00:00')).toBe(false);
    expect(isOriginalSlot(rule, '2027-03-24T09:00:00')).toBe(true);
    expect(isOriginalSlot(rule, '2027-04-05T09:00:00')).toBe(false);

    const workdays = { ...rule, interval: 1, weekdays: [1, 2, 3, 4, 5], count: undefined };
    expect(next('2027-03-12T14:00:00Z', workdays)).toMatchObject({
      wall_time: '2027-03-15T09:00:00',
    });
  });

  it('counts monthly original dates, not missing dates, successful runs or overrides', () => {
    const rule: Rule = {
      ...recurring,
      start_local_date: '2027-01-01',
      frequency: 'monthly',
      day: 31,
      count: 3,
    };
    const options = { first: false, exclude: new Set(['2027-03-31T09:00:00']) };
    expect(next('2027-01-31T14:00:00Z', rule, options)).toMatchObject({
      wall_time: '2027-05-31T09:00:00',
    });
    expect(next('2027-05-31T13:00:00Z', rule, options)).toEqual({ kind: 'ended' });
    expect(isOriginalSlot(rule, '2027-05-31T09:00:00')).toBe(true);
    expect(isOriginalSlot(rule, '2027-07-31T09:00:00')).toBe(false);
    expect(isOriginalSlot(rule, '2027-04-30T09:00:00')).toBe(false);
    expect(isOriginalSlot(rule, '2027-03-31T10:00:00')).toBe(false);
    const until = { ...rule, count: undefined, until_local_date: '2027-03-31' };
    expect(isOriginalSlot(until, '2027-03-31T09:00:00')).toBe(true);
    expect(isOriginalSlot(until, '2027-05-31T09:00:00')).toBe(false);
    expect(next('2027-01-31T14:00:00Z', until, options)).toEqual({ kind: 'ended' });
  });

  it('never skips the initial future gap, and later explicit gap skips still count', () => {
    const rule = { ...recurring, time: '02:30', skip_nonexistent: true, count: 2 };
    expect(next('2027-03-13T14:00:00Z', rule, { first: true, exclude: new Set() })).toMatchObject({
      kind: 'error',
      error: 'NONEXISTENT_LOCAL_TIME',
      wall_time: '2027-03-14T02:30:00',
    });
    expect(next('2027-03-13T14:00:00Z', rule)).toEqual({ kind: 'ended' });
    expect(next('2027-03-13T14:00:00Z', { ...rule, skip_nonexistent: false })).toMatchObject({
      kind: 'error',
      error: 'NONEXISTENT_LOCAL_TIME',
    });
  });

  it('retains both autumn candidates and excludes the original slot once consumed', () => {
    const rule = { ...recurring, start_local_date: '2027-11-06', time: '01:30' };
    expect(next('2027-11-07T05:45:00Z', rule)).toMatchObject({
      kind: 'error',
      error: 'AMBIGUOUS_LOCAL_TIME',
      wall_time: '2027-11-07T01:30:00',
      candidates: [
        { fold_choice: 'first', fire_at_utc: '2027-11-07T05:30:00Z', offset_seconds: -14400 },
        { fold_choice: 'second', fire_at_utc: '2027-11-07T06:30:00Z', offset_seconds: -18000 },
      ],
    });
    expect(
      next('2027-11-07T05:45:00Z', rule, { first: false, exclude: new Set() }, 'second'),
    ).toMatchObject({
      kind: 'ok',
      fold: 1,
      fire_at_utc: '2027-11-07T06:30:00Z',
    });
    expect(
      next('2027-11-07T05:45:00Z', rule, {
        first: false,
        exclude: new Set(),
        cursor: '2027-11-07T01:30:00',
      }),
    ).toMatchObject({ kind: 'ok', wall_time: '2027-11-08T01:30:00' });
  });

  it('distinguishes range end from missing timezone coverage', () => {
    const rule = { ...recurring, start_local_date: '2027-12-31' };
    expect(next('2027-12-31T14:00:00Z', rule)).toEqual({
      kind: 'error',
      error: 'TZDB_UNAVAILABLE',
    });
    expect(next('2027-12-31T14:00:00Z', { ...rule, count: 1 })).toEqual({ kind: 'ended' });
    expect(
      next(
        '2028-01-01T05:00:01Z',
        { ...rule, count: 1 },
        {
          first: false,
          exclude: new Set(),
          cursor: '2027-12-31T09:00:00',
        },
      ),
    ).toEqual({ kind: 'ended' });
    expect(next('2027-12-31T14:00:00Z', { ...rule, timezone_id: 'Unknown' })).toEqual({
      kind: 'error',
      error: 'UNKNOWN_TIMEZONE',
    });
  });

  it('rejects impossible anchors, invalid interval or weekday sets, and contradictory endings', () => {
    for (const rule of [
      { ...recurring, start_local_date: '2027-02-29' },
      { ...recurring, interval: 0 },
      { ...recurring, interval: 1.5 },
      { ...recurring, count: -1 },
      { ...recurring, until_local_date: '2027-03-12' },
      { ...recurring, count: 1, until_local_date: '2027-03-15' },
      ...[[], [1, 1], [3, 1], [0], [8], [1.5]].map((weekdays) => ({
        ...recurring,
        frequency: 'weekly' as const,
        weekdays,
      })),
    ]) {
      expect(next('2027-03-12T00:00:00Z', rule)).toEqual({
        kind: 'error',
        error: 'INVALID_CADENCE',
      });
      expect(isOriginalSlot(rule, '2027-03-13T09:00:00')).toBe(false);
    }
  });
});

describe('next wall occurrence', () => {
  it('advances strictly past an exact trigger without drifting across the spring transition', () => {
    expect(occurrence('2026-03-07T14:00:00Z', daily('09:00'))).toEqual({
      kind: 'ok',
      wall_time: '2026-03-08T09:00:00',
      fire_at_utc: '2026-03-08T13:00:00Z',
      offset_seconds: -14400,
      fold: 0,
      ruleset_id: 'FIXTURE_V1',
      tzdb_version: 'fixture-v1',
    });
  });

  it('uses ISO weekdays in the selected zone, not in UTC', () => {
    expect(
      occurrence(
        '2026-06-07T10:30:00Z',
        { frequency: 'weekly', time: '08:00', weekday: 1 },
        'none',
        'Pacific/Kiritimati',
      ),
    ).toMatchObject({
      kind: 'ok',
      wall_time: '2026-06-08T08:00:00',
      fire_at_utc: '2026-06-07T18:00:00Z',
    });
    expect(
      occurrence('2026-03-01T14:00:00Z', { frequency: 'weekly', time: '09:00', weekday: 7 }),
    ).toMatchObject({
      kind: 'ok',
      wall_time: '2026-03-08T09:00:00',
      fire_at_utc: '2026-03-08T13:00:00Z',
    });
  });

  it('skips nonexistent monthly dates rather than shifting to the end of the month', () => {
    expect(
      occurrence('2026-01-31T14:00:00Z', { frequency: 'monthly', time: '09:00', day: 31 }),
    ).toMatchObject({
      kind: 'ok',
      wall_time: '2026-03-31T09:00:00',
      fire_at_utc: '2026-03-31T13:00:00Z',
    });
  });

  it('reports a future spring gap but does not recover a missed one after the jump', () => {
    expect(occurrence('2026-03-07T14:00:00Z', daily('02:30'))).toMatchObject({
      kind: 'error',
      error: 'NONEXISTENT_LOCAL_TIME',
      wall_time: '2026-03-08T02:30:00',
    });
    expect(occurrence('2026-03-08T07:00:00Z', daily('02:30'))).toMatchObject({
      kind: 'ok',
      fire_at_utc: '2026-03-09T06:30:00Z',
    });
  });

  it('reports both fold choices, including between folds, but never re-runs a chosen first fold', () => {
    const result = {
      kind: 'error',
      error: 'AMBIGUOUS_LOCAL_TIME',
      wall_time: '2026-11-01T01:30:00',
      candidates: [
        { fold_choice: 'first', fire_at_utc: '2026-11-01T05:30:00Z', offset_seconds: -14400 },
        { fold_choice: 'second', fire_at_utc: '2026-11-01T06:30:00Z', offset_seconds: -18000 },
      ],
    };
    expect(occurrence('2026-10-31T14:00:00Z', daily('01:30'))).toMatchObject(result);
    expect(occurrence('2026-11-01T05:45:00Z', daily('01:30'))).toMatchObject(result);
    expect(occurrence('2026-11-01T05:00:00Z', daily('01:30'), 'first')).toMatchObject({
      kind: 'ok',
      fire_at_utc: '2026-11-01T05:30:00Z',
      fold: 0,
    });
    expect(occurrence('2026-11-01T05:45:00Z', daily('01:30'), 'second')).toMatchObject({
      kind: 'ok',
      fire_at_utc: '2026-11-01T06:30:00Z',
      fold: 1,
    });
    expect(occurrence('2026-11-01T05:45:00Z', daily('01:30'), 'first')).toMatchObject({
      kind: 'ok',
      fire_at_utc: '2026-11-02T06:30:00Z',
      fold: 0,
    });
    expect(occurrence('2026-11-01T06:30:00Z', daily('01:30'))).toMatchObject({
      kind: 'ok',
      fire_at_utc: '2026-11-02T06:30:00Z',
    });
  });

  it('rejects fuzzy and malformed clocks, impossible cadence values, and invalid UTC', () => {
    const valid = '2026-03-07T14:00:00Z';
    for (const clock of ['9:00', '09:00左右', '9 AM', '09:00\n', '24:00', '09:60', '09:00:00']) {
      expect(occurrence(valid, daily(clock))).toMatchObject({
        kind: 'error',
        error: 'INVALID_CADENCE',
      });
    }
    for (const cadence of [
      { frequency: 'weekly', time: '09:00', weekday: 0 },
      { frequency: 'weekly', time: '09:00', weekday: 1.5 },
      { frequency: 'monthly', time: '09:00', day: 32 },
    ] as const) {
      expect(occurrence(valid, cadence)).toMatchObject({ kind: 'error', error: 'INVALID_CADENCE' });
    }
    expect(occurrence('2026-02-29T14:00:00Z', daily('09:00'))).toMatchObject({
      kind: 'error',
      error: 'INVALID_UTC',
    });
  });

  it('fails closed for unknown zones, damaged rules, and next slots beyond coverage', () => {
    expect(
      occurrence('2026-03-07T14:00:00Z', daily('09:00'), 'none', 'Europe/London'),
    ).toMatchObject({
      kind: 'error',
      error: 'UNKNOWN_TIMEZONE',
    });
    expect(
      nextWallOccurrence('2026-03-07T14:00:00Z', daily('09:00'), ny, 'none', {
        ...FIXTURE_V1,
        zones: { ...FIXTURE_V1.zones, [ny]: { ...FIXTURE_V1.zones[ny], transitions: [] } },
      }),
    ).toMatchObject({ kind: 'error', error: 'TZDB_UNAVAILABLE' });
    expect(occurrence('2028-01-01T04:59:59Z', daily('09:00'))).toMatchObject({
      kind: 'error',
      error: 'TZDB_UNAVAILABLE',
    });
  });
});
