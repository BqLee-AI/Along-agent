import { describe, expect, it } from 'bun:test';
import type { ConversationRunHistoryItem, RunView, WorkspaceSummary } from '@along/contracts';
import {
  buildAdmissionMessageBody,
  canUseReminderShortcut,
  clarificationContinuationSourceId,
  conversationSendBlocked,
  compactCommand,
  isDelegatedPendingSendBody,
  isNearChatBottom,
  taskAdmission,
  selectResumeRequest,
  taskIntentFromQuery,
  taskSendEligibility,
  shouldSubmitMessage,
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

describe('explicit conversation task entry', () => {
  it('reserves compact commands and rejects arguments as ordinary messages', () => {
    expect(compactCommand('/compact')).toBe('compact');
    expect(compactCommand('  /compact  ')).toBe('compact');
    expect(compactCommand('/compact extra')).toBe('invalid');
    expect(compactCommand('please /compact')).toBeNull();
    expect(compactCommand('/compactly')).toBeNull();
  });

  it('unifies all Web admission entries on delegation/1 without fallback to legacy business', () => {
    const delegated = {
      execution: 'harness' as const,
      authorization_revision: 'delegation/1' as const,
    };
    expect(taskAdmission('chat')).toEqual(delegated);
    expect(taskAdmission('reminder')).toEqual(delegated);
    expect(taskAdmission('document')).toEqual(delegated);
    expect(taskAdmission('browser')).toEqual(delegated);
    expect(taskIntentFromQuery({ intent: 'browser' })).toBe('chat');
    expect(taskIntentFromQuery({ intent: 'reminder' })).toBe('reminder');
    expect(taskIntentFromQuery({ intent: 'document' })).toBe('document');
    expect(taskIntentFromQuery({ intent: 'harness' })).toBe('chat');
    expect(taskIntentFromQuery({ intent: ['document', 'reminder'] })).toBe('chat');
    expect(taskIntentFromQuery({})).toBe('chat');
  });

  it('determines reminder shortcut permission solely from delegation create_reminder', () => {
    expect(canUseReminderShortcut(['create_reminder'])).toBe(true);
    expect(canUseReminderShortcut(['propose_task'])).toBe(false);
    expect(canUseReminderShortcut(['create_reminder', 'propose_task'])).toBe(true);
    expect(canUseReminderShortcut([])).toBe(false);
  });

  it('supports explicit clarification continuation for time/timezone/destination/target_selection across non-browser intents', () => {
    const baseRun = {
      run_id: 'run-clarify',
      status: 'done' as const,
      authorization_revision: 'delegation/1' as const,
      goal_result: {
        status: 'blocked' as const,
        outcomes: [{ description: '创建提醒', status: 'blocked' as const, receipt_refs: [] }],
        clarification: { kind: 'timezone' as const, question: '请提供时区' },
        answer: '请提供时区',
      },
    };
    for (const kind of ['time', 'timezone', 'destination', 'target_selection'] as const) {
      const run = {
        ...baseRun,
        goal_result: {
          status: 'partial' as const,
          outcomes: [
            { description: '已完成项', status: 'achieved' as const, receipt_refs: [] },
            { description: '待补充项', status: 'blocked' as const, receipt_refs: [] },
          ],
          clarification: { kind, question: '请补充' },
          answer: '请补充',
        },
      };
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
        selectedRunId: baseRun.run_id,
        run: { ...baseRun, authorization_revision: undefined },
      }),
    ).toBeNull();
  });

  it('builds delegated admission payloads with workspace_ids, explicit clarification, and DST-only confirmed_timezone', () => {
    const key = '11111111-1111-4111-8111-111111111111';
    const cid = '22222222-2222-4222-8222-222222222222';
    const sourceRunId = '33333333-3333-4333-8333-333333333333';

    const reminderBody = buildAdmissionMessageBody({
      text: '明天上午九点提醒我交报告',
      conversationId: cid,
      intent: 'reminder',
      idempotencyKey: key,
      skill: { id: 'skill-1', revision: 2 },
      clarificationReply: false,
      clarificationSourceId: sourceRunId,
    });
    expect(reminderBody).toEqual({
      raw_text: '明天上午九点提醒我交报告',
      skill: { id: 'skill-1', revision: 2 },
      conversation_id: cid,
      confirmed_timezone: undefined,
      fold_choice: undefined,
      clarification_of_run_id: undefined,
      execution: 'harness',
      authorization_revision: 'delegation/1',
      idempotency_key: key,
    });

    const clarifiedReminderBody = buildAdmissionMessageBody({
      text: '北京时间',
      conversationId: cid,
      intent: 'reminder',
      idempotencyKey: key,
      clarificationReply: true,
      clarificationSourceId: sourceRunId,
    });
    expect(clarifiedReminderBody.clarification_of_run_id).toBe(sourceRunId);
    expect(clarifiedReminderBody.confirmed_timezone).toBeUndefined();

    const dstBody = buildAdmissionMessageBody({
      text: '2026-11-01 01:30 提醒我交报告',
      conversationId: cid,
      intent: 'reminder',
      idempotencyKey: key,
      ambiguousProposal: { timezone_id: 'America/New_York', source_run_id: sourceRunId },
      foldChoice: 'second',
    });
    expect(dstBody).toMatchObject({
      raw_text: '2026-11-01 01:30 提醒我交报告',
      confirmed_timezone: 'America/New_York',
      fold_choice: 'second',
      clarification_of_run_id: sourceRunId,
      execution: 'harness',
      authorization_revision: 'delegation/1',
    });

    const documentBody = buildAdmissionMessageBody({
      text: '整理资料并生成摘要',
      conversationId: cid,
      intent: 'document',
      workspaceId: 'managed-copy',
      idempotencyKey: key,
    });
    expect(documentBody).toMatchObject({
      execution: 'harness',
      authorization_revision: 'delegation/1',
      workspace_ids: ['managed-copy'],
    });
    expect(documentBody).not.toHaveProperty('workspace_id');
    expect(documentBody.confirmed_timezone).toBeUndefined();
  });

  it('distinguishes legacy pending-send payloads from retryable delegation/1 records', () => {
    expect(
      isDelegatedPendingSendBody({
        execution: 'harness',
        authorization_revision: 'delegation/1',
        workspace_ids: ['managed-copy'],
      }),
    ).toBe(true);
    expect(
      isDelegatedPendingSendBody({
        execution: 'business',
        raw_text: 'legacy reminder',
      }),
    ).toBe(false);
    expect(
      isDelegatedPendingSendBody({
        execution: 'harness',
        raw_text: 'legacy harness without delegation revision',
      }),
    ).toBe(false);
    expect(
      isDelegatedPendingSendBody({
        execution: 'harness',
        authorization_revision: 'delegation/1',
        workspace_id: 'legacy-single-workspace',
      }),
    ).toBe(false);
  });

  it('never applies an entry intent to a URL carrying any historical identity', () => {
    expect(taskIntentFromQuery({ intent: 'document', conversation_id: 'existing' })).toBeNull();
    expect(taskIntentFromQuery({ intent: 'reminder', run_id: 'existing' })).toBeNull();
    expect(taskIntentFromQuery({ intent: 'document', conversation_id: '' })).toBeNull();
    expect(taskIntentFromQuery({ intent: 'document', conversation_id: ['one', 'two'] })).toBeNull();
  });

  it('requires a successfully read, explicitly selected registration for documents', () => {
    expect(taskSendEligibility(documentDraft).allowed).toBe(true);
    expect(taskSendEligibility({ ...documentDraft, workspaceState: 'loading' }).allowed).toBe(
      false,
    );
    expect(taskSendEligibility({ ...documentDraft, workspaceState: 'error' }).allowed).toBe(false);
    expect(taskSendEligibility({ ...documentDraft, workspaceId: '' }).allowed).toBe(false);
    expect(
      taskSendEligibility({ ...documentDraft, workspaceId: 'not-returned-by-server' }).allowed,
    ).toBe(false);
    expect(taskSendEligibility({ ...documentDraft, workspaces: [] }).allowed).toBe(false);
    // A previous selection cannot authorize a registration that was removed on refresh.
    expect(
      taskSendEligibility({
        ...documentDraft,
        workspaces: [{ ...workspace, workspace_id: 'replacement' }],
      }).allowed,
    ).toBe(false);
  });

  it('permits a read-only registration without inventing write permission', () => {
    expect(workspace.writable_paths).toEqual([]);
    expect(taskSendEligibility(documentDraft).allowed).toBe(true);
  });

  it('allows ordinary chat without waiting for or selecting registered documents', () => {
    expect(
      taskSendEligibility({
        ...documentDraft,
        intent: 'chat',
        workspaceState: 'loading',
        workspaceId: '',
        workspaces: [],
      }).allowed,
    ).toBe(true);
    expect(
      taskSendEligibility({
        ...documentDraft,
        intent: 'chat',
        workspaceState: 'error',
        workspaceId: '',
        workspaces: [],
      }).allowed,
    ).toBe(true);
  });

  it('keeps reminders independent of document registration and requires explicit send eligibility', () => {
    expect(
      taskSendEligibility({
        ...documentDraft,
        intent: 'reminder',
        workspaceState: 'error',
        workspaceId: '',
        workspaces: [],
      }).allowed,
    ).toBe(true);
    expect(taskSendEligibility({ ...documentDraft, intent: null }).allowed).toBe(false);
    expect(taskSendEligibility({ ...documentDraft, text: ' \n\t' }).allowed).toBe(false);
    expect(taskSendEligibility({ ...documentDraft, busy: true }).allowed).toBe(false);
  });
});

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

