import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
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
import { users } from './identity.js';
import { storedObjects } from './platform.js';

export const agentEventInbox = pgTable(
  'agent_event_inbox',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    source: text('source').notNull(),
    sourceKey: text('source_key').notNull(),
    payloadHash: text('payload_hash').notNull(),
    runId: uuid('run_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .default(sql`clock_timestamp()`)
      .notNull(),
    handedOffAt: timestamp('handed_off_at', { withTimezone: true, mode: 'string' }),
    rejectedAt: timestamp('rejected_at', { withTimezone: true, mode: 'string' }),
    rejectionReason: text('rejection_reason'),
  },
  (table) => [
    unique('agent_event_inbox_owner_id_source_source_key_key').on(
      table.ownerId,
      table.source,
      table.sourceKey,
    ),
    unique('agent_event_inbox_run_id_key').on(table.runId),
    foreignKey({
      columns: [table.conversationId, table.ownerId],
      foreignColumns: [conversations.id, conversations.ownerId],
      name: 'agent_event_inbox_conversation_id_owner_id_fkey',
    }),
    foreignKey({
      columns: [table.runId, table.ownerId, table.conversationId],
      foreignColumns: [agentRuns.id, agentRuns.ownerId, agentRuns.conversationId],
      name: 'agent_event_inbox_run_id_owner_id_conversation_id_fkey',
    }),
    check('agent_event_inbox_check', sql`((run_id IS NULL) = (handed_off_at IS NULL))`),
    check('agent_event_inbox_check1', sql`((rejected_at IS NULL) = (rejection_reason IS NULL))`),
    check('agent_event_inbox_check2', sql`((run_id IS NULL) OR (rejected_at IS NULL))`),
    check('agent_event_inbox_payload_hash_check', sql`(payload_hash ~ '^[a-f0-9]{64}$'::text)`),
    check(
      'agent_event_inbox_source_check',
      sql`(source = ANY (ARRAY['chat'::text, 'followup'::text]))`,
    ),
    index('agent_event_inbox_pending')
      .on(table.source, table.createdAt, table.id)
      .where(sql`((run_id IS NULL) AND (rejected_at IS NULL))`),
  ],
);

export const agentFollowupNotices = pgTable(
  'agent_followup_notices',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    followupId: uuid('followup_id').notNull(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true, mode: 'string' })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (table) => [
    unique('agent_followup_notices_followup_id_key').on(table.followupId),
    foreignKey({
      columns: [table.followupId],
      foreignColumns: [agentFollowupResults.followupId],
      name: 'agent_followup_notices_followup_id_fkey',
    }),
  ],
);

export const agentFollowupResults = pgTable(
  'agent_followup_results',
  {
    followupId: uuid('followup_id').primaryKey(),
    runId: uuid('run_id').notNull(),
    outcome: text('outcome').notNull(),
    reason: text('reason'),
    readInvocationId: uuid('read_invocation_id'),
    deliveryStatus: text('delivery_status'),
    deliveryReason: text('delivery_reason'),
    recordedAt: timestamp('recorded_at', { withTimezone: true, mode: 'string' })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (table) => [
    unique('agent_followup_results_run_id_key').on(table.runId),
    foreignKey({
      columns: [table.followupId],
      foreignColumns: [agentFollowups.id],
      name: 'agent_followup_results_followup_id_fkey',
    }),
    foreignKey({
      columns: [table.readInvocationId],
      foreignColumns: [toolInvocations.invocationId],
      name: 'agent_followup_results_read_invocation_id_fkey',
    }),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [agentEventInbox.runId],
      name: 'agent_followup_results_run_id_fkey',
    }),
    check(
      'agent_followup_results_check',
      sql`((outcome = ANY (ARRAY['condition_met'::text, 'condition_not_met'::text])) = (read_invocation_id IS NOT NULL))`,
    ),
    check(
      'agent_followup_results_check1',
      sql`((read_invocation_id IS NULL) = (reason IS NOT NULL))`,
    ),
    check(
      'agent_followup_results_check2',
      sql`((delivery_status IS NULL) OR (outcome = 'condition_met'::text))`,
    ),
    check(
      'agent_followup_results_check3',
      sql`((delivery_reason IS NULL) OR ((outcome = 'condition_met'::text) AND (delivery_status IS NULL)))`,
    ),
    check(
      'agent_followup_results_delivery_status_check',
      sql`(delivery_status = ANY (ARRAY['pending'::text, 'unknown'::text, 'accepted'::text]))`,
    ),
    check(
      'agent_followup_results_outcome_check',
      sql`(outcome = ANY (ARRAY['condition_met'::text, 'condition_not_met'::text, 'needs_input'::text, 'failed'::text]))`,
    ),
    index('agent_followup_results_pending')
      .on(table.recordedAt, table.followupId)
      .where(sql`(delivery_status = 'pending'::text)`),
    index('agent_followup_results_read_invocation_id_rls_idx').on(table.readInvocationId),
  ],
);

