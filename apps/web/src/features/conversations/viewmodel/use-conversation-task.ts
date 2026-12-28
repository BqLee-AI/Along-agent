'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChatFilesSchema, encodeChatMessage, SkillSelectionSchema } from '@along/contracts';
import type { ModelSelection, RunView } from '@along/contracts';
import type { ThreadEvent } from '@along/stream-protocol';
import { z } from 'zod';
import { MeSchema } from '@/shared/session/identity';
import type { Me } from '@/shared/session/identity';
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
} from '@/features/conversations/model/conversation-run';
import type { ResumeRequest, RunTranscript } from '@/features/conversations/model/conversation-run';
import {
  buildAdmissionMessageBody,
  canUseReminderShortcut,
  clarificationContinuationSourceId,
  compactCommand,
  conversationSendBlocked,
  isDelegatedPendingSendBody,
  taskScopeBlockedReason,
  taskSendEligibility,
} from '@/features/conversations/model/task';
import type { TaskIntent } from '@/features/conversations/model/task';
import { useConversationApprovalResults } from '@/features/approvals/viewmodel/use-conversation-approval-results';
import { browserStartUrl, browserToolId } from '../model/browser-task';
import { extractMissingPermissionRejection } from '../view/bot-permission-guide';
import { PendingSendSchema } from './conversation-task-types';
import type {
  AmbiguousProposal,
  ChosenSkill,
  ConversationIdentity,
  ConversationTask,
  ConversationTaskError,
  ConversationTaskRefs,
  PendingSendRecord,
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
    const refreshSkills = () => {
      void readSkillChoices(true);
    };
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
  } = useWorkspaceRegistration(intent, setWorkspaceId);
  const workspaces = registered.filter((workspace) =>
    workspaceIds.includes(workspace.workspace_id),
  );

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
  const selectedRef = useRef(selected);
  const conversationRef = useRef(conversationId);
  const meRef = useRef<Me | null>(null);
  const mounted = useRef(false);
  const busyRef = useRef(false);
  const stopRef = useRef(false);
  const pauseActionRef = useRef(false);
  const pauseController = useRef<AbortController | null>(null);
  const streamRef = useRef<AbortController | null>(null);
  const followRef = useRef<AbortController | null>(null);
  const followed = useRef<string | null>(null);
  const readRef = useRef<AbortController | null>(null);
  const admissionReadRef = useRef<AbortController | null>(null);
  const receiptPollRef = useRef<AbortController | null>(null);
  const cancelRef = useRef<AbortController | null>(null);
  const sendRef = useRef<AbortController | null>(null);
  const reminderController = useRef<AbortController | null>(null);
  const pendingSend = useRef<PendingSendRecord | null>(null);
  const pendingStorage = useRef<string | null>(null);
  const cursors = useRef(new Map<string, number>());
  const eventsRef = useRef<ThreadEvent[]>([]);
  const selectionVersion = useRef(0);
  const leaveAllowed = useRef(false);
  const unknownRef = useRef(false);

  const refs = useMemo<ConversationTaskRefs>(
    () => ({
      mounted,
      conversation: conversationRef,
      selected: selectedRef,
      selectionVersion,
      me: meRef,
      busy: busyRef,
      stop: stopRef,
      pauseAction: pauseActionRef,
      unknown: unknownRef,
      pauseController,
      stream: streamRef,
      follow: followRef,
      followed,
      read: readRef,
      admissionRead: admissionReadRef,
      receiptPoll: receiptPollRef,
      cancel: cancelRef,
      send: sendRef,
      reminderController,
      pendingSend,
      pendingStorage,
      cursors,
      events: eventsRef,
    }),
    [],
  );

  async function loadMe(signal?: AbortSignal) {
    if (meRef.current) return meRef.current;
    const me = MeSchema.parse(await readEnvelope(await api.api.v1.me.get({ fetch: { signal } })));
    if (mounted.current && !signal?.aborted) meRef.current = me;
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

  async function stream(
    url: string,
    body: object,
    text?: string,
    idempotencyKey?: string,
    onAdmitted?: () => void,
  ) {
    const request = new AbortController();
    followRef.current?.abort();
    followed.current = null;
    streamRef.current = request;
    const version = selectionVersion.current;
    setStreaming(true);
    setLiveReply(true);
    setLiveOriginal(text ?? null);
    setLiveSkill(null);
    let expectedEof = false;
    leaveAllowed.current = false;
    try {
      const me = await loadMe(request.signal);
      if (!mounted.current || request.signal.aborted || version !== selectionVersion.current)
        return;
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
        mounted.current &&
        !request.signal.aborted &&
        version === selectionVersion.current
      )
        onAdmitted?.();
      if (idempotencyKey && response.ok && selectedRef.current) {
        const target = selectedRef.current;
        const current = await readRun(target.conversationId, target.runId, request.signal);
        if (current.conversation_id !== target.conversationId || current.run_id !== target.runId)
          throw new Error('运行身份不匹配。');
        if (mounted.current && version === selectionVersion.current) setRun(current);
      }
      await consumeThreadStream(response, (event) => {
        if (
          idempotencyKey &&
          selectedRef.current &&
          (event.payload.conversation_id !== selectedRef.current.conversationId ||
            event.payload.run_id !== selectedRef.current.runId)
        )
          throw new Error('继续事件与原运行不匹配。');
        if (mounted.current && !request.signal.aborted && version === selectionVersion.current) {
          if (
            event.type === 'approval_required' ||
            event.type === 'thread.completed' ||
            event.type === 'thread.failed' ||
            event.type === 'thread.cancelled'
          )
            expectedEof = true;
          history.acceptEvent(event, text);
        }
      });
      if (!request.signal.aborted && !expectedEof) {
        const target = selectedRef.current;
        const current =
          target && (await readRun(target.conversationId, target.runId, request.signal));
        if (
          !current ||
          current.conversation_id !== target?.conversationId ||
          current.run_id !== target.runId ||
          current.status !== 'paused'
        )
          throw new Error('执行连接提前结束，未收到终态或挂起状态。');
      }
    } catch (failure) {
      if (mounted.current && !request.signal.aborted && version === selectionVersion.current) {
        const skillConflict = text !== undefined && skillAdmissionConflict(failure);
        const modelConflict = text !== undefined ? modelAdmissionConflict(failure) : null;
        const missingPermissionRejection =
          text !== undefined ? extractMissingPermissionRejection(failure) : null;
        const rejected =
          skillConflict ||
          modelConflict !== null ||
          missingPermissionRejection !== null ||
          (failure instanceof ApiReadError &&
            ([400, 401, 403, 404, 422].includes(failure.status) ||
              (failure.status === 503 && failure.code === 'NOT_READY')));
        setError(
          modelConflict
            ? { modelConflictKind: modelConflict }
            : missingPermissionRejection
              ? {
                  missingPermissions: missingPermissionRejection,
                  message: `当前 Bot 尚未开启「${missingPermissionRejection.map((item) => item.label).join('、')}」权限，原请求未被接受；可前往 Bot 设置开启后再试。`,
                }
              : `${failure instanceof Error ? failure.message : '连接中断。'}${skillConflict ? ' 原请求未被接受；请刷新技能、改选版本，或选择不使用技能后再发送。' : rejected ? ' 原请求未被接受；请核对输入、权限或资源后明确提交。' : ' 请读取原运行事实；连接中断不等于完成或取消。'}`,
        );
        if (text !== undefined && !selectedRef.current) {
          setSendUncertain(!rejected);
          if (rejected) {
            pendingSend.current = null;
            if (pendingStorage.current) sessionStorage.removeItem(pendingStorage.current);
            pendingStorage.current = null;
            setSendRetryEligible(false);
            setLiveReply(false);
            setLiveOriginal(null);
            attachmentsState.replaceLiveAttachments([]);
          }
        }
      }
    } finally {
      if (mounted.current && version === selectionVersion.current) {
        if (streamRef.current === request) streamRef.current = null;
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
    runId,
    run,
    selected,
    streaming,
    stopping,
    pauseBusy,
    sendUncertain,
    effectsUnknown: history.effectsUnknown,
    loadMe,
    setInput,
    setError,
    setFollowGeneration,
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
  const scopeBlockedReason = taskScopeBlockedReason({
    intent,
    reminderAllowed,
    documentAllowed,
  });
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
    scopeBlockedReason ??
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
    const command = compactCommand(retry ? (pendingSend.current?.text ?? '') : input);
    if (command && intent === 'browser' && !retry) {
      setError('请切换到普通对话后再使用 /compact。');
      return;
    }
    if (command && attachmentsState.hasAnyFiles && !retry) {
      attachmentsState.setFileError({ message: '请移除附件后再使用 /compact。' });
      return;
    }
    if (command) {
      if (retry || command === 'invalid') {
        setError(' /compact 不接受参数，也不能作为普通消息重试。'.trim());
      } else {
        await compactState.compact();
      }
      return;
    }
    if (
      busyRef.current ||
      unknownRef.current ||
      (!retry && !eligibility.allowed) ||
      (retry && (!pendingSend.current || !isDelegatedPendingSendBody(pendingSend.current.body))) ||
      (ambiguousProposal && !foldChoice)
    )
      return;
    const cid = conversationRef.current;
    busyRef.current = true;
    setAdmitting(true);
    setBusy(true);
    setError(null);
    const authentication = new AbortController();
    sendRef.current = authentication;
    try {
      let pending = retry ? pendingSend.current : null;
      if (!pending) {
        // Keep pre-send /me verification so expired sessions fail before persisting a pending send.
        await loadMe(authentication.signal);
        if (!mounted.current || authentication.signal.aborted) return;
        const proposal = ambiguousProposal;
        const text = proposal?.raw_text ?? input;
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
            ambiguousProposal: proposal,
            foldChoice,
            clarificationReply,
            clarificationSourceId,
          }),
        };
        pendingSend.current = pending;
        setSendRetryEligible(true);
      }
      const storageKey = `conversation-send:${cid}`;
      sessionStorage.setItem(storageKey, JSON.stringify(pending));
      pendingStorage.current = storageKey;
      selectionVersion.current++;
      readRef.current?.abort();
      receiptPollRef.current?.abort();
      selectedRef.current = null;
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
      const submittedFiles = ChatFilesSchema.safeParse(pending.body.files);
      const sentFiles = submittedFiles.success ? submittedFiles.data : [];
      const submittedMessage = encodeChatMessage(submittedText, sentFiles);
      const submittedSkill = SkillSelectionSchema.safeParse(pending.body.skill).data;
      const submittedSkillName = pending.skillName;
      const submittedAttachmentIds = z
        .array(z.string().uuid())
        .safeParse(pending.body.attachment_ids);
      const sentAttachmentIds = submittedAttachmentIds.success ? submittedAttachmentIds.data : [];
      const submittedAttachmentsSnapshot = attachmentsState.attachments.slice();
      const sameDraft =
        input === submittedText &&
        attachmentsState.files.length === sentFiles.length &&
        attachmentsState.files.every((file, index) => {
          const sent = sentFiles[index];
          return file.name === sent?.name && file.text === sent.text;
        }) &&
        attachmentsState.attachments.length === sentAttachmentIds.length &&
        attachmentsState.attachments.every(
          (item, index) => item.objectId === sentAttachmentIds[index],
        );
      await stream(
        '/api/v1/conversations/messages',
        pending.body,
        submittedMessage,
        undefined,
        () => {
          if (submittedNews) setNewsAdmitted(true);
          if (pending.body.browser_use) {
            setBrowserUrl('');
            setIntent('chat');
          }
          if (submittedSkill && submittedSkillName) {
            setLiveSkill({ ...submittedSkill, name: submittedSkillName });
            setSkill((current) =>
              current?.id === submittedSkill.id && current.revision === submittedSkill.revision
                ? null
                : current,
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
      );
    } catch (failure) {
      if (mounted.current && !authentication.signal.aborted)
        setError(failure instanceof Error ? failure.message : '发送失败，请核实身份。');
    } finally {
      if (sendRef.current === authentication) {
        busyRef.current = false;
        if (mounted.current && !authentication.signal.aborted) {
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
    pendingStorage.current = storageKey;
    try {
      const pending = PendingSendSchema.parse(JSON.parse(stored));
      if (pending.body.conversation_id !== id) throw new Error('原发送的会话身份不匹配。');
      if (!isDelegatedPendingSendBody(pending.body)) {
        // Never auto-resend, rewrite authorization scope, or re-key a legacy pending record.
        pendingSend.current = null;
        setError(
          '检测到旧版本遗留的待确认发送记录，当前不会自动重发、改写授权范围或换键重提。请先读取当前会话历史核实原请求结果，核实前不要重复发起同一目标。',
        );
        return;
      }
      pendingSend.current = pending;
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
      pendingSend.current = null;
      setSendRetryEligible(false);
      setError(
        `原发送结果未知，不能创建另一条消息。${failure instanceof Error ? failure.message : '原请求记录无法读取。'}`,
      );
    }
  }

  useEffect(() => {
    mounted.current = true;
    restorePendingSend(conversationId);
    void history.refresh();
    return () => {
      mounted.current = false;
      attachmentsState.cleanupOnUnmount();
      selectionVersion.current++;
      streamRef.current?.abort();
      followRef.current?.abort();
      readRef.current?.abort();
      admissionReadRef.current?.abort();
      cancelRef.current?.abort();
      pauseController.current?.abort();
      sendRef.current?.abort();
      reminderController.current?.abort();
      meRef.current = null;
    };
    // The persistent pane owns the controller; URL selection changes are handled below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const sameConversation = conversationRef.current === conversationId;
    if (sameConversation && (!runId || selectedRef.current?.runId === runId)) return;
    selectionVersion.current++;
    streamRef.current?.abort();
    streamRef.current = null;
    readRef.current?.abort();
    admissionReadRef.current?.abort();
    receiptPollRef.current?.abort();
    cancelRef.current?.abort();
    pauseController.current?.abort();
    pauseActionRef.current = false;
    setPauseBusy(false);
    sendRef.current?.abort();
    reminderController.current?.abort();
    selectedRef.current = runId ? { conversationId, runId } : null;
    conversationRef.current = conversationId;
    eventsRef.current = [];
    cursors.current.clear();
    // Clean up explicitly abandoned draft attachments BEFORE clearing pendingSend so
    // any attachment held by an uncertain send (awaiting same-key retry) stays protected.
    attachmentsState.clearFiles({ deleteUnboundAttachments: true });
    pendingSend.current = null;
    pendingStorage.current = null;
    busyRef.current = false;
    stopRef.current = false;
    unknownRef.current = false;
    leaveAllowed.current = false;
    setSelected(selectedRef.current);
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
    setLiveReply(false);
    setLiveOriginal(null);
    setLiveSkill(null);
    attachmentsState.replaceLiveAttachments([]);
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
    followRef,
    followed,
    mounted,
    selectionVersion,
    cursors,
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
    conversation: conversationRef,
    selected: selectedRef,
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
      if (next !== 'chat') {
        attachmentsState.clearFiles({ deleteUnboundAttachments: true });
      }
      if (next === 'browser') {
        setSkill(null);
      } else {
        setBrowserUrl('');
      }
      setIntent(next);
      clearAmbiguous();
    },
    skill,
    setSkill: (value) => {
      if (busyRef.current || sendUncertain) return;
      setSkill(value);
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
    error:
      error && typeof error === 'object'
        ? 'modelConflictKind' in error
          ? modelAdmissionConflictMessage(error.modelConflictKind)
          : error.message
        : error,
    modelConflictKind:
      error && typeof error === 'object' && 'modelConflictKind' in error
        ? error.modelConflictKind
        : null,
    missingPermissionsRejection:
      error && typeof error === 'object' && 'missingPermissions' in error
        ? error.missingPermissions
        : null,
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
    setClarificationReply: (value) => {
      setClarificationDismissedFor(value ? null : clarificationSourceId);
    },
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
    resumeDesktop: (target, checkpointId, approvalId) =>
      actions.resume({ kind: 'desktop', target, checkpointId, approvalId }),
    controlBrowser: actions.controlBrowser,
    pause: actions.pause,
    continuePaused: actions.continuePaused,
    pauseBusy,
    compactStatus: compactState.compactStatus,
    compactBusy: compactState.compactBusy,
    compactAvailable: compactState.compactAvailable,
    compactRetryAllowed: compactState.compactRetryAllowed,
    retryCompact: compactState.retryCompact,
    refreshCompact: compactState.refreshCompact,
    stop: actions.stop,
    refresh: async (clearError) => {
      await history.refresh(clearError);
      if (mounted.current) setFollowGeneration((value) => value + 1);
    },
    leaving,
    setLeaving,
    leave: () => {
      leaveAllowed.current = true;
      streamRef.current?.abort();
      setLeaving(false);
      leaveAction.current?.();
    },
  };
}
