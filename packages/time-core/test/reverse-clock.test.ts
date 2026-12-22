import { afterEach, describe, expect, it, jest } from 'bun:test';
import { FIXTURE_V1 } from '../src/fixtures/fixture-v1.js';
import { normalize } from '../src/normalize.js';
import { nextWallOccurrence } from '../src/wall-occurrence.js';

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('reverse clock', () => {
  it('fake system time and alien TZ do not move output', () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('1999-01-01T00:00:00Z'));
    const spy = jest.spyOn(Date, 'now');
    const a = normalize('2026-10-17T09:20:00', 'Asia/Shanghai', 'none', FIXTURE_V1);
    expect(a).toEqual({
      kind: 'ok',
      fire_at_utc: '2026-10-17T01:20:00Z',
      offset_seconds: 28800,
      fold: 0,
      ruleset_id: 'FIXTURE_V1',
    });
    jest.setSystemTime(new Date('2099-12-31T23:59:59Z'));
    const b = normalize('2026-11-01T01:30:00', 'America/New_York', 'none', FIXTURE_V1);
    expect(b).toEqual({
      kind: 'error',
      error: 'AMBIGUOUS_LOCAL_TIME',
      candidates: [
        { fold_choice: 'first', offset_seconds: -14400, fire_at_utc: '2026-11-01T05:30:00Z' },
        { fold_choice: 'second', offset_seconds: -18000, fire_at_utc: '2026-11-01T06:30:00Z' },
      ],
      ruleset_id: 'FIXTURE_V1',
    });
    expect(spy).toHaveBeenCalledTimes(0);
  });

  it('an anchored recurring slot is independent of the host timezone and clock', () => {
    const rule = {
      start_local_date: '2027-03-13',
      time: '09:00',
      timezone_id: 'America/New_York',
      frequency: 'daily',
      interval: 2,
      fold: 'ask',
    } as const;
    const options = { first: false, exclude: new Set<string>() };
    const previousTZ = process.env.TZ;
    jest.useFakeTimers();
    try {
      process.env.TZ = 'Asia/Shanghai';
      jest.setSystemTime(new Date('1999-01-01T00:00:00Z'));
      const shanghai = nextWallOccurrence(
        '2027-03-13T14:00:00Z',
        rule,
        rule.timezone_id,
        'none',
        FIXTURE_V1,
        options,
      );
      process.env.TZ = 'America/Los_Angeles';
      jest.setSystemTime(new Date('2099-12-31T23:59:59Z'));
      expect(
        nextWallOccurrence(
          '2027-03-13T14:00:00Z',
          rule,
          rule.timezone_id,
          'none',
          FIXTURE_V1,
          options,
        ),
      ).toEqual(shanghai);
      expect(shanghai).toMatchObject({
        kind: 'ok',
        wall_time: '2027-03-15T09:00:00',
        fire_at_utc: '2027-03-15T13:00:00Z',
        offset_seconds: -14400,
      });
    } finally {
      if (previousTZ === undefined) delete process.env.TZ;
      else process.env.TZ = previousTZ;
    }
  });

  it('Kiritimati wall time is stable', () => {
    const r = normalize('2026-10-17T15:20:00', 'Pacific/Kiritimati', 'none', FIXTURE_V1);
    expect(r).toEqual({
      kind: 'ok',
      fire_at_utc: '2026-10-17T01:20:00Z',
      offset_seconds: 50400,
      fold: 0,
      ruleset_id: 'FIXTURE_V1',
    });
  });
});
