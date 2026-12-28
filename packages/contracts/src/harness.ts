import { z } from 'zod';
import {
  ElapsedTimeBasisSchema,
  ExecutionLifecycleSchema,
  GoalResultSchema,
  MissingBotPermissionSchema,
} from './goals';
import { SandboxArtifactViewSchema } from './sandbox';
import { workspaceSummarySchema } from './workspaces';

const uuid = z.string().uuid();
const reference = z.string().min(1).max(128);
const small = z.string().max(512);
const payloadText = z.string().max(8192);
const utf8 = new TextEncoder();
const unpairedSurrogate = /[\uD800-\uDFFF]/u;

export const boundedUtf8 = (max: number) =>
  z
    .string()
    .max(max)
    .refine((value) => !unpairedSurrogate.test(value) && utf8.encode(value).byteLength <= max, {
      message: `expected at most ${max} UTF-8 bytes of Unicode text`,
    });

export const TimeFailureSchema = z
  .object({
    code: z.enum([
      'NONEXISTENT_LOCAL_TIME',
      'AMBIGUOUS_LOCAL_TIME',
      'TZDB_UNAVAILABLE',
      'UNKNOWN_TIMEZONE',
    ]),
    message: payloadText,
    http_status: z.union([z.literal(422), z.literal(503)]),
    details: z
      .object({
        wall_time: small,
        timezone_id: small,
        ruleset_id: small,
        candidates: z
          .array(
            z
              .object({
                fold_choice: z.enum(['first', 'second']),
                offset_seconds: z.number().int(),
                fire_at_utc: small,
              })
              .strict(),
          )
          .max(2)
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const TaskCreatedSchema = z
  .object({
    kind: z.literal('task_created'),
    task_id: uuid,
    state: z.literal('saved'),
    wall_time: small,
    timezone_id: small,
    fold: z.union([z.literal(0), z.literal(1)]),
    resolved_utc_offset_seconds: z.number().int(),
    tzdb_version: small.nullable(),
    fire_at_utc: small,
    original_note: payloadText.nullable(),
    time_basis: ElapsedTimeBasisSchema.optional(),
    display_version: z.literal('elapsed/1').optional(),
  })
  .strict()
  .refine((task) =>
    task.time_basis
      ? task.display_version === 'elapsed/1' &&
        (task.tzdb_version !== null ||
          (task.timezone_id === 'UTC' && task.fold === 0 && task.resolved_utc_offset_seconds === 0))
      : task.display_version === undefined && task.tzdb_version !== null,
  );

export const PublicWebPageSchema = z
  .object({
    url: boundedUtf8(2048).refine((value) => {
      try {
        const url = new URL(value);
        return url.protocol === 'https:' && !url.username && !url.password && !url.port;
      } catch {
        return false;
      }
    }),
    title: boundedUtf8(512),
    text: boundedUtf8(12000).refine((value) => value.length > 0),
    truncated: z.boolean(),
  })
  .strict();

export const BrowserReportSchema = z
  .object({
    source_url: PublicWebPageSchema.shape.url,
    cutoff: z.string().date(),
    total: z.number().int().min(0).max(5000),
    overdue: z.number().int().min(0).max(5000),
  })
  .strict();
export type BrowserReport = z.infer<typeof BrowserReportSchema>;

export const CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT = 'browser_search_public_web_contextual';

export const followupReceiptFields = {
  followup_id: uuid,
  due_at: z.string().datetime({ precision: 0 }),
  expires_at: z.string().datetime({ precision: 0 }),
};

export const FollowupBaseViewSchema = z
  .object({
    ...followupReceiptFields,
    status: z.enum([
      'scheduled',
      'queued',
      'expired',
      'rejected',
      'running',
      'paused',
      'suspended_approval',
      'done',
      'failed',
      'cancelled',
    ]),
    reason: small.nullable(),
    run_id: uuid.nullable(),
    path: z.string().min(1).max(2048),
    condition: z.string().min(1).max(1000),
    outcome: z.enum(['condition_met', 'condition_not_met', 'needs_input', 'failed']).nullable(),
    delivery_status: z.enum(['pending', 'unknown', 'accepted']).nullable(),
    receipt_id: reference.nullable(),
  })
  .strict();

const validFollowupDelivery = (row: z.infer<typeof FollowupBaseViewSchema>) =>
  (row.delivery_status === null || row.outcome === 'condition_met') &&
  (row.delivery_status === 'accepted' ? row.receipt_id !== null : row.receipt_id === null);

export const FollowupViewSchema = FollowupBaseViewSchema.refine(validFollowupDelivery);

export const FollowupPageSchema = z
  .object({
    kind: z.literal('followups_listed'),
    followups: z.array(FollowupViewSchema).max(20),
    next_cursor: uuid.nullable(),
  })
  .strict();
export type FollowupListedPayload = z.infer<typeof FollowupPageSchema>;

export const ExecutionKindSchema = z.enum(['business', 'harness']);
export type ExecutionKind = z.infer<typeof ExecutionKindSchema>;

export const RunStatusSchema = z.enum([
  'running',
  'paused',
  'suspended_approval',
  'done',
  'failed',
  'cancelled',
]);

export const RunModelSelectionSchema = z.discriminatedUnion('state', [
  z
    .object({
      state: z.literal('available'),
      provider_id: uuid,
      provider_name: z.string(),
      model_id: z.string().min(1),
    })
    .strict(),
  z.object({ state: z.literal('legacy_unavailable') }).strict(),
  z.object({ state: z.literal('not_applicable') }).strict(),
]);

export const RunViewSchema = z
  .object({
    run_id: uuid,
    conversation_id: uuid,
    execution: ExecutionKindSchema,
    model_selection: RunModelSelectionSchema,
    status: RunStatusSchema,
    browser_report: BrowserReportSchema.optional(),
    browser_use: z.literal(true).optional(),
    desktop_use: z.literal(true).optional(),
    missing_permissions: z.array(MissingBotPermissionSchema).min(1).max(8).optional(),
    sandbox_artifacts: z.array(SandboxArtifactViewSchema).max(64).optional(),
    wechat_delivery: z
      .enum(['pending', 'unbound', 'sending', 'accepted', 'failed', 'unknown', 'skipped'])
      .optional(),
    attempt_id: uuid,
    attempt_no: z.number().int().positive(),
    waiting: z
      .union([
        z.object({ checkpoint_id: uuid, invocation_id: uuid, approval_id: uuid }).strict(),
        z
          .object({
            checkpoint_id: uuid,
            invocation_id: uuid,
            approval_id: uuid,
            approval_kind: z.enum(['document', 'browser', 'desktop']),
          })
          .strict(),
      ])
      .nullable(),
    pause: z
      .object({
        pause_id: uuid,
        reason: z.enum(['user', 'runtime']),
        purpose: z.enum(['none', 'manual_compact', 'automatic_compact']),
        status: z.enum(['pending', 'paused']),
      })
      .strict()
      .nullable()
      .optional(),
    can_pause: z.boolean().optional(),
    can_continue: z.boolean().optional(),
    can_authorize_waiting: z.boolean().optional(),
    workspace: workspaceSummarySchema.optional(),
    workspaces: z.array(workspaceSummarySchema).optional(),
    can_resume: z.boolean(),
    authorization_revision: z.literal('delegation/1').optional(),
    execution_lifecycle: ExecutionLifecycleSchema.optional(),
    goal_result: GoalResultSchema.nullable().optional(),
    document_effects: z
      .array(
        z
          .object({
            workspace_id: z.string().min(1),
            path: z.string(),
            invocation_id: uuid,
            read_invocation_id: uuid.nullable(),
            version: z.string().nullable(),
            operation: z.enum(['create', 'replace']).optional(),
            status: z.enum(['applied', 'verified', 'conflict', 'failed', 'unknown']),
          })
          .strict(),
      )
      .optional(),
    created_reminders: z
      .array(
        TaskCreatedSchema.innerType()
          .extend({ invocation_id: uuid })
          .refine((task) =>
            task.time_basis
              ? task.display_version === 'elapsed/1' &&
                (task.tzdb_version !== null ||
                  (task.timezone_id === 'UTC' &&
                    task.fold === 0 &&
                    task.resolved_utc_offset_seconds === 0))
              : task.display_version === undefined && task.tzdb_version !== null,
          ),
      )
      .max(64)
      .optional(),
    reminder_time_errors: z
      .array(z.object({ invocation_id: uuid, error: TimeFailureSchema }).strict())
      .max(64)
      .optional(),
  })
  .strict();

export type RunView = z.infer<typeof RunViewSchema>;
