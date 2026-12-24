import type { ResumeRequest } from './conversation-run';
import type {
  ChatFile,
  ConversationRunHistoryItem,
  RunView,
  WorkspaceSummary,
} from '@along/contracts';

/** A manual retry keeps its original key while the same waiting point remains eligible. */
export function selectResumeRequest(
  run: Pick<RunView, 'execution_lifecycle' | 'can_resume' | 'waiting' | 'status'>,
  previous: ResumeRequest | null,
): ResumeRequest | null {
  if (run.execution_lifecycle === 'server-owned' && !run.can_resume) return null;
  if (run.can_resume && run.waiting) {
    return previous?.checkpoint_id === run.waiting.checkpoint_id
      ? previous
      : { checkpoint_id: run.waiting.checkpoint_id, idempotency_key: crypto.randomUUID() };
  }
  return previous && ['running', 'suspended_approval'].includes(run.status) ? previous : null;
}

export type TaskIntent = 'chat' | 'reminder' | 'document' | 'browser';
/** Compact is a control command, including malformed arguments, never a message. */
export function compactCommand(text: string): 'compact' | 'invalid' | null {
  const value = text.trim();
  if (value === '/compact') return 'compact';
  return /^\/compact(?:\s|$)/.test(value) ? 'invalid' : null;
}

export function taskIntentFromQuery(query: {
  intent?: string | string[];
  conversation_id?: string | string[];
  run_id?: string | string[];
}): TaskIntent | null {
  if (query.conversation_id !== undefined || query.run_id !== undefined) return null;
  return query.intent === 'reminder' || query.intent === 'document' ? query.intent : 'chat';
}

// All Web admission entries use unified harness + delegation/1.
export function taskAdmission(intent: TaskIntent): {
  execution: 'harness';
  authorization_revision: 'delegation/1';
} {
  switch (intent) {
    case 'chat':
    case 'reminder':
    case 'document':
    case 'browser':
      return { execution: 'harness', authorization_revision: 'delegation/1' };
  }
}

/** Reminder shortcut eligibility follows delegation/1 create_reminder, never legacy propose_task. */
export function canUseReminderShortcut(toolIds: readonly string[]): boolean {
  return toolIds.includes('create_reminder');
}

/** Idle shortcut scope denial shared by hook eligibility and composer display. */
export function taskScopeBlockedReason({
  intent,
  reminderAllowed,
  documentAllowed,
}: {
  intent: TaskIntent | null;
  reminderAllowed: boolean;
  documentAllowed: boolean;
}): string | null {
  if (intent === 'reminder' && !reminderAllowed) return '此 Bot 未获准创建提醒。';
  if (intent === 'document' && !documentAllowed) return '此 Bot 没有获准使用已登记资料。';
  return null;
}

const clarificationContinuationKinds = new Set([
  'time',
  'timezone',
  'destination',
  'target_selection',
]);

/**
 * Only an explicit user choice links a follow-up to a completed delegation/1 Run waiting on
 * clarification; ordinary new requests stay unlinked.
 */
export function clarificationContinuationSourceId({
  intent,
  filesCount,
  selectedRunId,
  run,
  localBrowserLeaseId = null,
}: {
  intent: TaskIntent;
  filesCount: number;
  selectedRunId: string | null | undefined;
  run: Pick<RunView, 'run_id' | 'status' | 'authorization_revision' | 'goal_result'> | null;
  localBrowserLeaseId?: string | null;
}): string | null {
  const kind = run?.goal_result?.clarification?.kind;
  return filesCount === 0 &&
    intent !== 'browser' &&
    !localBrowserLeaseId &&
    Boolean(selectedRunId) &&
    selectedRunId === run?.run_id &&
    run?.status === 'done' &&
    run.authorization_revision === 'delegation/1' &&
    (run.goal_result?.status === 'blocked' || run.goal_result?.status === 'partial') &&
    typeof kind === 'string' &&
    clarificationContinuationKinds.has(kind)
    ? run.run_id
    : null;
}

/**
 * Pending sends restored from sessionStorage across versions can only be retried with the same
 * idempotency key when their frozen payload already conforms to delegation/1 without legacy
 * singular workspace_id.
 */
export function isDelegatedPendingSendBody(body: Record<string, unknown>): boolean {
  return (
    body.execution === 'harness' &&
    body.authorization_revision === 'delegation/1' &&
    !Object.prototype.hasOwnProperty.call(body, 'workspace_id')
  );
}

