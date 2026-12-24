import { afterEach, describe, expect, it } from 'bun:test';
import { act, createElement } from 'react';
import type { LocalBrowserLeaseView, RunView } from '@along/contracts';
import {
  buildAdmissionMessageBody,
  clarificationContinuationSourceId,
} from '../src/features/conversations/model/task';
import { LocalBrowserPanel } from '../src/features/conversations/view/local-browser-panel';
import { TaskComposer } from '../src/features/conversations/view/task-views';
import type { ConversationTask } from '../src/features/conversations/viewmodel/use-conversation-task';
import { createDomHarness } from './helpers/dom';
import { okEnvelope } from './helpers/envelopes';

const dom = createDomHarness();
afterEach(async () => {
  await dom.cleanup();
});

const BASE = 'http://local-browser-web.test';
const CONV_ID = '11111111-1111-4111-8111-111111111111';
const RUN_ID = '22222222-2222-4222-8222-222222222222';
const ATTEMPT_ID = '33333333-3333-4333-8333-333333333333';
const LEASE_ID = '44444444-4444-4444-8444-444444444444';
const APPROVAL_ID = '55555555-5555-4555-8555-555555555555';
const CHECKPOINT_ID = '66666666-6666-4666-8666-666666666666';
const DIGEST = 'a'.repeat(64);
const NOW = '2026-12-24T10:00:00.000Z';