export const agentFollowups = pgTable(
  'agent_followups',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    botId: uuid('bot_id').notNull(),
    sourceRunId: uuid('source_run_id').notNull(),
    inputMessageId: uuid('input_message_id').notNull(),
    workspaceId: text('workspace_id').notNull(),
    documentPath: text('document_path').notNull(),
    condition: text('condition').notNull(),
    workspaceGrant: jsonb('workspace_grant').notNull(),
    notificationScope: text('notification_scope').default('owner_in_app').notNull(),
    dueAt: timestamp('due_at', { withTimezone: true, mode: 'string' }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    payloadHash: text('payload_hash').notNull(),
    status: text('status').default('scheduled').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (table) => [
    unique('agent_followups_source_run_id_key').on(table.sourceRunId),
    foreignKey({
      columns: [table.botId],
      foreignColumns: [personalBots.id],
      name: 'agent_followups_bot_id_fkey',
    }),
    foreignKey({
      columns: [table.inputMessageId],
      foreignColumns: [messages.id],
      name: 'agent_followups_input_message_id_fkey',
    }),
    foreignKey({
      columns: [table.sourceRunId, table.ownerId, table.conversationId],
      foreignColumns: [agentRuns.id, agentRuns.ownerId, agentRuns.conversationId],
      name: 'agent_followups_source_run_id_owner_id_conversation_id_fkey',
    }),
    check('agent_followups_check', sql`(expires_at > due_at)`),
    check('agent_followups_condition_check', sql`(condition <> ''::text)`),
    check('agent_followups_document_path_check', sql`(document_path <> ''::text)`),
    check(
      'agent_followups_notification_scope_check',
      sql`(notification_scope = 'owner_in_app'::text)`,
    ),
    check('agent_followups_payload_hash_check', sql`(payload_hash ~ '^[a-f0-9]{64}$'::text)`),
    check(
      'agent_followups_status_check',
      sql`(status = ANY (ARRAY['scheduled'::text, 'queued'::text, 'cancelled'::text, 'expired'::text]))`,
    ),
    check(
      'agent_followups_workspace_grant_check',
      sql`(jsonb_typeof(workspace_grant) = 'object'::text)`,
    ),
    check('agent_followups_workspace_id_check', sql`(workspace_id <> ''::text)`),
    index('agent_followups_due')
      .on(table.dueAt, table.id)
      .where(sql`(status = 'scheduled'::text)`),
    index('agent_followups_history').on(
      table.ownerId,
      table.conversationId,
      table.createdAt.desc().nullsFirst(),
      table.id,
    ),
  ],
);

export const agentRevisions = pgTable(
  'agent_revisions',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id'),
    name: text('name').notNull(),
    revision: text('revision').notNull(),
    promptVersion: text('prompt_version').notNull(),
    toolsAllowlist: jsonb('tools_allowlist')
      .default(sql`'[]'::jsonb`)
      .notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [unique('agent_revisions_name_revision_uniq').on(table.name, table.revision)],
);

export const agentRuns = pgTable(
  'agent_runs',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    agentRevision: text('agent_revision').notNull(),
    mode: text('mode').notNull(),
    status: text('status').default('running').notNull(),
    budgetMaxIterations: integer('budget_max_iterations').notNull(),
    budgetMaxTokens: integer('budget_max_tokens').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true, mode: 'string' }),
    execution: text('execution').default('business').notNull(),
    toolsAllowlist: jsonb('tools_allowlist')
      .default(sql`'[]'::jsonb`)
      .notNull(),
    frozenContext: jsonb('frozen_context'),
    inputMessageId: uuid('input_message_id'),
    waitingCheckpointId: uuid('waiting_checkpoint_id'),
    waitingInvocationId: uuid('waiting_invocation_id'),
    waitingApprovalId: uuid('waiting_approval_id'),
    goalResult: jsonb('goal_result'),
    cancellationScopeCandidates: jsonb('cancellation_scope_candidates'),
  },
  (table): PgTableExtraConfigValue[] => [
    unique('agent_runs_id_owner_unique').on(table.id, table.ownerId),
    unique('agent_runs_inbox_scope_key').on(table.id, table.ownerId, table.conversationId),
    foreignKey({
      columns: [table.conversationId],
      foreignColumns: [conversations.id],
      name: 'agent_runs_conversation_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.inputMessageId],
      foreignColumns: [messages.id],
      name: 'agent_runs_input_message_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.waitingCheckpointId],
      foreignColumns: [runCheckpoints.id],
      name: 'agent_runs_waiting_checkpoint_id_fkey',
    }).onDelete('restrict'),
    check(
      'agent_runs_execution_check',
      sql`(execution = ANY (ARRAY['business'::text, 'harness'::text]))`,
    ),
    check(
      'agent_runs_goal_result_check',
      sql`((goal_result IS NULL) OR ((((frozen_context ->> 'authorization_revision'::text) = 'delegation/1'::text) AND (status = ANY (ARRAY['done'::text, 'failed'::text, 'cancelled'::text])) AND (jsonb_typeof(goal_result) = 'object'::text) AND ((goal_result ->> 'status'::text) = ANY (ARRAY['completed'::text, 'partial'::text, 'blocked'::text, 'cancelled'::text, 'unknown'::text]))) IS TRUE))`,
    ),
    check(
      'agent_runs_harness_context_check',
      sql`((jsonb_typeof(tools_allowlist) = 'array'::text) AND ((execution = 'business'::text) OR ((mode = 'chat'::text) AND (frozen_context IS NOT NULL) AND (jsonb_typeof(frozen_context) = 'object'::text) AND ((input_message_id IS NOT NULL) OR COALESCE((((frozen_context ->> 'execution_profile'::text) = 'compact-memory/1'::text) AND ((frozen_context ->> 'execution_lifecycle'::text) = 'server-owned'::text)), false)))))`,
    ),
    check('agent_runs_mode_check', sql`(mode = ANY (ARRAY['chat'::text, 'task'::text]))`),
    check(
      'agent_runs_status_check',
      sql`(status = ANY (ARRAY['running'::text, 'suspended_approval'::text, 'paused'::text, 'done'::text, 'failed'::text, 'cancelled'::text]))`,
    ),
    check(
      'agent_runs_waiting_check',
      sql`(((waiting_checkpoint_id IS NULL) AND (waiting_invocation_id IS NULL) AND (waiting_approval_id IS NULL) AND ((execution = 'business'::text) OR (status <> 'suspended_approval'::text))) OR ((execution = 'harness'::text) AND (status = 'suspended_approval'::text) AND (waiting_checkpoint_id IS NOT NULL) AND (waiting_invocation_id IS NOT NULL) AND (waiting_approval_id IS NOT NULL)))`,
    ),
    index('agent_runs_active_owner_status')
      .on(table.ownerId, table.status)
      .where(sql`(status = ANY (ARRAY['queued'::text, 'running'::text]))`),
    index('agent_runs_conversation_created_idx').on(table.conversationId, table.createdAt),
    index('agent_runs_owner_conversation_history_idx').on(
      table.ownerId,
      table.conversationId,
      table.createdAt,
      table.id,
    ),
    index('agent_runs_owner_status_idx').on(table.ownerId, table.status),
  ],
);

export const botConversationRequests = pgTable(
  'bot_conversation_requests',
  {
    ownerId: uuid('owner_id').notNull(),
    idempotencyKey: uuid('idempotency_key').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.ownerId, table.idempotencyKey],
      name: 'bot_conversation_requests_pkey',
    }),
    foreignKey({
      columns: [table.conversationId],
      foreignColumns: [conversations.id],
      name: 'bot_conversation_requests_conversation_id_fkey',
    }).onDelete('restrict'),
    index('bot_conversation_requests_conversation_idx').on(table.conversationId),
  ],
);

