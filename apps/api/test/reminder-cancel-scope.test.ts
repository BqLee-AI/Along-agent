import { describe, expect, test } from 'bun:test';
import {
  cancellationScopeIncludes,
  readShownCancellationCandidates,
  renderCancellationClarification,
} from '../src/agent/tools/reminders/reminder-cancel-scope.js';

const candidates = [
  { id: 'first', wall_time: '2027-11-04 09:20', timezone_id: 'Asia/Shanghai' },
  { id: 'second', wall_time: '2027-11-05 09:20', timezone_id: 'Asia/Shanghai' },
];

describe('independent cancellation scope', () => {
  test.each([
    ['取消“同名提醒”11月5日那条', null, 'second', true],
    ['取消“同名提醒”11月5日那条', null, 'first', false],
    ['取消“同名提醒”11月5日上午9点20分那条', null, 'second', true],
    ['取消“同名提醒”11月5日下午9点20分那条', null, 'second', false],
    ['取消“同名提醒”的全部提醒。', null, 'first', true],
    ['取消“同名提醒”的全部提醒。', null, 'second', true],
    ['取消所有名叫“同名提醒”的提醒', null, 'second', true],
    ['不要取消“同名提醒”11月5日那条。', null, 'second', false],
    ['取消“同名提醒”的全部提醒？', null, 'second', false],
    ['取消“同名提醒”，除了11月5日的其他全部取消', null, 'second', false],
    ['11月5日那条', '帮我取消“同名提醒”这条提醒', 'second', true],
    ['全部', '帮我取消“同名提醒”这条提醒', 'second', true],
    ['不要全部', '帮我取消“同名提醒”这条提醒', 'second', false],
    ['11月5日那条', '不要取消“同名提醒”', 'second', false],
    ['第二条', '帮我取消“同名提醒”这条提醒', 'second', false],
    ['取消“其他提醒”11月5日那条', null, 'second', false],
  ])('%s / original=%s / target=%s', (input, original, target, expected) => {
    expect(cancellationScopeIncludes(input, original, '同名提醒', candidates, target)).toBe(
      expected,
    );
  });

  test.each([
    ['请取消提醒“同名提醒”。', [candidates[0]!], true],
    ['请取消提醒“同名提醒”。', candidates, false],
    ['帮我取消“同名提醒”这条提醒。', [candidates[0]!], true],
    ['帮我取消“同名提醒”这条提醒。', candidates, false],
    ['不要取消“同名提醒”提醒。', [candidates[0]!], false],
    ['请只取消“同名提醒”这条2027年11月4日09:20上海时间的提醒。', candidates, true],
    ['请只取消“同名提醒”这条2028年11月4日09:20上海时间的提醒。', candidates, false],
  ] as const)('%s / candidates=%j', (request, matches, expected) => {
    expect(cancellationScopeIncludes(request, null, '同名提醒', [...matches], 'first')).toBe(
      expected,
    );
  });

  test('an explicit cancellation can resolve the single candidate shown in a clarification', () => {
    const candidate = {
      id: '12345678-1234-4234-8234-123456789abc',
      wall_time: '2027-11-04 09:20',
      timezone_id: 'Asia/Shanghai',
    };
    const shown = readShownCancellationCandidates(renderCancellationClarification([candidate]));
    expect(shown).toEqual([candidate]);
    expect(
      cancellationScopeIncludes('第一条', '不要取消', '提醒', [candidate], candidate.id, shown),
    ).toBe(false);
    expect(
      cancellationScopeIncludes('取消第一条', '不要取消', '提醒', [candidate], candidate.id, shown),
    ).toBe(false);
    expect(
      cancellationScopeIncludes(
        '第一条',
        '取消“提醒”11月4日那条',
        '提醒',
        [candidate],
        candidate.id,
        shown,
      ),
    ).toBe(true);
    expect(
      cancellationScopeIncludes(
        '取消第一条',
        '不要取消',
        '提醒',
        [{ ...candidate, wall_time: '2027-11-05 09:20' }],
        candidate.id,
        shown,
      ),
    ).toBe(false);
  });

  test.each([
    ['第二条', '取消“喝水”11月5日那条', '喝水', 'second', true],
    ['取消第2条提醒', '取消“喝水”11月5日那条', '喝水', 'second', true],
    ['第二条', '取消“喝水”11月5日那条', '喝水', 'first', false],
    ['取消第二条', '取消“喝水”11月5日那条', '吃药', 'second', false],
    ['第二条', '取消“喝水”11月4日那条', '喝水', 'second', false],
    ['第三条', '取消“喝水”11月5日那条', '喝水', 'second', false],
  ])('%s stays within %s / live note=%s / target=%s', (input, original, note, target, expected) => {
    const shown = [
      { id: 'first', wall_time: '2027-11-05 09:00', timezone_id: 'Asia/Shanghai' },
      { id: 'second', wall_time: '2027-11-05 10:00', timezone_id: 'Asia/Shanghai' },
    ];
    expect(cancellationScopeIncludes(input, original, note, shown, target, shown)).toBe(expected);
  });

  test('a date alone cannot choose between two reminders on that date', () => {
    expect(
      cancellationScopeIncludes(
        '取消“同名提醒”11月5日那条',
        null,
        '同名提醒',
        [
          ...candidates,
          { id: 'third', wall_time: '2027-11-05 10:20', timezone_id: 'Asia/Shanghai' },
        ],
        'second',
      ),
    ).toBe(false);
  });

  test('exact times and timezones distinguish same-date reminders', () => {
    const sameDay = [
      ...candidates,
      { id: 'third', wall_time: '2027-11-05 10:20', timezone_id: 'Asia/Shanghai' },
    ];
    expect(
      cancellationScopeIncludes(
        '取消“同名提醒”11月5日10:20那条',
        null,
        '同名提醒',
        sameDay,
        'third',
      ),
    ).toBe(true);
    const differentZone = [
      ...sameDay,
      { id: 'fourth', wall_time: '2027-11-05 10:20', timezone_id: 'America/New_York' },
    ];
    expect(
      cancellationScopeIncludes(
        '取消“同名提醒”11月5日10:20那条',
        null,
        '同名提醒',
        differentZone,
        'third',
      ),
    ).toBe(false);
    expect(
      cancellationScopeIncludes(
        '取消“同名提醒”11月5日10:20那条时区Asia/Shanghai',
        null,
        '同名提醒',
        differentZone,
        'third',
      ),
    ).toBe(true);
  });

  test('series occurrence scope rejects batch, note-only and ambiguous date selection', () => {
    const id = '12345678-1234-4234-8234-123456789abc';
    const target = { ...candidates[0]!, id };
    const select = (text: string, matches = [target], original: string | null = null) =>
      cancellationScopeIncludes(text, original, '同名提醒', matches, id, [], true);
    expect(select('取消同名提醒')).toBe(false);
    expect(select('取消同名提醒的全部提醒')).toBe(false);
    expect(select('全部', [target], '取消同名提醒')).toBe(false);
    expect(select('不要取消同名提醒11月4日那条')).toBe(false);
    expect(select('取消同名提醒11月4日那条', [target, candidates[0]!])).toBe(false);
    expect(select('取消同名提醒11月4日那条')).toBe(true);
    expect(select(`只取消编号${id}这次提醒`, [target, candidates[0]!])).toBe(true);
  });

  test('an explicitly supplied full task ID selects exactly that candidate', () => {
    const id = '12345678-1234-4234-8234-123456789abc';
    const options = [
      ...candidates,
      { id, wall_time: '2027-11-05 09:20', timezone_id: 'Asia/Shanghai' },
    ];
    expect(
      cancellationScopeIncludes(
        `编号${id}那条`,
        '帮我取消“同名提醒”这条提醒',
        '同名提醒',
        options,
        id,
      ),
    ).toBe(true);
    expect(
      cancellationScopeIncludes(
        `编号${id}那条`,
        '帮我取消“同名提醒”这条提醒',
        '同名提醒',
        options,
        'second',
      ),
    ).toBe(false);
  });
});
