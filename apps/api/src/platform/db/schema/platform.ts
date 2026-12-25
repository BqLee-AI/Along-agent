import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
  type PgTableExtraConfigValue,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { users } from './identity.js';

export const accountBackgroundPauses = pgTable(
  'account_background_pauses',
  {
    ownerId: uuid('owner_id').primaryKey(),
    pausedSince: timestamp('paused_since', { withTimezone: true, mode: 'string' }).notNull(),
    pausedUntil: timestamp('paused_until', { withTimezone: true, mode: 'string' }),
    resumedAt: timestamp('resumed_at', { withTimezone: true, mode: 'string' }),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'account_background_pauses_owner_id_fkey',
    }).onDelete('cascade'),
  ],
);

export const accountEntitlementOverrides = pgTable(
  'account_entitlement_overrides',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    overrides: jsonb('overrides')
      .default(sql`'{}'::jsonb`)
      .notNull(),
    reason: text('reason').notNull(),
    createdBy: uuid('created_by'),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [users.id],
      name: 'account_entitlement_overrides_created_by_fkey',
    }),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'account_entitlement_overrides_owner_id_fkey',
    }),
    index('entitlement_overrides_owner_time')
      .on(table.ownerId, table.createdAt, table.id)
      .where(sql`(revoked_at IS NULL)`),
  ],
);

export const accountInferenceCalls = pgTable(
  'account_inference_calls',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    providerVersionId: uuid('provider_version_id').notNull(),
    purpose: text('purpose').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    chargedTokens: integer('charged_tokens').notNull(),
    actualTokens: integer('actual_tokens'),
    dispatched: boolean('dispatched').default(false),
    dispatchedAt: timestamp('dispatched_at', { withTimezone: true, mode: 'string' }),
    modelId: text('model_id'),
    promptTokens: integer('prompt_tokens'),
    completionTokens: integer('completion_tokens'),
    featureSource: text('feature_source'),
  },
  (table) => [
    check('account_inference_calls_actual_tokens_check', sql`(actual_tokens >= 0)`),
    check('account_inference_calls_charged_tokens_check', sql`(charged_tokens >= 0)`),
    check('account_inference_calls_completion_tokens_check', sql`(completion_tokens >= 0)`),
    check('account_inference_calls_prompt_tokens_check', sql`(prompt_tokens >= 0)`),
    check(
      'account_inference_calls_purpose_check',
      sql`(purpose = ANY (ARRAY['opening'::text, 'memory'::text, 'service'::text]))`,
    ),
    index('account_inference_calls_activity_idx').on(
      table.ownerId,
      sql`COALESCE(dispatched_at, started_at)`,
    ),
    index('account_inference_calls_owner_time').on(table.ownerId, table.startedAt),
  ],
);

export const accountQuotaUsage = pgTable(
  'account_quota_usage',
  {
    ownerId: uuid('owner_id').notNull(),
    quotaKey: text('quota_key').notNull(),
    periodKey: text('period_key').notNull(),
    usedCount: integer('used_count').default(0).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.ownerId, table.quotaKey, table.periodKey],
      name: 'account_quota_usage_pkey',
    }),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'account_quota_usage_owner_id_fkey',
    }),
    check(
      'account_quota_usage_quota_key_check',
      sql`(quota_key = ANY (ARRAY['browser_sessions_monthly'::text, 'web_search_daily'::text]))`,
    ),
    check('account_quota_usage_used_count_check', sql`(used_count >= 0)`),
  ],
);

export const accountSubscriptions = pgTable(
  'account_subscriptions',
  {
    ownerId: uuid('owner_id').primaryKey(),
    planCode: text('plan_code').notNull(),
    billingStatus: text('billing_status').notNull(),
    currentPeriodStart: timestamp('current_period_start', { withTimezone: true, mode: 'string' }),
    currentPeriodEnd: timestamp('current_period_end', { withTimezone: true, mode: 'string' }),
    cancelAtPeriodEnd: boolean('cancel_at_period_end').default(false).notNull(),
    graceUntil: timestamp('grace_until', { withTimezone: true, mode: 'string' }),
    provider: text('provider'),
    providerCustomerId: text('provider_customer_id'),
    providerSubscriptionId: text('provider_subscription_id'),
    lastProviderEventAt: timestamp('last_provider_event_at', {
      withTimezone: true,
      mode: 'string',
    }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique('account_subscriptions_provider_subscription_id_key').on(table.providerSubscriptionId),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'account_subscriptions_owner_id_fkey',
    }),
    check(
      'account_subscriptions_billing_status_check',
      sql`(billing_status = ANY (ARRAY['active'::text, 'trialing'::text, 'past_due'::text, 'canceled'::text, 'expired'::text]))`,
    ),
    check(
      'account_subscriptions_plan_code_check',
      sql`(plan_code = ANY (ARRAY['free'::text, 'pro'::text]))`,
    ),
  ],
);

