import type { CreatedApproval, ExternalActionConfig } from '../../features/approvals/public.js';
import type {
  ActiveEmailWriteGrantOption,
  FrozenEmailReadScopeEntry,
  StandingEmailAccess,
} from '../../features/email-connectors/public.js';
import type { ActiveCalendarWriteGrantOption } from '../../features/office-connectors/public.js';
import type { TimeContext, TimeFailure } from '../../features/time/public.js';
import type { FeishuBotDocxGrant } from '../../features/office-connectors/public.js';
import type {
  AttachmentSlicePayload,
  BrowserApprovalPayload,
  BrowserUsePayload,
  EmailSearchReadPayload,
  ExternalActionProposalReceipt,
  DesktopApprovalPayload,
  DesktopUsePayload,
  FrozenMcpTool,
  FrozenSkillCandidate,
  HarnessApprovalDecision,
  HarnessR3Context,
  BrowserDownloadPublicCsvPayload,
  BrowserReadPublicPagePayload,
  BrowserResearchPublicWebPayload,
  BrowserSearchPublicWebPayload,
  LearnDocsSearchPayload,
  RemoteMcpResultPayload,
  SandboxRunPayload,
  SkillLoadedPayload,
} from '@along/contracts';
import type {
  FollowupRegisteredPayload,
  FollowupListedPayload,
  FollowupCancelledPayload,
  RecurringReminder,
  RecurringCommand,
} from '@along/contracts';
import type {
  WorkspaceGrant,
  WorkspaceResult,
  DocumentApprovalReceipt,
  ElapsedTimeBasis,
  HarnessMemorySourceSchema,
} from '@along/contracts';
import type { RunOwnership } from '../execution/driver/ownership.js';
import type { AccountMemoryDisclosureScope } from '../../features/memory/public.js';
import type { RemoteMcpServiceOptions } from '../../features/remote-mcp/public.js';
import type { DesktopAgentHub } from '../../features/desktop/public.js';
import type { InMemoryDesktopImagePart } from '../../features/model-providers/public.js';
import type { z } from 'zod';

export const DELEGATION_WORKSPACE_READ_TOOL_IDS = [
  'workspace_list',
  'workspace_grep',
  'workspace_read',
] as const;
export const DELEGATION_WORKSPACE_WRITE_TOOL_IDS = [
  'workspace_replace',
  'workspace_propose_replace',
  'workspace_apply_replace',
] as const;
export const DELEGATION_WORKSPACE_CREATE_TOOL_IDS = ['workspace_create'] as const;
export const CONTEXT_TOOL_IDS = ['read_run_observation'] as const;
export const MEMORY_TOOL_IDS = ['remember_memory', 'recall_memories'] as const;
export const MEMORY_SOURCE_TOOL_ID = 'read_memory_source' as const;
/** @deprecated Historical R3 milestone alias; use `MEMORY_TOOL_IDS`. */
export const R3_MEMORY_TOOL_IDS = MEMORY_TOOL_IDS;
/** @deprecated Historical R3 milestone alias; use `MEMORY_SOURCE_TOOL_ID`. */
export const R3_MEMORY_SOURCE_TOOL_ID = MEMORY_SOURCE_TOOL_ID;
export const DELEGATION_TOOL_IDS = [
  'get_user_prefs',
  'set_user_timezone',
  'create_reminder',
  'list_tasks',
  'get_task',
  'cancel_reminder',
  'list_recurring_reminders',
  'create_recurring_reminder',
  'update_recurring_reminder',
  'cancel_recurring_reminder',
  'read_brief_cards',
  'read_run_observation',
] as const;
export const FOLLOWUP_TOOL_IDS = [
  'register_followup',
  'list_followups',
  'cancel_followup',
] as const;
export const EXTERNAL_ACTION_PROPOSAL_TOOL_IDS = [
  'propose_email_send',
  'propose_feishu_calendar_event',
] as const;
export const EXTERNAL_ACTION_TOOL_IDS = [
  'email_search_read',
  ...EXTERNAL_ACTION_PROPOSAL_TOOL_IDS,
] as const;
export type ToolId =
  | (typeof DELEGATION_TOOL_IDS)[number]
  | (typeof FOLLOWUP_TOOL_IDS)[number]
  | (typeof EXTERNAL_ACTION_TOOL_IDS)[number]
  | (typeof DELEGATION_WORKSPACE_READ_TOOL_IDS)[number]
  | (typeof DELEGATION_WORKSPACE_WRITE_TOOL_IDS)[number]
  | (typeof DELEGATION_WORKSPACE_CREATE_TOOL_IDS)[number]
  | (typeof MEMORY_TOOL_IDS)[number]
  | typeof MEMORY_SOURCE_TOOL_ID
  | 'feishu_docx_read'
  | 'learn_docs_search'
  | 'browser_read_public_page'
  | 'browser_download_public_csv'
  | 'browser_use'
  | 'desktop_use'
  | 'browser_search_public_web'
  | 'browser_research_public_web'
  | 'read_attachment_slice'
  | 'sandbox_run'
  | 'load_skill';

