import { describe, expect, it } from 'bun:test';
import type { PoolClient } from 'pg';
import { ApplicationError, forbidden, notFound } from '../src/platform/errors.js';
import { loadTimeContext } from '../src/features/time/public.js';
import { assess, type Material } from '../src/features/standing-tasks/basis.js';
import {
  isAuthorityDenied,
  requireAuthority,
  requireBackground,
  StandingBlock,
  type BackgroundPauseGate,
} from '../src/features/standing-tasks/guard.js';
import {
  cadenceSchema,
  calculateSlot,
  type Cadence,
} from '../src/features/standing-tasks/schedule.js';
import type { Run, Task } from '../src/features/standing-tasks/store.js';

const time = loadTimeContext('fixture-v1');
const dummyClient = {} as PoolClient;

describe('standing tasks assessment basis rules', () => {
  const material: Material[] = [
    { source: 'doc-a', text: '项目截止日期为 2026-12-20，负责人为张三。' },
    { source: 'doc-b', text: '测试环境已经就绪，无新增阻塞项。' },
  ];

  it('normalizes NFKC, whitespace, casing, and order into identical change-detection hashes', () => {
    const first = assess(
      JSON.stringify({
        reviewed: [0, 1],
        findings: [
          { subject: '截止日期', value: '2026-12-20', source: 0, quote: '2026-12-20' },
          { subject: 'Owner', value: 'Zhang   San', source: 0, quote: '负责人为张三' },
        ],
        actionable: true,
        draft: '请核对截止日期。',
      }),
      material,
    );
    const second = assess(
      [
        '```json',
        JSON.stringify({
          reviewed: [1, 0],
          findings: [
            { subject: 'owner', value: 'zhang san', source: 0, quote: '负责人为张三' },
            { subject: '截止日期', value: '２０２６-１２-２０', source: 0, quote: '2026-12-20' },
          ],
          actionable: true,
          draft: '不同措辞的草稿不影响事实摘要。',
        }),
        '```',
      ].join('\n'),
      material,
    );
    expect(first.basis.equals(second.basis)).toBe(true);
    expect(first.actionable).toBe(true);
  });

  it.each([
    { label: 'invalid JSON', raw: '{not-json', expected: '模型未返回可核对的常事结果。' },
    {
      label: 'extra unknown field on assessment object',
      raw: JSON.stringify({
        reviewed: [0, 1],
        findings: [],
        actionable: false,
        draft: 'ok',
        extra: 1,
      }),
      expected: '模型未返回可核对的常事结果。',
    },
    {
      label: 'incomplete material coverage',
      raw: JSON.stringify({
        reviewed: [0],
        findings: [],
        actionable: false,
        draft: '仅看了第一份',
      }),
      expected: '未完整核对选定资料。',
    },
    {
      label: 'out-of-range reviewed index',
      raw: JSON.stringify({ reviewed: [0, 2], findings: [], actionable: false, draft: '越界' }),
      expected: '未完整核对选定资料。',
    },
    {
      label: 'actionable true with zero findings',
      raw: JSON.stringify({
        reviewed: [0, 1],
        findings: [],
        actionable: true,
        draft: '无事实却报警',
      }),
      expected: '核对结果没有可追溯的资料依据。',
    },
    {
      label: 'fabricated quote absent from referenced source',
      raw: JSON.stringify({
        reviewed: [0, 1],
        findings: [{ subject: '风险', value: '延期', source: 1, quote: '2026-12-20' }],
        actionable: true,
        draft: '引用错位',
      }),
      expected: '核对结果没有可追溯的资料依据。',
    },
  ])('rejects $label with STATE_CONFLICT', ({ raw, expected }) => {
    try {
      assess(raw, material);
      throw new Error(`expected STATE_CONFLICT: ${expected}`);
    } catch (error) {
      expect(error).toBeInstanceOf(ApplicationError);
      expect(error).toMatchObject({
        code: 400010,
        errorCode: 'STATE_CONFLICT',
      });
      expect((error as ApplicationError).message).toContain(expected);
    }
  });
});

