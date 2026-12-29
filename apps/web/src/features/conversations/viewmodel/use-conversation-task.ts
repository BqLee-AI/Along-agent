'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChatFilesSchema,
  encodeChatMessage,
  SkillSelectionSchema,
  type ChatFile,
  type ModelSelection,
  type RunView,
} from '@along/contracts';
import type { ThreadEvent } from '@along/stream-protocol';
import { z } from 'zod';
import { MeSchema, type Me } from '@/shared/session/identity';
import { ApiReadError, readEnvelope } from '@/shared/http/client';
import { api } from '@/shared/http/eden';
import { useHistoryPage } from '@/shared/http/use-page';
import {
  readBotSkills,
  skillAdmissionConflict,
  skillCatalogChanged,
} from '@/features/skills/model/skill';
import {
  modelAdmissionConflict,
  modelAdmissionConflictMessage,
} from '@/features/model-settings/model/model-readiness';
import {
  collectRunTranscripts,
  consumeThreadStream,
  postRunStream,
  readRun,
  type ResumeRequest,
  type RunTranscript,
} from '@/features/conversations/model/conversation-run';
import {
  buildAdmissionMessageBody,
  canUseReminderShortcut,
  clarificationContinuationSourceId,
  compactCommand,
  conversationSendBlocked,
  isDelegatedPendingSendBody,
  taskScopeBlockedReason,
  taskSendEligibility,
  type TaskIntent,
} from '@/features/conversations/model/task';
import { useConversationApprovalResults } from '@/features/approvals/viewmodel/use-conversation-approval-results';
import { browserStartUrl, browserToolId } from '../model/browser-task';
import type { StagedChatAttachment } from '../model/chat-attachments';
import { extractMissingPermissionRejection } from '../view/bot-permission-guide';
import {
  PendingSendSchema,
  type AmbiguousProposal,
  type ChosenSkill,
  type ConversationIdentity,
  type ConversationTask,
  type ConversationTaskError,
  type ConversationTaskRefs,
  type PendingSendRecord,
} from './conversation-task-types';
import { useBrowserEnabled } from './use-browser-enabled';
import { useConversationAttachments } from './use-conversation-attachments';
import { useConversationCompact } from './use-conversation-compact';
import { useConversationComposer } from './use-conversation-composer';
import { useConversationFollow } from './use-conversation-follow';
import { useConversationHistoryLoader } from './use-conversation-history-loader';
import { useConversationNavigationGuard } from './use-conversation-navigation-guard';
import { useConversationPolls } from './use-conversation-polls';
import { useConversationRunActions } from './use-conversation-run-actions';
import { useMultimodalCapabilities } from './use-multimodal-capabilities';
import { useWorkspaceRegistration } from './use-workspace-registration';

export type { ConversationTask } from './conversation-task-types';

const r = <T>(current: T) => ({ current });

function createTaskRefs(
  conversationId: string,
  selected: ConversationIdentity | null,
): ConversationTaskRefs {
  return {
    mounted: r(false),
    conversation: r(conversationId),
    selected: r(selected),
    selectionVersion: r(0),
    me: r<Me | null>(null),
    busy: r(false),
    stop: r(false),
    pauseAction: r(false),
    unknown: r(false),
    pauseController: r<AbortController | null>(null),
    stream: r<AbortController | null>(null),
    follow: r<AbortController | null>(null),
    followed: r<string | null>(null),
    read: r<AbortController | null>(null),
    admissionRead: r<AbortController | null>(null),
    receiptPoll: r<AbortController | null>(null),
    cancel: r<AbortController | null>(null),
    send: r<AbortController | null>(null),
    reminderController: r<AbortController | null>(null),
    pendingSend: r<PendingSendRecord | null>(null),
    pendingStorage: r<string | null>(null),
    cursors: r(new Map<string, number>()),
    events: r<ThreadEvent[]>([]),
  };
}

function abortTaskRequests(refs: ConversationTaskRefs, includeFollow = false) {
  const controllers = [
    refs.stream,
    refs.read,
    refs.admissionRead,
    refs.receiptPoll,
    refs.cancel,
    refs.pauseController,
    refs.send,
    refs.reminderController,
  ];
  for (const ctrl of controllers) ctrl.current?.abort();
  refs.stream.current = null;
  if (includeFollow) refs.follow.current?.abort();
}