/** Shared capability predicate for paginated `list_tasks` parameters (`after_task_id`, `future_only`). */
export function canPaginateTaskList(allowlist: readonly string[]): boolean {
  return allowlist.includes('get_task') && allowlist.includes('cancel_reminder');
}

export const TASK_STATES = [
  'saved',
  'pending_schedule',
  'scheduled',
  'fired',
  'missed',
  'cancel_pending',
  'cancelled',
] as const;

export type RunTaint = 'private_local' | 'external_untrusted' | 'revocable_private';
export interface ToolDefinition {
  readonly executionKind: ExecutionKind;
  readonly policyClass: 'L0' | 'L1' | 'L2' | 'L3';
  readonly parallelSafe: boolean;
  readonly producesTaint: ReadonlySet<RunTaint> | 'inherit';
  readonly freeFormEgress: boolean;
  readonly createsPersistentCopy: boolean;
  readonly contextOnly: boolean;
  readonly localDelivery?:
    | 'workspace-create'
    | 'workspace-edit'
    | 'personal-reminder'
    | 'external-proposal';
  readonly oncePerRun?: true;
}
export interface RunToolPolicyContext {
  /** Host bindings for this Run only, never a model-supplied or live remote catalog. */
  frozenToolPolicies?: ReadonlyMap<string, ToolDefinition>;
  requiredMemoryScope?: AccountMemoryDisclosureScope;
  /** Frozen skill directory for this Run, used to distinguish narrowing skills from unconstrained ones. */
  skillCatalog?: readonly FrozenSkillCandidate[];
}