describe('standing tasks background and authority guards', () => {
  const baseTask = {
    id: 'task-1',
    owner_id: 'owner-1',
    status: 'active',
    generation: 3,
    authority: {},
  } as unknown as Task;

  const activeGate: BackgroundPauseGate = {
    isBackgroundPaused: async () => false,
    isOpportunitySkipped: async () => false,
  };

  it.each([
    {
      label: 'inactive owner',
      task: baseTask,
      activeOwner: false,
      gate: activeGate,
      run: undefined,
      reason: 'owner_unavailable',
    },
    {
      label: 'stopped standing task',
      task: { ...baseTask, status: 'stopped' } as Task,
      activeOwner: true,
      gate: activeGate,
      run: undefined,
      reason: 'stopped',
    },
    {
      label: 'paused standing task',
      task: { ...baseTask, status: 'paused' } as Task,
      activeOwner: true,
      gate: activeGate,
      run: undefined,
      reason: 'task_paused',
    },
    {
      label: 'stale run generation after delegation edit',
      task: baseTask,
      activeOwner: true,
      gate: activeGate,
      run: { generation: 2, slot_at: new Date('2026-12-16T00:00:00Z') } as Run,
      reason: 'delegation_changed',
    },
    {
      label: 'account background pause on slot opportunity',
      task: baseTask,
      activeOwner: true,
      gate: {
        isBackgroundPaused: async () => false,
        isOpportunitySkipped: async () => true,
      },
      run: { generation: 3, slot_at: new Date('2026-12-16T00:00:00Z') } as Run,
      reason: 'background_paused',
    },
    {
      label: 'account background pause fallback without opportunity timestamp',
      task: baseTask,
      activeOwner: true,
      gate: { isBackgroundPaused: async () => true },
      run: undefined,
      reason: 'background_paused',
    },
  ])(
    'blocks execution with $reason when $label',
    async ({ task, activeOwner, gate, run, reason }) => {
      await expect(requireBackground(dummyClient, task, activeOwner, gate, run)).rejects.toEqual(
        new StandingBlock(reason),
      );
    },
  );

  it('converts FORBIDDEN and NOT_FOUND authority failures into StandingBlock(authority_changed) while propagating infrastructure errors', async () => {
    expect(isAuthorityDenied(forbidden('denied'))).toBe(true);
    expect(isAuthorityDenied(notFound('missing'))).toBe(true);
    expect(isAuthorityDenied(new ApplicationError(503, 'NOT_READY', 'db down'))).toBe(false);

    for (const denied of [forbidden('revoked'), notFound('deleted')]) {
      await expect(
        requireAuthority(dummyClient, baseTask, {
          assertLocal: async () => {
            throw denied;
          },
        } as never),
      ).rejects.toEqual(new StandingBlock('authority_changed'));
    }

    const dbDown = new ApplicationError(503, 'NOT_READY', 'db down');
    await expect(
      requireAuthority(dummyClient, baseTask, {
        assertLocal: async () => {
          throw dbDown;
        },
      } as never),
    ).rejects.toBe(dbDown);
  });
});

