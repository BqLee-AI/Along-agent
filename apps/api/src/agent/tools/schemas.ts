// ToolGateway input contracts (issue #9): docs/agent/02 §v0 五工具 schema.
// Every schema is .strict(): unknown fields (including injected runtime ids
// such as user_id/conversation_id/run_id/request_id and time internals such as
// fire_at_utc/fold/offset) are rejected at the gateway and audited as deny.
import { z } from 'zod';
import {
  BrowserUseActionSchema,
  ReadAttachmentSliceInputSchema,
  SandboxRunInputSchema,
  RecurringCommandSchema,
} from '@along/contracts';
import {
  PublicWebSearchQuerySchema,
  ReadMemorySourceInputSchema,
  ResearchSourceIdSchema,
  WebResearchPurposeSchema,
} from '../../platform/harness-contracts';
import { DesktopUseActionSchema } from '../../platform/desktop-tool-contracts';

import { TASK_STATES } from './contracts.js';

const WallReminderInputSchema = z
  .object({
    raw_time_text: z.string().min(1).max(1000),
    timezone_hint: z.string().min(1).max(100).nullable().optional(),
    note: z.string().min(1).max(1000),
    occurrence: z.literal('once'),
  })
  .strict();

export const CreateReminderInputSchema = z.union([
  WallReminderInputSchema,
  z
    .object({
      raw_time_text: z.string().min(1).max(1000),
      timezone_hint: z.string().min(1).max(100).nullable().optional(),
      note: z.string().min(1).max(1000),
      occurrence: z.literal('once'),
      time_kind: z.literal('elapsed'),
      duration_seconds: z.number().int().positive().safe(),
    })
    .strict(),
]);

export const ListTasksInputSchema = z
  .object({
    state: z.enum(TASK_STATES).nullable().optional(),
    limit: z.number().int().min(1).max(50).default(20),
  })
  .strict();

export const PaginatedListTasksInputSchema = ListTasksInputSchema.extend({
  after_task_id: z.string().uuid().optional(),
  future_only: z.boolean().optional(),
});
export const TaskIdInputSchema = z.object({ task_id: z.string().uuid() }).strict();
export const CancelReminderInputSchema = TaskIdInputSchema.extend({
  expected_note: z.string().max(1000).nullable().optional(),
  expected_wall_time: z.string().min(1).max(64).optional(),
  expected_timezone_id: z.string().min(1).max(100).optional(),
});

const followupSourceText = z.string().trim().min(1).max(1000);
const registerFollowupInput = z
  .object({
    workspace_id: z.string().min(1).max(128),
    path: z.string().min(1).max(2048),
    condition: followupSourceText,
    raw_time_text: followupSourceText,
  })
  .strict();
const listFollowupsInput = z.object({ after_followup_id: z.string().uuid().optional() }).strict();
const cancelFollowupInput = z.object({ followup_id: z.string().uuid() }).strict();

export const ReadBriefCardsInputSchema = z
  .object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    card_ids: z.array(z.string().uuid()).max(50).nullable().optional(),
  })
  .strict();

export const GetUserPrefsInputSchema = z.object({}).strict();

export const SetUserTimezoneInputSchema = z
  .object({ timezone_id: z.string().min(1).max(100).nullable() })
  .strict();

export const WorkspaceApplyReplaceInputSchema = z
  .object({ approval_id: z.string().uuid() })
  .strict();
export const DelegatedWorkspaceListInputSchema = z
  .object({ path: z.string(), workspace_id: z.string().min(1) })
  .strict();
export const DelegatedWorkspaceGrepInputSchema = z
  .object({ path: z.string(), literal: z.string().min(1), workspace_id: z.string().min(1) })
  .strict();
export const DelegatedWorkspaceReadInputSchema = z
  .object({ path: z.string().min(1), workspace_id: z.string().min(1) })
  .strict();
export const WorkspaceChangeSchema = z.discriminatedUnion('kind', [
  z
    .object({ kind: z.literal('literal'), old_text: z.string().min(1), new_text: z.string() })
    .strict(),
  z.object({ kind: z.literal('full'), new_content: z.string() }).strict(),
]);
export const WorkspaceReplaceInputSchema = z
  .object({
    read_invocation_id: z.string().uuid(),
    change: WorkspaceChangeSchema,
  })
  .strict();
export const WorkspaceCreateInputSchema = z
  .object({
    workspace_id: z.string().min(1),
    output_directory: z.string(),
    filename: z.string().min(1),
    content: z.string(),
  })
  .strict();
export const DelegatedWorkspaceProposeInputSchema = WorkspaceReplaceInputSchema;
export const DELEGATED_WORKSPACE_READ_SCHEMAS = {
  workspace_list: DelegatedWorkspaceListInputSchema,
  workspace_grep: DelegatedWorkspaceGrepInputSchema,
  workspace_read: DelegatedWorkspaceReadInputSchema,
} as const;

