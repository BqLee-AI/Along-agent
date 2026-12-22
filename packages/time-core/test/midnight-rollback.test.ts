import { expect, mock, test } from 'bun:test';
import { FIXTURE_V1 } from '../src/fixtures/fixture-v1.js';
import { nextWallOccurrence } from '../src/wall-occurrence.js';

test('a midnight rollback can leave yesterday’s second occurrence in the future', () => {
  // Substitute a test pack, not the arithmetic or coverage checks: production only accepts its pinned pack.
  const original = FIXTURE_V1;
  const timezone_id = 'Test/Midnight';
  const pack = {
    ...original,
    zones: {
      [timezone_id]: {
        ...original.zones['America/New_York']!,
        base_offset_seconds: 3600,
        transitions: [{ at_utc: '2027-11-06T23:30:00Z', offset_seconds: 0 }],
      },
    },
  };
  mock.module('../src/fixtures/fixture-v1.js', () => ({ FIXTURE_V1: pack }));
  try {
    const rule = {
      frequency: 'daily',
      start_local_date: '2027-11-05',
      time: '23:45',
      fold: 'second',
      timezone_id,
    } as const;
    // At 00:15 local the next transition goes from 00:30 back to 23:30.
    expect(
      nextWallOccurrence('2027-11-06T23:15:00Z', rule, timezone_id, 'second', pack, {
        first: false,
        exclude: new Set(),
      }),
    ).toMatchObject({
      kind: 'ok',
      wall_time: '2027-11-06T23:45:00',
      fire_at_utc: '2027-11-06T23:45:00Z',
      fold: 1,
    });
  } finally {
    mock.module('../src/fixtures/fixture-v1.js', () => ({ FIXTURE_V1: original }));
  }
});
