import { describe, expect, it } from 'bun:test';
import type { GoalResult } from '@along/contracts';
import { ApplicationError } from '../src/platform/errors.js';
import {
  detectRequestedExternalExecutionKinds,
  matchesExternalActionNotDone,
  validateGoalDocuments,
} from '../src/agent/execution/result/goal-result.js';
import type { RunGoalDocumentEvidence } from '../src/agent/tools/evidence/run-evidence.js';
import {
  cancellationScopeIncludes,
  isBoundedCancellationForNote,
  isUnspecifiedSameNoteCancellation,
  readShownCancellationCandidates,
  renderCancellationClarification,
  type CancellationCandidate,
} from '../src/agent/tools/reminders/reminder-cancel-scope.js';

const taskA = '11111111-1111-4111-8111-111111111111';
const taskB = '22222222-2222-4222-8222-222222222222';
const invWrite = '33333333-3333-4333-8333-333333333333';
const invRead = '44444444-4444-4444-8444-444444444444';

describe('reminder cancellation scope and clarification surface rules', () => {
  const candidates: CancellationCandidate[] = [
    { id: taskA, wall_time: '2026-12-20 09:00', timezone_id: 'Asia/Shanghai' },
    { id: taskB, wall_time: '2026-12-21 18:30', timezone_id: 'Asia/Shanghai' },
  ];

  it('round-trips numbered cancellation candidates through clarification surface and caps at 20', () => {
    const rendered = renderCancellationClarification(candidates);
    expect(readShownCancellationCandidates(rendered)).toEqual(candidates);

    const many = Array.from({ length: 22 }, (_, i) => ({
      id: `11111111-1111-4111-8111-${String(i).padStart(12, '0')}`,
      wall_time: '2026-12-20 09:00',
      timezone_id: 'Asia/Shanghai',
    }));
    const capped = renderCancellationClarification(many);
    expect(capped).toContain('还有其他候选，请继续查询');
    expect(readShownCancellationCandidates(capped)).toHaveLength(20);
  });

  it.each([
    { label: 'unrecognized prefix', answer: '其他提示：1. 2026-12-20 09:00 Asia/Shanghai' },
    {
      label: 'non-sequential numbering',
      answer: `有多条同名提醒，未取消。候选：2. 2026-12-20 09:00 Asia/Shanghai（编号 ${taskA}）。请指出序号、日期或时间，或说明要取消全部同名提醒。`,
    },
    {
      label: 'duplicate candidate IDs',
      answer: `有多条同名提醒，未取消。候选：1. 2026-12-20 09:00 Asia/Shanghai（编号 ${taskA}）；2. 2026-12-21 18:30 Asia/Shanghai（编号 ${taskA}）。请指出序号、日期或时间，或说明要取消全部同名提醒。`,
    },
  ])('rejects forged or malformed clarification surface ($label)', ({ answer }) => {
    expect(readShownCancellationCandidates(answer)).toEqual([]);
  });

  it.each([
    { text: '帮我取消喝水提醒', note: '喝水', unspecified: true, bounded: true },
    { text: '取消喝水 12月20日9点提醒', note: '喝水', unspecified: false, bounded: true },
    { text: '喝水然后顺便取消喝水', note: '喝水', unspecified: false, bounded: false },
    { text: '取消其他事项', note: '喝水', unspecified: false, bounded: false },
  ])(
    'classifies cancellation specificity for "$text" (unspecified=$unspecified, bounded=$bounded)',
    ({ text, note, unspecified, bounded }) => {
      expect(isUnspecifiedSameNoteCancellation(text, note)).toBe(unspecified);
      expect(isBoundedCancellationForNote(text, note)).toBe(bounded);
    },
  );

  it.each([
    {
      label: 'single live match on unspecified same-note cancellation',
      current: '取消喝水提醒',
      original: null,
      live: [candidates[0]!],
      targetId: taskA,
      shown: [],
      expected: true,
    },
    {
      label: 'ambiguous multi-candidate same-note cancellation without ordinal/all',
      current: '取消喝水提醒',
      original: null,
      live: candidates,
      targetId: taskA,
      shown: [],
      expected: false,
    },
    {
      label: 'explicit cancel-all same-note request',
      current: '请取消全部喝水提醒',
      original: null,
      live: candidates,
      targetId: taskB,
      shown: [],
      expected: true,
    },
    {
      label: 'ordinal continuation selecting second shown candidate',
      current: '取消第2条',
      original: '取消喝水提醒',
      live: candidates,
      targetId: taskB,
      shown: candidates,
      expected: true,
    },
    {
      label: 'ordinal continuation pointing to wrong target ID',
      current: '取消第1条',
      original: '取消喝水提醒',
      live: candidates,
      targetId: taskB,
      shown: candidates,
      expected: false,
    },
  ])(
    'evaluates cancellation scope for $label',
    ({ current, original, live, targetId, shown, expected }) => {
      expect(cancellationScopeIncludes(current, original, '喝水', [...live], targetId, shown)).toBe(
        expected,
      );
    },
  );
});

