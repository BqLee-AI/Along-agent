import { describe, expect, it } from 'bun:test';
import type { ConversationRunHistoryItem, RunView, WorkspaceSummary } from '@along/contracts';
import {
  buildAdmissionMessageBody,
  canUseReminderShortcut,
  clarificationContinuationSourceId,
  compactCommand,
  conversationSendBlocked,
  isDelegatedPendingSendBody,
  isNearChatBottom,
  selectResumeRequest,
  shouldSubmitMessage,
  taskAdmission,
  taskIntentFromQuery,
  taskSendEligibility,
} from '../src/features/conversations/model/task';
import { isSameReadingPage } from '../src/features/conversations/model/stream-navigation';

const workspace: WorkspaceSummary = {
  workspace_id: 'managed-copy',
  label: '受管资料',
  readable_paths: ['notes/long source.md'],
  writable_paths: [],
};

const documentDraft = {
  intent: 'document' as const,
  text: '核对资料中的日期，保留原文。',
  busy: false,
  workspaceState: 'ready' as const,
  workspaceId: workspace.workspace_id,
  workspaces: [workspace],
};

const historicalRun: ConversationRunHistoryItem = {
  run_id: 'run-one',
  conversation_id: 'same-conversation',
  execution: 'harness',
  model_selection: { state: 'legacy_unavailable' },
  status: 'done',
  created_at: '2026-10-29T01:00:00.000000Z',
  ended_at: '2026-10-29T01:00:01.000000Z',
  original: {
    state: 'available',
    source: 'input_message',
    message: {
      message_id: 'original-one',
      content: 'same words',
      created_at: '2026-10-29T01:00:00.000000Z',
    },
  },
};

const restoredConversation = {
  busy: false,
  reading: false,
  readError: null,
  ready: true,
  selected: false,
  run: null,
  runs: [historicalRun],
  sendUncertain: false,
  effectsUnknown: false,
};

