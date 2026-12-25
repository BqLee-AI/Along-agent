import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { agentRuns, conversations, messages, toolInvocations } from './conversations.js';

export const accountMemoryItems = pgTable(
  'account_memory_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    topicKey: text('topic_key').notNull(),
    currentRevision: integer('current_revision').default(1).notNull(),
    forgotten: boolean('forgotten').default(false).notNull(),
  },
  (table) => [
    unique('account_memory_items_owner_id_id_key').on(table.ownerId, table.id),
    unique('account_memory_items_owner_id_topic_key_key').on(table.ownerId, table.topicKey),
  ],
);

export const accountMemoryLearningJobs = pgTable(
  'account_memory_learning_jobs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    epoch: uuid('epoch').notNull(),
    sourceKey: text('source_key').notNull(),
    source: jsonb('source').notNull(),
    state: text('state').default('pending').notNull(),
    attempts: integer('attempts').default(0).notNull(),
    paragraphOffset: integer('paragraph_offset').default(0).notNull(),
    textOffset: integer('text_offset').default(0).notNull(),
    availableAt: timestamp('available_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    lease: uuid('lease'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique('account_memory_learning_jobs_owner_id_source_key_key').on(
      table.ownerId,
      table.sourceKey,
    ),
    check('account_memory_learning_jobs_attempts_check', sql`(attempts >= 0)`),
    check('account_memory_learning_jobs_paragraph_offset_check', sql`(paragraph_offset >= 0)`),
    check(
      'account_memory_learning_jobs_state_check',
      sql`(state = ANY (ARRAY['pending'::text, 'done'::text]))`,
    ),
    check('account_memory_learning_jobs_text_offset_check', sql`(text_offset >= 0)`),
    index('account_memory_learning_due')
      .on(table.availableAt, table.id)
      .where(sql`(state = 'pending'::text)`),
    index('account_memory_learning_owner_due')
      .on(table.ownerId, table.availableAt, table.id)
      .where(sql`(state = 'pending'::text)`),
  ],
);

export const accountMemoryManualRequests = pgTable(
  'account_memory_manual_requests',
  {
    ownerId: uuid('owner_id').notNull(),
    requestId: uuid('request_id').notNull(),
    itemId: uuid('item_id').notNull(),
    payloadHash: text('payload_hash').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.ownerId, table.requestId],
      name: 'account_memory_manual_requests_pkey',
    }),
    foreignKey({
      columns: [table.ownerId, table.itemId],
      foreignColumns: [accountMemoryItems.ownerId, accountMemoryItems.id],
      name: 'account_memory_manual_requests_owner_id_item_id_fkey',
    }),
  ],
);

export const accountMemoryRevisions = pgTable(
  'account_memory_revisions',
  {
    ownerId: uuid('owner_id').notNull(),
    itemId: uuid('item_id').notNull(),
    revision: integer('revision').notNull(),
    category: text('category').notNull(),
    title: text('title').notNull(),
    summary: text('summary').notNull(),
    scope: text('scope').notNull(),
    evidence: jsonb('evidence').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    disclosureScope: text('disclosure_scope').default('private_readonly').notNull(),
    triggerHints: text('trigger_hints')
      .array()
      .default(sql`'{}'::text[]`)
      .notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.ownerId, table.itemId, table.revision],
      name: 'account_memory_revisions_pkey',
    }),
    foreignKey({
      columns: [table.ownerId, table.itemId],
      foreignColumns: [accountMemoryItems.ownerId, accountMemoryItems.id],
      name: 'account_memory_revisions_owner_id_item_id_fkey',
    }),
    check(
      'account_memory_revisions_category_check',
      sql`(category = ANY (ARRAY['project'::text, 'person'::text, 'goal'::text, 'preference'::text, 'responsibility'::text]))`,
    ),
    check(
      'account_memory_revisions_disclosure_evidence_check',
      sql`((disclosure_scope = 'private_readonly'::text) OR (NOT (evidence @> '[{"kind": "office"}]'::jsonb)))`,
    ),
    check(
      'account_memory_revisions_disclosure_scope_check',
      sql`(disclosure_scope = ANY (ARRAY['private_readonly'::text, 'work_preference'::text]))`,
    ),
    check('account_memory_revisions_evidence_check', sql`(jsonb_typeof(evidence) = 'array'::text)`),
    check(
      'account_memory_revisions_trigger_hints_check',
      sql`((cardinality(trigger_hints) <= 8) AND (array_position(trigger_hints, NULL::text) IS NULL))`,
    ),
  ],
);