export const billingCheckoutSessions = pgTable(
  'billing_checkout_sessions',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    provider: text('provider').notNull(),
    interval: text('interval').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    providerSessionId: text('provider_session_id'),
    checkoutUrl: text('checkout_url'),
    status: text('status').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'billing_checkout_sessions_owner_id_fkey',
    }),
    check(
      'billing_checkout_sessions_interval_check',
      sql`("interval" = ANY (ARRAY['monthly'::text, 'yearly'::text]))`,
    ),
    check(
      'billing_checkout_sessions_status_check',
      sql`(status = ANY (ARRAY['pending'::text, 'completed'::text, 'expired'::text, 'canceled'::text]))`,
    ),
    uniqueIndex('billing_checkout_sessions_pending_owner_provider')
      .on(table.ownerId, table.provider)
      .where(sql`(status = 'pending'::text)`),
  ],
);

export const billingSubscriptionEvents = pgTable(
  'billing_subscription_events',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    provider: text('provider'),
    providerEventId: text('provider_event_id'),
    previousPlanCode: text('previous_plan_code'),
    newPlanCode: text('new_plan_code').notNull(),
    previousStatus: text('previous_status'),
    newStatus: text('new_status').notNull(),
    reason: text('reason').notNull(),
    recordedAtUtc: timestamp('recorded_at_utc', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'billing_subscription_events_owner_id_fkey',
    }),
    index('billing_subscription_owner_time').on(
      table.ownerId,
      table.recordedAtUtc.desc().nullsFirst(),
    ),
  ],
);

export const billingWebhookEvents = pgTable(
  'billing_webhook_events',
  {
    provider: text('provider').notNull(),
    providerEventId: text('provider_event_id').notNull(),
    eventType: text('event_type').notNull(),
    providerCreatedAt: timestamp('provider_created_at', { withTimezone: true, mode: 'string' }),
    payloadSha256: text('payload_sha256').notNull(),
    status: text('status').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true, mode: 'string' }),
    errorCode: text('error_code'),
  },
  (table) => [
    primaryKey({
      columns: [table.provider, table.providerEventId],
      name: 'billing_webhook_events_pkey',
    }),
    check(
      'billing_webhook_events_status_check',
      sql`(status = ANY (ARRAY['processing'::text, 'processed'::text, 'ignored'::text, 'failed'::text]))`,
    ),
  ],
);

export const cloudWorkspaceFiles = pgTable(
  'cloud_workspace_files',
  {
    id: uuid('id').primaryKey(),
    workspaceId: uuid('workspace_id').notNull(),
    ownerId: uuid('owner_id').notNull(),
    relativePath: text('relative_path').notNull(),
    objectId: uuid('object_id').notNull(),
    versionSha256: text('version_sha256').notNull(),
    byteSize: bigint('byte_size', { mode: 'bigint' }).notNull(),
    revision: integer('revision').default(1).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique('cloud_workspace_files_object_id_key').on(table.objectId),
    unique('cloud_workspace_files_workspace_id_relative_path_key').on(
      table.workspaceId,
      table.relativePath,
    ),
    foreignKey({
      columns: [table.ownerId, table.objectId],
      foreignColumns: [storedObjects.ownerId, storedObjects.id],
      name: 'cloud_workspace_files_owner_id_object_id_fkey',
    }),
    foreignKey({
      columns: [table.ownerId, table.workspaceId],
      foreignColumns: [cloudWorkspaces.ownerId, cloudWorkspaces.id],
      name: 'cloud_workspace_files_owner_id_workspace_id_fkey',
    }).onDelete('cascade'),
    check('cloud_workspace_files_byte_size_check', sql`(byte_size >= 0)`),
    check(
      'cloud_workspace_files_relative_path_check',
      sql`((relative_path !~ '(^|/)([.]{1,2})?(/|$)'::text) AND (relative_path !~ '[[:cntrl:]]'::text) AND (POSITION((chr(92)) IN (relative_path)) = 0))`,
    ),
    check('cloud_workspace_files_revision_check', sql`(revision >= 1)`),
    index('cloud_workspace_files_owner_path_idx').on(
      table.ownerId,
      table.workspaceId,
      table.relativePath,
    ),
  ],
);

