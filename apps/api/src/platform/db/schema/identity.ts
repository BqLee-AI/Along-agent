import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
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

export const authAccounts = pgTable(
  'auth_accounts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id').notNull(),
    providerId: text('provider_id').default('credential').notNull(),
    accountId: text('account_id').notNull(),
    passwordHash: text('password_hash'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique('auth_accounts_account_uniq').on(table.providerId, table.accountId),
    unique('auth_accounts_user_id_key').on(table.userId),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [users.id],
      name: 'auth_accounts_user_id_fkey',
    }).onDelete('restrict'),
    check('auth_accounts_provider_check', sql`(provider_id = 'credential'::text)`),
    index('auth_accounts_user_idx').on(table.userId),
  ],
);

export const desktopActionEvents = pgTable(
  'desktop_action_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    sessionId: uuid('session_id').notNull(),
    ownerId: uuid('owner_id').notNull(),
    seq: integer('seq').notNull(),
    kind: text('kind').notNull(),
    foregroundApp: text('foreground_app'),
    summaryJson: jsonb('summary_json')
      .default(sql`'{}'::jsonb`)
      .notNull(),
    outcome: text('outcome').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (table) => [
    unique('desktop_action_events_session_id_seq_key').on(table.sessionId, table.seq),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'desktop_action_events_owner_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.sessionId],
      foreignColumns: [desktopSessions.id],
      name: 'desktop_action_events_session_id_fkey',
    }).onDelete('cascade'),
    check(
      'desktop_action_events_foreground_app_check',
      sql`((foreground_app IS NULL) OR (char_length(foreground_app) <= 256))`,
    ),
    check(
      'desktop_action_events_kind_check',
      sql`(kind = ANY (ARRAY['action'::text, 'overlay'::text, 'approval_wait'::text, 'human_takeover'::text, 'blocked'::text, 'session_end'::text]))`,
    ),
    check(
      'desktop_action_events_outcome_check',
      sql`((char_length(btrim(outcome)) >= 1) AND (char_length(btrim(outcome)) <= 64))`,
    ),
    check('desktop_action_events_seq_check', sql`(seq >= 1)`),
    index('desktop_action_events_owner_session_seq_idx').on(
      table.ownerId,
      table.sessionId,
      table.seq,
    ),
  ],
);

export const desktopDevices = pgTable(
  'desktop_devices',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    name: text('name').notNull(),
    tokenHash: text('token_hash').notNull(),
    tokenPrefix: text('token_prefix').notNull(),
    platform: text('platform').default('windows').notNull(),
    appVersion: text('app_version'),
    capabilitiesJson: jsonb('capabilities_json')
      .default(sql`'[]'::jsonb`)
      .notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'string' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (table) => [
    unique('desktop_devices_token_hash_key').on(table.tokenHash),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'desktop_devices_owner_id_fkey',
    }).onDelete('cascade'),
    check(
      'desktop_devices_app_version_check',
      sql`((app_version IS NULL) OR (char_length(app_version) <= 64))`,
    ),
    check(
      'desktop_devices_name_check',
      sql`((char_length(btrim(name)) >= 1) AND (char_length(btrim(name)) <= 80))`,
    ),
    check('desktop_devices_platform_check', sql`(platform = 'windows'::text)`),
    check('desktop_devices_token_hash_check', sql`(char_length(token_hash) = 64)`),
    check(
      'desktop_devices_token_prefix_check',
      sql`((char_length(token_prefix) >= 4) AND (char_length(token_prefix) <= 24))`,
    ),
    index('desktop_devices_owner_created_idx').on(
      table.ownerId,
      table.createdAt.desc().nullsFirst(),
      table.id.desc().nullsFirst(),
    ),
  ],
);

