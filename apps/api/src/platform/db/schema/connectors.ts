import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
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
import { bytea } from './_types.js';
import {
  agentRuns,
  conversations,
  personalBots,
  runCheckpoints,
  toolInvocations,
} from './conversations.js';
import { sessions, users } from './identity.js';
import { storedObjects } from './platform.js';

export const browserPrivateReleases = pgTable(
  'browser_private_releases',
  {
    runId: uuid('run_id').notNull(),
    requestId: uuid('request_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.runId, table.requestId], name: 'browser_private_releases_pkey' }),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [agentRuns.id],
      name: 'browser_private_releases_run_id_fkey',
    }).onDelete('restrict'),
  ],
);

export const browserReports = pgTable(
  'browser_reports',
  {
    runId: uuid('run_id').primaryKey(),
    invocationId: uuid('invocation_id').notNull(),
    ownerId: uuid('owner_id').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    metadata: jsonb('metadata'),
    markdown: text('markdown'),
  },
  (table) => [
    unique('browser_reports_invocation_id_key').on(table.invocationId),
    foreignKey({
      columns: [table.conversationId],
      foreignColumns: [conversations.id],
      name: 'browser_reports_conversation_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.invocationId],
      foreignColumns: [toolInvocations.invocationId],
      name: 'browser_reports_invocation_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [agentRuns.id],
      name: 'browser_reports_run_id_fkey',
    }).onDelete('restrict'),
    check('browser_reports_acceptance_check', sql`((metadata IS NULL) = (markdown IS NULL))`),
  ],
);

export const browserUseActions = pgTable(
  'browser_use_actions',
  {
    invocationId: uuid('invocation_id').primaryKey(),
    runId: uuid('run_id').notNull(),
    startsSession: boolean('starts_session').notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.invocationId],
      foreignColumns: [toolInvocations.invocationId],
      name: 'browser_use_actions_invocation_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [agentRuns.id],
      name: 'browser_use_actions_run_id_fkey',
    }).onDelete('restrict'),
    index('browser_use_actions_run_id_rls_idx').on(table.runId),
    uniqueIndex('browser_use_one_start')
      .on(table.runId)
      .where(sql`starts_session`),
  ],
);

export const browserUseApprovals = pgTable(
  'browser_use_approvals',
  {
    approvalId: uuid('approval_id').primaryKey(),
    invocationId: uuid('invocation_id').notNull(),
    presentationHash: text('presentation_hash').notNull(),
    status: text('status').default('pending').notNull(),
    checkpointId: uuid('checkpoint_id'),
    releaseInvocationId: uuid('release_invocation_id'),
  },
  (table) => [
    unique('browser_use_approvals_invocation_id_key').on(table.invocationId),
    unique('browser_use_approvals_release_invocation_id_key').on(table.releaseInvocationId),
    foreignKey({
      columns: [table.checkpointId],
      foreignColumns: [runCheckpoints.id],
      name: 'browser_use_approvals_checkpoint_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.invocationId],
      foreignColumns: [toolInvocations.invocationId],
      name: 'browser_use_approvals_invocation_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.releaseInvocationId],
      foreignColumns: [toolInvocations.invocationId],
      name: 'browser_use_approvals_release_invocation_id_fkey',
    }).onDelete('restrict'),
    check(
      'browser_use_approvals_decision_check',
      sql`(((status = 'pending'::text) AND (checkpoint_id IS NULL)) OR ((status = ANY (ARRAY['approved'::text, 'rejected'::text])) AND (checkpoint_id IS NOT NULL)))`,
    ),
    check('browser_use_approvals_hash_check', sql`(presentation_hash ~ '^[0-9a-f]{64}$'::text)`),
    check(
      'browser_use_approvals_release_check',
      sql`((status = 'approved'::text) OR (release_invocation_id IS NULL))`,
    ),
    index('browser_use_approvals_checkpoint_id_rls_idx').on(table.checkpointId),
  ],
);

export const browserUseArtifacts = pgTable(
  'browser_use_artifacts',
  {
    fileId: uuid('file_id').primaryKey(),
    invocationId: uuid('invocation_id').notNull(),
    name: text('name').notNull(),
    content: bytea('content'),
    objectId: uuid('object_id'),
  },
  (table) => [
    unique('browser_use_artifacts_invocation_id_key').on(table.invocationId),
    foreignKey({
      columns: [table.invocationId],
      foreignColumns: [toolInvocations.invocationId],
      name: 'browser_use_artifacts_invocation_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.objectId],
      foreignColumns: [storedObjects.id],
      name: 'browser_use_artifacts_object_id_fkey',
    }),
    check(
      'browser_use_artifacts_content_or_object_check',
      sql`((content IS NOT NULL) OR (object_id IS NOT NULL))`,
    ),
    check('browser_use_artifacts_name_check', sql`((length(name) >= 1) AND (length(name) <= 255))`),
    check('browser_use_artifacts_size_check', sql`(octet_length(content) <= 1048576)`),
  ],
);

export const channelBindings = pgTable(
  'channel_bindings',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    channelKind: text('channel_kind').notNull(),
    platformUserId: text('platform_user_id').notNull(),
    credentialCiphertext: text('credential_ciphertext').notNull(),
    status: text('status').default('active').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
  },
  (table) => [
    unique('channel_bindings_owner_id_channel_kind_id_key').on(
      table.ownerId,
      table.channelKind,
      table.id,
    ),
    unique('channel_bindings_owner_id_id_key').on(table.ownerId, table.id),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'channel_bindings_owner_id_fkey',
    }),
    check(
      'channel_bindings_channel_kind_check',
      sql`(channel_kind = ANY (ARRAY['wechat_ilink'::text, 'feishu_bot'::text]))`,
    ),
    check('channel_bindings_check', sql`((status = 'revoked'::text) = (revoked_at IS NOT NULL))`),
    check(
      'channel_bindings_status_check',
      sql`(status = ANY (ARRAY['active'::text, 'needs_rebind'::text, 'revoked'::text]))`,
    ),
    uniqueIndex('channel_bindings_active_owner_kind_idx')
      .on(table.ownerId, table.channelKind)
      .where(sql`(revoked_at IS NULL)`),
    uniqueIndex('channel_bindings_active_platform_user_idx')
      .on(table.channelKind, table.platformUserId)
      .where(sql`(revoked_at IS NULL)`),
  ],
);