export const cloudWorkspaces = pgTable(
  'cloud_workspaces',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    label: text('label').notNull(),
    status: text('status').default('active').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique('cloud_workspaces_owner_id_id_key').on(table.ownerId, table.id),
    check(
      'cloud_workspaces_status_check',
      sql`(status = ANY (ARRAY['active'::text, 'archived'::text]))`,
    ),
    uniqueIndex('cloud_workspaces_active_label_idx')
      .on(table.ownerId, table.label)
      .where(sql`(status = 'active'::text)`),
  ],
);

export const modelProviderDefaults = pgTable(
  'model_provider_defaults',
  {
    ownerId: uuid('owner_id').primaryKey(),
    providerId: uuid('provider_id').notNull(),
    modelId: text('model_id').notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.providerId, table.modelId],
      foreignColumns: [modelProviderModels.providerId, modelProviderModels.modelId],
      name: 'model_provider_defaults_provider_id_model_id_fkey',
    }),
    foreignKey({
      columns: [table.providerId, table.ownerId],
      foreignColumns: [modelProviders.id, modelProviders.ownerId],
      name: 'model_provider_defaults_provider_id_owner_id_fkey',
    }),
  ],
);

export const modelProviderModels = pgTable(
  'model_provider_models',
  {
    providerId: uuid('provider_id').notNull(),
    modelId: text('model_id').notNull(),
    contextWindowTokens: bigint('context_window_tokens', { mode: 'bigint' }),
    maxOutputTokens: bigint('max_output_tokens', { mode: 'bigint' }),
    imageInput: boolean('image_input'),
    grantRevision: uuid('grant_revision').defaultRandom().notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    primaryKey({ columns: [table.providerId, table.modelId], name: 'model_provider_models_pkey' }),
    foreignKey({
      columns: [table.providerId],
      foreignColumns: [modelProviders.id],
      name: 'model_provider_models_provider_id_fkey',
    }),
    check(
      'model_provider_models_context_window_tokens_check',
      sql`((context_window_tokens > 0) AND (context_window_tokens <= '9007199254740991'::bigint))`,
    ),
    check(
      'model_provider_models_max_output_tokens_check',
      sql`((max_output_tokens > 0) AND (max_output_tokens <= '9007199254740991'::bigint))`,
    ),
  ],
);

export const modelProviderRunBindings = pgTable(
  'model_provider_run_bindings',
  {
    runId: uuid('run_id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    versionId: uuid('version_id').notNull(),
    providerId: uuid('provider_id').notNull(),
    providerName: text('provider_name').notNull(),
    modelId: text('model_id').notNull(),
    contextWindowTokens: bigint('context_window_tokens', { mode: 'bigint' }),
  },
  (table) => [
    foreignKey({
      columns: [table.versionId, table.ownerId, table.providerId],
      foreignColumns: [
        modelProviderVersions.id,
        modelProviderVersions.ownerId,
        modelProviderVersions.providerId,
      ],
      name: 'model_provider_run_bindings_version_id_owner_id_provider_i_fkey',
    }),
    check(
      'model_provider_run_bindings_context_window_tokens_check',
      sql`((context_window_tokens > 0) AND (context_window_tokens <= '9007199254740991'::bigint))`,
    ),
  ],
);

export const modelProviderVersions = pgTable(
  'model_provider_versions',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    providerId: uuid('provider_id').notNull(),
    baseUrl: text('base_url').default('').notNull(),
    credentialCiphertext: text('credential_ciphertext'),
    realtimeProtocol: text('realtime_protocol').default('none').notNull(),
    realtimeWsUrl: text('realtime_ws_url'),
    realtimeModel: text('realtime_model'),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique('model_provider_versions_id_owner_id_provider_id_key').on(
      table.id,
      table.ownerId,
      table.providerId,
    ),
    foreignKey({
      columns: [table.providerId, table.ownerId],
      foreignColumns: [modelProviders.id, modelProviders.ownerId],
      name: 'model_provider_versions_provider_id_owner_id_fkey',
    }),
    check(
      'model_provider_versions_realtime_protocol_check',
      sql`(realtime_protocol = ANY (ARRAY['none'::text, 'openai_realtime_ws'::text, 'gemini_live_ws'::text]))`,
    ),
  ],
);