function sameRunIdentity(
  actual: { conversation_id: string; run_id: string },
  expected: ConversationIdentity,
) {
  return actual.conversation_id === expected.conversationId && actual.run_id === expected.runId;
}

function classifyStreamFailure(
  failure: unknown,
  isSend: boolean,
): { error: ConversationTaskError; rejected: boolean } {
  const skillConflict = isSend && skillAdmissionConflict(failure);
  const modelConflict = isSend ? modelAdmissionConflict(failure) : null;
  const missingPermissions = isSend ? extractMissingPermissionRejection(failure) : null;
  const rejected =
    skillConflict ||
    modelConflict !== null ||
    missingPermissions !== null ||
    (failure instanceof ApiReadError &&
      ([400, 401, 403, 404, 422].includes(failure.status) ||
        (failure.status === 503 && failure.code === 'NOT_READY')));
  const error: ConversationTaskError = modelConflict
    ? { modelConflictKind: modelConflict }
    : missingPermissions
      ? {
          missingPermissions,
          message: `当前 Bot 尚未开启「${missingPermissions.map((item) => item.label).join('、')}」权限，原请求未被接受；可前往 Bot 设置开启后再试。`,
        }
      : `${failure instanceof Error ? failure.message : '连接中断。'}${skillConflict ? ' 原请求未被接受；请刷新技能、改选版本，或选择不使用技能后再发送。' : rejected ? ' 原请求未被接受；请核对输入、权限或资源后明确提交。' : ' 请读取原运行事实；连接中断不等于完成或取消。'}`;
  return { error, rejected };
}

function resolveTaskError(error: ConversationTaskError) {
  if (!error || typeof error !== 'object')
    return { error, modelConflictKind: null, missingPermissionsRejection: null };
  if ('modelConflictKind' in error)
    return {
      error: modelAdmissionConflictMessage(error.modelConflictKind),
      modelConflictKind: error.modelConflictKind,
      missingPermissionsRejection: null,
    };
  return {
    error: error.message,
    modelConflictKind: null,
    missingPermissionsRejection: error.missingPermissions,
  };
}

function matchesDraft(
  input: string,
  files: readonly ChatFile[],
  attachments: readonly StagedChatAttachment[],
  submittedText: string,
  sentFiles: readonly ChatFile[],
  sentAttachmentIds: readonly string[],
) {
  return (
    input === submittedText &&
    files.length === sentFiles.length &&
    files.every((f, i) => f.name === sentFiles[i]?.name && f.text === sentFiles[i]?.text) &&
    attachments.length === sentAttachmentIds.length &&
    attachments.every((item, i) => item.objectId === sentAttachmentIds[i])
  );
}

const terminalStreamEvents = new Set([
  'approval_required',
  'thread.completed',
  'thread.failed',
  'thread.cancelled',
]);

async function readAvailableSkills(botId: string, signal: AbortSignal) {
  return { items: botId ? await readBotSkills(botId, signal) : [], nextCursor: null };
}

