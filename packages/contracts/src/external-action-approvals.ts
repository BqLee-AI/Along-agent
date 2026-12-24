import { z } from 'zod';

// The router and frozen presentation admission must share the exact wire limit.
export const MAX_HTTP_BODY_BYTES = 131072;

const id = z.string().uuid();
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const timestamp = z.string().datetime();
const identifier = z.string().min(1);
const recipient = z.string().min(1);
const recipients = z.array(recipient);

export const ExternalActionKindSchema = z.enum([
  'email_send',
  'feishu_calendar_upsert',
  'feishu_doc_write',
]);
export type ExternalActionKind = z.infer<typeof ExternalActionKindSchema>;

// These are frozen normalized time facts supplied by the trusted calendar adapter,
// never a request for the Web or approval layer to resolve wall time again.
const calendarTime = z.strictObject({
  wall_time: identifier,
  timezone_id: identifier,
  utc: timestamp,
  display: identifier,
});

export const ExternalActionSchema = z
  .discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('email_send'),
      sender: identifier,
      envelope_recipients: recipients.min(1),
      to: recipients,
      cc: recipients,
      bcc: recipients,
      subject: z.string(),
      body: z.string(),
    }),
    z.strictObject({
      kind: z.literal('feishu_calendar_upsert'),
      mode: z.enum(['create', 'update']),
      calendar_id: identifier,
      event_id: identifier.nullable(),
      base_version: identifier.nullable(),
      title: z.string(),
      description: z.string(),
      start: calendarTime,
      end: calendarTime,
      participants: recipients,
      invitation_effect: identifier,
    }),
    z.strictObject({
      kind: z.literal('feishu_doc_write'),
      document_id: identifier,
      position: identifier,
      base_version: identifier,
      before: z.string(),
      after: z.string(),
      visibility_effect: identifier,
    }),
  ])
  .refine((action) => {
    if (action.kind !== 'feishu_calendar_upsert') return true;
    // Updates cannot silently fall back to creation when their target disappears.
    return action.mode === 'update'
      ? action.event_id !== null && action.base_version !== null
      : action.event_id === null && action.base_version === null;
  }, 'Calendar creation and updates require distinct target/version bindings.');
export type ExternalAction = z.infer<typeof ExternalActionSchema>;

export const ExternalActionStateSchema = z.enum([
  'pending',
  'approved',
  'rejected',
  'expired',
  'superseded',
]);
export type ExternalActionState = z.infer<typeof ExternalActionStateSchema>;
export const ExternalActionEffectStateSchema = z.enum([
  'not_started',
  'dispatching',
  'executed',
  'failed',
  'unknown',
]);
export type ExternalActionEffectState = z.infer<typeof ExternalActionEffectStateSchema>;
export const ExternalActionApprovalRefSchema = z.strictObject({
  approval_kind: z.literal('external_action'),
  approval_id: id,
});
export type ExternalActionApprovalRef = z.infer<typeof ExternalActionApprovalRefSchema>;

export const ExternalActionApprovalSummarySchema = ExternalActionApprovalRefSchema.extend({
  href: z.string(),
  title: z.string().min(1),
  expires_at: timestamp,
}).refine((summary) => summary.href === `/external-action-approvals/${summary.approval_id}`);
export type ExternalActionApprovalSummary = z.infer<typeof ExternalActionApprovalSummarySchema>;

export const ExternalActionEffectSchema = z.strictObject({
  status: ExternalActionEffectStateSchema,
  permit_id: id.nullable(),
  permitted_at: timestamp.nullable(),
  upstream_receipt_id: z.string().min(1).nullable(),
  dispatch_ended_at: timestamp.nullable(),
  resolved_at: timestamp.nullable(),
  conflict: z.boolean(),
});
export type ExternalActionEffect = z.infer<typeof ExternalActionEffectSchema>;

