import { describe, expect, it } from 'bun:test';
import { normalize } from '@along/time-core';
import { loadTimeContext } from '../src/features/time/context.js';
import { futureShanghaiWallTarget } from './helpers/future-wall-time.js';

describe('derived future Asia/Shanghai wall-clock reminder targets across year boundaries', () => {
  const timeContext = loadTimeContext('fixture-v1');
  if (!timeContext.available) throw new Error('fixture-v1 timeContext unavailable');

  for (const iso of [
    '2026-12-16T08:00:00Z',
    '2026-12-31T12:00:00Z',
    '2026-12-31T20:00:00Z',
    '2027-01-01T00:00:00Z',
    '2027-06-15T00:00:00Z',
    '2027-12-20T00:00:00Z',
  ]) {
    it(`stays in the future and inside fixture-v1 coverage for ${iso}`, () => {
      const now = new Date(iso);
      const target = futureShanghaiWallTarget(now, 7, 9, 20);
      expect(Date.parse(target.fireAtUtcIso)).toBeGreaterThan(now.getTime());
      const normalized = normalize(target.wallIso, 'Asia/Shanghai', 'none', timeContext.ruleset);
      expect(normalized).toMatchObject({
        kind: 'ok',
        fire_at_utc: target.fireAtUtcSecond,
        offset_seconds: 28800,
      });
    });
  }
});