export const channelDeliveries = pgTable(
  'channel_deliveries',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    channelKind: text('channel_kind').notNull(),
    bindingId: uuid('binding_id').notNull(),
    sourceKind: text('source_kind').notNull(),
    sourceId: text('source_id').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    clientId: text('client_id').notNull(),
    status: text('status').notNull(),
    payloadText: text('payload_text').notNull(),
    metadataJson: jsonb('metadata_json')
      .default(sql`'{}'::jsonb`)
      .notNull(),
    providerReceiptId: text('provider_receipt_id'),
    failureCode: text('failure_code'),
    attemptCount: integer('attempt_count').default(0).notNull(),
    eligibleAt: timestamp('eligible_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }),
    permittedAt: timestamp('permitted_at', { withTimezone: true, mode: 'string' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique('channel_deliveries_client_id_key').on(table.clientId),
    unique('channel_deliveries_idempotency_key_key').on(table.idempotencyKey),
    unique('channel_deliveries_owner_id_channel_kind_id_key').on(
      table.ownerId,
      table.channelKind,
      table.id,
    ),
    foreignKey({
      columns: [table.ownerId, table.channelKind, table.bindingId],
      foreignColumns: [channelBindings.ownerId, channelBindings.channelKind, channelBindings.id],
      name: 'channel_deliveries_owner_id_channel_kind_binding_id_fkey',
    }),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'channel_deliveries_owner_id_fkey',
    }),
    check('channel_deliveries_attempt_count_check', sql`(attempt_count >= 0)`),
    check(
      'channel_deliveries_channel_kind_check',
      sql`(channel_kind = ANY (ARRAY['wechat_ilink'::text, 'feishu_bot'::text]))`,
    ),
    check('channel_deliveries_check', sql`(client_id = ('along-dlv-'::text || (id)::text))`),
    check(
      'channel_deliveries_metadata_json_check',
      sql`(jsonb_typeof(metadata_json) = 'object'::text)`,
    ),
    check(
      'channel_deliveries_source_kind_check',
      sql`(source_kind = ANY (ARRAY['reminder'::text, 'news'::text, 'bot_run'::text, 'standing'::text, 'proactive'::text, 'approval_notice'::text, 'im_run_reply'::text, 'im_cmd_reply'::text]))`,
    ),
    check(
      'channel_deliveries_status_check',
      sql`(status = ANY (ARRAY['pending'::text, 'sending'::text, 'accepted'::text, 'failed'::text, 'unknown'::text, 'skipped'::text]))`,
    ),
    index('channel_deliveries_pending_idx')
      .on(table.status, table.eligibleAt)
      .where(sql`(status = 'pending'::text)`),
    index('channel_deliveries_sending_idx')
      .on(table.status, table.permittedAt)
      .where(sql`(status = 'sending'::text)`),
    index('channel_deliveries_source_idx').on(table.ownerId, table.sourceKind, table.sourceId),
  ],
);

export const channelInboundAuthorizations = pgTable(
  'channel_inbound_authorizations',
  {
    ownerId: uuid('owner_id').notNull(),
    channelKind: text('channel_kind').notNull(),
    bindingId: uuid('binding_id').notNull(),
    enabled: boolean('enabled').default(false).notNull(),
    defaultBotId: uuid('default_bot_id'),
    activeConversationId: uuid('active_conversation_id'),
    enabledAt: timestamp('enabled_at', { withTimezone: true, mode: 'string' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.ownerId, table.channelKind, table.bindingId],
      name: 'channel_inbound_authorizations_pkey',
    }),
    foreignKey({
      columns: [table.activeConversationId, table.ownerId],
      foreignColumns: [conversations.id, conversations.ownerId],
      name: 'channel_inbound_authorization_active_conversation_id_owner_fkey',
    }),
    foreignKey({
      columns: [table.ownerId, table.channelKind, table.bindingId],
      foreignColumns: [channelBindings.ownerId, channelBindings.channelKind, channelBindings.id],
      name: 'channel_inbound_authorization_owner_id_channel_kind_bindin_fkey',
    }),
    foreignKey({
      columns: [table.ownerId, table.defaultBotId],
      foreignColumns: [personalBots.ownerId, personalBots.id],
      name: 'channel_inbound_authorizations_owner_id_default_bot_id_fkey',
    }),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'channel_inbound_authorizations_owner_id_fkey',
    }),
    check(
      'channel_inbound_authorizations_channel_kind_check',
      sql`(channel_kind = ANY (ARRAY['wechat_ilink'::text, 'feishu_bot'::text]))`,
    ),
    check(
      'channel_inbound_authorizations_check',
      sql`((NOT enabled) OR ((default_bot_id IS NOT NULL) AND (enabled_at IS NOT NULL) AND (revoked_at IS NULL)))`,
    ),
  ],
);

export const channelInboundCursors = pgTable(
  'channel_inbound_cursors',
  {
    bindingId: uuid('binding_id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    channelKind: text('channel_kind').notNull(),
    cursorToken: text('cursor_token').default('').notNull(),
    leaseOwner: text('lease_owner'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true, mode: 'string' }),
    backoffUntil: timestamp('backoff_until', { withTimezone: true, mode: 'string' }),
    lastErrorCode: text('last_error_code'),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.ownerId, table.channelKind, table.bindingId],
      foreignColumns: [channelBindings.ownerId, channelBindings.channelKind, channelBindings.id],
      name: 'channel_inbound_cursors_owner_id_channel_kind_binding_id_fkey',
    }),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'channel_inbound_cursors_owner_id_fkey',
    }),
    check(
      'channel_inbound_cursors_channel_kind_check',
      sql`(channel_kind = ANY (ARRAY['wechat_ilink'::text, 'feishu_bot'::text]))`,
    ),
  ],
);

