import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  type PgTableExtraConfigValue,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { bytea } from './_types.js';
import { conversations, personalBots, toolInvocations } from './conversations.js';
import { users } from './identity.js';
import { storedObjects } from './platform.js';

export const approvalRevisionRequests = pgTable(
  'approval_revision_requests',
  {
    ownerId: uuid('owner_id').notNull(),
    idempotencyKey: uuid('idempotency_key').notNull(),
    targetApprovalId: uuid('target_approval_id').notNull(),
    requestHash: text('request_hash').notNull(),
    anchorReceivedAtUtc: timestamp('anchor_received_at_utc', { withTimezone: true, mode: 'string' })
      .default(sql`clock_timestamp()`)
      .notNull(),
    successorApprovalId: uuid('successor_approval_id'),
  },
  (table) => [
    primaryKey({
      columns: [table.ownerId, table.idempotencyKey],
      name: 'approval_revision_requests_pkey',
    }),
    unique('approval_revision_requests_successor_approval_id_key').on(table.successorApprovalId),
    foreignKey({
      columns: [table.successorApprovalId],
      foreignColumns: [approvals.id],
      name: 'approval_revision_requests_successor_approval_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.targetApprovalId],
      foreignColumns: [approvals.id],
      name: 'approval_revision_requests_target_approval_id_fkey',
    }).onDelete('restrict'),
    check(
      'approval_revision_requests_check',
      sql`((successor_approval_id IS NULL) OR (successor_approval_id <> target_approval_id))`,
    ),
    check(
      'approval_revision_requests_request_hash_check',
      sql`(request_hash ~ '^[0-9a-f]{64}$'::text)`,
    ),
  ],
);

export const approvals = pgTable(
  'approvals',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    conversationId: uuid('conversation_id'),
    originalText: text('original_text'),
    fireAtUtc: timestamp('fire_at_utc', { withTimezone: true, mode: 'string' }).notNull(),
    wallTime: text('wall_time').notNull(),
    timezoneId: text('timezone_id').notNull(),
    fold: smallint('fold').default(0).notNull(),
    resolvedUtcOffsetSeconds: integer('resolved_utc_offset_seconds').notNull(),
    tzdbVersion: text('tzdb_version'),
    occurrence: text('occurrence').default('single').notNull(),
    presentationHash: text('presentation_hash').notNull(),
    presentationVersion: text('presentation_version').notNull(),
    state: text('state').default('pending').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    consumedTaskId: uuid('consumed_task_id'),
    supersedesApprovalId: uuid('supersedes_approval_id'),
    kind: text('kind').default('create_task').notNull(),
    targetTaskId: uuid('target_task_id'),
    expectedStateVersion: integer('expected_state_version'),
    decidedAt: timestamp('decided_at', { withTimezone: true, mode: 'string' }),
  },
  (table) => [
    unique('approvals_consumed_task_id_uniq').on(table.consumedTaskId),
    foreignKey({
      columns: [table.targetTaskId],
      foreignColumns: [tasks.id],
      name: 'approvals_target_task_id_fkey',
    }).onDelete('restrict'),
    check(
      'approvals_cancel_target_check',
      sql`(((kind = 'create_task'::text) AND (target_task_id IS NULL) AND (expected_state_version IS NULL)) OR ((kind = 'cancel_task'::text) AND (target_task_id IS NOT NULL) AND (expected_state_version IS NOT NULL)))`,
    ),
    check('approvals_fold_check', sql`(fold = ANY (ARRAY[0, 1]))`),
    check(
      'approvals_kind_check',
      sql`(kind = ANY (ARRAY['create_task'::text, 'cancel_task'::text]))`,
    ),
    check('approvals_occurrence_check', sql`(occurrence = 'single'::text)`),
    check(
      'approvals_state_check',
      sql`(state = ANY (ARRAY['pending'::text, 'consumed'::text, 'rejected'::text, 'expired'::text, 'superseded'::text]))`,
    ),
    check(
      'approvals_tzdb_version_check',
      sql`((tzdb_version IS NOT NULL) OR ((kind = 'cancel_task'::text) AND (timezone_id = 'UTC'::text) AND (fold = 0) AND (resolved_utc_offset_seconds = 0)))`,
    ),
    index('approvals_expires_at_idx').on(table.expiresAt),
    index('approvals_owner_kind_idx').on(table.ownerId, table.kind),
    index('approvals_owner_state_idx').on(table.ownerId, table.state),
    uniqueIndex('approvals_supersedes_approval_id_uniq')
      .on(table.supersedesApprovalId)
      .where(sql`(supersedes_approval_id IS NOT NULL)`),
  ],
);

export const documentApprovalDecisions = pgTable(
  'document_approval_decisions',
  {
    ownerId: uuid('owner_id').notNull(),
    idempotencyKey: uuid('idempotency_key').notNull(),
    targetApprovalId: uuid('target_approval_id').notNull(),
    action: text('action').notNull(),
    requestHash: text('request_hash').notNull(),
    decision: text('decision').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.ownerId, table.idempotencyKey],
      name: 'document_approval_decisions_pkey',
    }),
    foreignKey({
      columns: [table.targetApprovalId],
      foreignColumns: [documentApprovals.id],
      name: 'document_approval_decisions_target_approval_id_fkey',
    }).onDelete('restrict'),
    check(
      'document_approval_decisions_action_check',
      sql`(action = ANY (ARRAY['confirm'::text, 'reject'::text]))`,
    ),
    check(
      'document_approval_decisions_check',
      sql`(((action = 'confirm'::text) AND (decision = 'approved'::text)) OR ((action = 'reject'::text) AND (decision = 'rejected'::text)))`,
    ),
    check(
      'document_approval_decisions_decision_check',
      sql`(decision = ANY (ARRAY['approved'::text, 'rejected'::text]))`,
    ),
    check(
      'document_approval_decisions_request_hash_check',
      sql`(request_hash ~ '^[0-9a-f]{64}$'::text)`,
    ),
  ],
);

export const documentApprovals = pgTable(
  'document_approvals',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    runId: uuid('run_id').notNull(),
    workspaceId: text('workspace_id').notNull(),
    workspaceGrant: jsonb('workspace_grant').notNull(),
    relativePath: text('relative_path').notNull(),
    baseReadInvocationId: uuid('base_read_invocation_id').notNull(),
    baseVersion: text('base_version').notNull(),
    exactNewContent: text('exact_new_content').notNull(),
    newVersion: text('new_version').notNull(),
    presentationVersion: text('presentation_version').notNull(),
    presentationHash: text('presentation_hash').notNull(),
    preview: jsonb('preview').notNull(),
    state: text('state').default('pending').notNull(),
    applyInvocationId: uuid('apply_invocation_id'),
    replacesApprovalId: uuid('replaces_approval_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    unique('document_approvals_apply_invocation_id_key').on(table.applyInvocationId),
    unique('document_approvals_replaces_approval_id_key').on(table.replacesApprovalId),
    foreignKey({
      columns: [table.replacesApprovalId],
      foreignColumns: [documentApprovals.id],
      name: 'document_approvals_replaces_approval_id_fkey',
    }).onDelete('restrict'),
    check('document_approvals_base_version_check', sql`(base_version ~ '^[0-9a-f]{64}$'::text)`),
    check(
      'document_approvals_check',
      sql`((apply_invocation_id IS NULL) OR (state = 'approved'::text))`,
    ),
    check(
      'document_approvals_check1',
      sql`((replaces_approval_id IS NULL) OR (replaces_approval_id <> id))`,
    ),
    check('document_approvals_check2', sql`(base_version <> new_version)`),
    check('document_approvals_new_version_check', sql`(new_version ~ '^[0-9a-f]{64}$'::text)`),
    check(
      'document_approvals_presentation_hash_check',
      sql`(presentation_hash ~ '^[0-9a-f]{64}$'::text)`,
    ),
    check(
      'document_approvals_presentation_version_check',
      sql`(presentation_version = 'document_replace.v1'::text)`,
    ),
    check('document_approvals_preview_check', sql`(jsonb_typeof(preview) = 'object'::text)`),
    check('document_approvals_relative_path_check', sql`(length(relative_path) > 0)`),
    check(
      'document_approvals_state_check',
      sql`(state = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text]))`,
    ),
    check(
      'document_approvals_workspace_grant_check',
      sql`(jsonb_typeof(workspace_grant) = 'object'::text)`,
    ),
    check('document_approvals_workspace_id_check', sql`(length(workspace_id) > 0)`),
    index('document_approvals_owner_run').on(table.ownerId, table.runId),
  ],
);