export const ReadRunObservationInputSchema = z
  .object({
    source_invocation_id: z.string().uuid(),
    field: z.enum(['content', 'matches', 'entries', 'failures']),
    offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    limit: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
export type ReadRunObservationInput = z.infer<typeof ReadRunObservationInputSchema>;
export const RememberMemoryInputSchema = z
  .object({ content: z.string().trim().min(1).max(12000) })
  .strict();
export const RecallMemoriesInputSchema = z
  .object({ query: z.string().trim().min(1).max(500) })
  .strict();

// Reuse the domain's strict command shapes, dropping only the host-assigned key.
// The original user quote proves which request supplied the proposed scope.
const [create, replace, pause, resume, stop, skip, override] = RecurringCommandSchema.options;
const recurringSource = { source_quote: z.string().trim().min(1).max(8192) };
const recurringCreate = create.omit({ idempotency_key: true }).extend(recurringSource);
const recurringUpdate = z.union([
  replace.omit({ idempotency_key: true }).extend(recurringSource),
  pause.omit({ idempotency_key: true }).extend(recurringSource),
  resume.omit({ idempotency_key: true }).extend(recurringSource),
  override.omit({ idempotency_key: true }).extend(recurringSource),
]);
const recurringCancel = z.union([
  stop.omit({ idempotency_key: true }).extend(recurringSource),
  skip.omit({ idempotency_key: true }).extend(recurringSource),
]);

export const TOOL_INPUT_SCHEMAS = {
  load_skill: z.object({ name: z.string().min(1).max(128) }).strict(),
  create_reminder: CreateReminderInputSchema,
  list_recurring_reminders: z.object({}).strict(),
  create_recurring_reminder: recurringCreate,
  update_recurring_reminder: recurringUpdate,
  cancel_recurring_reminder: recurringCancel,
  list_tasks: ListTasksInputSchema,
  get_task: TaskIdInputSchema,
  cancel_reminder: CancelReminderInputSchema,
  register_followup: registerFollowupInput,
  list_followups: listFollowupsInput,
  cancel_followup: cancelFollowupInput,
  read_brief_cards: ReadBriefCardsInputSchema,
  get_user_prefs: GetUserPrefsInputSchema,
  set_user_timezone: SetUserTimezoneInputSchema,
  workspace_list: DelegatedWorkspaceListInputSchema,
  workspace_grep: DelegatedWorkspaceGrepInputSchema,
  workspace_read: DelegatedWorkspaceReadInputSchema,
  feishu_docx_read: z.object({}).strict(),
  learn_docs_search: z.object({}).strict(),
  browser_read_public_page: z.object({ url: z.string().startsWith('https://').max(2048) }).strict(),
  browser_download_public_csv: z.object({}).strict(),
  browser_use: BrowserUseActionSchema,
  desktop_use: DesktopUseActionSchema,
  browser_search_public_web: z.object({ query: PublicWebSearchQuerySchema }).strict(),
  email_search_read: z
    .object({
      connection_ids: z.array(z.string().uuid()).max(10).optional(),
      folder_ids: z.array(z.string().uuid()).max(20).optional(),
      lookback_days: z.number().int().min(1).max(30).default(7),
      max_messages: z.number().int().min(1).max(20).default(10),
    })
    .strict(),
  propose_email_send: z
    .object({
      // Optional when host freezes active write target(s) at Run admission (P1-03).
      target_connection_id: z.string().uuid().optional(),
      target_grant_revision: z.string().uuid().optional(),
      sender: z.string().min(3).max(320).optional(),
      envelope_recipients: z.array(z.string().min(3).max(320)).min(1).max(50).optional(),
      to: z.array(z.string().min(3).max(320)).min(1).max(50),
      cc: z.array(z.string().min(3).max(320)).max(50).default([]),
      bcc: z.array(z.string().min(3).max(320)).max(50).default([]),
      subject: z.string().max(998),
      body: z.string().max(64000),
      reply_mode: z.enum(['standalone', 'single', 'thread']).default('standalone'),
      source_invocation_id: z.string().uuid().optional(),
      source_email_uid: z.number().int().positive().optional(),
      source_folder_id: z.string().uuid().optional(),
      source_connection_id: z.string().uuid().optional(),
    })
    .strict(),
  // B6: Only mode='create' without participants or invitations is permitted in Feishu Calendar v4.
  propose_feishu_calendar_event: z
    .object({
      // Optional when host freezes the active calendar write target at Run admission (P1-03).
      target_connection_id: z.string().uuid().optional(),
      target_grant_revision: z.string().uuid().optional(),
      mode: z.literal('create'),
      calendar_id: z.string().min(1).max(256),
      title: z.string().min(1).max(512),
      description: z.string().max(16000).default(''),
      start_raw_time_text: z.string().min(1).max(500),
      end_raw_time_text: z.string().min(1).max(500),
      timezone_hint: z.string().min(1).max(100).nullable().optional(),
      participants: z.array(z.string()).max(0).default([]),
      invitation_effect: z
        .enum(['none', 'no_invitation', 'no-invitation', '无邀请', '不邀请他人'])
        .default('none'),
    })
    .strict(),
  browser_research_public_web: z.union([
    z
      .object({ query: PublicWebSearchQuerySchema, purpose: WebResearchPurposeSchema.optional() })
      .strict(),
    z
      .object({
        sources: z
          .array(ResearchSourceIdSchema)
          .min(1)
          .max(6)
          .refine((sources) => new Set(sources).size === sources.length),
      })
      .strict(),
  ]),
  workspace_propose_replace: DelegatedWorkspaceProposeInputSchema,
  workspace_replace: WorkspaceReplaceInputSchema,
  workspace_create: WorkspaceCreateInputSchema,
  workspace_apply_replace: WorkspaceApplyReplaceInputSchema,
  read_run_observation: ReadRunObservationInputSchema,
  read_attachment_slice: ReadAttachmentSliceInputSchema,
  sandbox_run: SandboxRunInputSchema,
  remember_memory: RememberMemoryInputSchema,
  recall_memories: RecallMemoriesInputSchema,
  read_memory_source: ReadMemorySourceInputSchema,
} as const;