export const channelInboundMessages = pgTable(
  'channel_inbound_messages',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    channelKind: text('channel_kind').notNull(),
    bindingId: uuid('binding_id').notNull(),
    externalMessageId: text('external_message_id').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    messageKind: text('message_kind').notNull(),
    payloadCiphertext: text('payload_ciphertext'),
    status: text('status').notNull(),
    failureReason: text('failure_reason'),
    rateLimitChargedAt: timestamp('rate_limit_charged_at', { withTimezone: true, mode: 'string' }),
    processingLeaseOwner: text('processing_lease_owner'),
    processingLeaseExpiresAt: timestamp('processing_lease_expires_at', {
      withTimezone: true,
      mode: 'string',
    }),
    admitDeadlineAt: timestamp('admit_deadline_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    routeConversationId: uuid('route_conversation_id'),
    admittedRunId: uuid('admitted_run_id'),
    replyDeliveryId: uuid('reply_delivery_id'),
    receivedAt: timestamp('received_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique('channel_inbound_messages_channel_kind_binding_id_external_m_key').on(
      table.channelKind,
      table.bindingId,
      table.externalMessageId,
    ),
    unique('channel_inbound_messages_idempotency_key_key').on(table.idempotencyKey),
    foreignKey({
      columns: [table.admittedRunId, table.ownerId],
      foreignColumns: [agentRuns.id, agentRuns.ownerId],
      name: 'channel_inbound_messages_admitted_run_id_owner_id_fkey',
    }),
    foreignKey({
      columns: [table.ownerId, table.channelKind, table.bindingId],
      foreignColumns: [channelBindings.ownerId, channelBindings.channelKind, channelBindings.id],
      name: 'channel_inbound_messages_owner_id_channel_kind_binding_id_fkey',
    }),
    foreignKey({
      columns: [table.ownerId, table.channelKind, table.replyDeliveryId],
      foreignColumns: [
        channelDeliveries.ownerId,
        channelDeliveries.channelKind,
        channelDeliveries.id,
      ],
      name: 'channel_inbound_messages_owner_id_channel_kind_reply_deliv_fkey',
    }),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'channel_inbound_messages_owner_id_fkey',
    }),
    foreignKey({
      columns: [table.routeConversationId, table.ownerId],
      foreignColumns: [conversations.id, conversations.ownerId],
      name: 'channel_inbound_messages_route_conversation_id_owner_id_fkey',
    }),
    check(
      'channel_inbound_messages_channel_kind_check',
      sql`(channel_kind = ANY (ARRAY['wechat_ilink'::text, 'feishu_bot'::text]))`,
    ),
    check(
      'channel_inbound_messages_message_kind_check',
      sql`(message_kind = ANY (ARRAY['text'::text, 'command'::text, 'unsupported'::text]))`,
    ),
    check(
      'channel_inbound_messages_status_check',
      sql`(status = ANY (ARRAY['received'::text, 'processing'::text, 'admitted'::text, 'handled'::text, 'replied'::text, 'rejected'::text, 'ignored'::text, 'expired'::text]))`,
    ),
    index('channel_inbound_messages_pending_idx')
      .on(table.status, table.admitDeadlineAt)
      .where(sql`(status = ANY (ARRAY['received'::text, 'processing'::text]))`),
  ],
);

export const channelNotificationPreferences = pgTable(
  'channel_notification_preferences',
  {
    ownerId: uuid('owner_id').notNull(),
    sourceKind: text('source_kind').notNull(),
    channelKind: text('channel_kind').notNull(),
    enabled: boolean('enabled').default(false).notNull(),
    bindingId: uuid('binding_id'),
    revision: integer('revision').default(1).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.ownerId, table.sourceKind, table.channelKind],
      name: 'channel_notification_preferences_pkey',
    }),
    foreignKey({
      columns: [table.ownerId, table.channelKind, table.bindingId],
      foreignColumns: [channelBindings.ownerId, channelBindings.channelKind, channelBindings.id],
      name: 'channel_notification_preferen_owner_id_channel_kind_bindin_fkey',
    }),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'channel_notification_preferences_owner_id_fkey',
    }),
    check(
      'channel_notification_preferences_channel_kind_check',
      sql`(channel_kind = ANY (ARRAY['wechat_ilink'::text, 'feishu_bot'::text]))`,
    ),
    check(
      'channel_notification_preferences_check',
      sql`((NOT enabled) OR (binding_id IS NOT NULL))`,
    ),
    check('channel_notification_preferences_revision_check', sql`(revision >= 1)`),
    check(
      'channel_notification_preferences_source_kind_check',
      sql`(source_kind = ANY (ARRAY['reminder'::text, 'news'::text, 'standing'::text, 'proactive'::text, 'approval_notice'::text]))`,
    ),
  ],
);

export const channelPairings = pgTable(
  'channel_pairings',
  {
    ownerId: uuid('owner_id').notNull(),
    channelKind: text('channel_kind').notNull(),
    id: uuid('id').notNull(),
    secretCiphertext: text('secret_ciphertext').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    pollLeaseId: uuid('poll_lease_id'),
    pollLeaseExpiresAt: timestamp('poll_lease_expires_at', { withTimezone: true, mode: 'string' }),
  },
  (table) => [
    primaryKey({ columns: [table.ownerId, table.channelKind], name: 'channel_pairings_pkey' }),
    unique('channel_pairings_id_key').on(table.id),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'channel_pairings_owner_id_fkey',
    }),
    check(
      'channel_pairings_channel_kind_check',
      sql`(channel_kind = ANY (ARRAY['wechat_ilink'::text, 'feishu_bot'::text]))`,
    ),
  ],
);

export const emailConnectionFolders = pgTable(
  'email_connection_folders',
  {
    ownerId: uuid('owner_id').notNull(),
    id: uuid('id').defaultRandom().notNull(),
    connectionId: uuid('connection_id').notNull(),
    folderName: text('folder_name').notNull(),
    displayName: text('display_name').notNull(),
    grantRevision: uuid('grant_revision').defaultRandom().notNull(),
    status: text('status').default('active').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .default(sql`clock_timestamp()`)
      .notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
  },
  (table) => [
    primaryKey({ columns: [table.ownerId, table.id], name: 'email_connection_folders_pkey' }),
    unique('email_connection_folders_id_key').on(table.id),
    foreignKey({
      columns: [table.ownerId, table.connectionId],
      foreignColumns: [emailConnections.ownerId, emailConnections.id],
      name: 'email_connection_folders_owner_id_connection_id_fkey',
    }).onDelete('cascade'),
    check(
      'email_connection_folders_check',
      sql`((status = 'revoked'::text) = (revoked_at IS NOT NULL))`,
    ),
    check(
      'email_connection_folders_display_name_check',
      sql`((char_length(display_name) >= 1) AND (char_length(display_name) <= 255))`,
    ),
    check(
      'email_connection_folders_folder_name_check',
      sql`((char_length(folder_name) >= 1) AND (char_length(folder_name) <= 255))`,
    ),
    check(
      'email_connection_folders_status_check',
      sql`(status = ANY (ARRAY['active'::text, 'revoked'::text]))`,
    ),
    uniqueIndex('email_connection_folders_active_uidx')
      .on(table.ownerId, table.connectionId, table.folderName)
      .where(sql`(status = 'active'::text)`),
    index('email_connection_folders_conn_idx').on(
      table.ownerId,
      table.connectionId,
      table.status,
      table.folderName,
    ),
  ],
);