export const accountMemoryRunContext = pgTable('account_memory_run_context', {
  runId: uuid('run_id').primaryKey(),
  ownerId: uuid('owner_id').notNull(),
  refs: jsonb('refs').notNull(),
});

export const accountMemorySettings = pgTable(
  'account_memory_settings',
  {
    ownerId: uuid('owner_id').primaryKey(),
    revision: integer('revision').default(1).notNull(),
    chatEpoch: uuid('chat_epoch'),
    officeEpoch: uuid('office_epoch'),
    binding: jsonb('binding'),
    bindingEpoch: uuid('binding_epoch'),
    officeStamp: text('office_stamp'),
    officeDueAt: timestamp('office_due_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    autoManaged: boolean('auto_managed').default(false).notNull(),
  },
  (table) => [
    check(
      'account_memory_settings_check',
      sql`(((chat_epoch IS NULL) AND (office_epoch IS NULL)) OR (binding IS NOT NULL))`,
    ),
    check('account_memory_settings_check1', sql`((binding IS NULL) = (binding_epoch IS NULL))`),
    index('account_memory_office_due')
      .on(table.officeDueAt, table.ownerId)
      .where(sql`(office_epoch IS NOT NULL)`),
  ],
);

export const accountMemorySuppressedSources = pgTable(
  'account_memory_suppressed_sources',
  {
    ownerId: uuid('owner_id').notNull(),
    sourceKey: text('source_key').notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.ownerId, table.sourceKey],
      name: 'account_memory_suppressed_sources_pkey',
    }),
  ],
);

export const r3ContextFreezes = pgTable(
  'r3_context_freezes',
  {
    runId: uuid('run_id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    conversationId: uuid('conversation_id').notNull(),
    inputMessageId: uuid('input_message_id'),
    context: jsonb('context').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.conversationId],
      foreignColumns: [conversations.id],
      name: 'r3_context_freezes_conversation_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.inputMessageId],
      foreignColumns: [messages.id],
      name: 'r3_context_freezes_input_message_id_fkey',
    }).onDelete('restrict'),
    foreignKey({
      columns: [table.runId],
      foreignColumns: [agentRuns.id],
      name: 'r3_context_freezes_run_id_fkey',
    }).onDelete('restrict'),
    check('r3_context_freezes_context_check', sql`(octet_length((context)::text) <= 1048576)`),
    check(
      'r3_context_freezes_input_kind_check',
      sql`COALESCE((((input_message_id IS NULL) AND ((context -> 'input'::text) = '{"type": "compact_control"}'::jsonb)) OR ((input_message_id IS NOT NULL) AND (((context -> 'input'::text) ->> 'type'::text) = 'user'::text) AND (((context -> 'input'::text) ->> 'message_id'::text) = (input_message_id)::text))), false)`,
    ),
  ],
);

export const r3Memories = pgTable(
  'r3_memories',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    currentRevision: integer('current_revision').notNull(),
    status: text('status').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique('r3_memories_owner_id_id_key').on(table.ownerId, table.id),
    check('r3_memories_current_revision_check', sql`(current_revision > 0)`),
    check('r3_memories_status_check', sql`(status = ANY (ARRAY['active'::text, 'stopped'::text]))`),
    index('r3_memories_owner_active_idx')
      .on(table.ownerId, table.id)
      .where(sql`(status = 'active'::text)`),
  ],
);

export const r3MemoryRecallReceipts = pgTable(
  'r3_memory_recall_receipts',
  {
    invocationId: uuid('invocation_id').primaryKey(),
    ownerId: uuid('owner_id').notNull(),
    revisions: jsonb('revisions').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.invocationId],
      foreignColumns: [toolInvocations.invocationId],
      name: 'r3_memory_recall_receipts_invocation_id_fkey',
    }).onDelete('restrict'),
    check(
      'r3_memory_recall_receipts_revisions_check',
      sql`((jsonb_typeof(revisions) = 'array'::text) AND (jsonb_array_length(revisions) <= 100))`,
    ),
  ],
);