export const botOpenings = pgTable(
  'bot_openings',
  {
    botId: uuid('bot_id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    creationKey: uuid('creation_key'),
    creationHash: bytea('creation_hash'),
    claimId: uuid('claim_id'),
    availableAt: timestamp('available_at', { withTimezone: true, mode: 'string' })
      .default(sql`clock_timestamp()`)
      .notNull(),
    messageId: uuid('message_id'),
    memoryStatus: text('memory_status'),
    memoryRefs: jsonb('memory_refs'),
  },
  (table) => [
    unique('bot_openings_conversation_id_key').on(table.conversationId),
    unique('bot_openings_message_id_key').on(table.messageId),
    unique('bot_openings_owner_id_creation_key_key').on(table.ownerId, table.creationKey),
    foreignKey({
      columns: [table.conversationId, table.ownerId],
      foreignColumns: [conversations.id, conversations.ownerId],
      name: 'bot_openings_conversation_id_owner_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.messageId],
      foreignColumns: [messages.id],
      name: 'bot_openings_message_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.ownerId, table.botId],
      foreignColumns: [personalBots.ownerId, personalBots.id],
      name: 'bot_openings_owner_id_bot_id_fkey',
    }).onDelete('restrict'),
    check('bot_openings_check', sql`((creation_key IS NULL) = (creation_hash IS NULL))`),
    check('bot_openings_check1', sql`((message_id IS NULL) = (memory_status IS NULL))`),
    check('bot_openings_check2', sql`((message_id IS NULL) = (memory_refs IS NULL))`),
    check('bot_openings_check3', sql`((message_id IS NULL) OR (claim_id IS NULL))`),
    check('bot_openings_memory_refs_check', sql`(jsonb_typeof(memory_refs) = 'array'::text)`),
    check(
      'bot_openings_memory_status_check',
      sql`(memory_status = ANY (ARRAY['available'::text, 'partial'::text]))`,
    ),
    index('bot_openings_pending_idx')
      .on(table.availableAt, table.conversationId)
      .where(sql`(message_id IS NULL)`),
  ],
);

export const botRunWechatDeliveries = pgTable(
  'bot_run_wechat_deliveries',
  {
    runId: uuid('run_id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    bindingId: uuid('binding_id'),
    botName: text('bot_name').notNull(),
    status: text('status').notNull(),
    requestedAt: timestamp('requested_at', { withTimezone: true, mode: 'string' })
      .default(sql`clock_timestamp()`)
      .notNull(),
    permittedAt: timestamp('permitted_at', { withTimezone: true, mode: 'string' }),
  },
  (table) => [
    foreignKey({
      columns: [table.runId, table.ownerId],
      foreignColumns: [agentRuns.id, agentRuns.ownerId],
      name: 'bot_run_wechat_run_fk',
    }).onDelete('cascade'),
    check('bot_run_wechat_binding_check', sql`((binding_id IS NULL) = (status = 'unbound'::text))`),
    check(
      'bot_run_wechat_permit_check',
      sql`((permitted_at IS NOT NULL) = (status = ANY (ARRAY['sending'::text, 'accepted'::text, 'failed'::text, 'unknown'::text])))`,
    ),
    check(
      'bot_run_wechat_status_check',
      sql`(status = ANY (ARRAY['pending'::text, 'unbound'::text, 'sending'::text, 'accepted'::text, 'failed'::text, 'unknown'::text, 'skipped'::text]))`,
    ),
    index('bot_run_wechat_pending_idx')
      .on(table.requestedAt, table.runId)
      .where(sql`(status = 'pending'::text)`),
    index('bot_run_wechat_sending_idx')
      .on(table.permittedAt)
      .where(sql`(status = 'sending'::text)`),
  ],
);

export const compactContinuations = pgTable(
  'compact_continuations',
  {
    pauseId: uuid('pause_id').primaryKey(),
    attemptId: uuid('attempt_id').notNull(),
    snapshot: jsonb('snapshot').notNull(),
    context: jsonb('context').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique('compact_continuations_attempt_id_key').on(table.attemptId),
    foreignKey({
      columns: [table.attemptId],
      foreignColumns: [runAttempts.id],
      name: 'compact_continuations_attempt_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.pauseId],
      foreignColumns: [compactOperations.pauseId],
      name: 'compact_continuations_pause_id_fkey',
    }).onDelete('restrict'),
    check(
      'compact_continuations_context_check',
      sql`
CASE
    WHEN (context ? 'encoding'::text) THEN ((((context ->> 'encoding'::text) = 'feishu-snapshot-aead/1'::text) AND (jsonb_typeof((context -> 'ciphertext'::text)) = 'string'::text) AND (((context - 'encoding'::text) - 'ciphertext'::text) = '{}'::jsonb) AND ((length(regexp_replace((context ->> 'ciphertext'::text), '^v1:[A-Za-z0-9_-]{1,64}:'::text, ''::text)) >= 40) AND (length(regexp_replace((context ->> 'ciphertext'::text), '^v1:[A-Za-z0-9_-]{1,64}:'::text, ''::text)) <= 1398140))) IS TRUE)
    ELSE (octet_length((context)::text) <= 1048576)
END`,
    ),
    check(
      'compact_continuations_snapshot_check',
      sql`
CASE
    WHEN (snapshot ? 'encoding'::text) THEN ((((snapshot ->> 'encoding'::text) = 'feishu-snapshot-aead/1'::text) AND (jsonb_typeof((snapshot -> 'ciphertext'::text)) = 'string'::text) AND (((snapshot - 'encoding'::text) - 'ciphertext'::text) = '{}'::jsonb) AND ((length(regexp_replace((snapshot ->> 'ciphertext'::text), '^v1:[A-Za-z0-9_-]{1,64}:'::text, ''::text)) >= 40) AND (length(regexp_replace((snapshot ->> 'ciphertext'::text), '^v1:[A-Za-z0-9_-]{1,64}:'::text, ''::text)) <= 1398140))) IS TRUE)
    ELSE (octet_length((snapshot)::text) <= 1048576)
END`,
    ),
  ],
);

export const compactFreezeSources = pgTable(
  'compact_freeze_sources',
  {
    freezeId: uuid('freeze_id').notNull(),
    position: integer('position').notNull(),
    messageId: uuid('message_id').notNull(),
    sourceHash: bytea('source_hash').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.freezeId, table.position], name: 'compact_freeze_sources_pkey' }),
    unique('compact_freeze_sources_freeze_id_message_id_key').on(table.freezeId, table.messageId),
    foreignKey({
      columns: [table.freezeId],
      foreignColumns: [compactFreezes.id],
      name: 'compact_freeze_sources_freeze_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.messageId],
      foreignColumns: [messages.id],
      name: 'compact_freeze_sources_message_id_fkey',
    }).onDelete('restrict'),
    check('compact_freeze_sources_position_check', sql`("position" >= 0)`),
    check('compact_freeze_sources_source_hash_check', sql`(octet_length(source_hash) = 32)`),
    index('compact_freeze_sources_message_id_rls_idx').on(table.messageId),
  ],
);

export const compactFreezes = pgTable(
  'compact_freezes',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    runId: uuid('run_id').notNull(),
    attemptId: uuid('attempt_id').notNull(),
    pauseId: uuid('pause_id').notNull(),
    previousSummaryId: uuid('previous_summary_id'),
    previousRevision: bigint('previous_revision', { mode: 'bigint' }).notNull(),
    modelId: text('model_id').notNull(),
    promptRevision: text('prompt_revision').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      columns: [table.attemptId],
      foreignColumns: [runAttempts.id],
      name: 'compact_freezes_attempt_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.conversationId],
      foreignColumns: [conversations.id],
      name: 'compact_freezes_conversation_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.pauseId],
      foreignColumns: [harnessPauses.id],
      name: 'compact_freezes_pause_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.previousSummaryId],
      foreignColumns: [compactSummaries.id],
      name: 'compact_freezes_previous_summary_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [agentRuns.id],
      name: 'compact_freezes_run_id_fkey',
    }).onDelete('restrict'),
    check(
      'compact_freezes_model_id_check',
      sql`((length(model_id) >= 1) AND (length(model_id) <= 512))`,
    ),
    check('compact_freezes_previous_revision_check', sql`(previous_revision >= 0)`),
    check(
      'compact_freezes_prompt_revision_check',
      sql`((length(prompt_revision) >= 1) AND (length(prompt_revision) <= 128))`,
    ),
  ],
);