export const emailConnections = pgTable(
  'email_connections',
  {
    ownerId: uuid('owner_id').notNull(),
    id: uuid('id').defaultRandom().notNull(),
    providerKind: text('provider_kind').default('imap').notNull(),
    label: text('label').default('').notNull(),
    emailAddress: text('email_address').notNull(),
    imapHost: text('imap_host').notNull(),
    imapPort: integer('imap_port').notNull(),
    tlsMode: text('tls_mode').notNull(),
    credentialCiphertext: text('credential_ciphertext'),
    lookbackDays: integer('lookback_days').default(7).notNull(),
    maxMessagesPerRead: integer('max_messages_per_read').default(20).notNull(),
    status: text('status').default('connected').notNull(),
    revision: uuid('revision').defaultRandom().notNull(),
    grantRevision: uuid('grant_revision').defaultRandom().notNull(),
    lastVerifiedAt: timestamp('last_verified_at', { withTimezone: true, mode: 'string' }),
    lastErrorCode: text('last_error_code'),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .default(sql`clock_timestamp()`)
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.ownerId, table.id], name: 'email_connections_pkey' }),
    unique('email_connections_id_key').on(table.id),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'email_connections_owner_id_fkey',
    }).onDelete('cascade'),
    check('email_connections_check', sql`((status = 'revoked'::text) = (revoked_at IS NOT NULL))`),
    check(
      'email_connections_check1',
      sql`((status = 'connected'::text) = ((credential_ciphertext IS NOT NULL) AND (octet_length(credential_ciphertext) > 0)))`,
    ),
    check(
      'email_connections_email_address_check',
      sql`((char_length(email_address) >= 3) AND (char_length(email_address) <= 320))`,
    ),
    check(
      'email_connections_imap_host_check',
      sql`((char_length(imap_host) >= 1) AND (char_length(imap_host) <= 255))`,
    ),
    check('email_connections_imap_port_check', sql`((imap_port >= 1) AND (imap_port <= 65535))`),
    check('email_connections_label_check', sql`(char_length(label) <= 120)`),
    check(
      'email_connections_last_error_code_check',
      sql`((last_error_code IS NULL) OR (last_error_code = ANY (ARRAY['authentication'::text, 'timeout'::text, 'tls'::text, 'folder_unavailable'::text, 'connection'::text, 'blocked_address'::text, 'protocol'::text])))`,
    ),
    check(
      'email_connections_lookback_days_check',
      sql`((lookback_days >= 1) AND (lookback_days <= 30))`,
    ),
    check(
      'email_connections_max_messages_per_read_check',
      sql`((max_messages_per_read >= 1) AND (max_messages_per_read <= 20))`,
    ),
    check('email_connections_provider_kind_check', sql`(provider_kind = 'imap'::text)`),
    check(
      'email_connections_status_check',
      sql`(status = ANY (ARRAY['connected'::text, 'revoked'::text]))`,
    ),
    check(
      'email_connections_tls_mode_check',
      sql`(tls_mode = ANY (ARRAY['imaps'::text, 'starttls'::text]))`,
    ),
    index('email_connections_owner_status_idx').on(
      table.ownerId,
      table.status,
      table.updatedAt.desc().nullsFirst(),
      table.id,
    ),
  ],
);

export const emailWriteGrants = pgTable(
  'email_write_grants',
  {
    ownerId: uuid('owner_id').notNull(),
    connectionId: uuid('connection_id').notNull(),
    purpose: text('purpose').default('email_send').notNull(),
    senderAddress: text('sender_address').notNull(),
    smtpHost: text('smtp_host').notNull(),
    smtpPort: integer('smtp_port').notNull(),
    tlsMode: text('tls_mode').notNull(),
    credentialCiphertext: text('credential_ciphertext'),
    status: text('status').default('connected').notNull(),
    revision: uuid('revision').defaultRandom().notNull(),
    writeGrantRevision: uuid('write_grant_revision').defaultRandom().notNull(),
    lastVerifiedAt: timestamp('last_verified_at', { withTimezone: true, mode: 'string' }),
    lastErrorCode: text('last_error_code'),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .default(sql`clock_timestamp()`)
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.ownerId, table.connectionId, table.purpose],
      name: 'email_write_grants_pkey',
    }),
    foreignKey({
      columns: [table.ownerId, table.connectionId],
      foreignColumns: [emailConnections.ownerId, emailConnections.id],
      name: 'email_write_grants_owner_id_connection_id_fkey',
    }),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'email_write_grants_owner_id_fkey',
    }).onDelete('cascade'),
    check('email_write_grants_check', sql`((status = 'revoked'::text) = (revoked_at IS NOT NULL))`),
    check(
      'email_write_grants_check1',
      sql`((status = 'connected'::text) = ((credential_ciphertext IS NOT NULL) AND (octet_length(credential_ciphertext) > 0)))`,
    ),
    check(
      'email_write_grants_check2',
      sql`((status = 'connected'::text) OR (credential_ciphertext IS NULL))`,
    ),
    check(
      'email_write_grants_last_error_code_check',
      sql`((last_error_code IS NULL) OR (last_error_code = ANY (ARRAY['authentication'::text, 'timeout'::text, 'tls'::text, 'connection'::text, 'blocked_address'::text, 'protocol'::text])))`,
    ),
    check('email_write_grants_purpose_check', sql`(purpose = 'email_send'::text)`),
    check(
      'email_write_grants_sender_address_check',
      sql`((char_length(sender_address) >= 3) AND (char_length(sender_address) <= 320))`,
    ),
    check(
      'email_write_grants_smtp_host_check',
      sql`((char_length(smtp_host) >= 1) AND (char_length(smtp_host) <= 255))`,
    ),
    check('email_write_grants_smtp_port_check', sql`((smtp_port >= 1) AND (smtp_port <= 65535))`),
    check(
      'email_write_grants_status_check',
      sql`(status = ANY (ARRAY['connected'::text, 'revoked'::text]))`,
    ),
    check(
      'email_write_grants_tls_mode_check',
      sql`(tls_mode = ANY (ARRAY['smtps'::text, 'starttls'::text]))`,
    ),
    index('email_write_grants_owner_status_idx').on(
      table.ownerId,
      table.status,
      table.updatedAt.desc().nullsFirst(),
      table.connectionId,
    ),
  ],
);

export const feishuBotConnections = pgTable(
  'feishu_bot_connections',
  {
    ownerId: uuid('owner_id').primaryKey(),
    sessionId: uuid('session_id'),
    attemptId: uuid('attempt_id').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    appId: text('app_id'),
    botName: text('bot_name'),
    secretCiphertext: text('secret_ciphertext'),
  },
  (table) => [
    unique('feishu_bot_connections_app_id_key').on(table.appId),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'feishu_bot_connections_owner_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.sessionId],
      foreignColumns: [sessions.id],
      name: 'feishu_bot_connections_session_id_fkey',
    }).onDelete('cascade'),
    check(
      'feishu_bot_connections_check',
      sql`(((app_id IS NULL) AND (bot_name IS NULL) AND (session_id IS NOT NULL)) OR ((app_id IS NOT NULL) AND (bot_name IS NOT NULL) AND (session_id IS NULL)))`,
    ),
  ],
);