/** Builds the exact POST /api/v1/conversations/messages admission payload for Web entries. */
export function buildAdmissionMessageBody({
  text,
  conversationId,
  intent,
  idempotencyKey,
  files = [],
  attachmentIds = [],
  skill = null,
  pendingNewsEditionId = null,
  workspaceId = '',
  browserUrl = null,
  localBrowserLeaseId = null,
  ambiguousProposal = null,
  foldChoice = '',
  clarificationReply = false,
  clarificationSourceId = null,
}: {
  text: string;
  conversationId: string;
  intent: TaskIntent;
  idempotencyKey: string;
  files?: readonly ChatFile[];
  attachmentIds?: readonly string[];
  skill?: { id: string; revision: number } | null;
  pendingNewsEditionId?: string | null;
  workspaceId?: string;
  browserUrl?: string | null;
  localBrowserLeaseId?: string | null;
  ambiguousProposal?: { timezone_id: string; source_run_id: string } | null;
  foldChoice?: 'first' | 'second' | '';
  clarificationReply?: boolean;
  clarificationSourceId?: string | null;
}): Record<string, unknown> {
  if (localBrowserLeaseId) {
    // Local single-tab lease runs are mutually exclusive with cloud browser_use, files,
    // attachments, skills, news editions, workspaces, and clarification continuations.
    return {
      raw_text: text,
      conversation_id: conversationId,
      ...taskAdmission('browser'),
      local_browser_lease_id: localBrowserLeaseId,
      idempotency_key: idempotencyKey,
    };
  }
  return {
    raw_text: text,
    ...(attachmentIds.length
      ? { attachment_ids: [...attachmentIds] }
      : files.length
        ? { files }
        : {}),
    ...(skill ? { skill: { id: skill.id, revision: skill.revision } } : {}),
    conversation_id: conversationId,
    ...(pendingNewsEditionId ? { news_edition_id: pendingNewsEditionId } : {}),
    // Only DST fold disambiguation carries confirmed_timezone; ordinary sends rely on profile prefs.
    confirmed_timezone: ambiguousProposal?.timezone_id,
    fold_choice: ambiguousProposal ? foldChoice : undefined,
    clarification_of_run_id:
      ambiguousProposal?.source_run_id ??
      (clarificationReply && clarificationSourceId ? clarificationSourceId : undefined),
    ...taskAdmission(intent),
    ...(browserUrl ? { browser_use: { url: browserUrl } } : {}),
    ...(intent === 'document' ? { workspace_ids: [workspaceId] } : {}),
    idempotency_key: idempotencyKey,
  };
}

export function taskSendEligibility({
  intent,
  text,
  busy,
  workspaceState,
  workspaceId,
  workspaces,
}: {
  intent: TaskIntent | null;
  text: string;
  busy: boolean;
  workspaceState: 'loading' | 'ready' | 'error';
  workspaceId: string;
  workspaces: readonly WorkspaceSummary[];
}): { allowed: boolean; reason: string | null } {
  if (busy) return { allowed: false, reason: '当前操作尚未结束，请先核实原运行。' };
  if (!intent) return { allowed: false, reason: '正在恢复会话，请稍候。' };
  if (intent === 'document') {
    if (workspaceState !== 'ready')
      return { allowed: false, reason: '资料范围尚未成功读取，不能开始处理。' };
    if (!workspaces.length)
      return { allowed: false, reason: '没有可选登记，请按账户中的本机维护说明配置。' };
    if (!workspaces.some((workspace) => workspace.workspace_id === workspaceId))
      return { allowed: false, reason: '请显式选择读取成功的资料登记。' };
  }
  if (!text.trim()) return { allowed: false, reason: '请填写完整任务原话。' };
  return { allowed: true, reason: null };
}

export function conversationSendBlocked({
  busy,
  reading,
  readError,
  ready,
  selected,
  run,
  runs,
  sendUncertain,
  effectsUnknown,
}: {
  busy: boolean;
  reading: boolean;
  readError: string | null;
  ready: boolean;
  selected: boolean;
  run: RunView | null;
  runs: readonly ConversationRunHistoryItem[];
  sendUncertain: boolean;
  effectsUnknown: boolean;
}): boolean {
  return (
    busy ||
    reading ||
    Boolean(readError) ||
    !ready ||
    sendUncertain ||
    effectsUnknown ||
    (selected && !run) ||
    run?.status === 'running' ||
    run?.status === 'suspended_approval' ||
    run?.status === 'paused' ||
    runs.some(
      (item) =>
        item.status === 'running' ||
        item.status === 'suspended_approval' ||
        item.status === 'paused',
    )
  );
}

export function shouldSubmitMessage({
  key,
  shiftKey,
  isComposing,
  keyCode,
}: {
  key: string;
  shiftKey: boolean;
  isComposing: boolean;
  keyCode?: number;
}): boolean {
  // Safari may finish composition before its Enter keydown, retaining keyCode 229.
  return key === 'Enter' && !shiftKey && !isComposing && keyCode !== 229;
}

export function isNearChatBottom({
  scrollHeight,
  scrollTop,
  clientHeight,
}: {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
}): boolean {
  // Scroll offsets can be fractional while the two heights are rounded.
  return scrollHeight - scrollTop - clientHeight <= 1;
}