export const externalActionApprovals = pgTable(
  'external_action_approvals',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    sourceKind: text('source_kind').notNull(),
    sourceInvocationId: uuid('source_invocation_id'),
    standingRunId: uuid('standing_run_id'),
    sourceActionOrdinal: integer('source_action_ordinal'),
    delegationId: text('delegation_id').notNull(),
    sourceEvidence: jsonb('source_evidence').notNull(),
    correlationBasis: jsonb('correlation_basis').notNull(),
    actionCorrelationKey: text('action_correlation_key').notNull(),
    targetConnectionId: uuid('target_connection_id').notNull(),
    targetPurpose: text('target_purpose').notNull(),
    targetGrantRevision: uuid('target_grant_revision').notNull(),
    actionKind: text('action_kind').notNull(),
    frozenAction: jsonb('frozen_action').notNull(),
    presentationVersion: text('presentation_version').notNull(),
    presentationHash: text('presentation_hash').notNull(),
    seenContent: text('seen_content').notNull(),
    replacesApprovalId: uuid('replaces_approval_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    state: text('state').default('pending').notNull(),
    effectState: text('effect_state').default('not_started').notNull(),
    permitId: uuid('permit_id'),
    permittedAt: timestamp('permitted_at', { withTimezone: true, mode: 'string' }),
    executorInstanceId: uuid('executor_instance_id'),
    executorProcessIdentity: jsonb('executor_process_identity'),
    dispatchEndedAt: timestamp('dispatch_ended_at', { withTimezone: true, mode: 'string' }),
    dispatchEndReason: text('dispatch_end_reason'),
    dispatchEndEvidence: jsonb('dispatch_end_evidence'),
    upstreamReceiptId: text('upstream_receipt_id'),
    upstreamReceipt: jsonb('upstream_receipt'),
    effectUpdatedAt: timestamp('effect_updated_at', { withTimezone: true, mode: 'string' }),
    blockedByApprovalId: uuid('blocked_by_approval_id'),
    blockedReason: text('blocked_reason'),
  },
  (table): PgTableExtraConfigValue[] => [
    unique('external_action_approvals_owner_id_id_key').on(table.ownerId, table.id),
    unique('external_action_approvals_permit_id_key').on(table.permitId),
    foreignKey({
      columns: [table.ownerId, table.blockedByApprovalId],
      foreignColumns: [externalActionApprovals.ownerId, externalActionApprovals.id],
      name: 'external_action_approvals_owner_id_blocked_by_approval_id_fkey',
    }),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'external_action_approvals_owner_id_fkey',
    }),
    foreignKey({
      columns: [table.ownerId, table.replacesApprovalId],
      foreignColumns: [externalActionApprovals.ownerId, externalActionApprovals.id],
      name: 'external_action_approvals_owner_id_replaces_approval_id_fkey',
    }),
    foreignKey({
      columns: [table.ownerId, table.sourceInvocationId],
      foreignColumns: [toolInvocations.ownerId, toolInvocations.invocationId],
      name: 'external_action_approvals_owner_id_source_invocation_id_fkey',
    }),
    foreignKey({
      columns: [table.ownerId, table.standingRunId],
      foreignColumns: [standingTaskRuns.ownerId, standingTaskRuns.id],
      name: 'external_action_approvals_owner_id_standing_run_id_fkey',
    }),
    check(
      'external_action_approvals_action_correlation_key_check',
      sql`(action_correlation_key ~ '^[0-9a-f]{64}$'::text)`,
    ),
    check(
      'external_action_approvals_correlation_basis_check',
      sql`(jsonb_typeof(correlation_basis) = 'object'::text)`,
    ),
    check(
      'external_action_approvals_effect_state_check',
      sql`(effect_state = ANY (ARRAY['not_started'::text, 'dispatching'::text, 'executed'::text, 'failed'::text, 'unknown'::text]))`,
    ),
    check(
      'external_action_approvals_frozen_action_check',
      sql`(jsonb_typeof(frozen_action) = 'object'::text)`,
    ),
    check(
      'external_action_approvals_presentation_hash_check',
      sql`(presentation_hash ~ '^[0-9a-f]{64}$'::text)`,
    ),
    check(
      'external_action_approvals_source_evidence_check',
      sql`(jsonb_typeof(source_evidence) = 'object'::text)`,
    ),
    check(
      'external_action_approvals_source_kind_check',
      sql`(source_kind = ANY (ARRAY['conversation'::text, 'standing'::text]))`,
    ),
    check(
      'external_action_approvals_state_check',
      sql`(state = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text, 'expired'::text, 'superseded'::text]))`,
    ),
    check(
      'external_action_block_check',
      sql`((num_nonnulls(blocked_by_approval_id, blocked_reason) = 0) OR ((num_nonnulls(blocked_by_approval_id, blocked_reason) = 2) AND (blocked_by_approval_id <> id) AND (length(blocked_reason) > 0) AND (effect_state = 'not_started'::text)))`,
    ),
    check(
      'external_action_dispatch_end_check',
      sql`((num_nonnulls(dispatch_ended_at, dispatch_end_reason, dispatch_end_evidence) = 0) OR ((num_nonnulls(dispatch_ended_at, dispatch_end_reason, dispatch_end_evidence) = 3) AND (permit_id IS NOT NULL) AND (dispatch_ended_at >= permitted_at) AND (dispatch_end_reason = ANY (ARRAY['transport_drained'::text, 'never_started'::text, 'process_exit_verified'::text])) AND (jsonb_typeof(dispatch_end_evidence) = 'object'::text)))`,
    ),
    check('external_action_expiry_check', sql`(expires_at > created_at)`),
    check(
      'external_action_permit_check',
      sql`(((effect_state = 'not_started'::text) AND (num_nonnulls(permit_id, permitted_at, executor_instance_id, executor_process_identity) = 0)) OR ((effect_state <> 'not_started'::text) AND (state = 'approved'::text) AND (num_nonnulls(permit_id, permitted_at, executor_instance_id, executor_process_identity) = 4) AND (jsonb_typeof(executor_process_identity) = 'object'::text) AND (permitted_at >= created_at) AND (permitted_at < expires_at) AND (effect_updated_at IS NOT NULL)))`,
    ),
    check(
      'external_action_receipt_check',
      sql`(((effect_state = 'executed'::text) AND (upstream_receipt_id IS NOT NULL) AND (length(upstream_receipt_id) > 0) AND (upstream_receipt IS NOT NULL) AND (jsonb_typeof(upstream_receipt) = 'object'::text)) OR ((effect_state <> 'executed'::text) AND (upstream_receipt_id IS NULL) AND (upstream_receipt IS NULL)))`,
    ),
    check(
      'external_action_replaces_check',
      sql`((replaces_approval_id IS NULL) OR (replaces_approval_id <> id))`,
    ),
    check(
      'external_action_source_check',
      sql`(((source_kind = 'conversation'::text) AND (source_invocation_id IS NOT NULL) AND (standing_run_id IS NULL) AND (source_action_ordinal IS NULL)) OR ((source_kind = 'standing'::text) AND (source_invocation_id IS NULL) AND (standing_run_id IS NOT NULL) AND (source_action_ordinal IS NOT NULL) AND (source_action_ordinal >= 0)))`,
    ),
    check(
      'external_action_target_check',
      sql`(((((action_kind = 'email_send'::text) AND (target_purpose = 'email_send'::text)) OR ((action_kind = 'feishu_calendar_upsert'::text) AND (target_purpose = 'calendar_write'::text))) OR ((action_kind = 'feishu_doc_write'::text) AND (target_purpose = 'document_write'::text))) AND (((frozen_action ->> 'kind'::text) = action_kind) IS TRUE))`,
    ),
    uniqueIndex('external_action_conversation_root_uniq')
      .on(table.ownerId, table.sourceInvocationId)
      .where(sql`((replaces_approval_id IS NULL) AND (source_kind = 'conversation'::text))`),
    index('external_action_correlation_idx').on(table.ownerId, table.actionCorrelationKey),
    uniqueIndex('external_action_standing_root_uniq')
      .on(table.ownerId, table.standingRunId, table.sourceActionOrdinal)
      .where(sql`((replaces_approval_id IS NULL) AND (source_kind = 'standing'::text))`),
    uniqueIndex('external_action_successor_uniq')
      .on(table.ownerId, table.replacesApprovalId)
      .where(sql`(replaces_approval_id IS NOT NULL)`),
  ],
);