describe('standing tasks cadence validation and DST slot calculation', () => {
  it.each([
    {
      label: 'accepts valid daily cadence with HH:MM',
      cadence: { frequency: 'daily', time: '09:30' },
      valid: true,
    },
    {
      label: 'accepts valid weekly cadence with weekday 1..7',
      cadence: { frequency: 'weekly', time: '08:00', weekday: 5 },
      valid: true,
    },
    {
      label: 'accepts valid monthly cadence with day 1..31',
      cadence: { frequency: 'monthly', time: '23:59', day: 31 },
      valid: true,
    },
    {
      label: 'rejects daily time missing a leading zero',
      cadence: { frequency: 'daily', time: '9:30' },
      valid: false,
    },
    {
      label: 'rejects weekly cadence with out-of-range weekday 8',
      cadence: { frequency: 'weekly', time: '08:00', weekday: 8 },
      valid: false,
    },
    {
      label: 'rejects monthly cadence with out-of-range day 0',
      cadence: { frequency: 'monthly', time: '08:00', day: 0 },
      valid: false,
    },
    {
      label: 'rejects daily cadence containing unknown extra fields',
      cadence: { frequency: 'daily', time: '08:00', extra: true },
      valid: false,
    },
  ])('$label', ({ cadence, valid }) => {
    expect(cadenceSchema.safeParse(cadence).success).toBe(valid);
  });

  it('computes frozen slot display with signed UTC offset for normal daily cadence', () => {
    const slot = calculateSlot(
      time,
      new Date('2026-12-16T00:00:00.500Z'),
      { frequency: 'daily', time: '09:30' },
      'Asia/Shanghai',
      'none',
    );
    expect(slot.fireAt).toBe('2026-12-16T01:30:00Z');
    expect(slot.display).toBe('2026-12-16 09:30（Asia/Shanghai，UTC+08:00）');
    expect(slot.offsetSeconds).toBe(28800);
    expect(slot.fold).toBe(0);
  });

  it('surfaces AMBIGUOUS_LOCAL_TIME with formatted fold candidates and accepts explicit first/second choices', () => {
    const now = new Date('2026-11-01T04:00:00Z');
    const cadence: Cadence = { frequency: 'daily', time: '01:30' };
    try {
      calculateSlot(time, now, cadence, 'America/New_York', 'none');
      throw new Error('expected ambiguous local time rejection');
    } catch (error) {
      expect(error).toMatchObject({
        code: 400005,
        errorCode: 'AMBIGUOUS_LOCAL_TIME',
      });
      const details = (error as ApplicationError).details as {
        candidates: Array<{ fold_choice: string; display: string }>;
      };
      expect(details.candidates.map((c) => c.fold_choice)).toEqual(['first', 'second']);
      expect(details.candidates[0]!.display).toContain('UTC-04:00');
      expect(details.candidates[1]!.display).toContain('UTC-05:00');
    }

    const first = calculateSlot(time, now, cadence, 'America/New_York', 'first');
    const second = calculateSlot(time, now, cadence, 'America/New_York', 'second');
    expect(first.fireAt).toBe('2026-11-01T05:30:00Z');
    expect(first.fold).toBe(0);
    expect(second.fireAt).toBe('2026-11-01T06:30:00Z');
    expect(second.fold).toBe(1);
  });

  it.each([
    {
      label: 'nonexistent spring-forward DST wall time',
      now: new Date('2026-03-08T06:00:00Z'),
      cadence: { frequency: 'daily', time: '02:30' } as Cadence,
      timezone: 'America/New_York',
      expectedNumericCode: 400004,
      expectedCode: 'NONEXISTENT_LOCAL_TIME',
    },
    {
      label: 'unknown IANA timezone',
      now: new Date('2026-12-16T00:00:00Z'),
      cadence: { frequency: 'daily', time: '09:00' } as Cadence,
      timezone: 'Mars/Olympus_Mons',
      expectedNumericCode: 400007,
      expectedCode: 'UNKNOWN_TIMEZONE',
    },
    {
      label: 'invalid current clock Date',
      now: new Date('invalid'),
      cadence: { frequency: 'daily', time: '09:00' } as Cadence,
      timezone: 'Asia/Shanghai',
      expectedNumericCode: 400,
      expectedCode: 'VALIDATION_ERROR',
    },
  ])(
    'rejects $label with $expectedCode ($expectedNumericCode)',
    ({ now, cadence, timezone, expectedNumericCode, expectedCode }) => {
      try {
        calculateSlot(time, now, cadence, timezone, 'none');
        throw new Error(`expected ${expectedCode}`);
      } catch (error) {
        expect(error).toBeInstanceOf(ApplicationError);
        expect(error).toMatchObject({ code: expectedNumericCode, errorCode: expectedCode });
      }
    },
  );
});