export const feishuDocxConnections = pgTable(
  'feishu_docx_connections',
  {
    ownerId: uuid('owner_id').primaryKey(),
    sessionId: uuid('session_id').notNull(),
    id: uuid('id').notNull(),
    appId: text('app_id').notNull(),
    redirectUri: text('redirect_uri').notNull(),
    phase: text('phase').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    tokenExpiresAt: timestamp('token_expires_at', { withTimezone: true, mode: 'string' }),
    stateDigest: text('state_digest'),
    secretBox: text('secret_box'),
    openId: text('open_id'),
    tenantKey: text('tenant_key'),
    displayName: text('display_name'),
  },
  (table) => [
    unique('feishu_docx_connections_id_key').on(table.id),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'feishu_docx_connections_owner_id_fkey',
    }),
    foreignKey({
      columns: [table.sessionId],
      foreignColumns: [sessions.id],
      name: 'feishu_docx_connections_session_id_fkey',
    }).onDelete('cascade'),
    check(
      'feishu_docx_connections_phase_check',
      sql`(phase = ANY (ARRAY['authorizing'::text, 'exchanging'::text, 'pending'::text, 'active'::text]))`,
    ),
    uniqueIndex('feishu_docx_connections_subject_unique')
      .on(table.appId, table.tenantKey, table.openId)
      .where(sql`(phase = 'active'::text)`),
  ],
);

export const feishuPendingDisclosures = pgTable(
  'feishu_pending_disclosures',
  {
    runId: uuid('run_id').notNull(),
    eventSeq: bigint('event_seq', { mode: 'bigint' }).notNull(),
    isTerminal: boolean('is_terminal').notNull(),
    sourceKind: text('source_kind').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.runId, table.eventSeq], name: 'feishu_pending_disclosures_pkey' }),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [agentRuns.id],
      name: 'feishu_pending_disclosures_run_id_fkey',
    }),
  ],
);

export const mcpServerToolSnapshots = pgTable(
  'mcp_server_tool_snapshots',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    serverId: uuid('server_id').notNull(),
    catalogRevision: integer('catalog_revision').notNull(),
    grantRevision: integer('grant_revision').notNull(),
    toolsJson: jsonb('tools_json').notNull(),
    catalogSha256: text('catalog_sha256').notNull(),
    syncedAt: timestamp('synced_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
  },
  (table) => [
    unique('mcp_server_tool_snapshots_owner_id_server_id_catalog_revisi_key').on(
      table.ownerId,
      table.serverId,
      table.catalogRevision,
    ),
    foreignKey({
      columns: [table.ownerId, table.serverId],
      foreignColumns: [mcpServers.ownerId, mcpServers.id],
      name: 'mcp_server_tool_snapshots_owner_id_server_id_fkey',
    }),
    check('mcp_server_tool_snapshots_catalog_revision_check', sql`(catalog_revision >= 1)`),
    check(
      'mcp_server_tool_snapshots_catalog_sha256_check',
      sql`(catalog_sha256 ~ '^[a-f0-9]{64}$'::text)`,
    ),
    check('mcp_server_tool_snapshots_grant_revision_check', sql`(grant_revision >= 1)`),
    check(
      'mcp_server_tool_snapshots_tools_json_check',
      sql`(jsonb_typeof(tools_json) = 'array'::text)`,
    ),
  ],
);

export const mcpServers = pgTable(
  'mcp_servers',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    slug: text('slug').notNull(),
    displayName: text('display_name').notNull(),
    endpointUrl: text('endpoint_url').notNull(),
    authKind: text('auth_kind').notNull(),
    authHeaderName: text('auth_header_name'),
    credentialCiphertext: text('credential_ciphertext'),
    status: text('status').default('active').notNull(),
    revision: integer('revision').default(1).notNull(),
    grantRevision: integer('grant_revision').default(1).notNull(),
    latestCatalogRevision: integer('latest_catalog_revision').default(0).notNull(),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true, mode: 'string' }),
    lastSyncErrorCode: text('last_sync_error_code'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'string' }),
  },
  (table) => [
    unique('mcp_servers_owner_id_id_key').on(table.ownerId, table.id),
    unique('mcp_servers_owner_id_slug_key').on(table.ownerId, table.slug),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'mcp_servers_owner_id_fkey',
    }),
    check(
      'mcp_servers_auth_kind_check',
      sql`(auth_kind = ANY (ARRAY['none'::text, 'bearer'::text, 'header'::text]))`,
    ),
    check(
      'mcp_servers_check',
      sql`(((auth_kind = 'none'::text) AND (auth_header_name IS NULL)) OR ((auth_kind = 'bearer'::text) AND (auth_header_name = 'authorization'::text)) OR ((auth_kind = 'header'::text) AND (auth_header_name IS NOT NULL) AND ((char_length(auth_header_name) >= 1) AND (char_length(auth_header_name) <= 128))))`,
    ),
    check(
      'mcp_servers_check1',
      sql`(((auth_kind = 'none'::text) AND (credential_ciphertext IS NULL)) OR ((auth_kind <> 'none'::text) AND ((status = 'deleted'::text) OR ((credential_ciphertext IS NOT NULL) AND (octet_length(credential_ciphertext) > 0)))))`,
    ),
    check(
      'mcp_servers_check2',
      sql`(((status = 'deleted'::text) AND (deleted_at IS NOT NULL) AND (credential_ciphertext IS NULL)) OR ((status <> 'deleted'::text) AND (deleted_at IS NULL)))`,
    ),
    check(
      'mcp_servers_display_name_check',
      sql`((char_length(display_name) >= 1) AND (char_length(display_name) <= 120))`,
    ),
    check(
      'mcp_servers_endpoint_url_check',
      sql`((char_length(endpoint_url) >= 8) AND (char_length(endpoint_url) <= 2048))`,
    ),
    check('mcp_servers_grant_revision_check', sql`(grant_revision >= 1)`),
    check(
      'mcp_servers_last_sync_error_code_check',
      sql`((last_sync_error_code IS NULL) OR ((char_length(last_sync_error_code) >= 1) AND (char_length(last_sync_error_code) <= 64)))`,
    ),
    check('mcp_servers_latest_catalog_revision_check', sql`(latest_catalog_revision >= 0)`),
    check('mcp_servers_revision_check', sql`(revision >= 1)`),
    check(
      'mcp_servers_slug_check',
      sql`((slug ~ '^[a-z0-9](?:[a-z0-9_-]{0,30}[a-z0-9])?$'::text) AND (POSITION(('__'::text) IN (slug)) = 0))`,
    ),
    check(
      'mcp_servers_status_check',
      sql`(status = ANY (ARRAY['active'::text, 'disabled'::text, 'deleted'::text]))`,
    ),
    index('mcp_servers_owner_status_idx').on(
      table.ownerId,
      table.status,
      table.createdAt,
      table.id,
    ),
  ],
);