export const externalActionDecisions = pgTable(
  'external_action_decisions',
  {
    ownerId: uuid('owner_id').notNull(),
    idempotencyKey: uuid('idempotency_key').notNull(),
    targetApprovalId: uuid('target_approval_id').notNull(),
    action: text('action').notNull(),
    requestHash: text('request_hash').notNull(),
    successorApprovalId: uuid('successor_approval_id'),
    reconciliationBasis: jsonb('reconciliation_basis'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.ownerId, table.idempotencyKey],
      name: 'external_action_decisions_pkey',
    }),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'external_action_decisions_owner_id_fkey',
    }),
    foreignKey({
      columns: [table.ownerId, table.successorApprovalId],
      foreignColumns: [externalActionApprovals.ownerId, externalActionApprovals.id],
      name: 'external_action_decisions_owner_id_successor_approval_id_fkey',
    }),
    foreignKey({
      columns: [table.ownerId, table.targetApprovalId],
      foreignColumns: [externalActionApprovals.ownerId, externalActionApprovals.id],
      name: 'external_action_decisions_owner_id_target_approval_id_fkey',
    }),
    check(
      'external_action_decision_fields_check',
      sql`(((action = ANY (ARRAY['confirm'::text, 'reject'::text])) AND (successor_approval_id IS NULL) AND (reconciliation_basis IS NULL)) OR ((action = 'revise'::text) AND (successor_approval_id IS NOT NULL) AND (successor_approval_id <> target_approval_id) AND (reconciliation_basis IS NULL)) OR (((action = 'resolve_not_effective'::text) AND (successor_approval_id IS NULL) AND (reconciliation_basis IS NOT NULL) AND (jsonb_typeof(reconciliation_basis) = 'object'::text) AND (jsonb_typeof((reconciliation_basis -> 'permit_id'::text)) = 'string'::text) AND (jsonb_typeof((reconciliation_basis -> 'action_correlation_key'::text)) = 'string'::text) AND (jsonb_typeof((reconciliation_basis -> 'basis'::text)) = 'string'::text) AND (length((reconciliation_basis ->> 'basis'::text)) > 0) AND ((reconciliation_basis - ARRAY['permit_id'::text, 'action_correlation_key'::text, 'basis'::text]) = '{}'::jsonb)) IS TRUE))`,
    ),
    check(
      'external_action_decisions_action_check',
      sql`(action = ANY (ARRAY['confirm'::text, 'reject'::text, 'revise'::text, 'resolve_not_effective'::text]))`,
    ),
    check(
      'external_action_decisions_request_hash_check',
      sql`(request_hash ~ '^[0-9a-f]{64}$'::text)`,
    ),
    uniqueIndex('external_action_resolution_uniq')
      .on(table.ownerId, table.targetApprovalId)
      .where(sql`(action = 'resolve_not_effective'::text)`),
    uniqueIndex('external_action_terminal_decision_uniq')
      .on(table.ownerId, table.targetApprovalId)
      .where(sql`(action = ANY (ARRAY['confirm'::text, 'reject'::text, 'revise'::text]))`),
  ],
);

export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    taskId: uuid('task_id').notNull(),
    channel: text('channel').default('inapp').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    status: text('status').default('pending').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true, mode: 'string' }),
    fireAtUtc: timestamp('fire_at_utc', { withTimezone: true, mode: 'string' }),
    expectedStateVersion: integer('expected_state_version'),
  },
  (table) => [
    unique('notifications_idempotency_key_uniq').on(table.idempotencyKey),
    foreignKey({
      columns: [table.taskId],
      foreignColumns: [tasks.id],
      name: 'notifications_task_id_fkey',
    }).onDelete('restrict'),
    check('notifications_channel_check', sql`(channel = 'inapp'::text)`),
    check(
      'notifications_receive_binding_complete',
      sql`((fire_at_utc IS NULL) = (expected_state_version IS NULL))`,
    ),
    check('notifications_receive_version_positive', sql`(expected_state_version > 0)`),
    check(
      'notifications_status_check',
      sql`(status = ANY (ARRAY['pending'::text, 'sent'::text, 'failed'::text]))`,
    ),
    index('notifications_owner_created_idx').on(table.ownerId, table.createdAt.desc().nullsFirst()),
    index('notifications_task_idx').on(table.taskId),
  ],
);