export const ExternalActionApprovalDetailSchema = ExternalActionApprovalRefSchema.extend({
  action_kind: ExternalActionKindSchema,
  state: ExternalActionStateSchema,
  created_at: timestamp,
  expires_at: timestamp,
  presentation_version: identifier.nullable(),
  presentation_hash: digest.nullable(),
  action_correlation_key: digest.nullable(),
  // Null is an explicit withdrawal of disclosure qualification, not empty content.
  preview: z.strictObject({ body: z.string(), action: ExternalActionSchema }).nullable(),
  decision: z
    .strictObject({ action: z.enum(['confirm', 'reject']), created_at: timestamp })
    .nullable(),
  effect: ExternalActionEffectSchema,
  can_confirm: z.boolean(),
  can_reject: z.boolean(),
  can_revise: z.boolean(),
  can_reconcile: z.boolean(),
  replaces_approval_id: id.nullable(),
  successor_approval_id: id.nullable(),
  blocked_by_approval_id: id.nullable(),
});
export type ExternalActionApprovalDetail = z.infer<typeof ExternalActionApprovalDetailSchema>;

// Keep the exact bytes reviewed by the owner; trimming or normalizing text would
// turn a different presentation into authorization for the frozen action.
export const ExternalActionDecisionBodySchema = z.strictObject({
  idempotency_key: id,
  presentation_hash: digest,
  seen_content: z.string(),
});
export type ExternalActionDecisionBody = z.infer<typeof ExternalActionDecisionBodySchema>;
export const ExternalActionRevisionBodySchema = z.strictObject({
  idempotency_key: id,
  presentation_version: identifier,
  presentation_hash: digest,
  replacement: ExternalActionSchema,
});
export type ExternalActionRevisionBody = z.infer<typeof ExternalActionRevisionBodySchema>;
export const ExternalActionReconciliationBodySchema = z.strictObject({
  idempotency_key: id,
  permit_id: id,
  action_correlation_key: digest,
  basis: z
    .string()
    .max(4000)
    .refine((value) => value.trim().length > 0),
  confirmed_not_effective: z.literal(true),
});
export type ExternalActionReconciliationBody = z.infer<
  typeof ExternalActionReconciliationBodySchema
>;
export const ExternalActionOperationReceiptSchema = z.strictObject({
  approval_id: id,
  action: z.enum(['confirm', 'reject', 'revise', 'resolve_not_effective']),
  status: ExternalActionStateSchema,
  successor_approval_id: id.nullable(),
  duplicate: z.boolean(),
});
export type ExternalActionOperationReceipt = z.infer<typeof ExternalActionOperationReceiptSchema>;

/**
 * Independent receipt returned by propose_email_send / propose_feishu_calendar_event /
 * propose_feishu_doc_write. Never sets tool_invocations.approval_id or approval_ref.
 */
export const ExternalActionProposalReceiptSchema = z.strictObject({
  kind: z.literal('external_action_proposal'),
  approval_kind: z.literal('external_action'),
  approval_id: id,
  action_kind: ExternalActionKindSchema,
  presentation_hash: digest,
  expires_at: timestamp,
});
export type ExternalActionProposalReceipt = z.infer<typeof ExternalActionProposalReceiptSchema>;

export const STANDING_ACTION_CORRELATION_BLOCK_REASONS = [
  'related_dispatch_permitted',
  'related_effect_unknown',
  'contradictory_upstream_receipt',
  'delegation_rejected',
  'duplicate_in_batch',
] as const;
export const STANDING_ACTION_IDENTITY_BLOCK_REASONS = [
  'missing_correlation_identity',
  'ambiguous_correlation_identity',
] as const;
export const StandingActionBlockReasonSchema = z.enum([
  ...STANDING_ACTION_CORRELATION_BLOCK_REASONS,
  ...STANDING_ACTION_IDENTITY_BLOCK_REASONS,
]);
export type StandingActionBlockReason = z.infer<typeof StandingActionBlockReasonSchema>;