export const newsDeliveries = pgTable(
  'news_deliveries',
  {
    editionId: uuid('edition_id').primaryKey(),
    status: text('status').notNull(),
    permittedAt: timestamp('permitted_at', { withTimezone: true, mode: 'string' })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.editionId],
      foreignColumns: [newsEditions.id],
      name: 'news_deliveries_edition_id_fkey',
    }),
    check(
      'news_deliveries_status_check',
      sql`(status = ANY (ARRAY['sending'::text, 'accepted'::text, 'failed'::text, 'unknown'::text, 'skipped'::text]))`,
    ),
  ],
);

export const newsEditions = pgTable(
  'news_editions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    bindingId: uuid('binding_id').notNull(),
    localDate: date('local_date', { mode: 'string' }).notNull(),
    timezoneId: text('timezone_id').notNull(),
    cutoffAt: timestamp('cutoff_at', { withTimezone: true, mode: 'string' }).notNull(),
    topics: text('topics').array().notNull(),
    region: text('region'),
    claimId: uuid('claim_id').notNull(),
    leaseUntil: timestamp('lease_until', { withTimezone: true, mode: 'string' }).notNull(),
    coverage: text('coverage'),
    items: jsonb('items'),
  },
  (table) => [
    unique('news_editions_owner_id_id_key').on(table.ownerId, table.id),
    unique('news_editions_owner_id_local_date_key').on(table.ownerId, table.localDate),
    foreignKey({
      columns: [table.ownerId, table.bindingId],
      foreignColumns: [channelBindings.ownerId, channelBindings.id],
      name: 'news_editions_owner_id_binding_id_fkey',
    }),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [newsSubscriptions.ownerId],
      name: 'news_editions_owner_id_fkey',
    }),
    check('news_editions_check', sql`((coverage IS NULL) = (items IS NULL))`),
    check(
      'news_editions_coverage_check',
      sql`(coverage = ANY (ARRAY['complete'::text, 'partial'::text, 'failed'::text]))`,
    ),
  ],
);

export const newsSubscriptions = pgTable(
  'news_subscriptions',
  {
    ownerId: uuid('owner_id').primaryKey(),
    bindingId: uuid('binding_id'),
    topics: text('topics').array().notNull(),
    region: text('region'),
    enabled: boolean('enabled').notNull(),
    enabledAt: timestamp('enabled_at', { withTimezone: true, mode: 'string' }).notNull(),
    leaseUntil: timestamp('lease_until', { withTimezone: true, mode: 'string' }),
    lastCheckedAt: timestamp('last_checked_at', { withTimezone: true, mode: 'string' }),
  },
  (table) => [
    foreignKey({
      columns: [table.ownerId, table.bindingId],
      foreignColumns: [channelBindings.ownerId, channelBindings.id],
      name: 'news_subscriptions_owner_id_binding_id_fkey',
    }),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'news_subscriptions_owner_id_fkey',
    }),
    check('news_subscriptions_check', sql`((NOT enabled) OR (binding_id IS NOT NULL))`),
    index('news_subscriptions_fair_due')
      .on(table.lastCheckedAt.nullsFirst(), table.ownerId)
      .where(sql`(enabled = true)`),
  ],
);

export const newsWechatBindings = pgTable(
  'news_wechat_bindings',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    platformUserId: text('platform_user_id').notNull(),
    credentialCiphertext: text('credential_ciphertext'),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
  },
  (table) => [
    unique('news_wechat_bindings_owner_id_id_key').on(table.ownerId, table.id),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'news_wechat_bindings_owner_id_fkey',
    }),
    uniqueIndex('news_wechat_active_owner_idx')
      .on(table.ownerId)
      .where(sql`(revoked_at IS NULL)`),
    uniqueIndex('news_wechat_active_recipient_idx')
      .on(table.platformUserId)
      .where(sql`(revoked_at IS NULL)`),
  ],
);

export const newsWechatPairings = pgTable(
  'news_wechat_pairings',
  {
    ownerId: uuid('owner_id').primaryKey(),
    id: uuid('id').notNull(),
    secretCiphertext: text('secret_ciphertext'),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    pollLeaseId: uuid('poll_lease_id'),
    pollLeaseExpiresAt: timestamp('poll_lease_expires_at', { withTimezone: true, mode: 'string' }),
  },
  (table) => [
    unique('news_wechat_pairings_id_key').on(table.id),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'news_wechat_pairings_owner_id_fkey',
    }),
  ],
);

export const officeLearningDeviceAttempts = pgTable(
  'office_learning_device_attempts',
  {
    ownerId: uuid('owner_id').notNull(),
    purpose: text('purpose').notNull(),
    attemptId: uuid('attempt_id').notNull(),
    sessionId: uuid('session_id').notNull(),
    grantRevision: uuid('grant_revision').notNull(),
    deviceCiphertext: text('device_ciphertext').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    nextPollAt: timestamp('next_poll_at', { withTimezone: true, mode: 'string' }).notNull(),
    intervalSeconds: integer('interval_seconds').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.ownerId, table.purpose],
      name: 'office_learning_device_attempts_pkey',
    }),
    unique('office_learning_device_attempts_attempt_id_key').on(table.attemptId),
    foreignKey({
      columns: [table.ownerId, table.purpose],
      foreignColumns: [officeLearningGrants.ownerId, officeLearningGrants.purpose],
      name: 'office_learning_device_attempts_owner_id_purpose_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.sessionId],
      foreignColumns: [sessions.id],
      name: 'office_learning_device_attempts_session_id_fkey',
    }).onDelete('cascade'),
    check('office_learning_device_attempts_interval_seconds_check', sql`(interval_seconds > 0)`),
    index('office_learning_device_attempts_session_id_idx').on(table.sessionId),
  ],
);