export const compactHeads = pgTable(
  'compact_heads',
  {
    conversationId: uuid('conversation_id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    summaryId: uuid('summary_id').notNull(),
    revision: bigint('revision', { mode: 'bigint' }).notNull(),
  },
  (table) => [
    unique('compact_heads_summary_id_key').on(table.summaryId),
    foreignKey({
      columns: [table.conversationId],
      foreignColumns: [conversations.id],
      name: 'compact_heads_conversation_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.summaryId],
      foreignColumns: [compactSummaries.id],
      name: 'compact_heads_summary_id_fkey',
    }).onDelete('restrict'),
    check('compact_heads_revision_check', sql`(revision > 0)`),
  ],
);

export const compactOperations = pgTable(
  'compact_operations',
  {
    pauseId: uuid('pause_id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    runId: uuid('run_id').notNull(),
    attemptId: uuid('attempt_id').notNull(),
    status: text('status').notNull(),
    freezeId: uuid('freeze_id'),
    summaryId: uuid('summary_id'),
    errorCode: text('error_code'),
    callStarted: boolean('call_started').default(false).notNull(),
    usageRecorded: boolean('usage_recorded').default(false).notNull(),
    usageTokens: bigint('usage_tokens', { mode: 'bigint' }),
    candidateStatus: text('candidate_status').default('pending').notNull(),
    candidateErrorCode: text('candidate_error_code'),
    candidateSavedCount: integer('candidate_saved_count').default(0).notNull(),
    candidateFailedCount: integer('candidate_failed_count').default(0).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique('compact_operations_freeze_id_key').on(table.freezeId),
    unique('compact_operations_summary_id_key').on(table.summaryId),
    foreignKey({
      columns: [table.freezeId],
      foreignColumns: [compactFreezes.id],
      name: 'compact_operations_freeze_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.pauseId, table.ownerId, table.conversationId, table.runId, table.attemptId],
      foreignColumns: [
        harnessPauses.id,
        harnessPauses.ownerId,
        harnessPauses.conversationId,
        harnessPauses.runId,
        harnessPauses.attemptId,
      ],
      name: 'compact_operations_pause_id_owner_id_conversation_id_run_i_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.summaryId],
      foreignColumns: [compactSummaries.id],
      name: 'compact_operations_summary_id_fkey',
    }).onDelete('restrict'),
    check(
      'compact_operations_candidate_error_code_check',
      sql`((candidate_error_code IS NULL) OR ((length(candidate_error_code) >= 1) AND (length(candidate_error_code) <= 128)))`,
    ),
    check('compact_operations_candidate_failed_count_check', sql`(candidate_failed_count >= 0)`),
    check('compact_operations_candidate_saved_count_check', sql`(candidate_saved_count >= 0)`),
    check(
      'compact_operations_candidate_status_check',
      sql`(candidate_status = ANY (ARRAY['pending'::text, 'saved'::text, 'failed'::text, 'cancelled'::text]))`,
    ),
    check('compact_operations_check', sql`((NOT usage_recorded) OR call_started)`),
    check('compact_operations_check1', sql`((usage_tokens IS NULL) OR usage_recorded)`),
    check(
      'compact_operations_check2',
      sql`((status <> 'running'::text) OR (call_started AND (freeze_id IS NOT NULL)))`,
    ),
    check(
      'compact_operations_check3',
      sql`((status <> 'published'::text) OR (call_started AND usage_recorded AND (summary_id IS NOT NULL)))`,
    ),
    check('compact_operations_check4', sql`((summary_id IS NULL) OR (status = 'published'::text))`),
    check(
      'compact_operations_check5',
      sql`((status <> 'failed'::text) OR (error_code IS NOT NULL))`,
    ),
    check(
      'compact_operations_check6',
      sql`((candidate_status <> 'failed'::text) OR (candidate_error_code IS NOT NULL))`,
    ),
    check(
      'compact_operations_error_code_check',
      sql`((error_code IS NULL) OR ((length(error_code) >= 1) AND (length(error_code) <= 128)))`,
    ),
    check(
      'compact_operations_status_check',
      sql`(status = ANY (ARRAY['pending'::text, 'running'::text, 'published'::text, 'failed'::text, 'cancelled'::text]))`,
    ),
    check(
      'compact_operations_usage_tokens_check',
      sql`((usage_tokens IS NULL) OR (usage_tokens >= 0))`,
    ),
  ],
);

export const compactSummaries = pgTable(
  'compact_summaries',
  {
    id: uuid('id').primaryKey(),
    freezeId: uuid('freeze_id').notNull(),
    ownerId: uuid('owner_id').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    previousSummaryId: uuid('previous_summary_id'),
    revision: bigint('revision', { mode: 'bigint' }).notNull(),
    summaryText: text('summary_text').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    unique('compact_summaries_conversation_id_revision_key').on(
      table.conversationId,
      table.revision,
    ),
    unique('compact_summaries_freeze_id_key').on(table.freezeId),
    foreignKey({
      columns: [table.conversationId],
      foreignColumns: [conversations.id],
      name: 'compact_summaries_conversation_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.freezeId],
      foreignColumns: [compactFreezes.id],
      name: 'compact_summaries_freeze_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.previousSummaryId],
      foreignColumns: [compactSummaries.id],
      name: 'compact_summaries_previous_summary_id_fkey',
    }).onDelete('restrict'),
    check('compact_summaries_revision_check', sql`(revision > 0)`),
    check(
      'compact_summaries_summary_text_check',
      sql`((octet_length(summary_text) >= 1) AND (octet_length(summary_text) <= 65536))`,
    ),
  ],
);

export const compactSummarySources = pgTable(
  'compact_summary_sources',
  {
    summaryId: uuid('summary_id').notNull(),
    position: integer('position').notNull(),
    messageId: uuid('message_id').notNull(),
    sourceHash: bytea('source_hash').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.summaryId, table.position],
      name: 'compact_summary_sources_pkey',
    }),
    unique('compact_summary_sources_summary_id_message_id_key').on(
      table.summaryId,
      table.messageId,
    ),
    foreignKey({
      columns: [table.messageId],
      foreignColumns: [messages.id],
      name: 'compact_summary_sources_message_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.summaryId],
      foreignColumns: [compactSummaries.id],
      name: 'compact_summary_sources_summary_id_fkey',
    }).onDelete('restrict'),
    check('compact_summary_sources_position_check', sql`("position" >= 0)`),
    check('compact_summary_sources_source_hash_check', sql`(octet_length(source_hash) = 32)`),
    index('compact_summary_sources_message_id_rls_idx').on(table.messageId),
  ],
);