export const desktopSessions = pgTable(
  'desktop_sessions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    deviceId: uuid('device_id').notNull(),
    runId: uuid('run_id'),
    mode: text('mode').notNull(),
    modelBindingJson: jsonb('model_binding_json')
      .default(sql`'{}'::jsonb`)
      .notNull(),
    appScopeJson: jsonb('app_scope_json')
      .default(sql`'[]'::jsonb`)
      .notNull(),
    controlGeneration: integer('control_generation').default(1).notNull(),
    maxDurationSec: integer('max_duration_sec').default(600).notNull(),
    activeSec: integer('active_sec').default(0).notNull(),
    status: text('status').default('active').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'string' })
      .default(sql`clock_timestamp()`)
      .notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true, mode: 'string' }),
  },
  (table) => [
    foreignKey({
      columns: [table.deviceId],
      foreignColumns: [desktopDevices.id],
      name: 'desktop_sessions_device_id_fkey',
    }).onDelete('cascade'),
    foreignKey({
      columns: [table.ownerId],
      foreignColumns: [users.id],
      name: 'desktop_sessions_owner_id_fkey',
    }).onDelete('cascade'),
    check('desktop_sessions_active_sec_check', sql`(active_sec >= 0)`),
    check('desktop_sessions_control_generation_check', sql`(control_generation >= 1)`),
    check(
      'desktop_sessions_max_duration_sec_check',
      sql`((max_duration_sec >= 30) AND (max_duration_sec <= 7200))`,
    ),
    check(
      'desktop_sessions_mode_check',
      sql`(mode = ANY (ARRAY['turn_based'::text, 'skydive_guide'::text, 'skydive_act'::text]))`,
    ),
    check(
      'desktop_sessions_status_check',
      sql`(status = ANY (ARRAY['active'::text, 'paused_by_human'::text, 'ended'::text, 'revoked'::text]))`,
    ),
    uniqueIndex('desktop_sessions_active_device_uniq')
      .on(table.deviceId)
      .where(sql`(status = ANY (ARRAY['active'::text, 'paused_by_human'::text]))`),
    index('desktop_sessions_owner_started_idx').on(
      table.ownerId,
      table.startedAt.desc().nullsFirst(),
      table.id.desc().nullsFirst(),
    ),
  ],
);

export const identityAccountAdmissions = pgTable(
  'identity_account_admissions',
  {
    userId: uuid('user_id').primaryKey(),
    source: text('source').notNull(),
    invitationId: uuid('invitation_id'),
    admittedAt: timestamp('admitted_at', { withTimezone: true, mode: 'string' }).notNull(),
    credentialRevision: bigint('credential_revision', { mode: 'bigint' }).default(1n).notNull(),
    resetGeneration: bigint('reset_generation', { mode: 'bigint' }).default(0n).notNull(),
    contactGeneration: bigint('contact_generation', { mode: 'bigint' }).default(0n).notNull(),
  },
  (table) => [
    unique('identity_account_admissions_invitation_id_key').on(table.invitationId),
    foreignKey({
      columns: [table.invitationId],
      foreignColumns: [identityInvitations.id],
      name: 'identity_account_admissions_invitation_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [users.id],
      name: 'identity_account_admissions_user_id_fkey',
    }).onDelete('restrict'),
    check('identity_account_admissions_contact_generation_check', sql`(contact_generation >= 0)`),
    check('identity_account_admissions_credential_revision_check', sql`(credential_revision >= 1)`),
    check('identity_account_admissions_reset_generation_check', sql`(reset_generation >= 0)`),
    check(
      'identity_account_admissions_source_binding_check',
      sql`(((source = 'invitation'::text) AND (invitation_id IS NOT NULL)) OR ((source = ANY (ARRAY['installation_admin'::text, 'local_maintenance'::text, 'self_signup'::text])) AND (invitation_id IS NULL)))`,
    ),
    check(
      'identity_account_admissions_source_check',
      sql`(source = ANY (ARRAY['installation_admin'::text, 'invitation'::text, 'local_maintenance'::text, 'self_signup'::text]))`,
    ),
  ],
);