export const outbox = pgTable(
  'outbox',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    taskId: uuid('task_id').notNull(),
    expectedStateVersion: integer('expected_state_version').notNull(),
    command: jsonb('command').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    attemptNo: integer('attempt_no').default(1).notNull(),
    status: text('status').default('pending').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true, mode: 'string' }),
    ackCheckNo: integer('ack_check_no').default(0).notNull(),
    providerReceiptId: text('provider_receipt_id'),
    lastError: text('last_error'),
  },
  (table) => [
    unique('outbox_idempotency_key_uniq').on(table.idempotencyKey),
    foreignKey({
      columns: [table.taskId],
      foreignColumns: [tasks.id],
      name: 'outbox_task_id_fkey',
    }).onDelete('restrict'),
    check('outbox_ack_check_no_check', sql`((ack_check_no >= 0) AND (ack_check_no <= 3))`),
    check(
      'outbox_status_check',
      sql`(status = ANY (ARRAY['pending'::text, 'dispatched'::text, 'acked_unknown'::text, 'superseded'::text, 'failed_deadline'::text]))`,
    ),
    index('outbox_dispatch_idx').on(table.status, table.lastAttemptAt),
    index('outbox_status_created_idx').on(table.status, table.createdAt),
    index('outbox_task_idx').on(table.taskId),
  ],
);

export const proactiveAssessments = pgTable(
  'proactive_assessments',
  {
    ownerId: uuid('owner_id').notNull(),
    id: uuid('id').notNull(),
    consentId: uuid('consent_id').notNull(),
    outcome: text('outcome').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true, mode: 'string' })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.ownerId, table.id], name: 'proactive_assessments_pkey' }),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [proactiveServiceSettings.ownerId],
      name: 'proactive_assessments_owner_id_fkey',
    }).onDelete('cascade'),
    check(
      'proactive_assessments_outcome_check',
      sql`(outcome = ANY (ARRAY['quiet'::text, 'revoked'::text, 'unverifiable'::text, 'failed'::text, 'skipped'::text]))`,
    ),
    index('proactive_assessments_activity_idx').on(
      table.ownerId,
      table.recordedAt.desc().nullsFirst(),
      table.id,
    ),
  ],
);

export const proactiveDeliveries = pgTable(
  'proactive_deliveries',
  {
    ownerId: uuid('owner_id').notNull(),
    matterId: uuid('matter_id').notNull(),
    revision: integer('revision').notNull(),
    bindingId: uuid('binding_id').notNull(),
    status: text('status').default('pending').notNull(),
    settingsRevision: integer('settings_revision').notNull(),
    retryAt: timestamp('retry_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    permittedAt: timestamp('permitted_at', { withTimezone: true, mode: 'string' }),
    eligibleAt: timestamp('eligible_at', { withTimezone: true, mode: 'string' })
      .default(sql`clock_timestamp()`)
      .notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true, mode: 'string' }).default(
      sql`clock_timestamp()`,
    ),
  },
  (table) => [
    primaryKey({
      columns: [table.ownerId, table.matterId, table.revision],
      name: 'proactive_deliveries_pkey',
    }),
    foreignKey({
      columns: [table.ownerId, table.matterId],
      foreignColumns: [proactiveMatters.ownerId, proactiveMatters.id],
      name: 'proactive_deliveries_owner_id_matter_id_fkey',
    }).onDelete('cascade'),
    check('proactive_deliveries_revision_check', sql`(revision > 0)`),
    check('proactive_deliveries_settings_revision_check', sql`(settings_revision > 0)`),
    check(
      'proactive_deliveries_status_check',
      sql`(status = ANY (ARRAY['pending'::text, 'sending'::text, 'accepted'::text, 'failed'::text, 'unknown'::text, 'skipped'::text]))`,
    ),
    index('proactive_deliveries_activity_idx')
      .on(table.ownerId, table.recordedAt.desc().nullsFirst(), table.matterId, table.revision)
      .where(sql`(recorded_at IS NOT NULL)`),
    index('proactive_deliveries_due_idx')
      .on(table.retryAt, table.ownerId, table.matterId, table.revision)
      .where(sql`(status = 'pending'::text)`),
  ],
);

export const proactiveDrafts = pgTable(
  'proactive_drafts',
  {
    ownerId: uuid('owner_id').notNull(),
    matterId: uuid('matter_id').notNull(),
    revision: integer('revision').notNull(),
    content: bytea('content'),
    digest: bytea('digest').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true, mode: 'string' }).default(
      sql`clock_timestamp()`,
    ),
    objectId: uuid('object_id'),
  },
  (table) => [
    primaryKey({
      columns: [table.ownerId, table.matterId, table.revision],
      name: 'proactive_drafts_pkey',
    }),
    foreignKey({
      columns: [table.ownerId, table.objectId],
      foreignColumns: [storedObjects.ownerId, storedObjects.id],
      name: 'proactive_drafts_object_fkey',
    }),
    foreignKey({
      columns: [table.ownerId, table.matterId],
      foreignColumns: [proactiveMatters.ownerId, proactiveMatters.id],
      name: 'proactive_drafts_owner_id_matter_id_fkey',
    }).onDelete('cascade'),
    check(
      'proactive_drafts_content_check',
      sql`((octet_length(content) >= 1) AND (octet_length(content) <= 65536))`,
    ),
    check(
      'proactive_drafts_content_or_object_check',
      sql`((content IS NOT NULL) OR (object_id IS NOT NULL))`,
    ),
    check('proactive_drafts_digest_check', sql`(octet_length(digest) = 32)`),
    check('proactive_drafts_revision_check', sql`(revision > 0)`),
  ],
);

export const proactiveFeedback = pgTable(
  'proactive_feedback',
  {
    ownerId: uuid('owner_id').notNull(),
    matterId: uuid('matter_id').notNull(),
    id: uuid('id').notNull(),
    command: text('command').notNull(),
    text: text('text'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .default(sql`clock_timestamp()`)
      .notNull(),
    consentId: uuid('consent_id').notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true, mode: 'string' }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true, mode: 'string' }),
    rejectedAttempts: integer('rejected_attempts').default(0).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.ownerId, table.matterId, table.id],
      name: 'proactive_feedback_pkey',
    }),
    foreignKey({
      columns: [table.ownerId, table.matterId],
      foreignColumns: [proactiveMatters.ownerId, proactiveMatters.id],
      name: 'proactive_feedback_owner_id_matter_id_fkey',
    }).onDelete('cascade'),
    check('proactive_feedback_check', sql`((command = 'reply'::text) = (text IS NOT NULL))`),
    check('proactive_feedback_check1', sql`((processed_at IS NULL) OR (cancelled_at IS NULL))`),
    check(
      'proactive_feedback_command_check',
      sql`(command = ANY (ARRAY['reply'::text, 'stop'::text, 'brief'::text, 'later'::text, 'todo'::text, 'continue'::text]))`,
    ),
    index('proactive_feedback_pending_idx')
      .on(table.ownerId, table.createdAt)
      .where(sql`((processed_at IS NULL) AND (cancelled_at IS NULL))`),
  ],
);