export const conversationIdempotency = pgTable(
  'conversation_idempotency',
  {
    ownerId: uuid('owner_id').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    requestHash: text('request_hash').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    runId: uuid('run_id').notNull(),
    userMessageId: uuid('user_message_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.ownerId, table.idempotencyKey],
      name: 'conversation_idempotency_pkey',
    }),
    foreignKey({
      columns: [table.conversationId],
      foreignColumns: [conversations.id],
      name: 'conversation_idempotency_conversation_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'conversation_idempotency_owner_id_fkey',
    }),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [agentRuns.id],
      name: 'conversation_idempotency_run_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.userMessageId],
      foreignColumns: [messages.id],
      name: 'conversation_idempotency_user_message_id_fkey',
    }).onDelete('restrict'),
    index('conversation_idempotency_expires_at_idx').on(table.expiresAt),
    index('conversation_idempotency_run_id_idx').on(table.runId),
  ],
);

export const conversations = pgTable(
  'conversations',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    title: text('title').default('').notNull(),
    status: text('status').default('open').notNull(),
    confirmedTimezoneId: text('confirmed_timezone_id'),
    anchorReceivedAtUtc: timestamp('anchor_received_at_utc', {
      withTimezone: true,
      mode: 'string',
    }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    botId: uuid('bot_id').notNull(),
  },
  (table) => [
    unique('conversations_inbox_owner_key').on(table.id, table.ownerId),
    foreignKey({
      columns: [table.ownerId, table.botId],
      foreignColumns: [personalBots.ownerId, personalBots.id],
      name: 'conversations_personal_bot_fkey',
    }).onDelete('restrict'),
    check('conversations_status_check', sql`(status = ANY (ARRAY['open'::text, 'closed'::text]))`),
    index('conversations_bot_created_idx').on(
      table.ownerId,
      table.botId,
      table.createdAt.desc().nullsFirst(),
      table.id.desc().nullsFirst(),
    ),
    index('conversations_owner_created_idx').on(table.ownerId, table.createdAt.desc().nullsFirst()),
    index('conversations_owner_history_idx').on(
      table.ownerId,
      table.createdAt.desc().nullsFirst(),
      table.id.desc().nullsFirst(),
    ),
    index('conversations_owner_status_idx').on(table.ownerId, table.status),
  ],
);

export const harnessCancellations = pgTable(
  'harness_cancellations',
  {
    ownerId: uuid('owner_id').notNull(),
    idempotencyKey: uuid('idempotency_key').notNull(),
    runId: uuid('run_id').notNull(),
    reason: text('reason').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.ownerId, table.idempotencyKey],
      name: 'harness_cancellations_pkey',
    }),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [agentRuns.id],
      name: 'harness_cancellations_run_id_fkey',
    }).onDelete('restrict'),
  ],
);

export const harnessPauseResumes = pgTable(
  'harness_pause_resumes',
  {
    ownerId: uuid('owner_id').notNull(),
    idempotencyKey: uuid('idempotency_key').notNull(),
    runId: uuid('run_id').notNull(),
    pauseId: uuid('pause_id').notNull(),
    attemptId: uuid('attempt_id').notNull(),
    source: text('source').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.ownerId, table.idempotencyKey],
      name: 'harness_pause_resumes_pkey',
    }),
    unique('harness_pause_resumes_attempt_id_key').on(table.attemptId),
    unique('harness_pause_resumes_pause_id_key').on(table.pauseId),
    foreignKey({
      columns: [table.attemptId],
      foreignColumns: [runAttempts.id],
      name: 'harness_pause_resumes_attempt_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.pauseId],
      foreignColumns: [harnessPauses.id],
      name: 'harness_pause_resumes_pause_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [agentRuns.id],
      name: 'harness_pause_resumes_run_id_fkey',
    }).onDelete('restrict'),
    check(
      'harness_pause_resumes_source_check',
      sql`(source = ANY (ARRAY['user'::text, 'runtime'::text]))`,
    ),
  ],
);

export const harnessPauses = pgTable(
  'harness_pauses',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    runId: uuid('run_id').notNull(),
    attemptId: uuid('attempt_id').notNull(),
    idempotencyKey: uuid('idempotency_key').notNull(),
    reason: text('reason').notNull(),
    purpose: text('purpose').notNull(),
    resumeSource: text('resume_source').notNull(),
    state: text('state').notNull(),
    snapshot: jsonb('snapshot'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique('harness_pauses_owner_id_idempotency_key_key').on(table.ownerId, table.idempotencyKey),
    foreignKey({
      columns: [table.attemptId],
      foreignColumns: [runAttempts.id],
      name: 'harness_pauses_attempt_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.conversationId],
      foreignColumns: [conversations.id],
      name: 'harness_pauses_conversation_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [agentRuns.id],
      name: 'harness_pauses_run_id_fkey',
    }).onDelete('restrict'),
    check(
      'harness_pauses_check',
      sql`(((reason = 'user'::text) AND (purpose = 'none'::text) AND (resume_source = 'user'::text)) OR ((reason = 'runtime'::text) AND (purpose = ANY (ARRAY['manual_compact'::text, 'automatic_compact'::text])) AND (resume_source = 'runtime'::text)))`,
    ),
    check(
      'harness_pauses_check1',
      sql`(((state = 'pending'::text) AND (snapshot IS NULL)) OR (state = 'invalidated'::text) OR ((state = ANY (ARRAY['paused'::text, 'consumed'::text])) AND (snapshot IS NOT NULL)))`,
    ),
    check(
      'harness_pauses_purpose_check',
      sql`(purpose = ANY (ARRAY['none'::text, 'manual_compact'::text, 'automatic_compact'::text]))`,
    ),
    check(
      'harness_pauses_reason_check',
      sql`(reason = ANY (ARRAY['user'::text, 'runtime'::text]))`,
    ),
    check(
      'harness_pauses_resume_source_check',
      sql`(resume_source = ANY (ARRAY['user'::text, 'runtime'::text]))`,
    ),
    check(
      'harness_pauses_state_check',
      sql`(state = ANY (ARRAY['pending'::text, 'paused'::text, 'consumed'::text, 'invalidated'::text]))`,
    ),
    uniqueIndex('harness_pauses_compact_binding').on(
      table.id,
      table.ownerId,
      table.conversationId,
      table.runId,
      table.attemptId,
    ),
    uniqueIndex('harness_pauses_one_live_run')
      .on(table.runId)
      .where(sql`(state = ANY (ARRAY['pending'::text, 'paused'::text]))`),
  ],
);