export const officeLearningEvidence = pgTable(
  'office_learning_evidence',
  {
    rootId: uuid('root_id').notNull(),
    remoteId: text('remote_id').notNull(),
    sourceId: text('source_id').notNull(),
    seenScan: uuid('seen_scan').notNull(),
    grantRevision: uuid('grant_revision').notNull(),
    permissionVersion: uuid('permission_version').defaultRandom().notNull(),
    path: text('path').array().notNull(),
    format: text('format').notNull(),
    status: text('status').notNull(),
    version: text('version'),
    title: text('title').notNull(),
    url: text('url'),
    modifiedAt: timestamp('modified_at', { withTimezone: true, mode: 'string' }),
    observedAt: timestamp('observed_at', { withTimezone: true, mode: 'string' })
      .default(sql`clock_timestamp()`)
      .notNull(),
    paragraphs: jsonb('paragraphs'),
    event: jsonb('event'),
  },
  (table) => [
    primaryKey({ columns: [table.rootId, table.remoteId], name: 'office_learning_evidence_pkey' }),
    foreignKey({
      columns: [table.rootId],
      foreignColumns: [officeLearningRoots.id],
      name: 'office_learning_evidence_root_id_fkey',
    }).onDelete('cascade'),
    check(
      'office_learning_evidence_check',
      sql`((status = 'read'::text) = ((version IS NOT NULL) AND (paragraphs IS NOT NULL)))`,
    ),
    check(
      'office_learning_evidence_status_check',
      sql`(status = ANY (ARRAY['read'::text, 'unsupported'::text, 'permission_denied'::text, 'temporary_failure'::text, 'too_large'::text]))`,
    ),
    index('office_learning_evidence_source').on(table.sourceId),
  ],
);

export const officeLearningGrants = pgTable(
  'office_learning_grants',
  {
    ownerId: uuid('owner_id').notNull(),
    purpose: text('purpose').notNull(),
    revision: uuid('revision').defaultRandom().notNull(),
    sourceStamp: uuid('source_stamp').defaultRandom().notNull(),
    appId: text('app_id'),
    openId: text('open_id'),
    displayName: text('display_name'),
    scopes: text('scopes')
      .array()
      .default(sql`'{}'::text[]`)
      .notNull(),
    accessCiphertext: text('access_ciphertext'),
    refreshCiphertext: text('refresh_ciphertext'),
    accessExpiresAt: timestamp('access_expires_at', { withTimezone: true, mode: 'string' }),
    refreshExpiresAt: timestamp('refresh_expires_at', { withTimezone: true, mode: 'string' }),
    status: text('status').default('disconnected').notNull(),
    authorizationRevision: uuid('authorization_revision'),
    authorizationAppId: text('authorization_app_id'),
  },
  (table) => [
    primaryKey({ columns: [table.ownerId, table.purpose], name: 'office_learning_grants_pkey' }),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'office_learning_grants_owner_id_fkey',
    }).onDelete('cascade'),
    check(
      'office_learning_grants_check',
      sql`((status <> 'connected'::text) OR ((app_id IS NOT NULL) AND (open_id IS NOT NULL) AND (access_ciphertext IS NOT NULL) AND (refresh_ciphertext IS NOT NULL) AND (access_expires_at IS NOT NULL) AND (refresh_expires_at IS NOT NULL)))`,
    ),
    check(
      'office_learning_grants_purpose_check',
      sql`(purpose = ANY (ARRAY['documents'::text, 'calendar'::text]))`,
    ),
    check(
      'office_learning_grants_status_check',
      sql`(status = ANY (ARRAY['disconnected'::text, 'connected'::text, 'reconnect'::text, 'permission_denied'::text]))`,
    ),
  ],
);

export const officeLearningOauth = pgTable(
  'office_learning_oauth',
  {
    consumed: boolean('consumed').default(false).notNull(),
    ownerId: uuid('owner_id').notNull(),
    purpose: text('purpose').notNull(),
    sessionId: uuid('session_id').notNull(),
    grantRevision: uuid('grant_revision').notNull(),
    stateHash: text('state_hash').notNull(),
    verifier: text('verifier').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.ownerId, table.purpose], name: 'office_learning_oauth_pkey' }),
    unique('office_learning_oauth_state_hash_key').on(table.stateHash),
    foreignKey({
      columns: [table.ownerId, table.purpose],
      foreignColumns: [officeLearningGrants.ownerId, officeLearningGrants.purpose],
      name: 'office_learning_oauth_owner_id_purpose_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.sessionId],
      foreignColumns: [sessions.id],
      name: 'office_learning_oauth_session_id_fkey',
    }).onDelete('cascade'),
  ],
);

export const officeLearningRoots = pgTable(
  'office_learning_roots',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    purpose: text('purpose').notNull(),
    kind: text('kind').notNull(),
    remoteId: text('remote_id').notNull(),
    title: text('title').notNull(),
    status: text('status').default('pending').notNull(),
    dueAt: timestamp('due_at', { withTimezone: true, mode: 'string' })
      .default(sql`clock_timestamp()`)
      .notNull(),
    checkedAt: timestamp('checked_at', { withTimezone: true, mode: 'string' }),
    leaseId: uuid('lease_id'),
    leaseUntil: timestamp('lease_until', { withTimezone: true, mode: 'string' }),
    scanId: uuid('scan_id'),
    scanCursor: jsonb('scan_cursor'),
  },
  (table) => [
    unique('office_learning_roots_owner_id_kind_remote_id_key').on(
      table.ownerId,
      table.kind,
      table.remoteId,
    ),
    foreignKey({
      columns: [table.ownerId, table.purpose],
      foreignColumns: [officeLearningGrants.ownerId, officeLearningGrants.purpose],
      name: 'office_learning_roots_owner_id_purpose_fkey',
    }).onDelete('cascade'),
    check(
      'office_learning_roots_check',
      sql`((kind = 'calendar'::text) = (purpose = 'calendar'::text))`,
    ),
    check(
      'office_learning_roots_kind_check',
      sql`(kind = ANY (ARRAY['wiki'::text, 'drive'::text, 'calendar'::text]))`,
    ),
    check(
      'office_learning_roots_status_check',
      sql`(status = ANY (ARRAY['pending'::text, 'scanning'::text, 'ready'::text, 'partial'::text, 'permission_denied'::text, 'temporary_failure'::text]))`,
    ),
    index('office_learning_due').on(table.dueAt),
    index('office_learning_roots_owner_due').on(table.ownerId, table.dueAt, table.id),
  ],
);

export const officeWriteDeviceAttempts = pgTable(
  'office_write_device_attempts',
  {
    ownerId: uuid('owner_id').notNull(),
    purpose: text('purpose').notNull(),
    attemptId: uuid('attempt_id').notNull(),
    sessionId: uuid('session_id').notNull(),
    grantRevision: uuid('grant_revision').notNull(),
    deviceCiphertext: text('device_ciphertext').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    nextPollAt: timestamp('next_poll_at', { withTimezone: true, mode: 'string' }).notNull(),
    intervalSeconds: integer('interval_seconds').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.ownerId, table.purpose],
      name: 'office_write_device_attempts_pkey',
    }),
    unique('office_write_device_attempts_attempt_id_key').on(table.attemptId),
    foreignKey({
      columns: [table.ownerId, table.purpose],
      foreignColumns: [officeWriteGrants.ownerId, officeWriteGrants.purpose],
      name: 'office_write_device_attempts_owner_id_purpose_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.sessionId],
      foreignColumns: [sessions.id],
      name: 'office_write_device_attempts_session_id_fkey',
    }).onDelete('cascade'),
    check('office_write_device_attempts_interval_seconds_check', sql`(interval_seconds > 0)`),
    check(
      'office_write_device_attempts_purpose_check',
      sql`(purpose = ANY (ARRAY['calendar_write'::text, 'document_write'::text]))`,
    ),
  ],
);

