import { expect, test } from 'bun:test';
import { calendarNotices } from '../src/features/proactive-service/calendar-notices.js';
import type { SourceInput } from '../src/features/proactive-service/model.js';

const event: SourceInput = {
  kind: 'calendar',
  title: '核对交接清单',
  event: { startsAt: '2026-12-11T01:30:00Z', endsAt: '2026-12-11T02:30:00Z' },
  observedAt: '2026-12-11T00:30:00Z',
  modifiedAt: null,
  paragraphs: [{ id: 'schedule', text: '本人负责核对封签。' }],
};
const notice = {
  event: 0,
  bot: 1,
  paragraph: 0,
  delivery: 'timely',
  action: '核对封签',
  why: '一小时后交接',
};
const bots = [{ id: 'first' }, { id: 'second' }];
const parse = (notices: unknown[]) =>
  calendarNotices(
    JSON.stringify({ notices }),
    [{ ref: { sourceId: 'calendar-a' }, text: event }],
    bots,
  ).decisions;

test('calendar-only notice uses the selected owner bot, event time and cited paragraph', () => {
  expect(parse([notice])).toMatchObject([
    {
      anchor: 0,
      botId: 'second',
      deadline: event.event!.startsAt,
      summary: '核对封签',
      delivery: 'timely',
      draft: null,
      citations: [{ source: 0, paragraph: 0 }],
    },
  ]);
  expect(parse([])).toEqual([]);
});

test('calendar notices keep an event identity when its position changes', () => {
  const sources = ['calendar-b', 'calendar-a'].map((sourceId) => ({
    ref: { sourceId },
    text: event,
  }));
  const [b, a] = calendarNotices(
    JSON.stringify({ notices: [notice, { ...notice, event: 1 }] }),
    sources,
    bots,
  ).decisions;
  expect(a!.key).toBe(parse([notice])[0]!.key);
  expect(b!.key).not.toBe(a!.key);
});

test('an invalid calendar notice cannot redirect delivery or substitute an unrelated reference', () => {
  for (const invalid of [{ bot: 2 }, { event: 1 }, { paragraph: 3 }, { delivery: 'external' }]) {
    expect(() => parse([{ ...notice, ...invalid }])).toThrow();
  }
});