function makeLease(overrides: Partial<LocalBrowserLeaseView> = {}): LocalBrowserLeaseView {
  return {
    id: LEASE_ID,
    run_id: RUN_ID,
    initial_origin: 'https://shop.example.com',
    allowed_origins: ['https://shop.example.com'],
    current_url: 'https://shop.example.com/cart',
    tab_title: '购物车',
    approval_mode: 'high_impact',
    status: 'bound',
    heartbeat_at: NOW,
    expires_at: NOW,
    revoked_at: null,
    revoke_reason: null,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

function makeRun(overrides: Partial<RunView> = {}): RunView {
  return {
    conversation_id: CONV_ID,
    run_id: RUN_ID,
    attempt_id: ATTEMPT_ID,
    attempt_no: 1,
    execution: 'harness',
    model_selection: { state: 'not_applicable' },
    execution_lifecycle: 'server-owned',
    status: 'suspended_approval',
    can_resume: false,
    local_browser_lease_id: LEASE_ID,
    waiting: {
      checkpoint_id: CHECKPOINT_ID,
      invocation_id: ATTEMPT_ID,
      approval_id: APPROVAL_ID,
      approval_kind: 'browser',
    },
    ...overrides,
  };
}

function makeMockTask(overrides: Partial<ConversationTask> = {}): ConversationTask {
  return {
    input: '',
    setInput: () => undefined,
    pendingNewsEditionId: null,
    files: [],
    fileError: null,
    fileBlockedReason: null,
    addFiles: async () => undefined,
    removeFile: () => undefined,
    storageEnabled: false,
    modelImageInput: null,
    attachments: [],
    uploadingAttachments: false,
    addAttachments: async () => undefined,
    removeAttachment: () => undefined,
    intent: 'chat',
    setIntent: () => undefined,
    browserAllowed: false,
    browserUrl: '',
    setBrowserUrl: () => undefined,
    localBrowserLeases: [],
    selectedLocalBrowserLeaseId: null,
    setSelectedLocalBrowserLeaseId: () => undefined,
    refreshLocalBrowserLeases: async () => undefined,
    decideLocalBrowser: async () => ({
      approval_id: APPROVAL_ID,
      command_id: ATTEMPT_ID,
      status: 'approved',
      decided_at: NOW,
    }),
    grantLocalBrowserOrigin: async () => makeLease(),
    revokeLocalBrowser: async () => makeLease({ status: 'revoked' }),
    workspaces: [],
    workspaceId: '',
    setWorkspaceId: () => undefined,
    skill: null,
    setSkill: () => undefined,
    availableSkills: [],
    readingSkills: false,
    skillReadError: null,
    refreshSkills: async () => undefined,
    hasAssignedSkills: false,
    workspaceState: 'ready',
    workspaceError: null,
    readWorkspaces: async () => undefined,
    openingPending: false,
    reminderAllowed: false,
    documentAllowed: false,
    events: [],
    messages: [],
    runs: [],
    wechatReceipts: new Map(),
    liveReply: false,
    liveOriginal: null,
    liveSkill: null,
    liveAttachments: [],
    run: null,
    selected: { conversationId: CONV_ID, runId: RUN_ID },
    error: null,
    readError: null,
    busy: false,
    reading: false,
    stopping: false,
    streaming: false,
    retryResume: null,
    sendUncertain: false,
    sendRetryEligible: false,
    admitting: false,
    clarificationSourceId: null,
    clarificationReply: false,
    setClarificationReply: () => undefined,
    ambiguousProposal: null,
    foldChoice: '',
    setFoldChoice: () => undefined,
    eligibility: { allowed: true, reason: null },
    active: false,
    effectsUnknown: false,
    observeEffect: () => undefined,
    transcript: new Map(),
    send: async () => undefined,
    documentResults: {},
    documentError: null,
    confirmDocument: async () => undefined,
    resume: async () => undefined,
    resumeBrowser: async () => undefined,
    controlBrowser: async () => {
      throw new Error('cloud runner must not be called for local lease');
    },
    pause: async () => undefined,
    continuePaused: async () => undefined,
    pauseBusy: false,
    compactStatus: null,
    compactBusy: false,
    compactAvailable: false,
    retryCompact: async () => undefined,
    compactRetryAllowed: false,
    refreshCompact: () => undefined,
    stop: async () => undefined,
    refresh: async () => undefined,
    leaving: false,
    setLeaving: () => undefined,
    leave: () => undefined,
    ...overrides,
  };
}

describe('P2-3 Web local browser lease admission and LocalBrowserPanel', () => {
  it('buildAdmissionMessageBody emits local_browser_lease_id cleanly and excludes conflicting fields', () => {
    const body = buildAdmissionMessageBody({
      text: '帮我填写当前页面的表单',
      conversationId: CONV_ID,
      intent: 'chat',
      idempotencyKey: 'idem-1',
      localBrowserLeaseId: LEASE_ID,
      files: [{ name: 'a.txt', text: 'ignored' }],
      skill: { id: APPROVAL_ID, revision: 1 },
      browserUrl: 'https://example.com/',
      clarificationReply: true,
      clarificationSourceId: RUN_ID,
    });
    expect(body).toEqual({
      raw_text: '帮我填写当前页面的表单',
      conversation_id: CONV_ID,
      execution: 'harness',
      authorization_revision: 'delegation/1',
      local_browser_lease_id: LEASE_ID,
      idempotency_key: 'idem-1',
    });

    expect(
      clarificationContinuationSourceId({
        intent: 'chat',
        filesCount: 0,
        selectedRunId: RUN_ID,
        localBrowserLeaseId: LEASE_ID,
        run: {
          run_id: RUN_ID,
          status: 'done',
          authorization_revision: 'delegation/1',
          goal_result: {
            status: 'blocked',
            outcomes: [{ status: 'blocked', description: 'need more info', receipt_refs: [] }],
            clarification: { kind: 'time', question: '什么时候？' },
            answer: '请补充时间',
          },
        },
      }),
    ).toBeNull();
  });

  it('TaskComposer occupies zero space when no open local leases exist and toggles selection when present', async () => {
    dom.install({ url: BASE });
    const selectedCalls: Array<string | null> = [];

    // 1. Empty leases -> picker is not rendered at all.
    await dom.mount(
      createElement(TaskComposer, {
        botName: '助手',
        task: makeMockTask({ localBrowserLeases: [] }),
      }),
    );
    expect(document.querySelector('[data-testid="local-browser-lease-picker"]')).toBeNull();

    // 2. Active open lease -> renders toggle chip and selects/deselects lease ID.
    const openLease = makeLease({ status: 'open', run_id: null });
    await dom.mount(
      createElement(TaskComposer, {
        botName: '助手',
        task: makeMockTask({
          localBrowserLeases: [openLease],
          selectedLocalBrowserLeaseId: null,
          setSelectedLocalBrowserLeaseId: (id) => selectedCalls.push(id),
        }),
      }),
    );
    const chip = document.querySelector<HTMLButtonElement>(
      `[data-testid="local-browser-lease-chip-${LEASE_ID}"]`,
    );
    expect(chip).not.toBeNull();
    expect(chip?.textContent).toContain('shop.example.com');
    expect(chip?.textContent).toContain('购物车');
    await act(async () => {
      chip?.click();
    });
    expect(selectedCalls).toEqual([LEASE_ID]);
  });

  it('LocalBrowserPanel handles cross-origin grant, one-click approve+resume, no auto-resume on reload, and stop control', async () => {
    const callOrder: string[] = [];
    const grantedOrigins: string[] = [];
    const resumeCalls: Array<{ checkpointId: string; approvalId: string }> = [];
    const revokeReasons: Array<string | undefined> = [];
    let stopCalls = 0;

    let currentLease = makeLease({
      blocked_origin: 'https://pay.example.org',
      pending_action: {
        approval_id: APPROVAL_ID,
        digest: DIGEST,
        action_type: 'click',
        summary: '点击「提交订单」按钮',
        target_label: '提交订单',
        target_url: 'https://shop.example.com/checkout',
        risk_reason: 'irreversible_submit',
        status: 'pending',
      },
    });

    dom.install({
      url: BASE,
      fetch: async (input: RequestInfo | URL) => {
        const { pathname } = new URL(String(input), BASE);
        if (pathname === `/api/v1/local-browser/leases/${LEASE_ID}`) {
          return okEnvelope(currentLease);
        }
        throw new Error(`Unexpected fetch: ${pathname}`);
      },
    });

    const task = makeMockTask({
      run: makeRun(),
      grantLocalBrowserOrigin: async (_leaseId, origin) => {
        grantedOrigins.push(origin);
        currentLease = {
          ...currentLease,
          allowed_origins: [...currentLease.allowed_origins, origin],
          blocked_origin: undefined,
        };
        return currentLease;
      },
      decideLocalBrowser: async (_leaseId, approvalId, input) => {
        callOrder.push(`decide:${approvalId}:${input.decision}`);
        currentLease = {
          ...currentLease,
          pending_action: { ...currentLease.pending_action!, status: 'approved' },
        };
        return {
          approval_id: approvalId,
          command_id: ATTEMPT_ID,
          status: 'approved',
          decided_at: NOW,
        };
      },
      resumeBrowser: async (_target, checkpointId, approvalId) => {
        callOrder.push(`resume:${checkpointId}:${approvalId}`);
        resumeCalls.push({ checkpointId, approvalId });
      },
      revokeLocalBrowser: async (_leaseId, reason) => {
        revokeReasons.push(reason);
        currentLease = { ...currentLease, status: 'revoked' };
        return currentLease;
      },
      stop: async () => {
        stopCalls++;
      },
    });

    await dom.mount(createElement(LocalBrowserPanel, { task, runId: RUN_ID, leaseId: LEASE_ID }));
    await act(async () => {
      await Promise.resolve();
    });

    // Status, cross-origin banner, and pending action summary render cleanly.
    expect(document.querySelector('[data-testid="local-browser-panel"]')?.textContent).toContain(
      'https://shop.example.com',
    );
    expect(
      document.querySelector('[data-testid="local-browser-pending-action"]')?.textContent,
    ).toContain('点击「提交订单」按钮');

    // 1. Grant cross-origin.
    const grantBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="local-browser-grant-origin"]',
    );
    expect(grantBtn).not.toBeNull();
    await act(async () => {
      grantBtn?.click();
    });
    expect(grantedOrigins).toEqual(['https://pay.example.org']);

    // 2. Click 「批准并继续」 -> calls decide first, then resumeBrowser with exact checkpoint & approval_id.
    const approveBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="local-browser-approve"]',
    );
    expect(approveBtn?.textContent).toBe('批准并继续');
    await act(async () => {
      approveBtn?.click();
    });
    expect(callOrder).toEqual([
      `decide:${APPROVAL_ID}:approve`,
      `resume:${CHECKPOINT_ID}:${APPROVAL_ID}`,
    ]);
    expect(resumeCalls).toEqual([{ checkpointId: CHECKPOINT_ID, approvalId: APPROVAL_ID }]);

    // 3. Reloading when already approved NEVER auto-dispatches resumeBrowser; exposes manual button only.
    resumeCalls.length = 0;
    await dom.mount(
      createElement(LocalBrowserPanel, {
        task: { ...task, run: makeRun({ can_resume: true }) },
        runId: RUN_ID,
        leaseId: LEASE_ID,
      }),
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(resumeCalls).toHaveLength(0);
    const manualResumeBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="local-browser-manual-resume"]',
    );
    expect(manualResumeBtn?.textContent).toBe('继续原浏览器任务');

    // 4. Clicking 「停止控制」 calls revokeLocalBrowser and stop().
    const stopBtn = document.querySelector<HTMLButtonElement>('[data-testid="local-browser-stop"]');
    await act(async () => {
      stopBtn?.click();
    });
    expect(revokeReasons).toEqual(['web_user_stopped']);
    expect(stopCalls).toBe(1);
  });
});