export const proactiveMatters = pgTable(
  'proactive_matters',
  {
    ownerId: uuid('owner_id').notNull(),
    id: uuid('id').defaultRandom().notNull(),
    anchorSourceId: text('anchor_source_id').notNull(),
    matterKey: text('matter_key').notNull(),
    botId: uuid('bot_id').notNull(),
    conversationId: uuid('conversation_id'),
    status: text('status').notNull(),
    consentId: uuid('consent_id').notNull(),
    visibility: text('visibility').notNull(),
    briefAt: timestamp('brief_at', { withTimezone: true, mode: 'string' }),
    snoozeUntil: timestamp('snooze_until', { withTimezone: true, mode: 'string' }),
    reviewAt: timestamp('review_at', { withTimezone: true, mode: 'string' }),
    deadlineAt: timestamp('deadline_at', { withTimezone: true, mode: 'string' }),
    revision: integer('revision').default(1).notNull(),
    draftRevision: integer('draft_revision'),
    result: jsonb('result').notNull(),
    changedAt: timestamp('changed_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    deliveryCancelledRevision: integer('delivery_cancelled_revision').default(0).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.ownerId, table.id], name: 'proactive_matters_pkey' }),
    unique('proactive_matters_owner_id_anchor_source_id_matter_key_key').on(
      table.ownerId,
      table.anchorSourceId,
      table.matterKey,
    ),
    unique('proactive_matters_owner_id_conversation_id_key').on(
      table.ownerId,
      table.conversationId,
    ),
    foreignKey({
      columns: [table.conversationId, table.ownerId],
      foreignColumns: [conversations.id, conversations.ownerId],
      name: 'proactive_matters_conversation_id_owner_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.ownerId, table.botId],
      foreignColumns: [personalBots.ownerId, personalBots.id],
      name: 'proactive_matters_owner_id_bot_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [proactiveServiceSettings.ownerId],
      name: 'proactive_matters_owner_id_fkey',
    }).onDelete('cascade'),
    check(
      'proactive_matters_delivery_cancelled_revision_check',
      sql`(delivery_cancelled_revision >= 0)`,
    ),
    check('proactive_matters_draft_revision_check', sql`(draft_revision > 0)`),
    check('proactive_matters_revision_check', sql`(revision > 0)`),
    check(
      'proactive_matters_status_check',
      sql`(status = ANY (ARRAY['watching'::text, 'open'::text, 'waiting'::text, 'todo'::text, 'resolved'::text, 'stopped'::text]))`,
    ),
    check(
      'proactive_matters_visibility_check',
      sql`(visibility = ANY (ARRAY['silent'::text, 'brief'::text, 'timely'::text]))`,
    ),
    index('proactive_matters_review_idx')
      .on(table.ownerId, table.reviewAt)
      .where(sql`(review_at IS NOT NULL)`),
  ],
);

export const proactiveServiceSettings = pgTable(
  'proactive_service_settings',
  {
    ownerId: uuid('owner_id').primaryKey(),
    revision: integer('revision').default(1).notNull(),
    consentId: uuid('consent_id').defaultRandom().notNull(),
    binding: jsonb('binding'),
    policy: jsonb('policy').notNull(),
    enabled: boolean('enabled').notNull(),
    wechatBindingId: uuid('wechat_binding_id'),
    sourceStamp: text('source_stamp'),
    scanStamp: text('scan_stamp'),
    scanOffset: integer('scan_offset').default(0).notNull(),
    calendarAt: timestamp('calendar_at', { withTimezone: true, mode: 'string' }),
    lastFailureAt: timestamp('last_failure_at', { withTimezone: true, mode: 'string' }),
    probeAt: timestamp('probe_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
    leaseToken: uuid('lease_token'),
    leaseUntil: timestamp('lease_until', { withTimezone: true, mode: 'string' }),
    changedAt: timestamp('changed_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    scanOpportunityAt: timestamp('scan_opportunity_at', { withTimezone: true, mode: 'string' }),
    autoManaged: boolean('auto_managed').default(false).notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'proactive_service_settings_owner_id_fkey',
    }).onDelete('cascade'),
    check('proactive_service_settings_check', sql`((lease_token IS NULL) = (lease_until IS NULL))`),
    check('proactive_service_settings_check1', sql`((NOT enabled) OR (binding IS NOT NULL))`),
    check('proactive_service_settings_revision_check', sql`(revision > 0)`),
    check('proactive_service_settings_scan_offset_check', sql`(scan_offset >= 0)`),
    index('proactive_service_due_idx')
      .on(table.probeAt, table.ownerId)
      .where(sql`enabled`),
  ],
);

export const recurringReminderExceptions = pgTable(
  'recurring_reminder_exceptions',
  {
    ownerId: uuid('owner_id').notNull(),
    seriesId: uuid('series_id').notNull(),
    seriesRevision: integer('series_revision').notNull(),
    originalSlotWallTime: text('original_slot_wall_time').notNull(),
    kind: text('kind').notNull(),
    status: text('status').notNull(),
    wallTime: text('wall_time'),
    fold: text('fold').default('none').notNull(),
    predecessorTaskId: uuid('predecessor_task_id'),
    nextGeneration: integer('next_generation').default(1).notNull(),
    taskId: uuid('task_id'),
  },
  (table) => [
    primaryKey({
      columns: [table.seriesId, table.seriesRevision, table.originalSlotWallTime],
      name: 'recurring_reminder_exceptions_pkey',
    }),
    foreignKey({
      columns: [table.ownerId, table.predecessorTaskId],
      foreignColumns: [tasks.ownerId, tasks.id],
      name: 'recurring_reminder_exceptions_owner_id_predecessor_task_id_fkey',
    }),
    foreignKey({
      columns: [table.ownerId, table.seriesId],
      foreignColumns: [recurringReminderSeries.ownerId, recurringReminderSeries.id],
      name: 'recurring_reminder_exceptions_owner_id_series_id_fkey',
    }),
    foreignKey({
      columns: [table.ownerId, table.taskId],
      foreignColumns: [tasks.ownerId, tasks.id],
      name: 'recurring_reminder_exceptions_owner_id_task_id_fkey',
    }),
    check(
      'recurring_reminder_exceptions_fold_check',
      sql`(fold = ANY (ARRAY['first'::text, 'second'::text, 'none'::text]))`,
    ),
    check(
      'recurring_reminder_exceptions_kind_check',
      sql`(kind = ANY (ARRAY['skip'::text, 'override'::text, 'restore'::text]))`,
    ),
    check('recurring_reminder_exceptions_next_generation_check', sql`(next_generation >= 1)`),
    check('recurring_reminder_exceptions_series_revision_check', sql`(series_revision >= 1)`),
    check(
      'recurring_reminder_exceptions_status_check',
      sql`(status = ANY (ARRAY['pending'::text, 'materialized'::text, 'settled'::text]))`,
    ),
  ],
);

export const recurringReminderRequests = pgTable(
  'recurring_reminder_requests',
  {
    ownerId: uuid('owner_id').notNull(),
    idempotencyKey: uuid('idempotency_key').notNull(),
    command: jsonb('command').notNull(),
    result: jsonb('result').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.ownerId, table.idempotencyKey],
      name: 'recurring_reminder_requests_pkey',
    }),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'recurring_reminder_requests_owner_id_fkey',
    }),
  ],
);