export const r3MemoryRequests = pgTable(
  'r3_memory_requests',
  {
    ownerId: uuid('owner_id').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    requestHash: text('request_hash').notNull(),
    memoryId: uuid('memory_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.ownerId, table.idempotencyKey], name: 'r3_memory_requests_pkey' }),
    foreignKey({
      columns: [table.ownerId, table.memoryId],
      foreignColumns: [r3Memories.ownerId, r3Memories.id],
      name: 'r3_memory_requests_owner_id_memory_id_fkey',
    }),
    check(
      'r3_memory_requests_idempotency_key_check',
      sql`((length(idempotency_key) >= 1) AND (length(idempotency_key) <= 200))`,
    ),
  ],
);

export const r3MemoryRevisions = pgTable(
  'r3_memory_revisions',
  {
    ownerId: uuid('owner_id').notNull(),
    memoryId: uuid('memory_id').notNull(),
    revision: integer('revision').notNull(),
    conversationId: uuid('conversation_id'),
    messageIds: uuid('message_ids').array().notNull(),
    content: text('content').notNull(),
    sourceKind: text('source_kind').notNull(),
    summaryId: uuid('summary_id'),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
    category: text('category'),
    triggerHints: text('trigger_hints')
      .array()
      .default(sql`'{}'::text[]`)
      .notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.ownerId, table.memoryId, table.revision],
      name: 'r3_memory_revisions_pkey',
    }),
    foreignKey({
      columns: [table.ownerId, table.memoryId],
      foreignColumns: [r3Memories.ownerId, r3Memories.id],
      name: 'r3_memory_revisions_owner_id_memory_id_fkey',
    }),
    check(
      'r3_memory_revisions_category_check',
      sql`(category = ANY (ARRAY['project'::text, 'preference'::text, 'goal'::text]))`,
    ),
    check(
      'r3_memory_revisions_check',
      sql`((source_kind = 'compact'::text) = (summary_id IS NOT NULL))`,
    ),
    check(
      'r3_memory_revisions_content_check',
      sql`((length(btrim(content)) >= 1) AND (length(btrim(content)) <= 12000))`,
    ),
    check(
      'r3_memory_revisions_message_ids_check',
      sql`(((cardinality(message_ids) = 0) = (source_kind = 'manual'::text)) AND (array_position(message_ids, NULL::uuid) IS NULL))`,
    ),
    check(
      'r3_memory_revisions_provenance_check',
      sql`(((source_kind = 'manual'::text) = (conversation_id IS NULL)) AND ((source_kind = 'manual'::text) = (category IS NOT NULL)) AND ((source_kind <> 'manual'::text) OR (expires_at IS NULL)))`,
    ),
    check('r3_memory_revisions_revision_check', sql`(revision > 0)`),
    check(
      'r3_memory_revisions_source_kind_check',
      sql`(source_kind = ANY (ARRAY['explicit'::text, 'compact'::text, 'manual'::text]))`,
    ),
    check(
      'r3_memory_revisions_trigger_hints_check',
      sql`((cardinality(trigger_hints) <= 8) AND (array_position(trigger_hints, NULL::text) IS NULL))`,
    ),
  ],
);

export const r3MemoryVectors = pgTable(
  'r3_memory_vectors',
  {
    ownerId: uuid('owner_id').notNull(),
    memoryId: uuid('memory_id').notNull(),
    revision: integer('revision').notNull(),
    bindingSha256: text('binding_sha256').notNull(),
    embedding: real('embedding').array().notNull(),
    indexedAt: timestamp('indexed_at', { withTimezone: true, mode: 'string' })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.ownerId, table.memoryId, table.revision, table.bindingSha256],
      name: 'r3_memory_vectors_pkey',
    }),
    foreignKey({
      columns: [table.ownerId, table.memoryId, table.revision],
      foreignColumns: [
        r3MemoryRevisions.ownerId,
        r3MemoryRevisions.memoryId,
        r3MemoryRevisions.revision,
      ],
      name: 'r3_memory_vectors_owner_id_memory_id_revision_fkey',
    }),
    check('r3_memory_vectors_binding_sha256_check', sql`(binding_sha256 ~ '^[a-f0-9]{64}$'::text)`),
    check(
      'r3_memory_vectors_embedding_check',
      sql`((cardinality(embedding) = 512) AND (array_position(embedding, NULL::real) IS NULL))`,
    ),
  ],
);