export const modelProviders = pgTable(
  'model_providers',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    name: text('name').notNull(),
    enabled: boolean('enabled').default(true).notNull(),
    currentVersionId: uuid('current_version_id').notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'string' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    defaultModelId: text('default_model_id'),
  },
  (table): PgTableExtraConfigValue[] => [
    unique('model_providers_id_owner_id_key').on(table.id, table.ownerId),
    foreignKey({
      columns: [table.id, table.defaultModelId],
      foreignColumns: [modelProviderModels.providerId, modelProviderModels.modelId],
      name: 'model_providers_default_model_fk',
    }),
    index('model_providers_owner_idx')
      .on(table.ownerId)
      .where(sql`(deleted_at IS NULL)`),
  ],
);

export const ownerStorageUsage = pgTable(
  'owner_storage_usage',
  {
    ownerId: uuid('owner_id').primaryKey(),
    committedBytes: bigint('committed_bytes', { mode: 'bigint' }).default(0n).notNull(),
    pendingBytes: bigint('pending_bytes', { mode: 'bigint' }).default(0n).notNull(),
    objectCount: integer('object_count').default(0).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  () => [
    check('owner_storage_usage_committed_bytes_check', sql`(committed_bytes >= 0)`),
    check('owner_storage_usage_object_count_check', sql`(object_count >= 0)`),
    check('owner_storage_usage_pending_bytes_check', sql`(pending_bytes >= 0)`),
  ],
);

export const searchBudgetReservations = pgTable(
  'search_budget_reservations',
  {
    invocationId: uuid('invocation_id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    budgetDay: date('budget_day', { mode: 'string' }).notNull(),
    baiduReserved: boolean('baidu_reserved').notNull(),
  },
  (table) => [
    index('search_budget_reservations_day_owner_idx')
      .on(table.budgetDay, table.ownerId)
      .where(sql`baidu_reserved`),
  ],
);

export const searchBudgetSettings = pgTable(
  'search_budget_settings',
  {
    singleton: boolean('singleton').default(true).primaryKey(),
    personalDailyLimit: integer('personal_daily_limit').default(10).notNull(),
    freeDailyCalls: integer('free_daily_calls').default(50).notNull(),
    paidDailyBudgetFen: integer('paid_daily_budget_fen').default(0).notNull(),
  },
  () => [
    check(
      'search_budget_settings_free_daily_calls_check',
      sql`((free_daily_calls >= 0) AND (free_daily_calls <= 1000000))`,
    ),
    check(
      'search_budget_settings_paid_daily_budget_fen_check',
      sql`((paid_daily_budget_fen >= 0) AND (paid_daily_budget_fen <= 1000000))`,
    ),
    check(
      'search_budget_settings_personal_daily_limit_check',
      sql`((personal_daily_limit >= 0) AND (personal_daily_limit <= 1000000))`,
    ),
    check('search_budget_settings_singleton_check', sql`singleton`),
  ],
);

export const storedObjects = pgTable(
  'stored_objects',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    category: text('category').notNull(),
    storageKey: text('storage_key').notNull(),
    originalFilename: text('original_filename'),
    contentType: text('content_type').notNull(),
    byteSize: bigint('byte_size', { mode: 'bigint' }).notNull(),
    sha256: text('sha256').notNull(),
    etag: text('etag'),
    status: text('status').notNull(),
    bound: boolean('bound').default(false).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    committedAt: timestamp('committed_at', { withTimezone: true, mode: 'string' }),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'string' }),
    purgedAt: timestamp('purged_at', { withTimezone: true, mode: 'string' }),
  },
  (table) => [
    unique('stored_objects_owner_id_id_key').on(table.ownerId, table.id),
    unique('stored_objects_storage_key_key').on(table.storageKey),
    check('stored_objects_byte_size_check', sql`(byte_size >= 0)`),
    check(
      'stored_objects_category_check',
      sql`(category = ANY (ARRAY['avatar'::text, 'attachment'::text, 'workspace_file'::text, 'browser_artifact'::text, 'proactive_draft'::text, 'standing_draft'::text, 'sandbox_artifact'::text]))`,
    ),
    check(
      'stored_objects_status_check',
      sql`(status = ANY (ARRAY['pending'::text, 'committed'::text, 'deleted'::text]))`,
    ),
    index('stored_objects_deleted_idx')
      .on(table.status, table.deletedAt)
      .where(sql`(status = 'deleted'::text)`),
    index('stored_objects_owner_status_category_idx').on(
      table.ownerId,
      table.status,
      table.category,
    ),
    index('stored_objects_pending_idx')
      .on(table.status, table.expiresAt)
      .where(sql`(status = 'pending'::text)`),
  ],
);
