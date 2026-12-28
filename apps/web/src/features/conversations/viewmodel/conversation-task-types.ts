import type { MutableRefObject } from 'react';
import type {
  ChatFile,
  ConversationRunHistoryItem,
  DocumentApprovalDetail,
  MessageHistoryItem,
  MissingBotPermission,
  RunView,
  SkillMetadata,
  WorkspaceSummary,
} from '@along/contracts';
import { AmbiguousTimeDetailsSchema } from '@along/stream-protocol';
import type { ThreadEvent } from '@along/stream-protocol';
import { z } from 'zod';
import type { Me } from '@/shared/session/identity';
import type { ModelAdmissionConflictKind } from '@/features/model-settings/model/model-readiness';
import type {
  CompactReceipt,
  ResumeRequest,
  RunTranscript,
} from '@/features/conversations/model/conversation-run';
import type { TaskIntent } from '@/features/conversations/model/task';
import type { BrowserCommand, BrowserTaskState } from '../model/browser-task';
import type { StagedChatAttachment } from '../model/chat-attachments';

export interface ConversationTaskRefs {
  mounted: MutableRefObject<boolean>;
  conversation: MutableRefObject<string>;
  selected: MutableRefObject<ConversationIdentity | null>;
  selectionVersion: MutableRefObject<number>;
  me: MutableRefObject<Me | null>;
  busy: MutableRefObject<boolean>;
  stop: MutableRefObject<boolean>;
  pauseAction: MutableRefObject<boolean>;
  unknown: MutableRefObject<boolean>;
  pauseController: MutableRefObject<AbortController | null>;
  stream: MutableRefObject<AbortController | null>;
  follow: MutableRefObject<AbortController | null>;
  followed: MutableRefObject<string | null>;
  read: MutableRefObject<AbortController | null>;
  admissionRead: MutableRefObject<AbortController | null>;
  receiptPoll: MutableRefObject<AbortController | null>;
  cancel: MutableRefObject<AbortController | null>;
  send: MutableRefObject<AbortController | null>;
  reminderController: MutableRefObject<AbortController | null>;
  pendingSend: MutableRefObject<PendingSendRecord | null>;
  pendingStorage: MutableRefObject<string | null>;
  cursors: MutableRefObject<Map<string, number>>;
  events: MutableRefObject<ThreadEvent[]>;
}

export type AmbiguousProposal = z.infer<typeof AmbiguousTimeDetailsSchema> & {
  raw_text: string;
  source_run_id: string;
};

export type ConversationIdentity = { conversationId: string; runId: string };
export type WechatDelivery = NonNullable<RunView['wechat_delivery']>;
export type WechatReceipts = ReadonlyMap<string, WechatDelivery>;
export const emptyWechatReceipts: WechatReceipts = new Map();

export type RunScope = Pick<RunView, 'workspace' | 'workspaces'>;
export type RunScopes = ReadonlyMap<string, RunScope>;
export const emptyRunScopes: RunScopes = new Map();

export function awaitingWechatDelivery(status: WechatDelivery) {
  return status === 'pending' || status === 'sending';
}

export const PendingSendSchema = z
  .object({ text: z.string(), body: z.record(z.unknown()), skillName: z.string().optional() })
  .strict();

export type PendingSendRecord = z.infer<typeof PendingSendSchema>;
export type ChosenSkill = NonNullable<MessageHistoryItem['skill']>;

export type ConversationTaskError =
  | string
  | { modelConflictKind: ModelAdmissionConflictKind }
  | { missingPermissions: MissingBotPermission[]; message: string }
  | null;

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
  selected: ConversationIdentity | null;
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
  resumeBrowser: (
    target: ConversationIdentity,
    checkpointId: string,
    requestId: string,
  ) => Promise<void>;
  resumeDesktop: (
    target: ConversationIdentity,
    checkpointId: string,
    approvalId: string,
  ) => Promise<void>;
  controlBrowser: (
    target: ConversationIdentity,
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