export function useConversationTask({
  botId,
  conversationId,
  runId = null,
  initialIntent = 'chat',
  newsEditionId,
  toolIds,
  workspaceIds,
  skillIds,
  modelSelection,
  onMessageAdmitted,
}: {
  botId: string;
  conversationId: string;
  runId?: string | null;
  initialIntent?: TaskIntent | null;
  newsEditionId?: string;
  toolIds: readonly string[];
  workspaceIds: readonly string[];
  skillIds?: readonly string[];
  modelSelection?: ModelSelection | null;
  onMessageAdmitted?: () => void;
}): ConversationTask {
  const onMessageAdmittedRef = useRef(onMessageAdmitted);
  onMessageAdmittedRef.current = onMessageAdmitted;

  const { input, setInput, intent, setIntent, workspaceId, setWorkspaceId } =
    useConversationComposer(initialIntent);
  const [skill, setSkill] = useState<ChosenSkill | null>(null);
  const availableSkillTarget = skillIds?.length ? JSON.stringify([botId, ...skillIds]) : '';
  const skillChoices = useCallback(
    (_cursor: string | null, signal: AbortSignal) =>
      readAvailableSkills(availableSkillTarget ? botId : '', signal),
    [availableSkillTarget, botId],
  );
  const skillPage = useHistoryPage(availableSkillTarget, skillChoices);
  const currentSkillPage = skillPage.state.target === availableSkillTarget ? skillPage.state : null;
  const readSkillChoices = skillPage.read;
  useEffect(() => {
    if (!availableSkillTarget) return;
    const refreshSkills = () => void readSkillChoices(true);
    window.addEventListener(skillCatalogChanged, refreshSkills);
    return () => window.removeEventListener(skillCatalogChanged, refreshSkills);
  }, [availableSkillTarget, readSkillChoices]);

  const reminderAllowed = canUseReminderShortcut(toolIds);
  const documentAllowed =
    workspaceIds.length > 0 && toolIds.some((tool) => tool.startsWith('workspace_'));
  const browserAllowed = useBrowserEnabled(toolIds.includes(browserToolId));
  const { storageEnabled, modelImageInput } = useMultimodalCapabilities(modelSelection, true);
  const [browserUrl, setBrowserUrl] = useState('');
  const [admitting, setAdmitting] = useState(false);
  const [clarificationDismissedFor, setClarificationDismissedFor] = useState<string | null>(null);

  const {
    workspaces: registered,
    workspaceState,
    workspaceError,
    readWorkspaces,
  } = useWorkspaceRegistration(intent, setWorkspaceId, workspaceIds);
  const workspaces = registered.filter((w) => workspaceIds.includes(w.workspace_id));

  const [newsAdmitted, setNewsAdmitted] = useState(false);
  const [liveReply, setLiveReply] = useState(false);
  const [liveOriginal, setLiveOriginal] = useState<string | null>(null);
  const [liveSkill, setLiveSkill] = useState<ChosenSkill | null>(null);
  const [run, setRun] = useState<RunView | null>(null);
  const [selected, setSelected] = useState<ConversationIdentity | null>(
    runId ? { conversationId, runId } : null,
  );
  // Store the rejection instead of a second flag that could survive a later unrelated error.
  const [error, setError] = useState<ConversationTaskError>(null);
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [pauseBusy, setPauseBusy] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [retryResume, setRetryResume] = useState<ResumeRequest | null>(null);
  const [sendUncertain, setSendUncertain] = useState(false);
  const [sendRetryEligible, setSendRetryEligible] = useState(false);
  const [ambiguousProposal, setAmbiguousProposal] = useState<AmbiguousProposal | null>(null);
  const [foldChoice, setFoldChoice] = useState<'first' | 'second' | ''>('');
  const [leaving, setLeaving] = useState(false);
  const [followGeneration, setFollowGeneration] = useState(0);

  const {
    documentResults,
    setDocumentResults,
    documentError,
    setDocumentError,
    resetApprovalResults,
  } = useConversationApprovalResults();

  const leaveAction = useRef<(() => void) | null>(null);
  const leaveAllowed = useRef(false);
  const [refs] = useState<ConversationTaskRefs>(() => createTaskRefs(conversationId, selected));

  async function loadMe(signal?: AbortSignal) {
    if (refs.me.current) return refs.me.current;
    const me = MeSchema.parse(await readEnvelope(await api.api.v1.me.get({ fetch: { signal } })));
    if (refs.mounted.current && !signal?.aborted) refs.me.current = me;
    return me;
  }

  function clearAmbiguous() {
    setAmbiguousProposal(null);
    setFoldChoice('');
  }

  const pendingNewsEditionIdRef = useRef<string | null>(null);
  const attachmentsState = useConversationAttachments({
    refs,
    input,
    intent,
    setIntent,
    storageEnabled,
    pendingNewsEditionIdRef,
    sendUncertain,
    loadMe,
    clearAmbiguous,
  });

  const history = useConversationHistoryLoader({
    refs,
    conversationId,
    setSelected,
    setRun,
    setError,
    setLiveReply,
    setLiveOriginal,
    setLiveSkill,
    setRetryResume,
    setSendUncertain,
    setSendRetryEligible,
    setAmbiguousProposal,
    setFoldChoice,
    replaceLiveAttachments: attachmentsState.replaceLiveAttachments,
  });

  const pendingNewsEditionId =
    newsEditionId &&
    history.historyReady &&
    !newsAdmitted &&
    !history.messages.length &&
    !history.runs.length
      ? newsEditionId
      : null;
  pendingNewsEditionIdRef.current = pendingNewsEditionId;

  function clearLiveTurn(includeSkill = false) {
    setLiveReply(false);
    setLiveOriginal(null);
    if (includeSkill) setLiveSkill(null);
    attachmentsState.replaceLiveAttachments([]);
  }

  async function stream(
    url: string,
    body: object,
    text?: string,
    idempotencyKey?: string,
    onAdmitted?: () => void,
    rejectedRunId: string | null = null,
  ) {
    const request = new AbortController();
    refs.follow.current?.abort();
    refs.followed.current = null;
    refs.stream.current = request;
    const version = refs.selectionVersion.current;
    const isCurrent = () =>
      refs.mounted.current && !request.signal.aborted && version === refs.selectionVersion.current;
    setStreaming(true);
    setLiveReply(true);
    setLiveOriginal(text ?? null);
    setLiveSkill(null);
    let expectedEof = false;
    leaveAllowed.current = false;
    try {
      const me = await loadMe(request.signal);
      if (!isCurrent()) return;
      const response = await postRunStream(
        url,
        body,
        me.csrf_token,
        request.signal,
        idempotencyKey,
      );
      if (
        response.ok &&
        response.headers.get('content-type')?.startsWith('text/event-stream') &&
        isCurrent()
      )
        onAdmitted?.();
      if (idempotencyKey && response.ok && refs.selected.current) {
        const target = refs.selected.current;
        const current = await readRun(target.conversationId, target.runId, request.signal);
        if (!sameRunIdentity(current, target)) throw new Error('运行身份不匹配。');
        if (refs.mounted.current && version === refs.selectionVersion.current) setRun(current);
      }
      await consumeThreadStream(response, (event) => {
        if (
          idempotencyKey &&
          refs.selected.current &&
          !sameRunIdentity(event.payload, refs.selected.current)
        )
          throw new Error('继续事件与原运行不匹配。');
        if (isCurrent()) {
          if (terminalStreamEvents.has(event.type)) expectedEof = true;
          history.acceptEvent(event, text);
        }
      });
      if (!request.signal.aborted && !expectedEof) {
        const target = refs.selected.current;
        const current =
          target && (await readRun(target.conversationId, target.runId, request.signal));
        if (!current || !target || !sameRunIdentity(current, target) || current.status !== 'paused')
          throw new Error('执行连接提前结束，未收到终态或挂起状态。');
      }
    } catch (failure) {
      if (isCurrent()) {
        const { error: nextError, rejected } = classifyStreamFailure(failure, text !== undefined);
        setError(nextError);
        if (text !== undefined && !refs.selected.current) {
          setSendUncertain(!rejected);
          if (rejected) {
            refs.pendingSend.current = null;
            if (refs.pendingStorage.current) sessionStorage.removeItem(refs.pendingStorage.current);
            refs.pendingStorage.current = null;
            setSendRetryEligible(false);
            if (rejectedRunId) {
              refs.selected.current = {
                conversationId: refs.conversation.current,
                runId: rejectedRunId,
              };
              setSelected(refs.selected.current);
            }
            clearLiveTurn();
          }
        }
      }
    } finally {
      if (refs.mounted.current && version === refs.selectionVersion.current) {
        if (refs.stream.current === request) refs.stream.current = null;
        setStreaming(false);
        setLeaving(false);
        leaveAction.current = null;
        // A normal suspended-approval EOF is not a cancellation receipt.
        await history.refresh();
      }
    }
  }

  const compactState = useConversationCompact({
    refs,
    conversationId,
    run,
    streaming,
    stopping,
    pauseBusy,
    sendUncertain,
    effectsUnknown: history.effectsUnknown,
    loadMe,
    setInput,
    setError,
    refresh: history.refresh,
  });

  const actions = useConversationRunActions({
    refs,
    run,
    retryResume,
    setRetryResume,
    setRun,
    setError,
    setBusy,
    setStopping,
    setPauseBusy,
    setDocumentResults,
    setDocumentError,
    loadMe,
    recordWechatReceipts: history.recordWechatReceipts,
    stream,
    refresh: history.refresh,
  });

  const active = conversationSendBlocked({
    busy:
      busy ||
      stopping ||
      Boolean(compactState.compactStatus && compactState.compactStatus.phase !== 'done'),
    reading: history.reading,
    readError: history.readError,
    ready: history.historyReady,
    selected: Boolean(selected),
    run,
    runs: history.runs,
    sendUncertain,
    effectsUnknown: history.effectsUnknown,
  });
  const clarificationSourceId = clarificationContinuationSourceId({
    intent,
    filesCount: attachmentsState.files.length + attachmentsState.attachments.length,
    selectedRunId: selected?.runId,
    run,
  });
  const clarificationReply =
    clarificationSourceId !== null &&
    clarificationSourceId !== clarificationDismissedFor &&
    !pendingNewsEditionId;
  const browserUrlForAdmission = intent === 'browser' ? browserStartUrl(browserUrl) : null;
  const browserBlockedReason =
    intent !== 'browser'
      ? null
      : !browserAllowed
        ? '此部署或 Bot 未启用浏览器任务。'
        : !browserUrlForAdmission
          ? '请输入公开 HTTPS 地址（不含登录凭据，使用默认端口）。'
          : attachmentsState.hasAnyFiles || skill || pendingNewsEditionId || ambiguousProposal
            ? '浏览器任务不能同时附带文件、技能、简报或补充原任务。'
            : null;
  const blockedBeforeAdmission =
    attachmentsState.fileBlockedReason ??
    taskScopeBlockedReason({ intent, reminderAllowed, documentAllowed }) ??
    browserBlockedReason ??
    (intent === 'document' && attachmentsState.hasAnyFiles
      ? '使用已登记资料时不能同时附带本地文件或附件，请先移除附件或切换到普通对话。'
      : null) ??
    (pendingNewsEditionId && (intent !== 'chat' || attachmentsState.hasAnyFiles)
      ? '附上新闻简报的首条消息需要使用普通对话，且不能添加本地文件或附件。'
      : null);
  const eligibility = blockedBeforeAdmission
    ? { allowed: false, reason: blockedBeforeAdmission }
    : taskSendEligibility({
        intent,
        text: ambiguousProposal?.raw_text ?? input,
        busy: active,
        workspaceState,
        workspaceId,
        workspaces,
      });

  async function send(retry = false) {
    const command = compactCommand(retry ? (refs.pendingSend.current?.text ?? '') : input);
    if (command && intent === 'browser' && !retry) {
      setError('请切换到普通对话后再使用 /compact。');
      return;
    }
    if (command && attachmentsState.hasAnyFiles && !retry) {
      attachmentsState.setFileError({ message: '请移除附件后再使用 /compact。' });
      return;
    }
    if (command) {
      if (retry || command === 'invalid') setError('/compact 不接受参数，也不能作为普通消息重试。');
      else await compactState.compact();
      return;
    }
    if (
      refs.busy.current ||
      refs.unknown.current ||
      (!retry && !eligibility.allowed) ||
      (retry &&
        (!refs.pendingSend.current ||
          !isDelegatedPendingSendBody(refs.pendingSend.current.body))) ||
      (ambiguousProposal && !foldChoice)
    )
      return;
    const cid = refs.conversation.current;
    refs.busy.current = true;
    setAdmitting(true);
    setBusy(true);
    setError(null);
    const authentication = new AbortController();
    refs.send.current = authentication;
    try {
      let pending = retry ? refs.pendingSend.current : null;
      if (!pending) {
        // Keep pre-send /me verification so expired sessions fail before persisting a pending send.
        await loadMe(authentication.signal);
        if (!refs.mounted.current || authentication.signal.aborted) return;
        const text = ambiguousProposal?.raw_text ?? input;
        pending = {
          text,
          ...(skill ? { skillName: skill.name } : {}),
          body: buildAdmissionMessageBody({
            text,
            conversationId: cid,
            intent,
            idempotencyKey: crypto.randomUUID(),
            files: attachmentsState.files,
            attachmentIds: attachmentsState.attachments.map((item) => item.objectId),
            skill,
            pendingNewsEditionId,
            workspaceId,
            browserUrl: browserUrlForAdmission,
            ambiguousProposal,
            foldChoice,
            clarificationReply,
            clarificationSourceId,
          }),
        };
        refs.pendingSend.current = pending;
        setSendRetryEligible(true);
      }
      const storageKey = `conversation-send:${cid}`;
      sessionStorage.setItem(storageKey, JSON.stringify(pending));
      refs.pendingStorage.current = storageKey;
      refs.selectionVersion.current++;
      refs.read.current?.abort();
      refs.receiptPoll.current?.abort();
      // A fresh admission must select its own Run. Restore the URL-selected Run
      // only on definitive rejection, including when a same-key retry is rejected.
      refs.selected.current = null;
      setSelected(null);
      setRun(null);
      history.setReadError(null);
      history.setReading(false);
      setRetryResume(null);
      setAmbiguousProposal(null);
      setSendUncertain(false);
      const submittedText = pending.text;
      const submittedNews = Boolean(pending.body.news_edition_id);
      // Keep the submitted draft intact until the server accepts the request.
      const sentFiles = ChatFilesSchema.safeParse(pending.body.files).data ?? [];
      const submittedSkill = SkillSelectionSchema.safeParse(pending.body.skill).data;
      const sentAttachmentIds =
        z.array(z.string().uuid()).safeParse(pending.body.attachment_ids).data ?? [];
      const submittedAttachmentsSnapshot = attachmentsState.attachments.slice();
      const sameDraft = matchesDraft(
        input,
        attachmentsState.files,
        attachmentsState.attachments,
        submittedText,
        sentFiles,
        sentAttachmentIds,
      );
      await stream(
        '/api/v1/conversations/messages',
        pending.body,
        encodeChatMessage(submittedText, sentFiles),
        undefined,
        () => {
          if (submittedNews) setNewsAdmitted(true);
          if (pending.body.browser_use) {
            setBrowserUrl('');
            setIntent('chat');
          }
          if (submittedSkill && pending.skillName) {
            setLiveSkill({ ...submittedSkill, name: pending.skillName });
            setSkill((c) =>
              c?.id === submittedSkill.id && c.revision === submittedSkill.revision ? null : c,
            );
          }
          if (sameDraft) {
            attachmentsState.replaceLiveAttachments(submittedAttachmentsSnapshot);
            setInput('');
            // Objects are now bound by server admission; hand preview URLs off to liveAttachments.
            attachmentsState.clearFiles({ keepPreviews: true, deleteUnboundAttachments: false });
          }
          setClarificationDismissedFor(null);
          setAdmitting(false);
          onMessageAdmittedRef.current?.();
        },
        runId,
      );
    } catch (failure) {
      if (refs.mounted.current && !authentication.signal.aborted)
        setError(failure instanceof Error ? failure.message : '发送失败，请核实身份。');
    } finally {
      if (refs.send.current === authentication) {
        refs.busy.current = false;
        if (refs.mounted.current && !authentication.signal.aborted) {
          setAdmitting(false);
          setBusy(false);
        }
      }
    }
  }

  function restorePendingSend(id: string) {
    const storageKey = `conversation-send:${id}`;
    const stored = sessionStorage.getItem(storageKey);
    if (!stored) return;
    setSendUncertain(true);
    setSendRetryEligible(false);
    refs.pendingStorage.current = storageKey;
    try {
      const pending = PendingSendSchema.parse(JSON.parse(stored));
      if (pending.body.conversation_id !== id) throw new Error('原发送的会话身份不匹配。');
      if (!isDelegatedPendingSendBody(pending.body)) {
        // Never auto-resend, rewrite authorization scope, or re-key a legacy pending record.
        refs.pendingSend.current = null;
        setError(
          '检测到旧版本遗留的待确认发送记录，当前不会自动重发、改写授权范围或换键重提。请先读取当前会话历史核实原请求结果，核实前不要重复发起同一目标。',
        );
        return;
      }
      refs.pendingSend.current = pending;
      setSendRetryEligible(true);
      setInput(pending.text);
      const restoredFiles = ChatFilesSchema.safeParse(pending.body.files);
      if (restoredFiles.success) attachmentsState.setFiles(restoredFiles.data);
      const restoredSkill = SkillSelectionSchema.safeParse(pending.body.skill).data;
      if (restoredSkill && pending.skillName)
        setSkill({ ...restoredSkill, name: pending.skillName });
      const browser = z.object({ url: z.string() }).safeParse(pending.body.browser_use);
      if (browser.success) {
        setIntent('browser');
        setBrowserUrl(browser.data.url);
      }
    } catch (failure) {
      refs.pendingSend.current = null;
      setSendRetryEligible(false);
      setError(
        `原发送结果未知，不能创建另一条消息。${failure instanceof Error ? failure.message : '原请求记录无法读取。'}`,
      );
    }
  }

  useEffect(() => {
    refs.mounted.current = true;
    restorePendingSend(conversationId);
    void history.refresh();
    return () => {
      refs.mounted.current = false;
      attachmentsState.cleanupOnUnmount();
      refs.selectionVersion.current++;
      abortTaskRequests(refs, true);
      refs.me.current = null;
    };
    // The persistent pane owns the controller; URL selection changes are handled below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const sameConversation = refs.conversation.current === conversationId;
    if (sameConversation && (!runId || refs.selected.current?.runId === runId)) return;
    refs.selectionVersion.current++;
    abortTaskRequests(refs);
    refs.pauseAction.current = false;
    refs.selected.current = runId ? { conversationId, runId } : null;
    refs.conversation.current = conversationId;
    refs.events.current = [];
    refs.cursors.current.clear();
    // Clean up explicitly abandoned draft attachments BEFORE clearing pendingSend so
    // any attachment held by an uncertain send (awaiting same-key retry) stays protected.
    attachmentsState.clearFiles({ deleteUnboundAttachments: true });
    refs.pendingSend.current = null;
    refs.pendingStorage.current = null;
    refs.busy.current = false;
    refs.stop.current = false;
    refs.unknown.current = false;
    leaveAllowed.current = false;
    setPauseBusy(false);
    setSelected(refs.selected.current);
    history.resetHistory(sameConversation);
    setRun(null);
    setInput('');
    setSkill(null);
    setIntent(initialIntent ?? 'chat');
    setBrowserUrl('');
    if (!sameConversation) setNewsAdmitted(false);
    setStreaming(false);
    setAdmitting(false);
    setClarificationDismissedFor(null);
    setBusy(false);
    setStopping(false);
    clearLiveTurn(true);
    setError(null);
    setRetryResume(null);
    setSendUncertain(false);
    setSendRetryEligible(false);
    resetApprovalResults();
    clearAmbiguous();
    setLeaving(false);
    restorePendingSend(conversationId);
    void history.refresh();
    // Refs distinguish an accepted new-send URL update from an explicit selection.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId, runId, initialIntent]);

  useConversationFollow({
    selected,
    run,
    streaming,
    generation: followGeneration,
    followRef: refs.follow,
    followed: refs.followed,
    mounted: refs.mounted,
    selectionVersion: refs.selectionVersion,
    cursors: refs.cursors,
    acceptEvent: history.acceptEvent,
    setLiveReply,
    setRun,
    refresh: history.refresh,
    setReadError: history.setReadError,
  });

  const emptyHistory = history.historyReady && !history.messages.length && !history.runs.length;
  const { openingPending } = useConversationPolls({
    refs,
    botId,
    conversationId,
    emptyHistory,
    selected,
    run,
    wechatReceipts: history.wechatReceipts,
    setMessages: history.setMessages,
    setRun,
    setReadError: history.setReadError,
    setFollowGeneration,
    recordWechatReceipts: history.recordWechatReceipts,
    refresh: history.refresh,
  });

  const previousTranscript = useRef<Map<string, RunTranscript>>(new Map());
  const transcript = useMemo(() => {
    const next = collectRunTranscripts(history.events, { previous: previousTranscript.current });
    previousTranscript.current = next;
    return next;
  }, [history.events]);
  const lifecycle =
    run?.execution_lifecycle ??
    (selected ? transcript.get(selected.runId)?.execution_lifecycle : undefined);

  useConversationNavigationGuard({
    botId,
    streaming,
    lifecycle,
    conversation: refs.conversation,
    selected: refs.selected,
    leaveAllowed,
    leaveAction,
    setLeaving,
  });

  return {
    input,
    pendingNewsEditionId,
    files: attachmentsState.files,
    fileError: attachmentsState.fileError,
    fileBlockedReason: attachmentsState.fileBlockedReason,
    addFiles: attachmentsState.addFiles,
    removeFile: attachmentsState.removeFile,
    storageEnabled,
    modelImageInput,
    attachments: attachmentsState.attachments,
    uploadingAttachments: attachmentsState.uploadingAttachments,
    addAttachments: attachmentsState.addAttachments,
    removeAttachment: attachmentsState.removeAttachment,
    setInput: (text) => {
      setInput(text);
      clearAmbiguous();
    },
    intent,
    setIntent: (next) => {
      if (next !== 'chat') attachmentsState.clearFiles({ deleteUnboundAttachments: true });
      if (next === 'browser') setSkill(null);
      else setBrowserUrl('');
      setIntent(next);
      clearAmbiguous();
    },
    skill,
    setSkill: (value) => {
      if (!refs.busy.current && !sendUncertain) setSkill(value);
    },
    browserAllowed,
    browserUrl,
    setBrowserUrl,
    availableSkills: currentSkillPage?.items ?? [],
    readingSkills: Boolean(availableSkillTarget && (!currentSkillPage || currentSkillPage.reading)),
    skillReadError: currentSkillPage?.error ?? null,
    refreshSkills: () => readSkillChoices(true),
    hasAssignedSkills: Boolean(availableSkillTarget),
    workspaces,
    workspaceId,
    setWorkspaceId,
    workspaceState,
    workspaceError,
    readWorkspaces,
    reminderAllowed,
    documentAllowed,
    events: history.events,
    openingPending,
    messages: history.messages,
    runs: history.runs,
    runScopes: history.runScopes,
    wechatReceipts: history.wechatReceipts,
    liveReply,
    liveOriginal,
    liveSkill,
    liveAttachments: attachmentsState.liveAttachments,
    run,
    selected,
    ...resolveTaskError(error),
    readError: history.readError,
    busy,
    reading: history.reading,
    stopping,
    streaming,
    retryResume,
    sendUncertain,
    sendRetryEligible,
    admitting,
    clarificationSourceId,
    clarificationReply,
    setClarificationReply: (v) => setClarificationDismissedFor(v ? null : clarificationSourceId),
    ambiguousProposal,
    foldChoice,
    setFoldChoice,
    eligibility,
    active,
    effectsUnknown: history.effectsUnknown,
    observeEffect: history.observeEffect,
    transcript,
    send,
    documentResults,
    documentError,
    confirmDocument: actions.confirmDocument,
    resume: actions.resume,
    resumeBrowser: (target, checkpointId, approvalId) =>
      actions.resume({ kind: 'browser', target, checkpointId, approvalId }),
    controlBrowser: actions.controlBrowser,
    pause: actions.pause,
    continuePaused: actions.continuePaused,
    pauseBusy,
    compactStatus: compactState.compactStatus,
    compactBusy: compactState.compactBusy,
    compactAvailable: compactState.compactAvailable,
    stop: actions.stop,
    refresh: async (clearError) => {
      await history.refresh(clearError);
      if (refs.mounted.current) setFollowGeneration((v) => v + 1);
    },
    leaving,
    setLeaving,
    leave: () => {
      leaveAllowed.current = true;
      refs.stream.current?.abort();
      setLeaving(false);
      leaveAction.current?.();
    },
  };
}