export const harnessResumes = pgTable(
  'harness_resumes',
  {
    ownerId: uuid('owner_id').notNull(),
    idempotencyKey: uuid('idempotency_key').notNull(),
    runId: uuid('run_id').notNull(),
    checkpointId: uuid('checkpoint_id').notNull(),
    attemptId: uuid('attempt_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.ownerId, table.idempotencyKey], name: 'harness_resumes_pkey' }),
    unique('harness_resumes_attempt_id_key').on(table.attemptId),
    unique('harness_resumes_checkpoint_id_key').on(table.checkpointId),
    foreignKey({
      columns: [table.attemptId],
      foreignColumns: [runAttempts.id],
      name: 'harness_resumes_attempt_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.checkpointId],
      foreignColumns: [runCheckpoints.id],
      name: 'harness_resumes_checkpoint_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [agentRuns.id],
      name: 'harness_resumes_run_id_fkey',
    }).onDelete('restrict'),
  ],
);

export const idleCompactRequests = pgTable(
  'idle_compact_requests',
  {
    ownerId: uuid('owner_id').notNull(),
    idempotencyKey: uuid('idempotency_key').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    runId: uuid('run_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.ownerId, table.idempotencyKey],
      name: 'idle_compact_requests_pkey',
    }),
    unique('idle_compact_requests_run_id_key').on(table.runId),
    foreignKey({
      columns: [table.conversationId],
      foreignColumns: [conversations.id],
      name: 'idle_compact_requests_conversation_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [agentRuns.id],
      name: 'idle_compact_requests_run_id_fkey',
    }).onDelete('restrict'),
  ],
);

export const legacyHistoryBots = pgTable(
  'legacy_history_bots',
  {
    ownerId: uuid('owner_id').primaryKey(),
    botId: uuid('bot_id').notNull(),
  },
  (table) => [
    unique('legacy_history_bots_bot_id_key').on(table.botId),
    foreignKey({
      columns: [table.ownerId, table.botId],
      foreignColumns: [personalBots.ownerId, personalBots.id],
      name: 'legacy_history_bots_owner_id_bot_id_fkey',
    }),
  ],
);

export const messageAttachments = pgTable(
  'message_attachments',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    messageId: uuid('message_id').notNull(),
    objectId: uuid('object_id').notNull(),
    position: smallint('position').notNull(),
    filename: text('filename').notNull(),
    contentType: text('content_type').notNull(),
    byteSize: bigint('byte_size', { mode: 'bigint' }).notNull(),
    sha256: text('sha256').notNull(),
    kind: text('kind').notNull(),
    parseStatus: text('parse_status').notNull(),
    extractedMeta: jsonb('extracted_meta')
      .default(sql`'{}'::jsonb`)
      .notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique('message_attachments_message_id_position_key').on(table.messageId, table.position),
    unique('message_attachments_owner_id_object_id_key').on(table.ownerId, table.objectId),
    foreignKey({
      columns: [table.ownerId, table.conversationId, table.messageId],
      foreignColumns: [messages.ownerId, messages.conversationId, messages.id],
      name: 'message_attachments_owner_id_conversation_id_message_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.ownerId, table.objectId],
      foreignColumns: [storedObjects.ownerId, storedObjects.id],
      name: 'message_attachments_owner_id_object_id_fkey',
    }).onDelete('restrict'),
    check('message_attachments_byte_size_check', sql`(byte_size >= 0)`),
    check(
      'message_attachments_content_type_check',
      sql`((char_length(content_type) >= 1) AND (char_length(content_type) <= 200))`,
    ),
    check(
      'message_attachments_extracted_meta_check',
      sql`(jsonb_typeof(extracted_meta) = 'object'::text)`,
    ),
    check(
      'message_attachments_filename_check',
      sql`((char_length(filename) >= 1) AND (char_length(filename) <= 255))`,
    ),
    check(
      'message_attachments_kind_check',
      sql`(kind = ANY (ARRAY['image'::text, 'pdf'::text, 'xlsx'::text, 'docx'::text, 'csv'::text]))`,
    ),
    check(
      'message_attachments_parse_status_check',
      sql`(parse_status = ANY (ARRAY['ready'::text, 'no_extractable_text'::text, 'failed'::text, 'not_applicable'::text]))`,
    ),
    check('message_attachments_position_check', sql`(("position" >= 0) AND ("position" < 5))`),
    check('message_attachments_sha256_check', sql`(sha256 ~ '^[a-f0-9]{64}$'::text)`),
    index('message_attachments_owner_conv_msg_idx').on(
      table.ownerId,
      table.conversationId,
      table.messageId,
      table.position,
    ),
  ],
);

export const messages = pgTable(
  'messages',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    role: text('role').notNull(),
    content: text('content').notNull(),
    requestId: text('request_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    sourceRunId: uuid('source_run_id'),
    skill: jsonb('skill'),
    openingDisplayContent: text('opening_display_content'),
    replyRunId: uuid('reply_run_id'),
  },
  (table): PgTableExtraConfigValue[] => [
    unique('messages_owner_conversation_id_uniq').on(table.ownerId, table.conversationId, table.id),
    unique('messages_request_id_uniq').on(table.requestId),
    foreignKey({
      columns: [table.conversationId],
      foreignColumns: [conversations.id],
      name: 'messages_conversation_id_fkey',
    }).onDelete('restrict'),
    // messages_reply_run_fkey lives in 0001_pg_policies_triggers_roles.sql (PG15+ column-list ON DELETE SET NULL).
    foreignKey({
      columns: [table.sourceRunId, table.ownerId],
      foreignColumns: [agentRuns.id, agentRuns.ownerId],
      name: 'messages_source_run_scope_fkey',
    }).onDelete('restrict'),
    check(
      'assistant_opening_display_only',
      sql`((opening_display_content IS NULL) OR ((role = 'assistant'::text) AND (source_run_id IS NULL)))`,
    ),
    check(
      'messages_reply_run_assistant',
      sql`((reply_run_id IS NULL) OR (role = 'assistant'::text))`,
    ),
    check(
      'messages_role_check',
      sql`(role = ANY (ARRAY['user'::text, 'assistant'::text, 'system'::text]))`,
    ),
    check(
      'messages_source_run_role_check',
      sql`((source_run_id IS NULL) OR (role = 'assistant'::text))`,
    ),
    index('messages_conversation_created_idx').on(table.conversationId, table.createdAt),
    index('messages_owner_conversation_history_idx')
      .on(table.ownerId, table.conversationId, table.createdAt, table.id)
      .where(sql`(role = ANY (ARRAY['user'::text, 'assistant'::text]))`),
    index('messages_owner_created_idx').on(table.ownerId, table.createdAt.desc().nullsFirst()),
  ],
);

export const personalBots = pgTable(
  'personal_bots',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    revision: integer('revision').default(1).notNull(),
    config: jsonb('config').notNull(),
  },
  (table) => [
    unique('personal_bots_owner_id_id_key').on(table.ownerId, table.id),
    // personal_bot_config_shape lives in 0001_pg_policies_triggers_roles.sql (depends on SQL function).
    check('personal_bots_revision_check', sql`(revision > 0)`),
  ],
);