export const recurringReminderSeries = pgTable(
  'recurring_reminder_series',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    revision: integer('revision').notNull(),
    note: text('note').notNull(),
    rule: jsonb('rule').notNull(),
    state: text('state').notNull(),
    error: jsonb('error'),
    currentTaskId: uuid('current_task_id'),
    cursorWallTime: text('cursor_wall_time'),
    sourceInvocationId: uuid('source_invocation_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    unique('recurring_reminder_series_owner_id_id_key').on(table.ownerId, table.id),
    unique('recurring_reminder_series_source_invocation_id_key').on(table.sourceInvocationId),
    foreignKey({
      columns: [table.ownerId, table.currentTaskId],
      foreignColumns: [tasks.ownerId, tasks.id],
      name: 'recurring_reminder_series_owner_id_current_task_id_fkey',
    }),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'recurring_reminder_series_owner_id_fkey',
    }),
    foreignKey({
      columns: [table.ownerId, table.sourceInvocationId],
      foreignColumns: [toolInvocations.ownerId, toolInvocations.invocationId],
      name: 'recurring_reminder_series_owner_id_source_invocation_id_fkey',
    }),
    check('recurring_reminder_series_revision_check', sql`(revision >= 1)`),
    check('recurring_reminder_series_rule_check', sql`(jsonb_typeof(rule) = 'object'::text)`),
    check(
      'recurring_reminder_series_state_check',
      sql`(state = ANY (ARRAY['active'::text, 'paused'::text, 'stopped'::text, 'completed'::text, 'schedule_error'::text]))`,
    ),
    index('recurring_reminder_series_state_idx').on(table.state, table.updatedAt, table.id),
  ],
);

export const standingTaskActionBlocks = pgTable(
  'standing_task_action_blocks',
  {
    ownerId: uuid('owner_id').notNull(),
    runId: uuid('run_id').notNull(),
    sourceActionOrdinal: integer('source_action_ordinal').notNull(),
    actionKind: text('action_kind').notNull(),
    actionCorrelationKey: text('action_correlation_key'),
    blockedByApprovalId: uuid('blocked_by_approval_id'),
    reason: text('reason').notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true, mode: 'string' })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.ownerId, table.runId, table.sourceActionOrdinal],
      name: 'standing_task_action_blocks_pkey',
    }),
    foreignKey({
      columns: [table.ownerId, table.blockedByApprovalId],
      foreignColumns: [externalActionApprovals.ownerId, externalActionApprovals.id],
      name: 'standing_task_action_blocks_owner_id_blocked_by_approval_i_fkey',
    }),
    foreignKey({
      columns: [table.ownerId, table.runId],
      foreignColumns: [standingTaskRuns.ownerId, standingTaskRuns.id],
      name: 'standing_task_action_blocks_owner_id_run_id_fkey',
    }).onDelete('cascade'),
    check(
      'standing_task_action_blocks_action_correlation_key_check',
      sql`((action_correlation_key IS NULL) OR (action_correlation_key ~ '^[0-9a-f]{64}$'::text))`,
    ),
    check(
      'standing_task_action_blocks_action_kind_check',
      sql`(action_kind = ANY (ARRAY['email_send'::text, 'feishu_calendar_upsert'::text, 'feishu_doc_write'::text]))`,
    ),
    check(
      'standing_task_action_blocks_reason_check',
      sql`(reason = ANY (ARRAY['related_dispatch_permitted'::text, 'related_effect_unknown'::text, 'contradictory_upstream_receipt'::text, 'delegation_rejected'::text, 'duplicate_in_batch'::text, 'missing_correlation_identity'::text, 'ambiguous_correlation_identity'::text]))`,
    ),
    check(
      'standing_task_action_blocks_reason_fields_check',
      sql`(((reason = ANY (ARRAY['related_dispatch_permitted'::text, 'related_effect_unknown'::text, 'contradictory_upstream_receipt'::text, 'delegation_rejected'::text, 'duplicate_in_batch'::text])) AND (action_correlation_key IS NOT NULL) AND (blocked_by_approval_id IS NOT NULL)) OR ((reason = ANY (ARRAY['missing_correlation_identity'::text, 'ambiguous_correlation_identity'::text])) AND (action_correlation_key IS NULL) AND (blocked_by_approval_id IS NULL)))`,
    ),
    check(
      'standing_task_action_blocks_source_action_ordinal_check',
      sql`(source_action_ordinal >= 0)`,
    ),
    index('standing_task_action_blocks_approval_idx')
      .on(table.ownerId, table.blockedByApprovalId)
      .where(sql`(blocked_by_approval_id IS NOT NULL)`),
  ],
);

export const standingTaskDeliveries = pgTable(
  'standing_task_deliveries',
  {
    ownerId: uuid('owner_id').notNull(),
    runId: uuid('run_id').notNull(),
    channel: text('channel').notNull(),
    status: text('status').default('pending').notNull(),
    dueAt: timestamp('due_at', { withTimezone: true, mode: 'string' }).notNull(),
    retryAt: timestamp('retry_at', { withTimezone: true, mode: 'string' }),
    permittedAt: timestamp('permitted_at', { withTimezone: true, mode: 'string' }),
    recordedAt: timestamp('recorded_at', { withTimezone: true, mode: 'string' }).notNull(),
    reason: text('reason'),
    conversationId: uuid('conversation_id'),
  },
  (table) => [
    primaryKey({ columns: [table.ownerId, table.runId], name: 'standing_task_deliveries_pkey' }),
    foreignKey({
      columns: [table.ownerId, table.runId],
      foreignColumns: [standingTaskDrafts.ownerId, standingTaskDrafts.runId],
      name: 'standing_task_deliveries_owner_id_run_id_fkey',
    }).onDelete('cascade'),
    check(
      'standing_task_deliveries_channel_check',
      sql`(channel = ANY (ARRAY['conversation'::text, 'brief'::text, 'wechat'::text]))`,
    ),
    check(
      'standing_task_deliveries_check',
      sql`(((status = ANY (ARRAY['sending'::text, 'accepted'::text, 'unknown'::text])) = (permitted_at IS NOT NULL)) OR ((channel = 'wechat'::text) AND (status = 'failed'::text)))`,
    ),
    check(
      'standing_task_deliveries_check1',
      sql`((channel = 'wechat'::text) OR (status <> ALL (ARRAY['sending'::text, 'accepted'::text, 'unknown'::text])))`,
    ),
    check(
      'standing_task_deliveries_check2',
      sql`((conversation_id IS NOT NULL) = ((channel = 'conversation'::text) AND (status = 'recorded'::text)))`,
    ),
    check(
      'standing_task_deliveries_status_check',
      sql`(status = ANY (ARRAY['pending'::text, 'sending'::text, 'accepted'::text, 'failed'::text, 'unknown'::text, 'skipped'::text, 'recorded'::text]))`,
    ),
    index('standing_task_deliveries_due_idx')
      .on(sql`COALESCE(retry_at, due_at)`, table.runId)
      .where(sql`(status = 'pending'::text)`),
  ],
);

export const standingTaskDrafts = pgTable(
  'standing_task_drafts',
  {
    ownerId: uuid('owner_id').notNull(),
    runId: uuid('run_id').notNull(),
    content: bytea('content'),
    digest: bytea('digest').notNull(),
    authority: jsonb('authority').notNull(),
    proof: jsonb('proof').notNull(),
    objectId: uuid('object_id'),
  },
  (table) => [
    primaryKey({ columns: [table.ownerId, table.runId], name: 'standing_task_drafts_pkey' }),
    foreignKey({
      columns: [table.ownerId, table.objectId],
      foreignColumns: [storedObjects.ownerId, storedObjects.id],
      name: 'standing_task_drafts_object_fkey',
    }),
    foreignKey({
      columns: [table.ownerId, table.runId],
      foreignColumns: [standingTaskResults.ownerId, standingTaskResults.runId],
      name: 'standing_task_drafts_owner_id_run_id_fkey',
    }).onDelete('cascade'),
    check('standing_task_drafts_authority_check', sql`(jsonb_typeof(authority) = 'object'::text)`),
    check(
      'standing_task_drafts_content_check',
      sql`((octet_length(content) >= 1) AND (octet_length(content) <= 65536))`,
    ),
    check(
      'standing_task_drafts_content_or_object_check',
      sql`((content IS NOT NULL) OR (object_id IS NOT NULL))`,
    ),
    check('standing_task_drafts_digest_check', sql`(octet_length(digest) = 32)`),
    check('standing_task_drafts_proof_check', sql`(jsonb_typeof(proof) = 'object'::text)`),
  ],
);