export interface ToolContext extends RunToolPolicyContext {
  ownerId: string;
  conversationId: string;
  runId: string;
  attemptId: string;
  ownership?: RunOwnership;
  requestId: string;
  allowlist: readonly string[];
  authorizationRevision?: 'delegation/1';
  confirmedTimezone: string | null;
  anchorReceivedAtUtc: string;
  receivedAtUtc: string;
  foldChoice: 'first' | 'second' | 'none';
  timeContext: TimeContext;
  workspaceGrant?: WorkspaceGrant | null;
  workspaceGrants?: WorkspaceGrant[];
  feishuDocx?: { connectionId: string; sessionId: string; url: string } | FeishuBotDocxGrant;
  mcpTools?: readonly FrozenMcpTool[];
  remoteMcpOptions?: RemoteMcpServiceOptions | undefined;
  externalActionConfig?: ExternalActionConfig | undefined;
  emailStanding?: StandingEmailAccess | undefined;
  /** Exact email read scope frozen at Run admission (omitted when no email grant exists). */
  emailReadScope?: readonly FrozenEmailReadScopeEntry[];
  frozenMaxLookbackDays?: number;
  frozenMaxMessages?: number;
  /** Exact SMTP/Feishu calendar write targets frozen at Run admission (omitted when absent). */
  emailWriteTargets?: readonly ActiveEmailWriteGrantOption[];
  calendarWriteTarget?: ActiveCalendarWriteGrantOption;
  formLearnQuery?: (signal: AbortSignal) => Promise<string | null>;
  r3Context?: HarnessR3Context;
  browserApproval?: Extract<HarnessApprovalDecision, { kind: 'browser' }>;
  desktopApproval?: Extract<HarnessApprovalDecision, { kind: 'desktop' }>;
  desktopHub?: DesktopAgentHub;
  desktopUse?: { device_id: string; app_scope?: string[] };
  modelImageInput?: boolean | null;
  /** In-memory single-turn handoff for redacted browser screenshots (never written to PG or snapshot v4). */
  onEphemeralBrowserImage?: (image: {
    invocationId: string;
    mediaType: 'image/png' | 'image/jpeg';
    data: string;
    redacted: boolean;
    som: boolean;
  }) => void;
  /** In-memory sliding-window handoff for desktop observation JPEG frames (never persisted to PG/snapshot v4). */
  onEphemeralDesktopImage?: (image: InMemoryDesktopImagePart) => void;
  documentEdit?: {
    base_read_invocation_id: string;
    relative_path: string;
    base_version: string;
    exact_new_content?: string;
    new_version?: string;
    operation_error?: 'literal_not_found' | 'literal_not_unique' | 'unchanged';
    replaces_invocation_id?: string;
  };
  documentCreate?: {
    output_directory: string;
    directory_identity: string;
    relative_path: string;
    content_base64: string;
    new_version: string;
    replaces_invocation_id?: string;
  };
  signal?: AbortSignal;
}
export interface ApprovalPayload {
  kind: 'approval';
  approval: CreatedApproval;
  echo_text: string;
  card_id: string;
  original_text: string;
}
export interface ClarifyPayload {
  kind: 'clarify';
  reason: string;
  phrase_key: string;
  text: string;
}
export interface TimeErrorPayload {
  kind: 'time_error';
  error: TimeFailure;
}
export interface ListTasksPayload {
  kind: 'list_tasks';
  tasks: {
    task_id: string;
    note_preview: string;
    fire_at_local_text: string;
    timezone_id: string;
    state: string;
  }[];
  has_more: boolean;
  next_cursor?: string | null;
}
export interface TaskDetailPayload {
  kind: 'task_detail';
  task: {
    task_id: string;
    note: string | null;
    fire_at_local_text: string;
    timezone_id: string;
    state: string;
    series_id?: string;
    series_revision?: number;
    series_slot_key?: string;
  };
}
export interface ReminderCancelledPayload {
  kind: 'reminder_cancelled';
  task_id: string;
  state: string;
  duplicate: boolean;
}
export interface BriefPayload {
  kind: 'brief';
  brief_id: string;
  date: string;
  timezone_id?: string;
  cards: {
    card_id: string;
    kind: string;
    title: string;
    body_text: string;
    source_refs: string[];
    presentation_version: string;
    state?: string;
    series_id?: string;
    series_revision?: number;
    series_slot_key?: string;
  }[];
}
export interface PrefsPayload {
  kind: 'prefs';
  timezone_id: string | null;
  alias_version: string;
  quiet_hours: null;
  locale: null;
}
export interface TimezoneSettingPayload {
  kind: 'timezone_setting';
  timezone_id: string | null;
  previous_timezone_id: string | null;
  alias_version: string;
}
export interface TaskCreatedPayload {
  kind: 'task_created';
  task_id: string;
  state: 'saved';
  wall_time: string;
  timezone_id: string;
  fold: 0 | 1;
  resolved_utc_offset_seconds: number;
  tzdb_version: string | null;
  time_basis?: ElapsedTimeBasis;
  display_version?: 'elapsed/1';
  fire_at_utc: string;
  original_note: string | null;
}
// Internal non-transactional evidence, not a registered product tool.
export interface EvidencePayload {
  kind: 'effect_evidence';
  evidence_ref: string;
}
export interface DocumentApprovalPayload {
  kind: 'document_approval';
  approval: DocumentApprovalReceipt;
}
export interface MemorySavedPayload {
  kind: 'memory_saved';
  memory_id: string;
  content: string;
}
export interface MemoryRecallPayload {
  kind: 'memory_recall';
  items: {
    memory_id: string;
    content: string;
    match?: 'literal' | 'semantic' | 'unfiltered';
    conversation_id: string | null;
    message_ids: string[];
    created_at: string;
    updated_at: string;
  }[];
  completeness: 'complete' | 'degraded' | 'incomplete';
}
export type MemorySourcePayload = z.infer<typeof HarnessMemorySourceSchema>;
export interface FeishuDocxPayload {
  kind: 'feishu_docx_read';
  source: { type: 'feishu_docx'; url: string; title: string; identity?: 'bot' };
  revision: { before: number; after: number };
  fetched_at: string;
  content_hash: string;
  representation: 'plain_text';
  completeness: 'complete_plain_text';
  content: string;
}
export type ToolPayload =
  | ApprovalPayload
  | DocumentApprovalPayload
  | BrowserApprovalPayload
  | BrowserUsePayload
  | DesktopApprovalPayload
  | DesktopUsePayload
  | ClarifyPayload
  | TimeErrorPayload
  | ListTasksPayload
  | TaskDetailPayload
  | ReminderCancelledPayload
  | FollowupRegisteredPayload
  | FollowupListedPayload
  | FollowupCancelledPayload
  | { kind: 'recurring_reminders_listed'; items: RecurringReminder[] }
  | {
      kind: 'recurring_reminder_changed';
      action: RecurringCommand['action'];
      reminder: RecurringReminder;
    }
  | BriefPayload
  | PrefsPayload
  | TimezoneSettingPayload
  | TaskCreatedPayload
  | MemorySavedPayload
  | MemoryRecallPayload
  | MemorySourcePayload
  | FeishuDocxPayload
  | LearnDocsSearchPayload
  | RemoteMcpResultPayload
  | SkillLoadedPayload
  | BrowserReadPublicPagePayload
  | BrowserDownloadPublicCsvPayload
  | BrowserSearchPublicWebPayload
  | BrowserResearchPublicWebPayload
  | AttachmentSlicePayload
  | SandboxRunPayload
  | EmailSearchReadPayload
  | ExternalActionProposalReceipt
  | EvidencePayload
  | WorkspaceResult;
export type ToolResult =
  | { status: 'ok'; result: ToolPayload }
  | { status: 'denied'; error: { code: string; message: string } }
  | { status: 'failed'; error: { code: string; message: string } }
  | { status: 'unknown'; error: { code: string; message: string } };
export type ToolOutcome = ToolResult & { invocationId: string; replayed: boolean };
export type ExecutionKind = 'local' | 'read_only' | 'non_transactional';
export interface InvocationInput {
  invocationId: string;
  toolId: string;
  args: unknown;
}
export interface ReservationInput {
  callKey: string;
  toolId: string;
  args: unknown;
  executionKind: ExecutionKind;
}