export const identityActionKeys = pgTable(
  'identity_action_keys',
  {
    actorId: uuid('actor_id').notNull(),
    action: text('action').notNull(),
    key: uuid('key').notNull(),
    requestDigest: bytea('request_digest').notNull(),
    requestKeyId: text('request_key_id').notNull(),
    invitationId: uuid('invitation_id').notNull(),
    generation: bigint('generation', { mode: 'bigint' }).notNull(),
    deliveryId: uuid('delivery_id').notNull(),
    responseSnapshot: jsonb('response_snapshot').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull(),
    replayUntil: timestamp('replay_until', { withTimezone: true, mode: 'string' }).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.actorId, table.action, table.key],
      name: 'identity_action_keys_pkey',
    }),
    foreignKey({
      columns: [table.actorId],
      foreignColumns: [users.id],
      name: 'identity_action_keys_actor_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.deliveryId],
      foreignColumns: [identityMailDeliveries.id],
      name: 'identity_action_keys_delivery_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.invitationId],
      foreignColumns: [identityInvitations.id],
      name: 'identity_action_keys_invitation_id_fkey',
    }).onDelete('restrict'),
    check(
      'identity_action_keys_action_check',
      sql`(action = ANY (ARRAY['invite_create'::text, 'invite_resend'::text]))`,
    ),
    check('identity_action_keys_generation_check', sql`(generation >= 1)`),
    check(
      'identity_action_keys_replay_check',
      sql`(replay_until >= (created_at + '7 days'::interval))`,
    ),
    check('identity_action_keys_request_digest_check', sql`(octet_length(request_digest) = 32)`),
  ],
);