export const standingTaskHandoffs = pgTable(
  'standing_task_handoffs',
  {
    ownerId: uuid('owner_id').notNull(),
    runId: uuid('run_id').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'string' }).notNull(),
    leaseUntil: timestamp('lease_until', { withTimezone: true, mode: 'string' }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.ownerId, table.runId], name: 'standing_task_handoffs_pkey' }),
    foreignKey({
      columns: [table.ownerId, table.runId],
      foreignColumns: [standingTaskRuns.ownerId, standingTaskRuns.id],
      name: 'standing_task_handoffs_owner_id_run_id_fkey',
    }).onDelete('cascade'),
    check('standing_task_handoffs_check', sql`(lease_until > started_at)`),
  ],
);

export const standingTaskReceipts = pgTable(
  'standing_task_receipts',
  {
    ownerId: uuid('owner_id').notNull(),
    requestId: uuid('request_id').notNull(),
    requestHash: bytea('request_hash').notNull(),
    response: jsonb('response').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.ownerId, table.requestId], name: 'standing_task_receipts_pkey' }),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'standing_task_receipts_owner_id_fkey',
    }).onDelete('cascade'),
    check('standing_task_receipts_request_hash_check', sql`(octet_length(request_hash) = 32)`),
    check('standing_task_receipts_response_check', sql`(jsonb_typeof(response) = 'object'::text)`),
  ],
);

export const standingTaskResults = pgTable(
  'standing_task_results',
  {
    ownerId: uuid('owner_id').notNull(),
    runId: uuid('run_id').notNull(),
    status: text('status').notNull(),
    reason: text('reason'),
    basis: bytea('basis'),
    recordedAt: timestamp('recorded_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.ownerId, table.runId], name: 'standing_task_results_pkey' }),
    foreignKey({
      columns: [table.ownerId, table.runId],
      foreignColumns: [standingTaskRuns.ownerId, standingTaskRuns.id],
      name: 'standing_task_results_owner_id_run_id_fkey',
    }).onDelete('cascade'),
    check('standing_task_results_basis_check', sql`(octet_length(basis) = 32)`),
    check(
      'standing_task_results_check',
      sql`((status = ANY (ARRAY['silent'::text, 'draft'::text])) = (basis IS NOT NULL))`,
    ),
    check('standing_task_results_check1', sql`((basis IS NOT NULL) = (reason IS NULL))`),
    check(
      'standing_task_results_status_check',
      sql`(status = ANY (ARRAY['silent'::text, 'draft'::text, 'blocked'::text, 'budget'::text, 'failed'::text, 'interrupted'::text, 'missed'::text]))`,
    ),
  ],
);

export const standingTaskRuns = pgTable(
  'standing_task_runs',
  {
    ownerId: uuid('owner_id').notNull(),
    id: uuid('id').defaultRandom().notNull(),
    standingTaskId: uuid('standing_task_id').notNull(),
    revision: integer('revision').notNull(),
    generation: integer('generation').notNull(),
    triggerKind: text('trigger_kind').notNull(),
    slotAt: timestamp('slot_at', { withTimezone: true, mode: 'string' }),
    slotDisplay: text('slot_display'),
    slotEnd: timestamp('slot_end', { withTimezone: true, mode: 'string' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.ownerId, table.id], name: 'standing_task_runs_pkey' }),
    unique('standing_task_runs_standing_task_id_slot_at_key').on(
      table.standingTaskId,
      table.slotAt,
    ),
    foreignKey({
      columns: [table.ownerId, table.standingTaskId],
      foreignColumns: [standingTasks.ownerId, standingTasks.id],
      name: 'standing_task_runs_owner_id_standing_task_id_fkey',
    }).onDelete('cascade'),
    check('standing_task_runs_check', sql`(generation >= revision)`),
    check(
      'standing_task_runs_check1',
      sql`((trigger_kind = 'scheduled'::text) = (slot_at IS NOT NULL))`,
    ),
    check('standing_task_runs_check2', sql`((slot_display IS NULL) = (slot_at IS NULL))`),
    check('standing_task_runs_check3', sql`((slot_at IS NULL) OR (slot_end > slot_at))`),
    check('standing_task_runs_revision_check', sql`(revision > 0)`),
    check(
      'standing_task_runs_trigger_kind_check',
      sql`(trigger_kind = ANY (ARRAY['scheduled'::text, 'trial'::text]))`,
    ),
    index('standing_task_runs_history_idx').on(
      table.ownerId,
      table.standingTaskId,
      table.createdAt.desc().nullsFirst(),
      table.id.desc().nullsFirst(),
    ),
    index('standing_task_runs_owner_due').on(table.ownerId, table.createdAt, table.id),
  ],
);

export const standingTasks = pgTable(
  'standing_tasks',
  {
    ownerId: uuid('owner_id').notNull(),
    id: uuid('id').defaultRandom().notNull(),
    revision: integer('revision').default(1).notNull(),
    generation: integer('generation').default(1).notNull(),
    status: text('status').default('active').notNull(),
    definition: jsonb('definition').notNull(),
    authority: jsonb('authority').notNull(),
    deliverOnlyOnChange: boolean('deliver_only_on_change').default(true).notNull(),
    nextFireAt: timestamp('next_fire_at', { withTimezone: true, mode: 'string' }),
    nextSlot: jsonb('next_slot'),
    scheduleError: jsonb('schedule_error'),
    conversationId: uuid('conversation_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.ownerId, table.id], name: 'standing_tasks_pkey' }),
    unique('standing_tasks_id_key').on(table.id),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'standing_tasks_owner_id_fkey',
    }).onDelete('cascade'),
    check('standing_tasks_authority_check', sql`(jsonb_typeof(authority) = 'object'::text)`),
    check('standing_tasks_check', sql`(generation >= revision)`),
    check('standing_tasks_check1', sql`((next_fire_at IS NULL) = (next_slot IS NULL))`),
    check(
      'standing_tasks_check2',
      sql`(num_nonnulls(next_fire_at, schedule_error) =
CASE
    WHEN (status = 'active'::text) THEN 1
    ELSE 0
END)`,
    ),
    check('standing_tasks_definition_check', sql`(jsonb_typeof(definition) = 'object'::text)`),
    check('standing_tasks_revision_check', sql`(revision > 0)`),
    check(
      'standing_tasks_status_check',
      sql`(status = ANY (ARRAY['active'::text, 'paused'::text, 'stopped'::text]))`,
    ),
    index('standing_tasks_due_idx')
      .on(table.nextFireAt, table.id)
      .where(sql`(next_fire_at IS NOT NULL)`),
  ],
);