describe('conversation task admission & eligibility', () => {
  it.each([
    ['/compact', 'compact'],
    ['  /compact  ', 'compact'],
    ['/compact extra', 'invalid'],
    ['please /compact', null],
    ['/compactly', null],
  ] as const)('parses compactCommand(%j) => %j', (input, expected) => {
    expect(compactCommand(input)).toBe(expected);
  });

  it('unifies admission on delegation/1, maps query intents, and checks reminder shortcut', () => {
    const delegated = {
      execution: 'harness' as const,
      authorization_revision: 'delegation/1' as const,
    };
    for (const intent of ['chat', 'reminder', 'document', 'browser'] as const) {
      expect(taskAdmission(intent)).toEqual(delegated);
    }
    expect(taskIntentFromQuery({ intent: 'reminder' })).toBe('reminder');
    expect(taskIntentFromQuery({ intent: 'document' })).toBe('document');
    for (const q of [
      { intent: 'browser' },
      { intent: 'harness' },
      { intent: ['document', 'reminder'] },
      {},
    ]) {
      expect(taskIntentFromQuery(q)).toBe('chat');
    }
    for (const q of [
      { intent: 'document', conversation_id: 'existing' },
      { intent: 'reminder', run_id: 'existing' },
      { intent: 'document', conversation_id: '' },
      { intent: 'document', conversation_id: ['one', 'two'] },
    ]) {
      expect(taskIntentFromQuery(q)).toBeNull();
    }
    expect(canUseReminderShortcut(['create_reminder'])).toBe(true);
    expect(canUseReminderShortcut(['create_reminder', 'propose_task'])).toBe(true);
    expect(canUseReminderShortcut(['propose_task'])).toBe(false);
    expect(canUseReminderShortcut([])).toBe(false);
  });

  it('supports clarification continuation for time/timezone/destination/target_selection on non-browser empty-file turns', () => {
    const makeRun = (
      kind: 'time' | 'timezone' | 'destination' | 'target_selection',
      rev?: 'delegation/1',
    ) => ({
      run_id: 'run-clarify',
      status: 'done' as const,
      authorization_revision: rev,
      goal_result: {
        status: 'partial' as const,
        outcomes: [{ description: '待补充', status: 'blocked' as const, receipt_refs: [] }],
        clarification: { kind, question: '请补充' },
        answer: '请补充',
      },
    });
    for (const kind of ['time', 'timezone', 'destination', 'target_selection'] as const) {
      const run = makeRun(kind, 'delegation/1');
      for (const intent of ['chat', 'reminder', 'document'] as const) {
        expect(
          clarificationContinuationSourceId({
            intent,
            filesCount: 0,
            selectedRunId: run.run_id,
            run,
          }),
        ).toBe(run.run_id);
      }
      expect(
        clarificationContinuationSourceId({
          intent: 'browser',
          filesCount: 0,
          selectedRunId: run.run_id,
          run,
        }),
      ).toBeNull();
      expect(
        clarificationContinuationSourceId({
          intent: 'chat',
          filesCount: 1,
          selectedRunId: run.run_id,
          run,
        }),
      ).toBeNull();
    }
    expect(
      clarificationContinuationSourceId({
        intent: 'reminder',
        filesCount: 0,
        selectedRunId: 'run-clarify',
        run: makeRun('timezone', undefined),
      }),
    ).toBeNull();
  });

  it('builds delegated admission bodies and distinguishes retryable delegation/1 pending records', () => {
    const key = '11111111-1111-4111-8111-111111111111';
    const cid = '22222222-2222-4222-8222-222222222222';
    const sourceRunId = '33333333-3333-4333-8333-333333333333';

    expect(
      buildAdmissionMessageBody({
        text: '明天九点提醒',
        conversationId: cid,
        intent: 'reminder',
        idempotencyKey: key,
        skill: { id: 'skill-1', revision: 2 },
        clarificationReply: false,
        clarificationSourceId: sourceRunId,
      }),
    ).toEqual({
      raw_text: '明天九点提醒',
      skill: { id: 'skill-1', revision: 2 },
      conversation_id: cid,
      confirmed_timezone: undefined,
      fold_choice: undefined,
      clarification_of_run_id: undefined,
      execution: 'harness',
      authorization_revision: 'delegation/1',
      idempotency_key: key,
    });

    const clarified = buildAdmissionMessageBody({
      text: '北京时间',
      conversationId: cid,
      intent: 'reminder',
      idempotencyKey: key,
      clarificationReply: true,
      clarificationSourceId: sourceRunId,
    });
    expect(clarified.clarification_of_run_id).toBe(sourceRunId);
    expect(clarified.confirmed_timezone).toBeUndefined();

    expect(
      buildAdmissionMessageBody({
        text: '2026-11-01 01:30 提醒',
        conversationId: cid,
        intent: 'reminder',
        idempotencyKey: key,
        ambiguousProposal: { timezone_id: 'America/New_York', source_run_id: sourceRunId },
        foldChoice: 'second',
      }),
    ).toMatchObject({
      confirmed_timezone: 'America/New_York',
      fold_choice: 'second',
      clarification_of_run_id: sourceRunId,
    });

    const docBody = buildAdmissionMessageBody({
      text: '整理资料',
      conversationId: cid,
      intent: 'document',
      workspaceId: 'managed-copy',
      idempotencyKey: key,
    });
    expect(docBody).toMatchObject({
      execution: 'harness',
      authorization_revision: 'delegation/1',
      workspace_ids: ['managed-copy'],
    });
    expect(docBody).not.toHaveProperty('workspace_id');

    expect(
      isDelegatedPendingSendBody({
        execution: 'harness',
        authorization_revision: 'delegation/1',
        workspace_ids: ['managed-copy'],
      }),
    ).toBe(true);
    expect(isDelegatedPendingSendBody({ execution: 'business', raw_text: 'legacy' })).toBe(false);
    expect(isDelegatedPendingSendBody({ execution: 'harness', raw_text: 'no rev' })).toBe(false);
    expect(
      isDelegatedPendingSendBody({
        execution: 'harness',
        authorization_revision: 'delegation/1',
        workspace_id: 'old',
      }),
    ).toBe(false);
  });

  it.each([
    [{}, true],
    [{ workspaceState: 'loading' as const }, false],
    [{ workspaceState: 'error' as const }, false],
    [{ workspaceId: '' }, false],
    [{ workspaceId: 'unknown' }, false],
    [{ workspaces: [] }, false],
    [{ workspaces: [{ ...workspace, workspace_id: 'replacement' }] }, false],
    [
      {
        intent: 'chat' as const,
        workspaceState: 'error' as const,
        workspaceId: '',
        workspaces: [],
      },
      true,
    ],
    [
      {
        intent: 'reminder' as const,
        workspaceState: 'error' as const,
        workspaceId: '',
        workspaces: [],
      },
      true,
    ],
    [{ intent: null }, false],
    [{ text: ' \n\t' }, false],
    [{ busy: true }, false],
  ])('evaluates taskSendEligibility(%j) => allowed=%s', (overrides, allowed) => {
    expect(taskSendEligibility({ ...documentDraft, ...overrides }).allowed).toBe(allowed);
  });
});