export const identityChallenges = pgTable(
  'identity_challenges',
  {
    id: uuid('id').primaryKey(),
    purpose: text('purpose').notNull(),
    tokenDigest: bytea('token_digest').notNull(),
    tokenKeyId: text('token_key_id').notNull(),
    userId: uuid('user_id'),
    invitationId: uuid('invitation_id'),
    lookupDigest: bytea('lookup_digest').notNull(),
    lookupKeyId: text('lookup_key_id').notNull(),
    generation: bigint('generation', { mode: 'bigint' }).notNull(),
    contactRevision: bigint('contact_revision', { mode: 'bigint' }),
    candidateCiphertext: bytea('candidate_ciphertext'),
    candidateNonce: bytea('candidate_nonce'),
    candidateTag: bytea('candidate_tag'),
    encryptionKeyId: text('encryption_key_id'),
    maskedEmail: text('masked_email'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'string' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
  },
  (table) => [
    unique('identity_challenges_purpose_invitation_id_generation_key').on(
      table.purpose,
      table.invitationId,
      table.generation,
    ),
    unique('identity_challenges_purpose_user_id_generation_key').on(
      table.purpose,
      table.userId,
      table.generation,
    ),
    unique('identity_challenges_token_digest_key').on(table.tokenDigest),
    foreignKey({
      columns: [table.invitationId],
      foreignColumns: [identityInvitations.id],
      name: 'identity_challenges_invitation_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [users.id],
      name: 'identity_challenges_user_id_fkey',
    }).onDelete('restrict'),
    check(
      'identity_challenges_binding_check',
      sql`(((purpose = 'invitation'::text) AND (invitation_id IS NOT NULL) AND (user_id IS NULL) AND (contact_revision IS NULL)) OR ((purpose = ANY (ARRAY['verify_contact'::text, 'signup_verify'::text])) AND (invitation_id IS NULL) AND (user_id IS NOT NULL) AND (contact_revision IS NULL)) OR ((purpose = 'reset_password'::text) AND (invitation_id IS NULL) AND (user_id IS NOT NULL) AND (contact_revision IS NOT NULL)))`,
    ),
    check(
      'identity_challenges_candidate_check',
      sql`(((purpose = ANY (ARRAY['verify_contact'::text, 'signup_verify'::text])) AND (masked_email IS NOT NULL) AND (((candidate_ciphertext IS NOT NULL) AND (candidate_nonce IS NOT NULL) AND (octet_length(candidate_nonce) = 12) AND (candidate_tag IS NOT NULL) AND (octet_length(candidate_tag) = 16) AND (encryption_key_id IS NOT NULL)) OR ((candidate_ciphertext IS NULL) AND (candidate_nonce IS NULL) AND (candidate_tag IS NULL) AND (encryption_key_id IS NULL)))) OR ((purpose <> ALL (ARRAY['verify_contact'::text, 'signup_verify'::text])) AND (masked_email IS NULL) AND (candidate_ciphertext IS NULL) AND (candidate_nonce IS NULL) AND (candidate_tag IS NULL) AND (encryption_key_id IS NULL)))`,
    ),
    check('identity_challenges_contact_revision_check', sql`(contact_revision >= 1)`),
    check('identity_challenges_expiry_check', sql`(expires_at > created_at)`),
    check('identity_challenges_generation_check', sql`(generation >= 1)`),
    check('identity_challenges_lookup_digest_check', sql`(octet_length(lookup_digest) = 32)`),
    check(
      'identity_challenges_purpose_check',
      sql`(purpose = ANY (ARRAY['invitation'::text, 'verify_contact'::text, 'reset_password'::text, 'signup_verify'::text]))`,
    ),
    check('identity_challenges_token_digest_check', sql`(octet_length(token_digest) = 32)`),
    index('identity_challenges_expiry_idx').on(table.expiresAt),
    index('identity_challenges_invitation_generation_idx').on(table.invitationId, table.generation),
    index('identity_challenges_user_purpose_generation_idx').on(
      table.userId,
      table.purpose,
      table.generation,
    ),
    index('identity_signup_lookup_idx')
      .on(table.lookupDigest, table.createdAt.desc().nullsFirst())
      .where(sql`(purpose = 'signup_verify'::text)`),
  ],
);

export const identityContacts = pgTable(
  'identity_contacts',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id').notNull(),
    lookupDigest: bytea('lookup_digest').notNull(),
    lookupKeyId: text('lookup_key_id').notNull(),
    addressCiphertext: bytea('address_ciphertext').notNull(),
    addressNonce: bytea('address_nonce').notNull(),
    addressTag: bytea('address_tag').notNull(),
    encryptionKeyId: text('encryption_key_id').notNull(),
    maskedEmail: text('masked_email').notNull(),
    revision: bigint('revision', { mode: 'bigint' }).notNull(),
    verifiedAt: timestamp('verified_at', { withTimezone: true, mode: 'string' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  (table) => [
    unique('identity_contacts_lookup_digest_key').on(table.lookupDigest),
    unique('identity_contacts_user_id_key').on(table.userId),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [users.id],
      name: 'identity_contacts_user_id_fkey',
    }).onDelete('restrict'),
    check('identity_contacts_address_nonce_check', sql`(octet_length(address_nonce) = 12)`),
    check('identity_contacts_address_tag_check', sql`(octet_length(address_tag) = 16)`),
    check('identity_contacts_lookup_digest_check', sql`(octet_length(lookup_digest) = 32)`),
    check('identity_contacts_revision_check', sql`(revision >= 1)`),
  ],
);

export const identityInvitations = pgTable(
  'identity_invitations',
  {
    id: uuid('id').primaryKey(),
    createdBy: uuid('created_by').notNull(),
    lookupDigest: bytea('lookup_digest').notNull(),
    lookupKeyId: text('lookup_key_id').notNull(),
    addressCiphertext: bytea('address_ciphertext'),
    addressNonce: bytea('address_nonce'),
    addressTag: bytea('address_tag'),
    encryptionKeyId: text('encryption_key_id'),
    maskedEmail: text('masked_email').notNull(),
    state: text('state').notNull(),
    generation: bigint('generation', { mode: 'bigint' }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull(),
    acceptedUserId: uuid('accepted_user_id'),
    acceptedAt: timestamp('accepted_at', { withTimezone: true, mode: 'string' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
  },
  (table) => [
    unique('identity_invitations_accepted_user_id_key').on(table.acceptedUserId),
    foreignKey({
      columns: [table.acceptedUserId],
      foreignColumns: [users.id],
      name: 'identity_invitations_accepted_user_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.createdBy],
      foreignColumns: [users.id],
      name: 'identity_invitations_created_by_fkey',
    }).onDelete('restrict'),
    check(
      'identity_invitations_address_check',
      sql`(((address_ciphertext IS NOT NULL) AND (address_nonce IS NOT NULL) AND (octet_length(address_nonce) = 12) AND (address_tag IS NOT NULL) AND (octet_length(address_tag) = 16) AND (encryption_key_id IS NOT NULL)) OR ((state <> 'pending'::text) AND (address_ciphertext IS NULL) AND (address_nonce IS NULL) AND (address_tag IS NULL) AND (encryption_key_id IS NULL)))`,
    ),
    check('identity_invitations_expiry_check', sql`(expires_at > created_at)`),
    check('identity_invitations_generation_check', sql`(generation >= 1)`),
    check('identity_invitations_lookup_digest_check', sql`(octet_length(lookup_digest) = 32)`),
    check(
      'identity_invitations_state_check',
      sql`(state = ANY (ARRAY['pending'::text, 'accepted'::text, 'revoked'::text, 'expired'::text]))`,
    ),
    check(
      'identity_invitations_terminal_check',
      sql`(((state = 'accepted'::text) AND (accepted_user_id IS NOT NULL) AND (accepted_at IS NOT NULL) AND (revoked_at IS NULL)) OR ((state = 'revoked'::text) AND (accepted_user_id IS NULL) AND (accepted_at IS NULL) AND (revoked_at IS NOT NULL)) OR ((state = ANY (ARRAY['pending'::text, 'expired'::text])) AND (accepted_user_id IS NULL) AND (accepted_at IS NULL) AND (revoked_at IS NULL)))`,
    ),
    index('identity_invitations_creator_created_idx').on(
      table.createdBy,
      table.createdAt.desc().nullsFirst(),
      table.id.desc().nullsFirst(),
    ),
    uniqueIndex('identity_invitations_pending_lookup_idx')
      .on(table.lookupDigest)
      .where(sql`(state = 'pending'::text)`),
    index('identity_invitations_state_expiry_idx').on(table.state, table.expiresAt),
  ],
);

export const identityMailDeliveries = pgTable(
  'identity_mail_deliveries',
  {
    id: uuid('id').primaryKey(),
    challengeId: uuid('challenge_id').notNull(),
    generation: bigint('generation', { mode: 'bigint' }).notNull(),
    purpose: text('purpose').notNull(),
    status: text('status').notNull(),
    payloadCiphertext: bytea('payload_ciphertext'),
    payloadNonce: bytea('payload_nonce'),
    payloadTag: bytea('payload_tag'),
    encryptionKeyId: text('encryption_key_id'),
    providerRequestId: text('provider_request_id'),
    acceptanceId: text('acceptance_id'),
    attemptCount: integer('attempt_count').default(0).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull(),
    submittedAt: timestamp('submitted_at', { withTimezone: true, mode: 'string' }),
    finishedAt: timestamp('finished_at', { withTimezone: true, mode: 'string' }),
    payloadErasedAt: timestamp('payload_erased_at', { withTimezone: true, mode: 'string' }),
    failureCode: text('failure_code'),
  },
  (table) => [
    unique('identity_mail_deliveries_challenge_id_key').on(table.challengeId),
    foreignKey({
      columns: [table.challengeId],
      foreignColumns: [identityChallenges.id],
      name: 'identity_mail_deliveries_challenge_id_fkey',
    }).onDelete('restrict'),
    check('identity_mail_deliveries_attempt_count_check', sql`(attempt_count >= 0)`),
    check('identity_mail_deliveries_generation_check', sql`(generation >= 1)`),
    check(
      'identity_mail_deliveries_payload_check',
      sql`(((payload_ciphertext IS NOT NULL) AND (payload_nonce IS NOT NULL) AND (octet_length(payload_nonce) = 12) AND (payload_tag IS NOT NULL) AND (octet_length(payload_tag) = 16) AND (encryption_key_id IS NOT NULL)) OR ((payload_ciphertext IS NULL) AND (payload_nonce IS NULL) AND (payload_tag IS NULL) AND (encryption_key_id IS NULL)))`,
    ),
    check(
      'identity_mail_deliveries_purpose_check',
      sql`(purpose = ANY (ARRAY['invitation'::text, 'verify_contact'::text, 'reset_password'::text, 'signup_verify'::text]))`,
    ),
    check(
      'identity_mail_deliveries_status_check',
      sql`(status = ANY (ARRAY['queued'::text, 'submitting'::text, 'submitted'::text, 'failed'::text, 'unknown'::text, 'suppressed'::text]))`,
    ),
    index('identity_mail_deliveries_status_created_idx').on(
      table.status,
      table.createdAt,
      table.id,
    ),
  ],
);

export const identityRateLimits = pgTable(
  'identity_rate_limits',
  {
    action: text('action').notNull(),
    dimension: text('dimension').notNull(),
    subjectDigest: bytea('subject_digest').notNull(),
    subjectKeyId: text('subject_key_id').notNull(),
    windowStartedAt: timestamp('window_started_at', {
      withTimezone: true,
      mode: 'string',
    }).notNull(),
    windowSeconds: integer('window_seconds').notNull(),
    count: integer('count').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.action,
        table.dimension,
        table.subjectDigest,
        table.windowStartedAt,
        table.windowSeconds,
      ],
      name: 'identity_rate_limits_pkey',
    }),
    check(
      'identity_rate_limits_action_check',
      sql`((char_length(action) >= 1) AND (char_length(action) <= 80))`,
    ),
    check('identity_rate_limits_count_check', sql`(count >= 0)`),
    check(
      'identity_rate_limits_dimension_check',
      sql`(dimension = ANY (ARRAY['identifier'::text, 'address'::text, 'ip'::text, 'actor'::text, 'token'::text]))`,
    ),
    check('identity_rate_limits_expiry_check', sql`(expires_at > window_started_at)`),
    check('identity_rate_limits_subject_digest_check', sql`(octet_length(subject_digest) = 32)`),
    check('identity_rate_limits_window_seconds_check', sql`(window_seconds > 0)`),
    index('identity_rate_limits_expiry_idx').on(table.expiresAt),
  ],
);

export const installationAdmin = pgTable(
  'installation_admin',
  {
    singleton: boolean('singleton').default(true).primaryKey(),
    userId: uuid('user_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique('installation_admin_user_id_key').on(table.userId),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [users.id],
      name: 'installation_admin_user_id_fkey',
    }).onDelete('restrict'),
    check('installation_admin_singleton_check', sql`singleton`),
  ],
);