export const promptVersions = pgTable(
  'prompt_versions',
  {
    id: uuid('id').primaryKey(),
    name: text('name').notNull(),
    version: text('version').notNull(),
    contentHash: text('content_hash').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [unique('prompt_versions_name_version_uniq').on(table.name, table.version)],
);

export const runArtifacts = pgTable(
  'run_artifacts',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    runId: uuid('run_id').notNull(),
    invocationId: uuid('invocation_id').notNull(),
    objectId: uuid('object_id').notNull(),
    filename: text('filename').notNull(),
    contentType: text('content_type').notNull(),
    byteSize: bigint('byte_size', { mode: 'bigint' }).notNull(),
    sha256: text('sha256').notNull(),
    kind: text('kind').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique('run_artifacts_owner_id_object_id_key').on(table.ownerId, table.objectId),
    unique('run_artifacts_owner_id_run_id_invocation_id_id_key').on(
      table.ownerId,
      table.runId,
      table.invocationId,
      table.id,
    ),
    foreignKey({
      columns: [table.runId, table.ownerId, table.conversationId],
      foreignColumns: [agentRuns.id, agentRuns.ownerId, agentRuns.conversationId],
      name: 'run_artifacts_run_id_owner_id_conversation_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.ownerId, table.conversationId, table.runId, table.invocationId],
      foreignColumns: [
        toolInvocations.ownerId,
        toolInvocations.conversationId,
        toolInvocations.runId,
        toolInvocations.invocationId,
      ],
      name: 'run_artifacts_owner_id_conversation_id_run_id_invocation_i_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.ownerId, table.objectId],
      foreignColumns: [storedObjects.ownerId, storedObjects.id],
      name: 'run_artifacts_owner_id_object_id_fkey',
    }).onDelete('restrict'),
    check('run_artifacts_byte_size_check', sql`(byte_size >= 0)`),
    check(
      'run_artifacts_content_type_check',
      sql`((char_length(content_type) >= 1) AND (char_length(content_type) <= 200))`,
    ),
    check(
      'run_artifacts_filename_check',
      sql`((char_length(filename) >= 1) AND (char_length(filename) <= 255))`,
    ),
    check(
      'run_artifacts_kind_check',
      sql`(kind = ANY (ARRAY['image'::text, 'spreadsheet'::text, 'document'::text, 'data'::text, 'text'::text]))`,
    ),
    check('run_artifacts_sha256_check', sql`(sha256 ~ '^[a-f0-9]{64}$'::text)`),
    index('run_artifacts_owner_run_created_idx').on(
      table.ownerId,
      table.runId,
      table.createdAt,
      table.id,
    ),
  ],
);

export const runAttempts = pgTable(
  'run_attempts',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    runId: uuid('run_id').notNull(),
    attemptNo: integer('attempt_no').notNull(),
    leaseToken: uuid('lease_token'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true, mode: 'string' }),
    status: text('status').default('running').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true, mode: 'string' }),
  },
  (table) => [
    unique('run_attempts_run_attempt_no_uniq').on(table.runId, table.attemptNo),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [agentRuns.id],
      name: 'run_attempts_run_id_fkey',
    }).onDelete('restrict'),
    check(
      'run_attempts_status_check',
      sql`(status = ANY (ARRAY['running'::text, 'done'::text, 'failed'::text, 'fenced_out'::text]))`,
    ),
    index('run_attempts_run_created_idx').on(table.runId, table.createdAt),
  ],
);

export const runChartInspections = pgTable(
  'run_chart_inspections',
  {
    ownerId: uuid('owner_id').notNull(),
    runId: uuid('run_id').notNull(),
    artifactId: uuid('artifact_id').notNull(),
    invocationId: uuid('invocation_id').notNull(),
    inspectedAt: timestamp('inspected_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.ownerId, table.runId, table.artifactId],
      name: 'run_chart_inspections_pkey',
    }),
    foreignKey({
      columns: [table.ownerId, table.runId, table.invocationId, table.artifactId],
      foreignColumns: [
        runArtifacts.ownerId,
        runArtifacts.runId,
        runArtifacts.invocationId,
        runArtifacts.id,
      ],
      name: 'run_chart_inspections_owner_id_run_id_invocation_id_artifa_fkey',
    }).onDelete('restrict'),
  ],
);

export const runCheckpoints = pgTable(
  'run_checkpoints',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    attemptId: uuid('attempt_id').notNull(),
    seq: integer('seq').notNull(),
    kind: text('kind').notNull(),
    payload: jsonb('payload')
      .default(sql`'{}'::jsonb`)
      .notNull(),
    streamProtocolVersion: text('stream_protocol_version').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    eventSeq: bigserial('event_seq', { mode: 'bigint' }).notNull(),
  },
  (table) => [
    unique('run_checkpoints_attempt_seq_uniq').on(table.attemptId, table.seq),
    foreignKey({
      columns: [table.attemptId],
      foreignColumns: [runAttempts.id],
      name: 'run_checkpoints_attempt_id_fkey',
    }).onDelete('restrict'),
    check(
      'run_checkpoints_kind_check',
      sql`(kind = ANY (ARRAY['thinking'::text, 'tool_call'::text, 'tool_result'::text, 'approval_required'::text, 'answer'::text, 'thread.started'::text, 'message.delta'::text, 'card.proposed'::text, 'thread.completed'::text, 'thread.failed'::text, 'thread.cancelled'::text, 'harness_snapshot'::text, 'harness_routing_policy'::text, 'harness_routing_decision'::text, 'harness_routing_render'::text]))`,
    ),
    index('run_checkpoints_attempt_event_seq_idx').on(table.attemptId, table.eventSeq),
    uniqueIndex('run_checkpoints_event_seq_uniq').on(table.eventSeq),
    uniqueIndex('run_checkpoints_routing_attempt_kind_unique')
      .on(table.attemptId, table.kind)
      .where(
        sql`(kind = ANY (ARRAY['harness_routing_policy'::text, 'harness_routing_decision'::text, 'harness_routing_render'::text]))`,
      ),
  ],
);

export const runContextPolicies = pgTable(
  'run_context_policies',
  {
    runId: uuid('run_id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    policy: jsonb('policy').notNull(),
    policyHash: text('policy_hash').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.runId],
      foreignColumns: [agentRuns.id],
      name: 'run_context_policies_run_id_fkey',
    }).onDelete('restrict'),
    check('run_context_policies_hash_check', sql`(policy_hash ~ '^[0-9a-f]{64}$'::text)`),
    // run_context_policies_policy_check lives in 0001_pg_policies_triggers_roles.sql (depends on SQL function).
  ],
);

export const runExternalToolExposures = pgTable(
  'run_external_tool_exposures',
  {
    runId: uuid('run_id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    exposedAt: timestamp('exposed_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.runId, table.ownerId],
      foreignColumns: [agentRuns.id, agentRuns.ownerId],
      name: 'run_external_tool_exposures_run_id_owner_id_fkey',
    }),
  ],
);