describe('delegated goal external action wording', () => {
  it.each([
    { text: '先起草邮件，然后发邮件给 Bob', execution: true },
    { text: '先起草邮件，然后发送草稿给小王', execution: true },
    { text: '起草邮件，然后帮我创建提醒', execution: false },
  ])('recognizes whether "$text" asks to send email', ({ text, execution }) => {
    expect(detectRequestedExternalExecutionKinds(text, ['email_send'])).toEqual(
      execution ? ['email_send'] : [],
    );
  });

  it.each([
    { description: '未整理邮件附件', matches: false },
    { description: '未发送短信', matches: false },
    { description: '实际发送邮件', matches: true },
  ])('checks the verb and object of "$description"', ({ description, matches }) => {
    expect(matchesExternalActionNotDone('email_send', description)).toBe(matches);
  });
});

describe('delegated goal document receipt validation', () => {
  const baseGoal: GoalResult = {
    status: 'completed',
    outcomes: [
      {
        description: 'Updated brief.md',
        status: 'achieved',
        receipt_refs: [invWrite, invRead],
      },
    ],
    clarification: null,
    answer: '已完成修改。',
  };

  it('accepts a completed goal when every verified document effect cites both write and fresh readback receipts', () => {
    const docs: RunGoalDocumentEvidence = {
      hasPendingApproval: false,
      resolvedApprovalInvocationIds: [],
      effects: [
        {
          invocation_id: invWrite,
          workspace_id: 'notes',
          path: 'brief.md',
          version: 'v2',
          status: 'verified',
          read_invocation_id: invRead,
          superseded: false,
        },
      ],
    };
    expect(() => validateGoalDocuments(baseGoal, docs)).not.toThrow();
  });

  it.each([
    {
      label: 'omitted accepted document effect receipt',
      goal: {
        ...baseGoal,
        outcomes: [{ description: 'No receipts', status: 'achieved', receipt_refs: [] }],
      } as GoalResult,
      docs: {
        hasPendingApproval: false,
        resolvedApprovalInvocationIds: [],
        effects: [
          {
            invocation_id: invWrite,
            workspace_id: 'notes',
            path: 'brief.md',
            version: 'v2',
            status: 'verified',
            read_invocation_id: invRead,
            superseded: false,
          },
        ],
      } as RunGoalDocumentEvidence,
      expected: 'goal omits an accepted document effect',
    },
    {
      label: 'claiming achieved for an unverified applied effect',
      goal: baseGoal,
      docs: {
        hasPendingApproval: false,
        resolvedApprovalInvocationIds: [],
        effects: [
          {
            invocation_id: invWrite,
            workspace_id: 'notes',
            path: 'brief.md',
            version: 'v2',
            status: 'applied',
            read_invocation_id: null,
            superseded: false,
          },
        ],
      } as RunGoalDocumentEvidence,
      expected: 'goal claims an unverified document effect',
    },
    {
      label: 'verified effect missing fresh readback receipt reference',
      goal: {
        ...baseGoal,
        outcomes: [{ description: 'Write only', status: 'achieved', receipt_refs: [invWrite] }],
      } as GoalResult,
      docs: {
        hasPendingApproval: false,
        resolvedApprovalInvocationIds: [],
        effects: [
          {
            invocation_id: invWrite,
            workspace_id: 'notes',
            path: 'brief.md',
            version: 'v2',
            status: 'verified',
            read_invocation_id: invRead,
            superseded: false,
          },
        ],
      } as RunGoalDocumentEvidence,
      expected: 'goal omits the fresh document read',
    },
    {
      label: 'completed status while a document approval is still pending',
      goal: {
        ...baseGoal,
        outcomes: [],
      } as GoalResult,
      docs: {
        hasPendingApproval: true,
        resolvedApprovalInvocationIds: [],
        effects: [],
      } as RunGoalDocumentEvidence,
      expected: 'goal completion has unresolved document effects',
    },
  ])('rejects $label with STATE_CONFLICT', ({ goal, docs, expected }) => {
    try {
      validateGoalDocuments(goal, docs);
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