describe('continuation safety, navigation, input/scroll, and resume identity', () => {
  it('blocks sends while conversation is unready or any run is active, and allows terminal runs', () => {
    expect(conversationSendBlocked(restoredConversation)).toBe(false);
    for (const pending of [
      { busy: true },
      { reading: true },
      { ready: false },
      { readError: 'failed' },
      { selected: true, run: null },
      { sendUncertain: true },
      { effectsUnknown: true },
    ]) {
      expect(conversationSendBlocked({ ...restoredConversation, ...pending })).toBe(true);
    }
    for (const status of ['running', 'suspended_approval', 'paused'] as const) {
      expect(
        conversationSendBlocked({
          ...restoredConversation,
          runs: [{ ...historicalRun, run_id: 'older', status }, historicalRun],
        }),
      ).toBe(true);
      expect(
        conversationSendBlocked({
          ...restoredConversation,
          selected: true,
          run: { status } as RunView,
        }),
      ).toBe(true);
    }
    for (const status of ['done', 'failed', 'cancelled'] as const) {
      expect(
        conversationSendBlocked({
          ...restoredConversation,
          selected: true,
          run: { status } as RunView,
          runs: [{ ...historicalRun, status }],
        }),
      ).toBe(false);
    }
  });

  it('validates same-page navigation, Enter submission, near-bottom scroll, and explicit resume identity', () => {
    const runUrl = 'https://along.example/conversations?conversation_id=one&run_id=two';
    expect(isSameReadingPage(`${runUrl}#latest-reply`, runUrl)).toBe(true);
    expect(isSameReadingPage(`${runUrl}#run-results`, `${runUrl}#latest-reply`)).toBe(true);
    expect(isSameReadingPage(runUrl.replace('run_id=two', 'run_id=three'), runUrl)).toBe(false);
    expect(isSameReadingPage('https://along.example/tasks', runUrl)).toBe(false);
    expect(isSameReadingPage(runUrl.replace('along.example', 'other.example'), runUrl)).toBe(false);

    const enter = { key: 'Enter', shiftKey: false, isComposing: false, keyCode: 13 };
    expect(shouldSubmitMessage(enter)).toBe(true);
    expect(shouldSubmitMessage({ ...enter, shiftKey: true })).toBe(false);
    expect(shouldSubmitMessage({ ...enter, isComposing: true })).toBe(false);
    expect(shouldSubmitMessage({ ...enter, keyCode: 229 })).toBe(false);
    expect(shouldSubmitMessage({ ...enter, key: 'a' })).toBe(false);

    expect(isNearChatBottom({ scrollHeight: 2000, scrollTop: 1399.5, clientHeight: 600 })).toBe(
      true,
    );
    expect(isNearChatBottom({ scrollHeight: 2000, scrollTop: 1395, clientHeight: 600 })).toBe(
      false,
    );
    expect(isNearChatBottom({ scrollHeight: 300, scrollTop: 0, clientHeight: 600 })).toBe(true);

    const waiting = {
      checkpoint_id: '33333333-3333-4333-8333-333333333333',
      invocation_id: '44444444-4444-4444-8444-444444444444',
      approval_id: '55555555-5555-4555-8555-555555555555',
    };
    const previous = {
      checkpoint_id: waiting.checkpoint_id,
      idempotency_key: '66666666-6666-4666-8666-666666666666',
    };
    const run = {
      execution_lifecycle: 'server-owned' as const,
      can_resume: true,
      waiting,
      status: 'suspended_approval' as const,
    };
    expect(selectResumeRequest(run, previous)).toEqual(previous);
    expect(selectResumeRequest({ ...run, can_resume: false }, previous)).toBeNull();
    const next = selectResumeRequest(
      { ...run, waiting: { ...waiting, checkpoint_id: '77777777-7777-4777-8777-777777777777' } },
      previous,
    );
    expect(next?.checkpoint_id).not.toBe(previous.checkpoint_id);
    expect(next?.idempotency_key).not.toBe(previous.idempotency_key);
  });
});
