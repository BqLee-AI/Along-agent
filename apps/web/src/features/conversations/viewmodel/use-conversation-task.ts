'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChatFilesSchema,
  chatMessageLimit,
  encodeChatMessage,
  ConversationMessagePageSchema,
  ConversationRunPageSchema,
  DocumentApprovalDetailSchema,
  RunViewSchema,
  SkillSelectionSchema,
} from '@along/contracts';
import type {
  ChatFile,
  DocumentApprovalDetail,
  ConversationRunHistoryItem,
  LocalBrowserApprovalDecided,
  LocalBrowserApprovalDecisionInput,
  LocalBrowserLeaseView,
  MessageHistoryItem,
  MissingBotPermission,
  ModelSelection,
  RunView,
  SkillMetadata,
  WorkspaceSummary,
} from '@along/contracts';
import { AmbiguousTimeDetailsSchema } from '@along/stream-protocol';
import type { ThreadEvent } from '@along/stream-protocol';
import { z } from 'zod';
import { MeSchema } from '@/shared/session/identity';
import type { Me } from '@/shared/session/identity';
import { ApiReadError, readEnvelope } from '@/shared/http/client';
import { api, writeOptions } from '@/shared/http/eden';
import { readHistoryCollectionPage } from '@/shared/http/page';
import { useHistoryPage } from '@/shared/http/use-page';
import {
  readBotSkills,
  skillAdmissionConflict,
  skillCatalogChanged,
} from '@/features/skills/model/skill';
import {
  modelAdmissionConflict,
  modelAdmissionConflictMessage,
  type ModelAdmissionConflictKind,
} from '@/features/model-settings/model/model-readiness';
import {
  collectRunTranscripts,
  consumeThreadStream,
  mergeThreadEvents,
  readHistoryEventPage,
  readRun,
  ResumeRequestSchema,
  runPath,
  requestUserPause,
  userPauseCanContinue,
  postRunStream,
  CompactRequestSchema,
  postCompact,
  readCompact,
  compactIsFinal,
  compactRetryEligible,
  handoffCompactStreams,
} from '@/features/conversations/model/conversation-run';
import type {
  CompactReceipt,
  CompactRequest,
  ResumeRequest,
} from '@/features/conversations/model/conversation-run';
import {
  buildAdmissionMessageBody,
  canUseReminderShortcut,
  clarificationContinuationSourceId,
  conversationSendBlocked,
  isDelegatedPendingSendBody,
  selectResumeRequest,
  compactCommand,
  taskScopeBlockedReason,
  taskSendEligibility,
} from '@/features/conversations/model/task';
import type { TaskIntent } from '@/features/conversations/model/task';
import type { RunTranscript } from '@/features/conversations/model/conversation-run';
import { readBotOpening } from '../model/personal-bot';
import {
  confirmInlineDocument,
  inlineDocumentWaiting,
} from '@/features/approvals/model/inline-document';
import { useConversationApprovalResults } from '@/features/approvals/viewmodel/use-conversation-approval-results';
import { readChatFiles } from '../model/chat-files';
import {
  deleteUnboundChatAttachment,
  isBinaryOnlyChatFile,
  uploadChatAttachment,
  validateAttachmentBatchCounts,
  type StagedChatAttachment,
} from '../model/chat-attachments';
import { browserStartUrl, browserToolId, postBrowserTask } from '../model/browser-task';
import type { BrowserCommand, BrowserTaskState } from '../model/browser-task';
import {
  decideLocalBrowserApprovalRequest,
  grantLocalBrowserOriginRequest,
  revokeLocalBrowserLeaseRequest,
} from '../model/local-browser';
import { extractMissingPermissionRejection } from '../view/bot-permission-guide';
import { useBrowserEnabled } from './use-browser-enabled';
import { useLocalBrowserLeases } from './use-local-browser-leases';
import { useMultimodalCapabilities } from './use-multimodal-capabilities';
import { useConversationComposer } from './use-conversation-composer';
import { useConversationNavigationGuard } from './use-conversation-navigation-guard';
import { useWorkspaceRegistration } from './use-workspace-registration';
import { useConversationFollow } from './use-conversation-follow';

type AmbiguousProposal = z.infer<typeof AmbiguousTimeDetailsSchema> & {
  raw_text: string;
  source_run_id: string;
};
type Identity = { conversationId: string; runId: string };
type WechatDelivery = NonNullable<RunView['wechat_delivery']>;
type WechatReceipts = ReadonlyMap<string, WechatDelivery>;
const emptyWechatReceipts: WechatReceipts = new Map();
type RunScope = Pick<RunView, 'workspace' | 'workspaces'>;
type RunScopes = ReadonlyMap<string, RunScope>;
const emptyRunScopes: RunScopes = new Map();

function awaitingWechatDelivery(status: WechatDelivery) {
  return status === 'pending' || status === 'sending';
}

const PendingSendSchema = z
  .object({ text: z.string(), body: z.record(z.unknown()), skillName: z.string().optional() })
  .strict();
type ChosenSkill = NonNullable<MessageHistoryItem['skill']>;

async function readAvailableSkills(botId: string, signal: AbortSignal) {
  return { items: botId ? await readBotSkills(botId, signal) : [], nextCursor: null };
}

export interface ConversationTask {
  input: string;
  setInput: (value: string) => void;
  pendingNewsEditionId: string | null;
  files: readonly ChatFile[];
  fileError: { message: string } | null;
  fileBlockedReason: string | null;
  addFiles: (files: readonly File[]) => Promise<void>;
  removeFile: (index: number) => void;
  storageEnabled: boolean;
  modelImageInput: boolean | null;
  attachments: readonly StagedChatAttachment[];
  uploadingAttachments: boolean;
  addAttachments: (files: readonly File[]) => Promise<void>;
  removeAttachment: (index: number) => void;
  intent: TaskIntent;
  setIntent: (value: TaskIntent) => void;
  browserAllowed: boolean;
  browserUrl: string;
  setBrowserUrl: (value: string) => void;
  localBrowserLeases?: readonly LocalBrowserLeaseView[];
  selectedLocalBrowserLeaseId?: string | null;
  setSelectedLocalBrowserLeaseId?: (leaseId: string | null) => void;
  refreshLocalBrowserLeases?: () => Promise<void>;
  decideLocalBrowser?: (
    leaseId: string,
    approvalId: string,
    input: LocalBrowserApprovalDecisionInput,
    signal: AbortSignal,
  ) => Promise<LocalBrowserApprovalDecided>;
  grantLocalBrowserOrigin?: (
    leaseId: string,
    origin: string,
    signal: AbortSignal,
  ) => Promise<LocalBrowserLeaseView>;
  revokeLocalBrowser?: (
    leaseId: string,
    reason: string | undefined,
    signal: AbortSignal,
  ) => Promise<LocalBrowserLeaseView>;
  workspaces: WorkspaceSummary[];
  workspaceId: string;
  setWorkspaceId: (value: string) => void;
  skill: ChosenSkill | null;
  setSkill: (value: ChosenSkill | null) => void;
  availableSkills: SkillMetadata[];
  readingSkills: boolean;
  skillReadError: string | null;
  refreshSkills: () => Promise<void>;
  hasAssignedSkills: boolean;
  workspaceState: 'loading' | 'ready' | 'error';
  workspaceError: string | null;
  readWorkspaces: () => Promise<void>;
  openingPending: boolean;
  reminderAllowed: boolean;
  documentAllowed: boolean;
  events: ThreadEvent[];
  messages: MessageHistoryItem[];
  runs: ConversationRunHistoryItem[];
  runScopes?: RunScopes;
  wechatReceipts: WechatReceipts;
  liveReply: boolean;
  liveOriginal: string | null;
  liveSkill: ChosenSkill | null;
  liveAttachments: readonly StagedChatAttachment[];
  run: RunView | null;
  selected: Identity | null;
  error: string | null;
  modelConflictKind?: ModelAdmissionConflictKind | null;
  missingPermissionsRejection?: readonly MissingBotPermission[] | null;
  readError: string | null;
  busy: boolean;
  reading: boolean;
  stopping: boolean;
  streaming: boolean;
  retryResume: ResumeRequest | null;
  sendUncertain: boolean;
  sendRetryEligible: boolean;
  admitting: boolean;
  clarificationSourceId: string | null;
  clarificationReply: boolean;
  setClarificationReply: (value: boolean) => void;
  ambiguousProposal: AmbiguousProposal | null;
  foldChoice: 'first' | 'second' | '';
  setFoldChoice: (value: 'first' | 'second' | '') => void;
  eligibility: { allowed: boolean; reason: string | null };
  active: boolean;
  effectsUnknown: boolean;
  observeEffect: (approvalId: string, unknown: boolean) => void;
  transcript: Map<string, RunTranscript>;
  send: (retry?: boolean) => Promise<void>;
  documentResults: Record<string, DocumentApprovalDetail>;
  documentError: { approvalId: string; message: string } | null;
  confirmDocument: (detail: DocumentApprovalDetail) => Promise<void>;
  resume: () => Promise<void>;
  resumeBrowser: (target: Identity, checkpointId: string, requestId: string) => Promise<void>;
  controlBrowser: (
    target: Identity,
    action: BrowserCommand,
    signal: AbortSignal,
  ) => Promise<BrowserTaskState>;
  pause: () => Promise<void>;
  continuePaused: () => Promise<void>;
  pauseBusy: boolean;
  compactStatus: {
    phase: 'submitting' | 'waiting' | 'uncertain' | 'read_error' | 'done';
    receipt: CompactReceipt | null;
    message: string | null;
  } | null;
  compactBusy: boolean;
  compactAvailable: boolean;
  retryCompact: () => Promise<void>;
  compactRetryAllowed: boolean;
  refreshCompact: () => void;
  stop: () => Promise<void>;
  refresh: (clearError?: boolean) => Promise<void>;
  leaving: boolean;
  setLeaving: (value: boolean) => void;
  leave: () => void;
}