export const schemaMigrations = pgTable('schema_migrations', {
  version: text('version').primaryKey(),
  sha256: text('sha256'),
  appliedAt: timestamp('applied_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
});

export const securityAuditEvents = pgTable(
  'security_audit_events',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id'),
    actorId: uuid('actor_id'),
    eventType: text('event_type').notNull(),
    outcome: text('outcome').notNull(),
    resourceType: text('resource_type'),
    resourceId: text('resource_id'),
    ipAddress: text('ip_address'),
    userAgentHash: text('user_agent_hash'),
    requestId: text('request_id'),
    metadata: jsonb('metadata')
      .default(sql`'{}'::jsonb`)
      .notNull(),
    recordedAtUtc: timestamp('recorded_at_utc', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    check(
      'security_audit_events_event_type_check',
      sql`(event_type = ANY (ARRAY['auth.sign_in'::text, 'auth.sign_out'::text, 'auth.sign_up'::text, 'auth.password_change'::text, 'auth.password_reset'::text, 'auth.session_revoke'::text, 'auth.invitation'::text, 'auth.extension_token'::text, 'auth.desktop_device'::text, 'account.status_change'::text, 'credential.model_provider'::text, 'credential.feishu'::text, 'credential.tencent_docs'::text, 'credential.email'::text, 'credential.wechat'::text, 'credential.mcp_server'::text, 'credential.key_rotation'::text, 'billing.subscription_change'::text, 'entitlement.override_change'::text, 'external_action.approval'::text]))`,
    ),
    check(
      'security_audit_events_outcome_check',
      sql`(outcome = ANY (ARRAY['succeeded'::text, 'failed'::text, 'denied'::text, 'rate_limited'::text]))`,
    ),
    index('security_audit_owner_time').on(table.ownerId, table.recordedAtUtc.desc().nullsFirst()),
    index('security_audit_request')
      .on(table.requestId)
      .where(sql`(request_id IS NOT NULL)`),
    index('security_audit_type_time').on(table.eventType, table.recordedAtUtc.desc().nullsFirst()),
  ],
);

export const securityEvents = pgTable(
  'security_events',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    taskId: uuid('task_id'),
    type: text('type').notNull(),
    recordedAtUtc: timestamp('recorded_at_utc', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    evidenceRef: text('evidence_ref').default('local').notNull(),
  },
  () => [check('security_events_type_check', sql`(type = 'cancel_breach'::text)`)],
);

export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id').notNull(),
    tokenHash: text('token_hash').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'string' }),
    clientInfo: jsonb('client_info')
      .default(sql`'{}'::jsonb`)
      .notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
  },
  (table) => [
    unique('sessions_token_hash_key').on(table.tokenHash),
    foreignKey({
      columns: [table.userId],
      foreignColumns: [users.id],
      name: 'sessions_user_id_fkey',
    }).onDelete('restrict'),
    check('sessions_expiry_check', sql`(expires_at > created_at)`),
    index('sessions_expires_at_idx').on(table.expiresAt),
    index('sessions_user_created_idx').on(table.userId, table.createdAt.desc().nullsFirst()),
  ],
);