export const taskEvents = pgTable(
  'task_events',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    taskId: uuid('task_id').notNull(),
    stateVersion: integer('state_version').notNull(),
    type: text('type').notNull(),
    recordedAtUtc: timestamp('recorded_at_utc', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    evidenceRef: text('evidence_ref').default('local').notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.taskId],
      foreignColumns: [tasks.id],
      name: 'task_events_task_id_fkey',
    }).onDelete('restrict'),
    check(
      'task_events_type_check',
      sql`(type = ANY (ARRAY['created'::text, 'scheduled'::text, 'fired'::text, 'missed'::text, 'cancel_requested'::text, 'cancelled'::text, 'reconciliation_run'::text]))`,
    ),
    index('task_events_owner_recorded_idx').on(
      table.ownerId,
      table.recordedAtUtc.desc().nullsFirst(),
    ),
    index('task_events_task_version_idx').on(table.taskId, table.stateVersion),
  ],
);

export const taskLeases = pgTable(
  'task_leases',
  {
    taskId: uuid('task_id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    expectedStateVersion: integer('expected_state_version').notNull(),
    leaseOwner: text('lease_owner').notNull(),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.taskId],
      foreignColumns: [tasks.id],
      name: 'task_leases_task_id_fkey',
    }).onDelete('restrict'),
  ],
);

export const tasks = pgTable(
  'tasks',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    kind: text('kind').default('notify_only').notNull(),
    sourceApprovalId: uuid('source_approval_id'),
    recreatedFromTaskId: uuid('recreated_from_task_id'),
    fireAtUtc: timestamp('fire_at_utc', { withTimezone: true, mode: 'string' }).notNull(),
    wallTime: text('wall_time').notNull(),
    timezoneId: text('timezone_id').notNull(),
    fold: smallint('fold').default(0).notNull(),
    resolvedUtcOffsetSeconds: integer('resolved_utc_offset_seconds').notNull(),
    tzdbVersion: text('tzdb_version'),
    occurrence: text('occurrence').default('once').notNull(),
    state: text('state').default('saved').notNull(),
    stateVersion: integer('state_version').default(1).notNull(),
    scheduleReceipt: text('schedule_receipt'),
    originalNote: text('original_note'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    sourceInvocationId: uuid('source_invocation_id'),
    timeBasis: jsonb('time_basis'),
    displayVersion: text('display_version'),
    seriesId: uuid('series_id'),
    seriesRevision: integer('series_revision'),
    seriesSlotKey: text('series_slot_key'),
    manualRequestId: uuid('manual_request_id'),
  },
  (table): PgTableExtraConfigValue[] => [
    unique('tasks_id_fire_at_utc_uniq').on(table.id, table.fireAtUtc),
    unique('tasks_owner_id_uniq').on(table.ownerId, table.id),
    unique('tasks_recreated_from_task_id_uniq').on(table.recreatedFromTaskId),
    unique('tasks_series_slot_uniq').on(table.seriesId, table.seriesSlotKey),
    unique('tasks_source_invocation_id_uniq').on(table.sourceInvocationId),
    uniqueIndex('tasks_owner_manual_request_id_uniq')
      .on(table.ownerId, table.manualRequestId)
      .where(sql`(manual_request_id IS NOT NULL)`),
    foreignKey({
      columns: [table.ownerId, table.seriesId],
      foreignColumns: [recurringReminderSeries.ownerId, recurringReminderSeries.id],
      name: 'tasks_series_owner_fk',
    }),
    foreignKey({
      columns: [table.sourceInvocationId],
      foreignColumns: [toolInvocations.invocationId],
      name: 'tasks_source_invocation_id_fkey',
    }).onDelete('restrict'),
    check(
      'tasks_display_version_check',
      sql`(((time_basis IS NULL) AND (display_version IS NULL)) OR ((time_basis IS NOT NULL) AND (display_version = 'elapsed/1'::text)))`,
    ),
    check('tasks_kind_check', sql`(kind = 'notify_only'::text)`),
    check('tasks_occurrence_check', sql`(occurrence = 'once'::text)`),
    check(
      'tasks_series_fields_check',
      sql`((num_nonnulls(series_id, series_revision, series_slot_key) = ANY (ARRAY[0, 3])) AND ((series_revision IS NULL) OR (series_revision >= 1)))`,
    ),
    check(
      'tasks_source_xor_check',
      sql`(num_nonnulls(source_approval_id, source_invocation_id, series_id, manual_request_id) <= 1)`,
    ),
    check(
      'tasks_state_check',
      sql`(state = ANY (ARRAY['saved'::text, 'pending_schedule'::text, 'scheduled'::text, 'fired'::text, 'missed'::text, 'cancel_pending'::text, 'cancelled'::text]))`,
    ),
    check(
      'tasks_time_basis_check',
      sql`((time_basis IS NULL) OR (((jsonb_typeof(time_basis) = 'object'::text) AND (time_basis ?& ARRAY['kind'::text, 'anchor_utc'::text, 'duration_seconds'::text, 'source_message_id'::text, 'revision'::text]) AND ((time_basis - ARRAY['kind'::text, 'anchor_utc'::text, 'duration_seconds'::text, 'source_message_id'::text, 'revision'::text]) = '{}'::jsonb) AND ((time_basis ->> 'kind'::text) = 'elapsed'::text) AND ((time_basis ->> 'revision'::text) = 'elapsed/1'::text) AND (jsonb_typeof((time_basis -> 'anchor_utc'::text)) = 'string'::text) AND ((time_basis ->> 'anchor_utc'::text) ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$'::text) AND (jsonb_typeof((time_basis -> 'source_message_id'::text)) = 'string'::text) AND ((time_basis ->> 'source_message_id'::text) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'::text) AND (jsonb_typeof((time_basis -> 'duration_seconds'::text)) = 'number'::text) AND ((time_basis ->> 'duration_seconds'::text) ~ '^[1-9][0-9]{0,11}$'::text) AND (source_invocation_id IS NOT NULL) AND (source_approval_id IS NULL) AND (display_version = 'elapsed/1'::text) AND (wall_time ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$'::text)) IS TRUE))`,
    ),
    check(
      'tasks_tzdb_version_check',
      sql`(((tzdb_version IS NOT NULL) AND ((time_basis IS NULL) OR (length(tzdb_version) > 0))) OR ((tzdb_version IS NULL) AND (time_basis IS NOT NULL) AND (timezone_id = 'UTC'::text) AND (fold = 0) AND (resolved_utc_offset_seconds = 0)))`,
    ),
    index('tasks_fire_at_utc_idx').on(table.fireAtUtc),
    index('tasks_owner_fire_at_idx').on(table.ownerId, table.fireAtUtc),
    index('tasks_owner_state_idx').on(table.ownerId, table.state),
  ],
);

export const workerOwnerBackoffs = pgTable(
  'worker_owner_backoffs',
  {
    ownerId: uuid('owner_id').notNull(),
    workerKind: text('worker_kind').notNull(),
    consecutiveFailures: integer('consecutive_failures').default(0).notNull(),
    backoffUntil: timestamp('backoff_until', { withTimezone: true, mode: 'string' }).notNull(),
    lastErrorCode: text('last_error_code'),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.ownerId, table.workerKind], name: 'worker_owner_backoffs_pkey' }),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'worker_owner_backoffs_owner_id_fkey',
    }).onDelete('cascade'),
  ],
);