describe('conversation continuation safety', () => {
  it('allows a new turn only after the full readable conversation is restored', () => {
    expect(conversationSendBlocked(restoredConversation)).toBe(false);
    for (const pending of [
      { busy: true },
      { reading: true },
      { ready: false },
      { readError: 'event page failed' },
      { selected: true, run: null },
      { sendUncertain: true },
      { effectsUnknown: true },
    ]) {
      expect(conversationSendBlocked({ ...restoredConversation, ...pending })).toBe(true);
    }
  });

  it('cannot bypass an older paused, suspended or running Run by selecting a completed Run', () => {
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
  });

  it('allows terminal failures and cancellations without treating them as active generation', () => {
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
});

describe('active stream reading navigation', () => {
  it('allows anchors in either direction but treats a different run, resource or origin as departure', () => {
    const run = 'https://along.example/conversations?conversation_id=one&run_id=two';
    expect(isSameReadingPage(`${run}#latest-reply`, run)).toBe(true);
    expect(isSameReadingPage(run, `${run}#latest-reply`)).toBe(true);
    expect(isSameReadingPage(`${run}#run-results`, `${run}#latest-reply`)).toBe(true);
    expect(isSameReadingPage(run.replace('run_id=two', 'run_id=three'), run)).toBe(false);
    expect(isSameReadingPage('https://along.example/tasks', run)).toBe(false);
    expect(isSameReadingPage(run.replace('along.example', 'other.example'), run)).toBe(false);
  });
});

describe('chat input and scroll policy', () => {
  it('submits Enter without stealing newlines or IME confirmation', () => {
    const enter = { key: 'Enter', shiftKey: false, isComposing: false, keyCode: 13 };
    expect(shouldSubmitMessage(enter)).toBe(true);
    expect(shouldSubmitMessage({ ...enter, shiftKey: true })).toBe(false);
    expect(shouldSubmitMessage({ ...enter, isComposing: true })).toBe(false);
    expect(shouldSubmitMessage({ ...enter, keyCode: 229 })).toBe(false);
    expect(shouldSubmitMessage({ ...enter, key: 'a' })).toBe(false);
  });

  it('does not follow a reader who drags even a few pixels away from the bottom', () => {
    expect(isNearChatBottom({ scrollHeight: 2000, scrollTop: 1400, clientHeight: 600 })).toBe(true);
    expect(isNearChatBottom({ scrollHeight: 2000, scrollTop: 1399.5, clientHeight: 600 })).toBe(
      true,
    );
    expect(isNearChatBottom({ scrollHeight: 2000, scrollTop: 1395, clientHeight: 600 })).toBe(
      false,
    );
    expect(isNearChatBottom({ scrollHeight: 2000, scrollTop: 1350, clientHeight: 600 })).toBe(
      false,
    );
    expect(isNearChatBottom({ scrollHeight: 300, scrollTop: 0, clientHeight: 600 })).toBe(true);
  });
});

describe('explicit resume identity', () => {
  it('reuses the same request for an eligible waiting point and refuses an ineligible server-owned Run', () => {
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
