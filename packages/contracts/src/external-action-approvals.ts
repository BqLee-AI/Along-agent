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