export function useConversationTask({
  botId,
  conversationId,
  runId = null,
  initialIntent = 'chat',
  newsEditionId,
  readOnly = false,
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
  readOnly?: boolean;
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
    const refresh = () => {
      void readSkillChoices(true);
    };
    window.addEventListener(skillCatalogChanged, refresh);
    return () => window.removeEventListener(skillCatalogChanged, refresh);
  }, [availableSkillTarget, readSkillChoices]);
  const reminderAllowed = canUseReminderShortcut(toolIds);
  const documentAllowed =
    workspaceIds.length > 0 && toolIds.some((tool) => tool.startsWith('workspace_'));
  const browserAllowed = useBrowserEnabled(!readOnly && toolIds.includes(browserToolId));
  const { openLeases: localBrowserLeases, refreshLeases: refreshLocalBrowserLeases } =
    useLocalBrowserLeases(!readOnly);
  const [selectedLocalBrowserLeaseId, setSelectedLocalBrowserLeaseIdState] = useState<
    string | null
  >(null);
  const { storageEnabled, modelImageInput } = useMultimodalCapabilities(modelSelection, !readOnly);
  const [browserUrl, setBrowserUrl] = useState('');
  const [files, setFiles] = useState<ChatFile[]>([]);
  const [attachments, setAttachments] = useState<StagedChatAttachment[]>([]);
  const [uploadingAttachments, setUploadingAttachments] = useState(false);
  const [liveAttachments, setLiveAttachments] = useState<StagedChatAttachment[]>([]);
  const attachmentsRef = useRef<StagedChatAttachment[]>([]);
  attachmentsRef.current = attachments;
  const liveAttachmentsRef = useRef<StagedChatAttachment[]>([]);
  liveAttachmentsRef.current = liveAttachments;
  const attachmentUpload = useRef<AbortController | null>(null);
  const [fileError, setFileError] = useState<ConversationTask['fileError']>(null);
  const [readingFiles, setReadingFiles] = useState(false);
  const fileRead = useRef<AbortController | null>(null);
  const [admitting, setAdmitting] = useState(false);
  const [clarificationReplyTo, setClarificationReplyTo] = useState<string | null>(null);

  useEffect(() => {
    if (!fileError) return;
    const timeout = window.setTimeout(() => {
      setFileError((current) => (current === fileError ? null : current));
    }, 5000);
    return () => window.clearTimeout(timeout);
  }, [fileError]);

  function revokeAttachmentPreviews(
    items: readonly StagedChatAttachment[],
    keepUrls?: ReadonlySet<string>,
  ) {
    for (const item of items) {
      if (item.previewUrl && !keepUrls?.has(item.previewUrl)) {
        URL.revokeObjectURL(item.previewUrl);
      }
    }
  }

  /** Object IDs currently held by an uncertain pending send awaiting same-key idempotent retry. */
  function pendingSendAttachmentIds(): Set<string> {
    const parsed = z.array(z.string().uuid()).safeParse(pendingSend.current?.body.attachment_ids);
    return new Set(parsed.success ? parsed.data : []);
  }

  function abandonUnboundAttachments(
    items: readonly StagedChatAttachment[],
    csrf: string | null = meRef.current?.csrf_token ?? null,
  ) {
    if (!items.length) return;
    const protectedIds = pendingSendAttachmentIds();
    for (const item of items) {
      // Never delete an object that may still be claimed by an uncertain send's same-key retry.
      if (protectedIds.has(item.objectId)) continue;
      void deleteUnboundChatAttachment(item.objectId, csrf);
    }
  }

  function replaceLiveAttachments(next: StagedChatAttachment[]) {
    const keep = new Set(next.map((item) => item.previewUrl).filter(Boolean) as string[]);
    revokeAttachmentPreviews(liveAttachmentsRef.current, keep);
    liveAttachmentsRef.current = next;
    setLiveAttachments(next);
  }

  function clearAttachments(options?: { keepPreviews?: boolean; deleteUnbound?: boolean }) {
    attachmentUpload.current?.abort();
    attachmentUpload.current = null;
    setUploadingAttachments(false);
    const current = attachmentsRef.current;
    if (!options?.keepPreviews) revokeAttachmentPreviews(current);
    if (options?.deleteUnbound) abandonUnboundAttachments(current);
    attachmentsRef.current = [];
    setAttachments([]);
  }

  function clearFiles(options?: { deleteUnboundAttachments?: boolean }) {
    fileRead.current?.abort();
    fileRead.current = null;
    setReadingFiles(false);
    setFiles([]);
    clearAttachments({ deleteUnbound: options?.deleteUnboundAttachments });
    setFileError(null);
  }

  async function addAttachments(incoming: readonly File[]) {
    if (
      !incoming.length ||
      attachmentUpload.current ||
      fileRead.current ||
      busyRef.current ||
      sendUncertain
    )
      return;
    if (!storageEnabled) {
      setFileError({ message: '当前部署未启用对象存储，暂不支持上传图片或办公文档。' });
      return;
    }
    if (files.length > 0) {
      setFileError({
        message: '图片或办公文档附件不能与旧版内联文本文件同时发送，请先移除已有文件。',
      });
      return;
    }
    if (intent === 'browser') {
      setFileError({ message: '浏览器任务不能添加附件。' });
      return;
    }
    if (intent === 'document') {
      setFileError({ message: '使用已登记资料时不能添加附件，请切换到普通对话后再添加。' });
      return;
    }
    if (pendingNewsEditionId) {
      setFileError({ message: '附上新闻简报的首条消息不能同时添加附件。' });
      return;
    }
    try {
      validateAttachmentBatchCounts(attachmentsRef.current, incoming);
    } catch (error) {
      setFileError({ message: error instanceof Error ? error.message : '附件校验失败。' });
      return;
    }
    const upload = new AbortController();
    const uploadConversationId = conversationRef.current;
    const uploadVersion = selectionVersion.current;
    attachmentUpload.current = upload;
    setUploadingAttachments(true);
    setFileError(null);
    const uploaded: StagedChatAttachment[] = [];
    let batchCsrf: string | null = meRef.current?.csrf_token ?? null;
    const isStale = () =>
      !mounted.current ||
      upload.signal.aborted ||
      attachmentUpload.current !== upload ||
      conversationRef.current !== uploadConversationId ||
      selectionVersion.current !== uploadVersion;
    try {
      const me = await loadMe(upload.signal);
      batchCsrf = me.csrf_token;
      if (isStale()) return;
      for (const file of incoming) {
        if (isStale()) break;
        const staged = await uploadChatAttachment(file, me.csrf_token, upload.signal);
        if (isStale()) {
          void deleteUnboundChatAttachment(staged.objectId, me.csrf_token);
          break;
        }
        if (staged.kind === 'image') {
          staged.previewUrl = URL.createObjectURL(file);
        }
        uploaded.push(staged);
      }
      if (isStale()) {
        revokeAttachmentPreviews(uploaded);
        abandonUnboundAttachments(uploaded, batchCsrf);
        return;
      }
      const next = [...attachmentsRef.current, ...uploaded];
      attachmentsRef.current = next;
      setAttachments(next);
      setIntent('chat');
      setAmbiguousProposal(null);
      setFoldChoice('');
    } catch (error) {
      // Check abort & conversation/selection identity before staging partial results (P2-1).
      if (isStale()) {
        revokeAttachmentPreviews(uploaded);
        abandonUnboundAttachments(uploaded, batchCsrf);
        return;
      }
      if (uploaded.length) {
        const next = [...attachmentsRef.current, ...uploaded];
        attachmentsRef.current = next;
        setAttachments(next);
      }
      setFileError({ message: error instanceof Error ? error.message : '附件上传失败。' });
    } finally {
      if (attachmentUpload.current === upload) {
        attachmentUpload.current = null;
        if (mounted.current) setUploadingAttachments(false);
      }
    }
  }

  async function addFiles(incoming: readonly File[]) {
    if (
      !incoming.length ||
      fileRead.current ||
      attachmentUpload.current ||
      busyRef.current ||
      sendUncertain
    )
      return;
    // Route drag-and-drop binary files (images / PDF / XLSX / DOCX) to storage upload when enabled.
    if (
      storageEnabled &&
      (attachmentsRef.current.length > 0 || incoming.some(isBinaryOnlyChatFile))
    ) {
      await addAttachments(incoming);
      return;
    }
    if (attachmentsRef.current.length > 0) {
      setFileError({
        message: '已添加图片或办公文档附件，不能与旧版内联文本文件同时发送；请先移除已有附件。',
      });
      return;
    }
    if (intent === 'browser') {
      setFileError({ message: '浏览器任务不能添加本地文件。' });
      return;
    }
    if (intent === 'document') {
      setFileError({ message: '使用已登记资料时不能添加本地文件，请切换到普通对话后再添加。' });
      return;
    }
    if (pendingNewsEditionId) {
      setFileError({ message: '附上新闻简报的首条消息不能同时添加本地文件。' });
      return;
    }
    const read = new AbortController();
    fileRead.current = read;
    setReadingFiles(true);
    setFileError(null);
    try {
      const next = await readChatFiles(incoming, files);
      if (read.signal.aborted) return;
      setFiles(next);
      setIntent('chat');
      setAmbiguousProposal(null);
      setFoldChoice('');
    } catch (error) {
      if (!read.signal.aborted)
        setFileError({ message: error instanceof Error ? error.message : '文件读取失败。' });
    } finally {
      if (fileRead.current === read) {
        fileRead.current = null;
        setReadingFiles(false);
      }
    }
  }
  const {
    workspaces: registered,
    workspaceState,
    workspaceError,
    readWorkspaces,
  } = useWorkspaceRegistration(intent, setWorkspaceId);
  const workspaces = registered.filter((workspace) =>
    workspaceIds.includes(workspace.workspace_id),
  );
  const [events, setEvents] = useState<ThreadEvent[]>([]);
  const [messages, setMessages] = useState<MessageHistoryItem[]>([]);
  const [runs, setRuns] = useState<ConversationRunHistoryItem[]>([]);
  const [scopeState, setScopeState] = useState<{
    conversationId: string;
    scopes: RunScopes;
  } | null>(null);
  const runScopes =
    scopeState?.conversationId === conversationId ? scopeState.scopes : emptyRunScopes;
  const [receiptState, setReceiptState] = useState<{
    conversationId: string;
    receipts: WechatReceipts;
  } | null>(null);
  const wechatReceipts =
    receiptState?.conversationId === conversationId ? receiptState.receipts : emptyWechatReceipts;
  const [historyReady, setHistoryReady] = useState(false);
  const [newsAdmitted, setNewsAdmitted] = useState(false);
  const [liveReply, setLiveReply] = useState(false);
  const [liveOriginal, setLiveOriginal] = useState<string | null>(null);
  const [liveSkill, setLiveSkill] = useState<ChosenSkill | null>(null);
  const [run, setRun] = useState<RunView | null>(null);
  const [selected, setSelected] = useState<Identity | null>(
    runId ? { conversationId, runId } : null,
  );
  // Store the rejection instead of a second flag that could survive a later unrelated error.
  const [error, setError] = useState<
    | string
    | { modelConflictKind: ModelAdmissionConflictKind }
    | { missingPermissions: MissingBotPermission[]; message: string }
    | null
  >(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reading, setReading] = useState(true);
  const [stopping, setStopping] = useState(false);
  const [pauseBusy, setPauseBusy] = useState(false);
  const [compactStatus, setCompactStatus] = useState<ConversationTask['compactStatus']>(null);
  const [compactGeneration, setCompactGeneration] = useState(0);
  const [streaming, setStreaming] = useState(false);
  const [retryResume, setRetryResume] = useState<ResumeRequest | null>(null);
  const [sendUncertain, setSendUncertain] = useState(false);
  const [sendRetryEligible, setSendRetryEligible] = useState(false);
  const [ambiguousProposal, setAmbiguousProposal] = useState<AmbiguousProposal | null>(null);
  const [foldChoice, setFoldChoice] = useState<'first' | 'second' | ''>('');
  const [leaving, setLeaving] = useState(false);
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
  const compactRequest = useRef<CompactRequest | null>(null);
  const compactController = useRef<AbortController | null>(null);
  const compactLock = useRef(false);
  const streamRef = useRef<AbortController | null>(null);
  const followRef = useRef<AbortController | null>(null);
  const followed = useRef<string | null>(null);
  const [followGeneration, setFollowGeneration] = useState(0);
  const readRef = useRef<AbortController | null>(null);
  const admissionReadRef = useRef<AbortController | null>(null);
  const receiptPollRef = useRef<AbortController | null>(null);
  const cancelRef = useRef<AbortController | null>(null);
  const sendRef = useRef<AbortController | null>(null);
  const reminderController = useRef<AbortController | null>(null);
  const pendingSend = useRef<z.infer<typeof PendingSendSchema> | null>(null);
  const pendingStorage = useRef<string | null>(null);
  const cursors = useRef(new Map<string, number>());
  const eventsRef = useRef<ThreadEvent[]>([]);
  const selectionVersion = useRef(0);
  const leaveAllowed = useRef(false);
  const [effectsUnknown, setEffectsUnknown] = useState(false);
  const unknownRef = useRef(false);
  const observeEffect = useCallback((_approvalId: string, unknown: boolean) => {
    if (!unknown || !mounted.current) return;
    unknownRef.current = true;
    setEffectsUnknown(true);
  }, []);

  const recordRunScopes = useCallback(function recordRunScopes(
    cid: string,
    observations: readonly Pick<RunView, 'run_id' | 'workspace' | 'workspaces'>[],
  ) {
    setScopeState((state) => {
      const existing = state?.conversationId === cid ? state.scopes : emptyRunScopes;
      let updates: Map<string, RunScope> | undefined;
      for (const { run_id, workspace, workspaces } of observations) {
        if (!workspace && !workspaces?.length) continue;
        const previous = (updates ?? existing).get(run_id);
        const nextScope: RunScope = { workspace, workspaces };
        if (previous && JSON.stringify(previous) === JSON.stringify(nextScope)) continue;
        (updates ??= new Map(existing)).set(run_id, nextScope);
      }
      return updates ? { conversationId: cid, scopes: updates } : state;
    });
  }, []);

  const recordWechatReceipts = useCallback(function recordWechatReceipts(
    cid: string,
    observations: readonly Pick<RunView, 'run_id' | 'wechat_delivery'>[],
  ) {
    setReceiptState((state) => {
      const existing = state?.conversationId === cid ? state.receipts : emptyWechatReceipts;
      let updates: Map<string, WechatDelivery> | undefined;
      for (const { run_id, wechat_delivery: delivery } of observations) {
        if (!delivery) continue;
        const previous = (updates ?? existing).get(run_id);
        // Admission, history and detail reads can finish in a different order.
        // A consumed permit never goes back to pending or changes its final result.
        if (
          previous === delivery ||
          (previous && !awaitingWechatDelivery(previous)) ||
          (previous === 'sending' && delivery === 'pending')
        )
          continue;
        (updates ??= new Map(existing)).set(run_id, delivery);
      }
      return updates ? { conversationId: cid, receipts: updates } : state;
    });
  }, []);

  async function loadMe(signal?: AbortSignal) {
    if (meRef.current) return meRef.current;
    const me = MeSchema.parse(await readEnvelope(await api.api.v1.me.get({ fetch: { signal } })));
    if (mounted.current && !signal?.aborted) meRef.current = me;
    return me;
  }

  function acceptEvent(event: ThreadEvent, text?: string) {
    if (!mounted.current) return;
    const { conversation_id: cid, run_id: rid } = event.payload;
    if (conversationRef.current !== cid) throw new Error('发送回执与原会话不匹配，未接纳新运行。');
    if (text !== undefined && event.type === 'thread.started' && !selectedRef.current) {
      selectedRef.current = { conversationId: cid, runId: rid };
      setSelected(selectedRef.current);
      pendingSend.current = null;
      if (pendingStorage.current) sessionStorage.removeItem(pendingStorage.current);
      pendingStorage.current = null;
      setSendUncertain(false);
      setSendRetryEligible(false);
      const destination = new URL(window.location.href);
      destination.searchParams.set('conversation_id', cid);
      destination.searchParams.set('run_id', rid);
      // Passing Next's internal history state would skip its URL-state synchronization.
      window.history.replaceState(null, '', destination);
      const version = selectionVersion.current;
      const request = new AbortController();
      admissionReadRef.current = request;
      void readRun(cid, rid, request.signal)
        .then((current) => {
          if (
            mounted.current &&
            !request.signal.aborted &&
            version === selectionVersion.current &&
            current.conversation_id === cid &&
            current.run_id === rid
          ) {
            recordWechatReceipts(cid, [current]);
            recordRunScopes(cid, [current]);
            setRun(current);
          }
        })
        .catch(() => {
          if (mounted.current && !request.signal.aborted && version === selectionVersion.current)
            setReadError('运行状态读取失败，请重新读取会话。');
        })
        .finally(() => {
          if (admissionReadRef.current === request) admissionReadRef.current = null;
        });
    }
    cursors.current.set(rid, Math.max(cursors.current.get(rid) ?? 0, event.seq));
    eventsRef.current = mergeThreadEvents(eventsRef.current, [event]);
    setEvents(eventsRef.current);
    if (
      (event.type === 'thread.completed' ||
        event.type === 'thread.failed' ||
        event.type === 'thread.cancelled') &&
      event.payload.goal_result?.status === 'unknown'
    ) {
      unknownRef.current = true;
      setEffectsUnknown(true);
    }
    if (event.type === 'thread.failed') {
      const detail = event.payload.error;
      if (detail.code === 'TOOL_EFFECT_UNKNOWN') {
        unknownRef.current = true;
        setEffectsUnknown(true);
      }
      if (selectedRef.current?.runId !== rid) return;
      setError(`${detail.code}: ${detail.message}`);
      if (text !== undefined && detail.code === 'AMBIGUOUS_LOCAL_TIME' && detail.details) {
        const parsed = AmbiguousTimeDetailsSchema.safeParse(detail.details);
        if (parsed.success) {
          setAmbiguousProposal({ ...parsed.data, raw_text: text, source_run_id: rid });
          setFoldChoice('');
        }
      }
    }
  }

  async function refresh(clearError = false) {
    const cid = conversationRef.current;
    if (!mounted.current) return;
    readRef.current?.abort();
    admissionReadRef.current?.abort();
    receiptPollRef.current?.abort();
    const request = new AbortController();
    readRef.current = request;
    const version = selectionVersion.current;
    const valid = () =>
      mounted.current && !request.signal.aborted && version === selectionVersion.current;
    setReading(true);
    if (clearError) setError(null);
    try {
      const history: ConversationRunHistoryItem[] = [];
      let next: string | null = null;
      do {
        const query: { format: 'tools-v1'; limit: string; cursor?: string } = {
          format: 'tools-v1',
          limit: '50',
          ...(next !== null ? { cursor: next } : {}),
        };
        const page = await readHistoryCollectionPage(
          api.api.v1
            .conversations({ id: encodeURIComponent(cid) })
            .runs.get({ query, fetch: { signal: request.signal } }),
          ConversationRunPageSchema,
        );
        if (!valid()) return;
        if (page.items.some((item) => item.conversation_id !== cid))
          throw new Error('运行列表会话归属不匹配，未接纳此页。');
        history.push(...page.items);
        next = page.next_cursor;
      } while (next !== null);
      recordWechatReceipts(cid, history);
      let target = selectedRef.current;
      if (!target && history.length && !pendingSend.current) {
        target = { conversationId: cid, runId: history[history.length - 1]!.run_id };
        selectedRef.current = target;
        setSelected(target);
      }
      // Read every indexed Run: a selected completed Run cannot bypass another
      // suspended Run or an unknown document effect in this conversation.
      for (const item of history) {
        let after = cursors.current.get(item.run_id) ?? 0;
        for (;;) {
          const page = await readHistoryEventPage(cid, item.run_id, after, request.signal);
          if (!valid()) return;
          for (const event of page.items) acceptEvent(event);
          if (page.nextCursor === null) break;
          after = Number(page.nextCursor);
        }
        if (item.run_id !== target?.runId) {
          const historical = await readRun(cid, item.run_id, request.signal);
          if (!valid()) return;
          if (historical.conversation_id !== cid || historical.run_id !== item.run_id)
            throw new Error('历史运行身份不匹配，不能确认发送资格。');
          recordWechatReceipts(cid, [historical]);
          recordRunScopes(cid, [historical]);
          if (historical.document_effects?.some((effect) => effect.status === 'unknown')) {
            unknownRef.current = true;
            setEffectsUnknown(true);
          }
        }
      }
      const transcripts = collectRunTranscripts(eventsRef.current);
      for (const [rid, transcript] of transcripts) {
        for (const approval of transcript.approvals) {
          if (approval.kind !== 'document') continue;
          const detail = DocumentApprovalDetailSchema.parse(
            await readEnvelope(
              await api.api.v1['document-approvals']({
                id: encodeURIComponent(approval.approvalId),
              }).get({ fetch: { signal: request.signal } }),
            ),
          );
          if (!valid()) return;
          if (
            detail.approval_id !== approval.approvalId ||
            detail.conversation_id !== cid ||
            detail.run_id !== rid
          )
            throw new Error('文档效果与原运行不匹配，不能确认发送资格。');
          if (detail.effect.status === 'unknown') {
            unknownRef.current = true;
            setEffectsUnknown(true);
          }
        }
      }
      let replyPending = false;
      if (target) {
        const current = await readRun(cid, target.runId, request.signal);
        if (!valid()) return;
        if (current.conversation_id !== cid || current.run_id !== target.runId)
          throw new Error('运行身份不匹配，未接纳状态。');
        recordWechatReceipts(cid, [current]);
        recordRunScopes(cid, [current]);
        setRun(current);
        if (
          current.goal_result?.status === 'unknown' ||
          current.document_effects?.some((effect) => effect.status === 'unknown')
        ) {
          unknownRef.current = true;
          setEffectsUnknown(true);
        }
        replyPending =
          current.status === 'running' ||
          current.status === 'suspended_approval' ||
          current.status === 'paused' ||
          (current.authorization_revision === 'delegation/1' &&
            (current.status === 'done' || current.status === 'cancelled') &&
            current.goal_result === null);
        const indexed = history.find((item) => item.run_id === current.run_id);
        if (
          current.authorization_revision === 'delegation/1' &&
          ['blocked', 'partial'].includes(current.goal_result?.status ?? '') &&
          current.goal_result?.clarification?.kind === 'time' &&
          indexed?.original.state === 'available'
        ) {
          const ambiguities = new Map(
            (current.reminder_time_errors ?? [])
              .filter((item) => item.error.code === 'AMBIGUOUS_LOCAL_TIME')
              .map((item) => [JSON.stringify(item.error.details), item.error.details]),
          );
          if (ambiguities.size === 1) {
            const details = AmbiguousTimeDetailsSchema.safeParse(ambiguities.values().next().value);
            if (details.success)
              setAmbiguousProposal({
                ...details.data,
                raw_text: indexed.original.message.content,
                source_run_id: current.run_id,
              });
          }
        }
        if (indexed) indexed.status = current.status;
        const stored = sessionStorage.getItem(`run-resume:${cid}:${target.runId}`);
        if (stored) {
          const parsed = ResumeRequestSchema.safeParse(JSON.parse(stored));
          if (parsed.success) setRetryResume(parsed.data);
        }
      }
      // Keep released deltas visible unless a visible terminal archive replaces them.
      if (!streamRef.current) {
        const archive: MessageHistoryItem[] = [];
        next = null;
        do {
          const query: { limit: string; cursor?: string } = {
            limit: '50',
            ...(next !== null ? { cursor: next } : {}),
          };
          const page = await readHistoryCollectionPage(
            api.api.v1
              .conversations({ id: encodeURIComponent(cid) })
              .messages.get({ query, fetch: { signal: request.signal } }),
            ConversationMessagePageSchema,
          );
          if (!valid()) return;
          archive.push(...page.items);
          next = page.next_cursor;
        } while (next !== null);
        setMessages(archive);
        setLiveReply(
          Boolean(
            replyPending &&
            target &&
            transcripts.get(target.runId)?.text &&
            !archive.some((message) => message.source_run_id === target.runId),
          ),
        );
        setLiveOriginal(null);
        setLiveSkill(null);
        replaceLiveAttachments([]);
      }
      setRuns(history);
      setHistoryReady(true);
      setReadError(null);
    } catch (failure) {
      if (valid())
        setReadError(failure instanceof Error ? failure.message : '无法读取会话与运行状态。');
    } finally {
      if (readRef.current === request) readRef.current = null;
      if (valid()) setReading(false);
    }
  }

  const [pendingOpening, setPendingOpening] = useState<string | null>(null);
  const emptyHistory = historyReady && !messages.length && !runs.length;
  useEffect(() => {
    if (readOnly || !emptyHistory || !botId) return;
    const request = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let checking = false;
    async function followOpening() {
      const opening = await readBotOpening(botId, request.signal);
      if (request.signal.aborted || opening?.conversation_id !== conversationId) return;
      setPendingOpening(opening.pending ? conversationId : null);
      if (opening.pending) {
        timer = setTimeout(check, 750);
        return;
      }
      // Only the committed archive is rendered; this callback cannot replace a
      // newer archive already read by follow/refresh for an accepted user turn.
      const page = await readHistoryCollectionPage(
        api.api.v1.conversations({ id: conversationId }).messages.get({
          query: { limit: '50' },
          fetch: { signal: request.signal },
        }),
        ConversationMessagePageSchema,
      );
      if (!request.signal.aborted)
        setMessages((current) => (current.length ? current : page.items));
    }
    function check() {
      if (checking) return;
      checking = true;
      void followOpening()
        .catch(() => {
          if (!request.signal.aborted) setPendingOpening(null);
        })
        .finally(() => {
          checking = false;
        });
    }
    function refreshOpeningOnFocus() {
      clearTimeout(timer);
      check();
    }
    window.addEventListener('focus', refreshOpeningOnFocus);
    check();
    return () => {
      request.abort();
      clearTimeout(timer);
      window.removeEventListener('focus', refreshOpeningOnFocus);
    };
  }, [botId, conversationId, emptyHistory, readOnly]);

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
          acceptEvent(event, text);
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
            replaceLiveAttachments([]);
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
        await refresh();
      }
    }
  }

  const pendingNewsEditionId =
    newsEditionId && historyReady && !newsAdmitted && !messages.length && !runs.length
      ? newsEditionId
      : null;

  const active = conversationSendBlocked({
    busy: busy || stopping || Boolean(compactStatus && compactStatus.phase !== 'done'),
    reading,
    readError,
    ready: historyReady,
    selected: Boolean(selected),
    run,
    runs,
    sendUncertain,
    effectsUnknown,
  });
  const filePayloadLength = useMemo(
    () => (files.length ? encodeChatMessage('', files).length : 0),
    [files],
  );
  const fileBlockedReason = readingFiles
    ? '正在读取文件。'
    : uploadingAttachments
      ? '正在上传附件。'
      : filePayloadLength && filePayloadLength + JSON.stringify(input).length - 2 > chatMessageLimit
        ? '消息和文件内容超出单条消息的容量。'
        : null;
  const hasAnyFiles = files.length > 0 || attachments.length > 0;
  useEffect(() => {
    if (
      selectedLocalBrowserLeaseId &&
      !localBrowserLeases.some((lease) => lease.id === selectedLocalBrowserLeaseId)
    ) {
      setSelectedLocalBrowserLeaseIdState(null);
    }
  }, [localBrowserLeases, selectedLocalBrowserLeaseId]);

  const clarificationSourceId = clarificationContinuationSourceId({
    intent,
    filesCount: files.length + attachments.length,
    selectedRunId: selected?.runId,
    run,
    localBrowserLeaseId: selectedLocalBrowserLeaseId,
  });
  const clarificationReply =
    clarificationSourceId !== null && clarificationSourceId === clarificationReplyTo;
  const scopeBlockedReason = taskScopeBlockedReason({
    intent,
    reminderAllowed,
    documentAllowed,
  });
  const browserUrlForAdmission = intent === 'browser' ? browserStartUrl(browserUrl) : null;
  const localBrowserBlockedReason = !selectedLocalBrowserLeaseId
    ? null
    : intent !== 'chat' ||
        hasAnyFiles ||
        skill ||
        pendingNewsEditionId ||
        clarificationReply ||
        ambiguousProposal
      ? '本机标签页任务不能同时附带文件、技能、简报或切换到其他工具模式。'
      : null;
  const browserBlockedReason =
    intent !== 'browser'
      ? null
      : !browserAllowed
        ? '此部署或 Bot 未启用浏览器任务。'
        : !browserUrlForAdmission
          ? '请输入公开 HTTPS 地址（不含登录凭据，使用默认端口）。'
          : hasAnyFiles || skill || pendingNewsEditionId || clarificationReply || ambiguousProposal
            ? '浏览器任务不能同时附带文件、技能、简报或补充原任务。'
            : null;
  const blockedBeforeAdmission =
    fileBlockedReason ??
    scopeBlockedReason ??
    localBrowserBlockedReason ??
    browserBlockedReason ??
    (intent === 'document' && hasAnyFiles
      ? '使用已登记资料时不能同时附带本地文件或附件，请先移除附件或切换到普通对话。'
      : null) ??
    (pendingNewsEditionId && (intent !== 'chat' || hasAnyFiles)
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

  function finishCompact(request: CompactRequest, receipt: CompactReceipt) {
    if (request.runId && request.runId !== receipt.run_id)
      throw new Error('压缩回执与原运行不匹配。');
    sessionStorage.removeItem(`conversation-compact:${request.conversationId}`);
    compactRequest.current = null;
    setCompactStatus({ phase: 'done', receipt, message: null });
    if (
      handoffCompactStreams(
        request,
        receipt,
        selectedRef.current,
        streamRef.current,
        followRef.current,
      )
    ) {
      // Reconnect read-only from the persisted cursor after dropping the old attempt.
      followed.current = null;
      setFollowGeneration((generation) => generation + 1);
    }
    void refresh();
  }

  async function compact(retry = false) {
    const cid = conversationRef.current;
    if (!cid || compactLock.current || stopRef.current || unknownRef.current || sendUncertain) {
      if (!cid) setError('请先打开一个已有会话，再使用 /compact。');
      return;
    }
    if (retry && !compactRetryEligible(compactRequest.current)) return;
    if (!retry && compactRequest.current) return;
    const selectedTarget = selectedRef.current;
    const runId =
      selectedTarget && (streamRef.current || run?.status === 'running')
        ? selectedTarget.runId
        : null;
    const request = retry
      ? compactRequest.current!
      : {
          conversationId: cid,
          runId,
          key: crypto.randomUUID(),
          receipt: null,
        };
    if (request.conversationId !== cid) return;
    const storageKey = `conversation-compact:${cid}`;
    compactRequest.current = request;
    sessionStorage.setItem(storageKey, JSON.stringify(request));
    compactLock.current = true;
    const controller = new AbortController();
    compactController.current = controller;
    const version = selectionVersion.current;
    const valid = () =>
      mounted.current &&
      !controller.signal.aborted &&
      conversationRef.current === cid &&
      selectionVersion.current === version;
    setCompactStatus({ phase: 'submitting', receipt: null, message: null });
    setError(null);
    try {
      const me = await loadMe(controller.signal);
      if (!valid()) return;
      const receipt = await postCompact(request, me.csrf_token, controller.signal);
      if (!valid()) return;
      const next = { ...request, receipt };
      compactRequest.current = next;
      sessionStorage.setItem(storageKey, JSON.stringify(next));
      if (compactIsFinal(receipt)) {
        finishCompact(request, receipt);
      } else setCompactStatus({ phase: 'waiting', receipt, message: null });
      setInput((draft) => (compactCommand(draft) === 'compact' ? '' : draft));
    } catch (failure) {
      if (!valid()) return;
      const rejected =
        failure instanceof ApiReadError && [400, 401, 403, 404, 409, 422].includes(failure.status);
      if (rejected) {
        sessionStorage.removeItem(storageKey);
        compactRequest.current = null;
      }
      setCompactStatus({
        phase: rejected ? 'done' : 'uncertain',
        receipt: null,
        message: `${failure instanceof Error ? failure.message : '压缩请求结果未知。'}${rejected ? '' : ' 原请求结果未知，请勿发起新请求。'}`,
      });
    } finally {
      if (compactController.current === controller) {
        compactController.current = null;
        compactLock.current = false;
      }
    }
  }

  async function send(retry = false) {
    const command = compactCommand(retry ? (pendingSend.current?.text ?? '') : input);
    if (command && intent === 'browser' && !retry) {
      setError('请切换到普通对话后再使用 /compact。');
      return;
    }
    if (command && (files.length || attachments.length) && !retry) {
      setFileError({ message: '请移除附件后再使用 /compact。' });
      return;
    }
    if (command) {
      if (retry || command === 'invalid') {
        setError(' /compact 不接受参数，也不能作为普通消息重试。'.trim());
      } else {
        await compact();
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
            files,
            attachmentIds: attachments.map((item) => item.objectId),
            skill,
            pendingNewsEditionId,
            workspaceId,
            browserUrl: browserUrlForAdmission,
            localBrowserLeaseId: selectedLocalBrowserLeaseId,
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
      setReadError(null);
      setReading(false);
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
      const submittedAttachmentsSnapshot = attachments.slice();
      const sameDraft =
        input === submittedText &&
        files.length === sentFiles.length &&
        files.every((file, index) => {
          const sent = sentFiles[index];
          return file.name === sent?.name && file.text === sent.text;
        }) &&
        attachments.length === sentAttachmentIds.length &&
        attachments.every((item, index) => item.objectId === sentAttachmentIds[index]);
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
          if (pending.body.local_browser_lease_id) {
            setSelectedLocalBrowserLeaseIdState(null);
            void refreshLocalBrowserLeases();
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
            replaceLiveAttachments(submittedAttachmentsSnapshot);
            setInput('');
            fileRead.current?.abort();
            fileRead.current = null;
            setReadingFiles(false);
            setFiles([]);
            // Objects are now bound by server admission; hand preview URLs off to liveAttachments.
            clearAttachments({ keepPreviews: true, deleteUnbound: false });
            setFileError(null);
          }
          setClarificationReplyTo(null);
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

  async function resume(expected?: {
    target: Identity;
    checkpointId: string;
    approvalId: string;
    kind: 'document' | 'browser';
  }) {
    const target = selectedRef.current;
    if (!target || busyRef.current || stopRef.current || unknownRef.current) return;
    if (
      expected &&
      (target.conversationId !== expected.target.conversationId ||
        target.runId !== expected.target.runId)
    )
      return;
    const version = selectionVersion.current;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    const requestController = new AbortController();
    readRef.current?.abort();
    receiptPollRef.current?.abort();
    readRef.current = requestController;
    try {
      const current = await readRun(target.conversationId, target.runId, requestController.signal);
      if (
        !mounted.current ||
        requestController.signal.aborted ||
        version !== selectionVersion.current
      )
        return;
      if (current.conversation_id !== target.conversationId || current.run_id !== target.runId)
        throw new Error('运行身份不匹配。');
      recordWechatReceipts(target.conversationId, [current]);
      setRun(current);
      if (
        expected &&
        (!(expected.kind === 'browser'
          ? (current.browser_use || current.local_browser_lease_id) &&
            current.status === 'suspended_approval' &&
            current.waiting &&
            'approval_kind' in current.waiting &&
            current.waiting.approval_kind === 'browser' &&
            current.waiting.approval_id === expected.approvalId
          : inlineDocumentWaiting(current, expected.approvalId)) ||
          current.waiting?.checkpoint_id !== expected.checkpointId)
      ) {
        setError('授权已记录，但原等待点已变化；本次未继续，请读取最新状态。');
        await refresh(false);
        return;
      }
      if (expected && !current.can_resume) {
        setError('授权已记录，但当前等待点不可继续；本次未继续。');
        return;
      }
      const request = selectResumeRequest(current, retryResume);
      if (!request) {
        setError('当前不可继续，请读取最新状态。此资格值不表示尚未批准。');
        return;
      }
      sessionStorage.setItem(
        `run-resume:${target.conversationId}:${target.runId}`,
        JSON.stringify(request),
      );
      setRetryResume(request);
      await stream(`${runPath(target.conversationId, target.runId)}/actions/resume`, request);
    } catch (failure) {
      if (
        mounted.current &&
        !requestController.signal.aborted &&
        version === selectionVersion.current
      )
        setError(failure instanceof Error ? failure.message : '继续结果待确认，请读取原运行。');
    } finally {
      if (readRef.current === requestController) readRef.current = null;
      busyRef.current = false;
      if (mounted.current && version === selectionVersion.current) setBusy(false);
    }
  }

  async function confirmDocument(detail: DocumentApprovalDetail) {
    const target = selectedRef.current;
    const waiting = run?.waiting;
    if (
      !target ||
      !waiting ||
      !inlineDocumentWaiting(run, detail.approval_id) ||
      target.conversationId !== detail.conversation_id ||
      target.runId !== detail.run_id ||
      busyRef.current ||
      stopRef.current ||
      unknownRef.current ||
      streamRef.current
    )
      return;
    const version = selectionVersion.current;
    const controller = new AbortController();
    reminderController.current = controller;
    busyRef.current = true;
    setBusy(true);
    setDocumentError(null);
    let confirmed = false;
    const valid = () =>
      mounted.current &&
      !controller.signal.aborted &&
      version === selectionVersion.current &&
      !stopRef.current &&
      !unknownRef.current;
    try {
      const current = await readRun(target.conversationId, target.runId, controller.signal);
      if (!valid()) return;
      if (
        current.conversation_id !== target.conversationId ||
        current.run_id !== target.runId ||
        !inlineDocumentWaiting(current, detail.approval_id) ||
        current.waiting?.checkpoint_id !== waiting.checkpoint_id
      )
        throw new Error('原文档等待点已改变；未提交授权。');
      const me = await loadMe(controller.signal);
      if (!valid()) return;
      const approved = await confirmInlineDocument({
        initial: detail,
        run: current,
        csrf: me.csrf_token,
        signal: controller.signal,
      });
      if (!valid()) return;
      setDocumentResults((previous) => ({ ...previous, [detail.approval_id]: approved }));
      confirmed = true;
    } catch (failure) {
      if (valid())
        setDocumentError({
          approvalId: detail.approval_id,
          message: `${failure instanceof Error ? failure.message : '授权结果尚未核验。'} 请读取原批准；重试只核对原请求，不换键。`,
        });
    } finally {
      if (reminderController.current === controller) reminderController.current = null;
      busyRef.current = false;
      if (mounted.current && version === selectionVersion.current) setBusy(false);
    }
    if (confirmed && valid())
      await resume({
        target,
        checkpointId: waiting.checkpoint_id,
        approvalId: detail.approval_id,
        kind: 'document',
      });
  }

  async function pause() {
    const target = selectedRef.current;
    if (
      !target ||
      pauseActionRef.current ||
      stopRef.current ||
      run?.status !== 'running' ||
      !run.can_pause ||
      run.pause
    )
      return;
    pauseActionRef.current = true;
    setPauseBusy(true);
    setError(null);
    const version = selectionVersion.current;
    const controller = new AbortController();
    pauseController.current = controller;
    const valid = () =>
      mounted.current && !controller.signal.aborted && version === selectionVersion.current;
    try {
      const me = await loadMe(controller.signal);
      if (!valid()) return;
      const storageKey = `run-pause:${target.conversationId}:${target.runId}:${run.attempt_id}`;
      const key = sessionStorage.getItem(storageKey) ?? crypto.randomUUID();
      sessionStorage.setItem(storageKey, key);
      await requestUserPause(
        target.conversationId,
        target.runId,
        key,
        me.csrf_token,
        controller.signal,
      );
      if (valid()) await refresh();
    } catch (failure) {
      if (valid()) {
        setError(
          `${failure instanceof Error ? failure.message : '暂停请求失败。'} 请读取运行状态，重试使用原请求键。`,
        );
        await refresh();
      }
    } finally {
      if (pauseController.current === controller) {
        pauseController.current = null;
        pauseActionRef.current = false;
        if (mounted.current && version === selectionVersion.current) setPauseBusy(false);
      }
    }
  }

  async function continuePaused() {
    const target = selectedRef.current;
    if (
      !target ||
      busyRef.current ||
      pauseActionRef.current ||
      stopRef.current ||
      unknownRef.current ||
      streamRef.current ||
      !userPauseCanContinue(run)
    )
      return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    const version = selectionVersion.current;
    const controller = new AbortController();
    pauseController.current = controller;
    const valid = () =>
      mounted.current && !controller.signal.aborted && version === selectionVersion.current;
    try {
      const current = await readRun(target.conversationId, target.runId, controller.signal);
      if (!valid()) return;
      if (
        current.conversation_id !== target.conversationId ||
        current.run_id !== target.runId ||
        !userPauseCanContinue(current) ||
        current.pause?.pause_id !== run?.pause?.pause_id
      )
        throw new Error('暂停点已变化或不可继续，请读取最新状态。');
      setRun(current);
      const pauseId = current.pause!.pause_id;
      const storageKey = `run-continue:${target.conversationId}:${target.runId}:${pauseId}`;
      const key = sessionStorage.getItem(storageKey) ?? crypto.randomUUID();
      sessionStorage.setItem(storageKey, key);
      await stream(
        `${runPath(target.conversationId, target.runId)}/actions/continue`,
        { pause_id: pauseId },
        undefined,
        key,
      );
    } catch (failure) {
      if (valid())
        setError(`${failure instanceof Error ? failure.message : '继续失败。'} 请读取原运行状态。`);
    } finally {
      if (pauseController.current === controller) {
        pauseController.current = null;
        busyRef.current = false;
        if (mounted.current && version === selectionVersion.current) setBusy(false);
      }
    }
  }

  async function stop() {
    const target = selectedRef.current;
    if (!target || stopRef.current) return;
    stopRef.current = true;
    setStopping(true);
    setError(null);
    const version = selectionVersion.current;
    const request = new AbortController();
    cancelRef.current = request;
    try {
      const me = await loadMe(request.signal);
      if (!mounted.current || request.signal.aborted || version !== selectionVersion.current)
        return;
      const storageKey = `run-cancel:${target.conversationId}:${target.runId}`;
      const key = sessionStorage.getItem(storageKey) ?? crypto.randomUUID();
      sessionStorage.setItem(storageKey, key);
      const cancelled = RunViewSchema.parse(
        await readEnvelope(
          await api.api.v1
            .conversations({ id: encodeURIComponent(target.conversationId) })
            .runs({ run: encodeURIComponent(target.runId) })
            .actions.cancel.post(
              { idempotency_key: key, reason: 'user_requested' },
              writeOptions(me.csrf_token, request.signal),
            ),
        ),
      );
      if (!mounted.current || request.signal.aborted || version !== selectionVersion.current)
        return;
      if (cancelled.conversation_id !== target.conversationId || cancelled.run_id !== target.runId)
        throw new Error('停止回执身份不匹配。');
      setRun(cancelled);
      // Abort only after the server accepts cancellation, never as a fake receipt.
      pauseController.current?.abort();
      reminderController.current?.abort();
      followRef.current?.abort();
      streamRef.current?.abort();
      await refresh();
    } catch (failure) {
      if (mounted.current && !request.signal.aborted && version === selectionVersion.current)
        setError(
          `${failure instanceof Error ? failure.message : '停止响应丢失。'} 停止结果待确认，请读取原运行。`,
        );
    } finally {
      stopRef.current = false;
      if (mounted.current && version === selectionVersion.current) setStopping(false);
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
      if (restoredFiles.success) setFiles(restoredFiles.data);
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
    if (!readOnly) restorePendingSend(conversationId);
    void refresh();
    return () => {
      mounted.current = false;
      fileRead.current?.abort();
      attachmentUpload.current?.abort();
      revokeAttachmentPreviews(attachmentsRef.current);
      revokeAttachmentPreviews(liveAttachmentsRef.current);
      abandonUnboundAttachments(attachmentsRef.current);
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
    clearFiles({ deleteUnboundAttachments: true });
    pendingSend.current = null;
    pendingStorage.current = null;
    busyRef.current = false;
    stopRef.current = false;
    unknownRef.current = false;
    leaveAllowed.current = false;
    setSelected(selectedRef.current);
    setEvents([]);
    setMessages([]);
    setRuns([]);
    if (!sameConversation) setReceiptState(null);
    setRun(null);
    setInput('');
    setSkill(null);
    setIntent(initialIntent ?? 'chat');
    setBrowserUrl('');
    setHistoryReady(false);
    if (!sameConversation) setNewsAdmitted(false);
    setReading(true);
    setStreaming(false);
    setAdmitting(false);
    setClarificationReplyTo(null);
    setBusy(false);
    setStopping(false);
    setLiveReply(false);
    setLiveOriginal(null);
    setLiveSkill(null);
    replaceLiveAttachments([]);
    setError(null);
    setReadError(null);
    setRetryResume(null);
    setSendUncertain(false);
    setSendRetryEligible(false);
    setEffectsUnknown(false);
    resetApprovalResults();
    setAmbiguousProposal(null);
    setFoldChoice('');
    setLeaving(false);
    if (!readOnly) restorePendingSend(conversationId);
    void refresh();
    // Refs distinguish an accepted new-send URL update from an explicit selection.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId, runId, initialIntent, readOnly]);

  useEffect(() => {
    compactController.current?.abort();
    compactController.current = null;
    compactLock.current = false;
    compactRequest.current = null;
    setCompactStatus(null);
    if (readOnly) return;
    const stored = sessionStorage.getItem(`conversation-compact:${conversationId}`);
    if (!stored) return;
    try {
      const request = CompactRequestSchema.parse(JSON.parse(stored));
      if (request.conversationId !== conversationId) throw new Error('压缩请求会话不匹配。');
      if (request.runId && request.receipt && request.runId !== request.receipt.run_id)
        throw new Error('压缩回执与原运行不匹配。');
      if (request.receipt && compactIsFinal(request.receipt)) {
        finishCompact(request, request.receipt);
      } else {
        compactRequest.current = request;
        setCompactStatus(
          request.receipt
            ? { phase: 'waiting', receipt: request.receipt, message: null }
            : { phase: 'uncertain', receipt: null, message: '原压缩请求结果未知；不会自动重试。' },
        );
      }
    } catch {
      setCompactStatus({
        phase: 'uncertain',
        receipt: null,
        message: '原压缩请求记录无法读取，不能安全重试。',
      });
    }
    return () => {
      compactController.current?.abort();
    };
  }, [conversationId, runId, readOnly]);

  useEffect(() => {
    const request = compactRequest.current;
    const receipt = request?.receipt;
    if (compactStatus?.phase !== 'waiting' || !request || !receipt?.run_id || !receipt.pause_id)
      return;
    const controller = new AbortController();
    const cid = request.conversationId;
    const version = selectionVersion.current;
    let timer = 0;
    const valid = () =>
      mounted.current &&
      !controller.signal.aborted &&
      conversationRef.current === cid &&
      version === selectionVersion.current;
    const poll = async () => {
      try {
        const current = await readCompact(
          cid,
          receipt.run_id!,
          receipt.pause_id!,
          controller.signal,
        );
        if (!valid()) return;
        const next = { ...request, receipt: current };
        compactRequest.current = next;
        sessionStorage.setItem(`conversation-compact:${cid}`, JSON.stringify(next));
        if (compactIsFinal(current)) {
          finishCompact(request, current);
          return;
        }
        setCompactStatus({ phase: 'waiting', receipt: current, message: null });
        timer = window.setTimeout(() => void poll(), 1500);
      } catch (failure) {
        if (valid())
          setCompactStatus({
            phase: 'read_error',
            receipt: compactRequest.current?.receipt ?? receipt,
            message: `${failure instanceof Error ? failure.message : '读取压缩状态失败。'} 本次只读查询未继续运行。`,
          });
      }
    };
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
    // Polling is read-only and tied to the original operation identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    conversationId,
    runId,
    compactStatus?.phase,
    compactStatus?.receipt?.pause_id,
    compactGeneration,
  ]);

  useConversationFollow({
    // Historical runs retain their recorded status but have no live execution to follow.
    selected: readOnly ? null : selected,
    run,
    streaming,
    generation: followGeneration,
    followRef,
    followed,
    mounted,
    selectionVersion,
    cursors,
    acceptEvent,
    setLiveReply,
    setRun,
    refresh,
    setReadError,
  });

  useEffect(() => {
    const outstanding = [...wechatReceipts].flatMap(([id, status]) =>
      awaitingWechatDelivery(status) ? [id] : [],
    );
    if (!outstanding.length) return;
    let stopped = false;
    let timer = 0;
    let inFlight: AbortController | null = null;
    const schedule = () => {
      timer = window.setTimeout(() => void poll(), 5000);
    };
    async function poll() {
      if (stopped || conversationRef.current !== conversationId) return;
      if (receiptPollRef.current || readRef.current || admissionReadRef.current) {
        schedule();
        return;
      }
      const request = new AbortController();
      inFlight = request;
      receiptPollRef.current = request;
      const version = selectionVersion.current;
      const valid = () =>
        mounted.current &&
        !stopped &&
        !request.signal.aborted &&
        conversationRef.current === conversationId &&
        version === selectionVersion.current;
      try {
        const receipts: Pick<RunView, 'run_id' | 'wechat_delivery'>[] = [];
        for (const id of outstanding) {
          if (!valid()) return;
          try {
            const current = await readRun(conversationId, id, request.signal);
            if (current.conversation_id === conversationId && current.run_id === id)
              receipts.push(current);
          } catch {
            // An unavailable receipt must not block other receipts or conversation actions.
          }
        }
        if (valid()) recordWechatReceipts(conversationId, receipts);
      } finally {
        if (receiptPollRef.current === request) receiptPollRef.current = null;
        inFlight = null;
        if (!stopped) schedule();
      }
    }
    schedule();
    return () => {
      stopped = true;
      clearTimeout(timer);
      inFlight?.abort();
    };
  }, [conversationId, wechatReceipts, recordWechatReceipts]);

  useEffect(() => {
    if (
      readOnly ||
      !selected ||
      run?.run_id !== selected.runId ||
      (run.pause?.status !== 'pending' &&
        !(
          run.status === 'paused' &&
          run.pause?.reason === 'runtime' &&
          run.pause.purpose === 'automatic_compact'
        ))
    )
      return;
    const controller = new AbortController();
    const version = selectionVersion.current;
    const automatic = run.pause?.reason === 'runtime' && run.pause.purpose === 'automatic_compact';
    let timer = 0;
    const poll = async () => {
      try {
        const current = await readRun(selected.conversationId, selected.runId, controller.signal);
        if (!mounted.current || controller.signal.aborted || version !== selectionVersion.current)
          return;
        if (
          current.conversation_id !== selected.conversationId ||
          current.run_id !== selected.runId
        )
          throw new Error('运行身份不匹配。');
        recordWechatReceipts(selected.conversationId, [current]);
        if (automatic && current.status === 'running' && !current.pause) {
          // Drop the old attempt's streams and reconnect read-only from the
          // persisted cursor. The accepted admission is never sent again.
          streamRef.current?.abort();
          followRef.current?.abort();
          followRef.current = null;
          followed.current = null;
          setFollowGeneration((generation) => generation + 1);
        }
        setRun(current);
        if (automatic && current.status !== 'running' && current.status !== 'paused') {
          void refresh();
          return;
        }
        if (
          current.pause?.status === 'pending' ||
          (current.status === 'paused' &&
            current.pause?.reason === 'runtime' &&
            current.pause.purpose === 'automatic_compact')
        )
          timer = window.setTimeout(() => void poll(), 1500);
        else if (!automatic) void refresh();
      } catch (failure) {
        if (mounted.current && !controller.signal.aborted && version === selectionVersion.current) {
          setReadError(failure instanceof Error ? failure.message : '运行状态读取失败。');
          timer = window.setTimeout(() => void poll(), 1500);
        }
      }
    };
    timer = window.setTimeout(() => void poll(), 1500);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [
    readOnly,
    selected?.conversationId,
    selected?.runId,
    run?.run_id,
    run?.status,
    run?.pause?.status,
    run?.pause?.reason,
    run?.pause?.purpose,
    recordWechatReceipts,
  ]);

  const previousTranscript = useRef<Map<string, RunTranscript>>(new Map());
  const transcript = useMemo(() => {
    const next = collectRunTranscripts(events, { previous: previousTranscript.current });
    previousTranscript.current = next;
    return next;
  }, [events]);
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
    files,
    fileError,
    fileBlockedReason,
    addFiles,
    removeFile: (index) => {
      if (fileRead.current || busyRef.current || sendUncertain) return;
      setFiles((draft) => draft.filter((_, i) => i !== index));
      setFileError(null);
    },
    storageEnabled,
    modelImageInput,
    attachments,
    uploadingAttachments,
    addAttachments,
    removeAttachment: (index) => {
      if (attachmentUpload.current || busyRef.current || sendUncertain) return;
      const target = attachmentsRef.current[index];
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      if (target) abandonUnboundAttachments([target]);
      const next = attachmentsRef.current.filter((_, i) => i !== index);
      attachmentsRef.current = next;
      setAttachments(next);
      setFileError(null);
    },
    setInput: (text) => {
      setInput(text);
      setAmbiguousProposal(null);
      setFoldChoice('');
    },
    intent,
    setIntent: (next) => {
      if (next !== 'chat') {
        clearFiles({ deleteUnboundAttachments: true });
        setSelectedLocalBrowserLeaseIdState(null);
      }
      if (next === 'browser') {
        setSkill(null);
        setClarificationReplyTo(null);
      } else {
        setBrowserUrl('');
      }
      setIntent(next);
      setAmbiguousProposal(null);
      setFoldChoice('');
    },
    skill,
    setSkill: (value) => {
      if (busyRef.current || sendUncertain) return;
      if (value) setSelectedLocalBrowserLeaseIdState(null);
      setSkill(value);
    },
    browserAllowed,
    browserUrl,
    setBrowserUrl,
    localBrowserLeases,
    selectedLocalBrowserLeaseId,
    setSelectedLocalBrowserLeaseId: (leaseId) => {
      if (busyRef.current || sendUncertain) return;
      if (leaseId) {
        clearFiles({ deleteUnboundAttachments: true });
        setSkill(null);
        setClarificationReplyTo(null);
        setBrowserUrl('');
        if (intent !== 'chat') setIntent('chat');
      }
      setSelectedLocalBrowserLeaseIdState(leaseId);
    },
    refreshLocalBrowserLeases,
    decideLocalBrowser: async (leaseId, approvalId, input, signal) => {
      const me = await loadMe(signal);
      signal.throwIfAborted();
      if (!mounted.current || readOnly || stopRef.current) {
        throw new Error('会话已切换或正在停止，未发送审批操作。');
      }
      return decideLocalBrowserApprovalRequest(leaseId, approvalId, input, me.csrf_token, signal);
    },
    grantLocalBrowserOrigin: async (leaseId, origin, signal) => {
      const me = await loadMe(signal);
      signal.throwIfAborted();
      if (!mounted.current || readOnly || stopRef.current) {
        throw new Error('会话已切换或正在停止，未发送放行操作。');
      }
      return grantLocalBrowserOriginRequest(leaseId, origin, me.csrf_token, signal);
    },
    revokeLocalBrowser: async (leaseId, reason, signal) => {
      const me = await loadMe(signal);
      signal.throwIfAborted();
      if (!mounted.current || readOnly) {
        throw new Error('会话已切换，未发送停止控制操作。');
      }
      const updated = await revokeLocalBrowserLeaseRequest(leaseId, reason, me.csrf_token, signal);
      void refreshLocalBrowserLeases();
      return updated;
    },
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
    events,
    openingPending: emptyHistory && pendingOpening === conversationId,
    messages,
    runs,
    runScopes,
    wechatReceipts,
    liveReply,
    liveOriginal,
    liveSkill,
    liveAttachments,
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
    readError,
    busy,
    reading,
    stopping,
    streaming,
    retryResume,
    sendUncertain,
    sendRetryEligible,
    admitting,
    clarificationSourceId,
    clarificationReply,
    setClarificationReply: (value) => {
      setClarificationReplyTo(value ? clarificationSourceId : null);
    },
    ambiguousProposal,
    foldChoice,
    setFoldChoice,
    eligibility,
    active,
    effectsUnknown,
    observeEffect,
    transcript,
    send,
    documentResults,
    documentError,
    confirmDocument,
    resume,
    resumeBrowser: (target, checkpointId, approvalId) =>
      resume({ kind: 'browser', target, checkpointId, approvalId }),
    controlBrowser: async (target, action, signal) => {
      const version = selectionVersion.current;
      const me = await loadMe(signal);
      signal.throwIfAborted();
      if (
        !mounted.current ||
        readOnly ||
        version !== selectionVersion.current ||
        target.conversationId !== selectedRef.current?.conversationId ||
        target.runId !== selectedRef.current?.runId ||
        stopRef.current
      )
        throw new Error('浏览器任务已切换或正在停止，未发送操作。');
      return postBrowserTask(target.runId, action, me.csrf_token, signal);
    },
    pause,
    continuePaused,
    pauseBusy,
    compactStatus,
    compactBusy: compactStatus?.phase === 'submitting',
    compactAvailable:
      !stopping &&
      !pauseBusy &&
      !sendUncertain &&
      !effectsUnknown &&
      (!compactStatus || compactStatus.phase === 'done') &&
      (!streaming || Boolean(selected)),
    compactRetryAllowed:
      compactStatus?.phase === 'uncertain' && compactRetryEligible(compactRequest.current),
    retryCompact: async () => {
      await compact(true);
    },
    refreshCompact: () => {
      if (compactRequest.current?.receipt)
        setCompactStatus({
          phase: 'waiting',
          receipt: compactRequest.current.receipt,
          message: null,
        });
      setCompactGeneration((value) => value + 1);
    },
    stop,
    refresh: async (clearError) => {
      await refresh(clearError);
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