export const users = pgTable(
  'users',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    displayName: text('display_name').default('').notNull(),
    primaryEmailHash: text('primary_email_hash'),
    authSubject: text('auth_subject'),
    authProvider: text('auth_provider'),
    timezoneId: text('timezone_id'),
    status: text('status').default('active').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    metadata: jsonb('metadata')
      .default(sql`'{}'::jsonb`)
      .notNull(),
    authEmail: text('auth_email').notNull(),
    emailVerified: boolean('email_verified').default(false).notNull(),
    avatar: text('avatar'),
  },
  (table) => [
    unique('users_auth_email_key').on(table.authEmail),
    check(
      'users_auth_provider_check',
      sql`((auth_provider IS NULL) OR (auth_provider = 'local'::text))`,
    ),
    // users_avatar_check lives in 0001_pg_policies_triggers_roles.sql (Drizzle 0.31.11 truncates `;` inside CHECK literals).
    check(
      'users_status_check',
      sql`(status = ANY (ARRAY['active'::text, 'disabled'::text, 'deleted_requested'::text]))`,
    ),
    uniqueIndex('users_auth_subject_uniq')
      .on(table.authProvider, table.authSubject)
      .where(sql`((auth_provider IS NOT NULL) AND (auth_subject IS NOT NULL))`),
    index('users_created_at_idx').on(table.createdAt.desc().nullsFirst()),
    index('users_status_idx').on(table.status),
  ],
);