export const toolCalls = pgTable(
  'tool_calls',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    runId: uuid('run_id').notNull(),
    attemptId: uuid('attempt_id'),
    toolId: text('tool_id').notNull(),
    argsHash: text('args_hash').notNull(),
    decision: text('decision').notNull(),
    approvalId: uuid('approval_id'),
    errorCode: text('error_code'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    invocationId: uuid('invocation_id'),
    requestId: text('request_id'),
    recordKind: text('record_kind').default('legacy').notNull(),
    outcomeKind: text('outcome_kind'),
  },
  (table) => [
    foreignKey({
      columns: [table.attemptId],
      foreignColumns: [runAttempts.id],
      name: 'tool_calls_attempt_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.invocationId],
      foreignColumns: [toolInvocations.invocationId],
      name: 'tool_calls_invocation_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'tool_calls_owner_id_fkey',
    }),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [agentRuns.id],
      name: 'tool_calls_run_id_fkey',
    }).onDelete('restrict'),
    check('tool_calls_decision_check', sql`(decision = ANY (ARRAY['allow'::text, 'deny'::text]))`),
    check(
      'tool_calls_outcome_kind_check',
      sql`((outcome_kind IS NULL) OR (outcome_kind = ANY (ARRAY['success'::text, 'approval_pending'::text, 'clarification'::text, 'time_error'::text, 'denied'::text, 'failed'::text, 'unknown'::text])))`,
    ),
    check(
      'tool_calls_record_kind_check',
      sql`(((record_kind = 'legacy'::text) AND (invocation_id IS NULL) AND (request_id IS NULL)) OR ((record_kind = ANY (ARRAY['accepted'::text, 'replayed'::text, 'denied'::text, 'failed'::text, 'dispatch'::text, 'unknown'::text, 'reconciled'::text])) AND (invocation_id IS NOT NULL) AND (request_id IS NOT NULL)))`,
    ),
    index('tool_calls_invocation_created_idx').on(table.invocationId, table.createdAt),
    index('tool_calls_run_created_idx').on(table.runId, table.createdAt),
  ],
);

export const toolInvocations = pgTable(
  'tool_invocations',
  {
    invocationId: uuid('invocation_id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    runId: uuid('run_id').notNull(),
    callKey: text('call_key').notNull(),
    firstAttemptId: uuid('first_attempt_id').notNull(),
    firstRequestId: text('first_request_id').notNull(),
    toolId: text('tool_id').notNull(),
    argsHash: text('args_hash').notNull(),
    argsBytes: integer('args_bytes').notNull(),
    executionKind: text('execution_kind').notNull(),
    frozenContext: jsonb('frozen_context').notNull(),
    state: text('state').default('reserved').notNull(),
    outcomeKind: text('outcome_kind'),
    resultVersion: integer('result_version'),
    acceptedResult: jsonb('accepted_result'),
    approvalId: uuid('approval_id'),
    acceptedAttemptId: uuid('accepted_attempt_id'),
    acceptedRequestId: text('accepted_request_id'),
    acceptedAt: timestamp('accepted_at', { withTimezone: true, mode: 'string' }),
    evidenceRef: text('evidence_ref'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique('tool_invocations_owner_conv_run_inv_uniq').on(
      table.ownerId,
      table.conversationId,
      table.runId,
      table.invocationId,
    ),
    unique('tool_invocations_owner_invocation_uniq').on(table.ownerId, table.invocationId),
    unique('tool_invocations_run_slot_uniq').on(table.runId, table.callKey),
    check('tool_invocations_args_bytes_check', sql`(args_bytes >= 0)`),
    check('tool_invocations_args_hash_check', sql`(args_hash ~ '^[0-9a-f]{64}$'::text)`),
    check(
      'tool_invocations_call_key_check',
      sql`((length(call_key) >= 1) AND (length(call_key) <= 200))`,
    ),
    check(
      'tool_invocations_execution_kind_check',
      sql`(execution_kind = ANY (ARRAY['local'::text, 'read_only'::text, 'non_transactional'::text]))`,
    ),
    check(
      'tool_invocations_frozen_context_check',
      sql`(jsonb_typeof(frozen_context) = 'object'::text)`,
    ),
    check(
      'tool_invocations_outcome_kind_check',
      sql`(outcome_kind = ANY (ARRAY['success'::text, 'approval_pending'::text, 'clarification'::text, 'time_error'::text, 'denied'::text, 'failed'::text]))`,
    ),
    check(
      'tool_invocations_result_check',
      sql`(((state = ANY (ARRAY['reserved'::text, 'unknown'::text])) AND (outcome_kind IS NULL) AND (result_version IS NULL) AND (accepted_result IS NULL) AND (approval_id IS NULL) AND (accepted_attempt_id IS NULL) AND (accepted_request_id IS NULL) AND (accepted_at IS NULL) AND (evidence_ref IS NULL)) OR ((state = 'completed'::text) AND (outcome_kind IS NOT NULL) AND (result_version = 1) AND (accepted_result IS NOT NULL) AND (jsonb_typeof(accepted_result) = 'object'::text) AND (octet_length((accepted_result)::text) <=
CASE
    WHEN ((tool_id = 'feishu_docx_read'::text) AND (outcome_kind = 'success'::text) AND ((accepted_result ->> 'encoding'::text) = 'feishu-aead/2'::text) AND (jsonb_typeof((accepted_result -> 'ciphertext'::text)) = 'string'::text) AND (jsonb_typeof((accepted_result -> 'keyId'::text)) = 'string'::text) AND ((((accepted_result - 'encoding'::text) - 'ciphertext'::text) - 'keyId'::text) = '{}'::jsonb)) THEN 321000
    ELSE 262144
END) AND (accepted_attempt_id IS NOT NULL) AND (accepted_request_id IS NOT NULL) AND (accepted_at IS NOT NULL) AND (((outcome_kind = 'approval_pending'::text) AND (approval_id IS NOT NULL)) OR ((outcome_kind <> 'approval_pending'::text) AND (approval_id IS NULL)))))`,
    ),
    check(
      'tool_invocations_state_check',
      sql`(state = ANY (ARRAY['reserved'::text, 'unknown'::text, 'completed'::text]))`,
    ),
    check(
      'tool_invocations_unknown_check',
      sql`((state <> 'unknown'::text) OR (execution_kind = 'non_transactional'::text))`,
    ),
    index('tool_invocations_owner_run_created_idx').on(table.ownerId, table.runId, table.createdAt),
  ],
);

export const webResearchDispatches = pgTable(
  'web_research_dispatches',
  {
    runId: uuid('run_id').notNull(),
    invocationId: uuid('invocation_id').notNull(),
    action: text('action').notNull(),
    targetHash: text('target_hash').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.runId, table.action, table.targetHash],
      name: 'web_research_dispatches_pkey',
    }),
    foreignKey({
      columns: [table.invocationId],
      foreignColumns: [toolInvocations.invocationId],
      name: 'web_research_dispatches_invocation_id_fkey',
    }).onDelete('restrict'),
    check(
      'web_research_dispatches_action_check',
      sql`(action = ANY (ARRAY['search'::text, 'read'::text]))`,
    ),
    check('web_research_dispatches_target_hash_check', sql`(target_hash ~ '^[0-9a-f]{64}$'::text)`),
    index('web_research_dispatches_invocation_idx').on(table.invocationId),
  ],
);