export const StandingActionBlockSchema = z
  .strictObject({
    ordinal: z.number().int().nonnegative(),
    action_kind: ExternalActionKindSchema,
    reason: StandingActionBlockReasonSchema,
    action_correlation_key: digest.nullable(),
    blocked_by_approval_id: id.nullable(),
    recorded_at: timestamp,
  })
  .refine((block) => {
    const isIdentity = (STANDING_ACTION_IDENTITY_BLOCK_REASONS as readonly string[]).includes(
      block.reason,
    );
    return isIdentity
      ? block.action_correlation_key === null && block.blocked_by_approval_id === null
      : block.action_correlation_key !== null && block.blocked_by_approval_id !== null;
  }, 'Action block fields must match reason class.');
export type StandingActionBlock = z.infer<typeof StandingActionBlockSchema>;

// feishu_doc_write is intentionally excluded from enabled standing proposal policies
// until Feishu Docx v1 provides a strict server-side version-equality precondition (B6).
export const StandingProposableActionKindSchema = z.enum(['email_send', 'feishu_calendar_upsert']);
export type StandingProposableActionKind = z.infer<typeof StandingProposableActionKindSchema>;

export const StandingActionProposalPolicySchema = z
  .strictObject({
    enabled: z.boolean(),
    allowedActions: z.array(StandingProposableActionKindSchema).max(2),
    emailWriteConnectionId: id.optional(),
    emailWriteGrantRevision: id.optional(),
    calendarWriteConnectionId: id.optional(),
    calendarWriteGrantRevision: id.optional(),
  })
  .refine((policy) => {
    if (new Set(policy.allowedActions).size !== policy.allowedActions.length) return false;
    if (!policy.enabled) return true;
    if (policy.allowedActions.length === 0) return false;
    if (
      policy.allowedActions.includes('email_send') &&
      (!policy.emailWriteConnectionId || !policy.emailWriteGrantRevision)
    ) {
      return false;
    }
    if (
      policy.allowedActions.includes('feishu_calendar_upsert') &&
      (!policy.calendarWriteConnectionId || !policy.calendarWriteGrantRevision)
    ) {
      return false;
    }
    return true;
  }, 'Enabled standing action proposal policy requires bound write connections and revisions.');
export type StandingActionProposalPolicy = z.infer<typeof StandingActionProposalPolicySchema>;

export const EmailSearchReadMessageSchema = z.strictObject({
  connection_id: id,
  folder_id: id,
  folder_name: z.string().min(1).max(255),
  uid_validity: z.number().int().nonnegative().nullable(),
  uid: z.number().int().positive(),
  email_address_normalized: z.string().min(1).max(320),
  message_id: z.string().min(1).max(998).nullable(),
  in_reply_to: z.array(z.string().min(1).max(998)).max(16),
  references: z.array(z.string().min(1).max(998)).max(32),
  header_status: z.enum(['valid', 'missing', 'ambiguous']),
  from: z.string().max(1000),
  subject: z.string().max(1000),
  date: z.string().nullable(),
  unread: z.boolean(),
  starred: z.boolean(),
  text_excerpt: z.string().max(32768),
  truncated: z.boolean(),
});
export type EmailSearchReadMessage = z.infer<typeof EmailSearchReadMessageSchema>;

export const EmailSearchReadPayloadSchema = z.strictObject({
  kind: z.literal('email_search_read'),
  lookback_days: z.number().int().min(1).max(30),
  max_messages: z.number().int().min(1).max(20),
  returned_count: z.number().int().min(0).max(20),
  truncated_by_limit: z.boolean(),
  messages: z.array(EmailSearchReadMessageSchema).max(20),
  folders: z
    .array(
      z.strictObject({
        connection_id: id,
        connection_grant_revision: id,
        folder_id: id,
        folder_grant_revision: id,
        folder_name: z.string().min(1).max(255),
        uid_validity: z.number().int().nonnegative().nullable(),
        total_matched: z.number().int().nonnegative(),
        returned_count: z.number().int().nonnegative(),
        truncated_by_limit: z.boolean(),
      }),
    )
    .max(20),
});
export type EmailSearchReadPayload = z.infer<typeof EmailSearchReadPayloadSchema>;
