import { describe, expect, it } from 'bun:test';
import { FIXTURE_V1, nextWallOccurrence, type FoldChoice, type WallCadence } from '../src/index.js';

const ny = 'America/New_York';
const daily = (clock: string) => ({ frequency: 'daily' as const, time: clock });
function occurrence(after: string, cadence: WallCadence, fold: FoldChoice = 'none', zone = ny) {
  return nextWallOccurrence(after, cadence, zone, fold, FIXTURE_V1);
}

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