export const officeWriteGrants = pgTable(
  'office_write_grants',
  {
    ownerId: uuid('owner_id').notNull(),
    purpose: text('purpose').notNull(),
    connectionId: uuid('connection_id').defaultRandom().notNull(),
    grantRevision: uuid('grant_revision').defaultRandom().notNull(),
    authorizationRevision: uuid('authorization_revision'),
    authorizationAppId: text('authorization_app_id'),
    appId: text('app_id'),
    openId: text('open_id'),
    displayName: text('display_name'),
    scopes: text('scopes')
      .array()
      .default(sql`'{}'::text[]`)
      .notNull(),
    accessCiphertext: text('access_ciphertext'),
    refreshCiphertext: text('refresh_ciphertext'),
    accessExpiresAt: timestamp('access_expires_at', { withTimezone: true, mode: 'string' }),
    refreshExpiresAt: timestamp('refresh_expires_at', { withTimezone: true, mode: 'string' }),
    status: text('status').default('disconnected').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.ownerId, table.purpose], name: 'office_write_grants_pkey' }),
    unique('office_write_grants_owner_id_connection_id_key').on(table.ownerId, table.connectionId),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'office_write_grants_owner_id_fkey',
    }).onDelete('cascade'),
    check(
      'office_write_grants_check',
      sql`((status <> 'connected'::text) OR ((app_id IS NOT NULL) AND (open_id IS NOT NULL) AND (access_ciphertext IS NOT NULL) AND (refresh_ciphertext IS NOT NULL) AND (access_expires_at IS NOT NULL) AND (refresh_expires_at IS NOT NULL)))`,
    ),
    check(
      'office_write_grants_check1',
      sql`((status = 'connected'::text) OR ((access_ciphertext IS NULL) AND (refresh_ciphertext IS NULL)))`,
    ),
    check(
      'office_write_grants_purpose_check',
      sql`(purpose = ANY (ARRAY['calendar_write'::text, 'document_write'::text]))`,
    ),
    check(
      'office_write_grants_status_check',
      sql`(status = ANY (ARRAY['disconnected'::text, 'connected'::text, 'reconnect'::text, 'permission_denied'::text]))`,
    ),
  ],
);

export const officeWriteOauth = pgTable(
  'office_write_oauth',
  {
    ownerId: uuid('owner_id').notNull(),
    purpose: text('purpose').notNull(),
    sessionId: uuid('session_id').notNull(),
    grantRevision: uuid('grant_revision').notNull(),
    stateHash: text('state_hash').notNull(),
    verifier: text('verifier').notNull(),
    consumed: boolean('consumed').default(false).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.ownerId, table.purpose], name: 'office_write_oauth_pkey' }),
    unique('office_write_oauth_state_hash_key').on(table.stateHash),
    foreignKey({
      columns: [table.ownerId, table.purpose],
      foreignColumns: [officeWriteGrants.ownerId, officeWriteGrants.purpose],
      name: 'office_write_oauth_owner_id_purpose_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.sessionId],
      foreignColumns: [sessions.id],
      name: 'office_write_oauth_session_id_fkey',
    }).onDelete('cascade'),
    check(
      'office_write_oauth_purpose_check',
      sql`(purpose = ANY (ARRAY['calendar_write'::text, 'document_write'::text]))`,
    ),
  ],
);

export const personalSkillRequests = pgTable(
  'personal_skill_requests',
  {
    ownerId: uuid('owner_id').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    requestHash: text('request_hash').notNull(),
    skillId: uuid('skill_id').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.ownerId, table.idempotencyKey],
      name: 'personal_skill_requests_pkey',
    }),
    foreignKey({
      columns: [table.ownerId, table.skillId],
      foreignColumns: [personalSkills.ownerId, personalSkills.id],
      name: 'personal_skill_requests_owner_id_skill_id_fkey',
    }),
    check(
      'personal_skill_requests_idempotency_key_check',
      sql`((length(idempotency_key) >= 1) AND (length(idempotency_key) <= 200))`,
    ),
  ],
);

export const personalSkillRevisions = pgTable(
  'personal_skill_revisions',
  {
    skillId: uuid('skill_id').notNull(),
    revision: integer('revision').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull(),
    body: text('body').notNull(),
    allowedTools: text('allowed_tools').array(),
  },
  (table) => [
    primaryKey({ columns: [table.skillId, table.revision], name: 'personal_skill_revisions_pkey' }),
    foreignKey({
      columns: [table.skillId],
      foreignColumns: [personalSkills.id],
      name: 'personal_skill_revisions_skill_id_fkey',
    }),
    check(
      'personal_skill_revisions_body_check',
      sql`((octet_length(body) >= 1) AND (octet_length(body) <= 16384))`,
    ),
    check('personal_skill_revisions_revision_check', sql`(revision > 0)`),
  ],
);

export const personalSkills = pgTable(
  'personal_skills',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    currentRevision: integer('current_revision').default(1).notNull(),
    disabledAt: timestamp('disabled_at', { withTimezone: true, mode: 'string' }),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'string' }),
  },
  (table) => [
    unique('personal_skills_owner_id_id_key').on(table.ownerId, table.id),
    check('personal_skills_current_revision_check', sql`(current_revision > 0)`),
    check(
      'personal_skills_deleted_requires_disabled',
      sql`((deleted_at IS NULL) OR (disabled_at IS NOT NULL))`,
    ),
  ],
);

export const tencentDocsConnections = pgTable(
  'tencent_docs_connections',
  {
    ownerId: uuid('owner_id').primaryKey(),
    revision: uuid('revision').notNull(),
    tokenCiphertext: text('token_ciphertext').notNull(),
    spaceId: text('space_id'),
    spaceTitle: text('space_title'),
  },
  (table) => [
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'tencent_docs_connections_owner_id_fkey',
    }).onDelete('cascade'),
    check(
      'tencent_docs_connections_space_binding_check',
      sql`(((token_ciphertext = ''::text) AND (space_id IS NULL) AND (space_title IS NULL)) OR ((token_ciphertext <> ''::text) AND (space_id IS NOT NULL) AND (space_title IS NOT NULL)))`,
    ),
  ],
);
