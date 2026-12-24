import { z } from 'zod';
import {
  BrowserSearchPublicWebPayloadSchema,
  ExecutionKindSchema,
  RunModelSelectionSchema,
  RunStatusSchema,
  RunViewSchema,
} from './harness.js';
import { SkillMetadataSchema, SkillSelectionSchema } from './skills.js';
import { McpModelToolNameSchema } from './remote-mcp.js';
import { MessagePageContextSchema } from './page-context.js';
import { MessageAttachmentViewSchema } from './attachments.js';
import { ExternalActionKindSchema } from './external-action-approvals.js';

// PostgreSQL timestamps are rendered in UTC at their stored microsecond
// precision. Keep them as strings: Date would discard the keyset's last digits.
const utcMicrosecond = z.string().datetime({ precision: 6 });
const uuid = z.string().uuid();
const cursor = z.string().min(1).max(2000);
const limit = z
  .string()
  .regex(/^[0-9]+$/)
  .default('20')
  .transform(Number)
  .pipe(z.number().int().min(1).max(50));
const pageQuery = { cursor: cursor.optional(), limit };

export const ReadOnlyHistorySchema = z.literal(true).optional();

export const ConversationListQuerySchema = z.object(pageQuery).strict();
export const ConversationMessagesQuerySchema = z.object(pageQuery).strict();
export const ConversationRunsQuerySchema = z
  .object({
    ...pageQuery,
    run_id: uuid.optional(),
    format: z.enum(['wechat-v1', 'research-v1', 'tools-v1']).optional(),
  })
  .strict()
  .refine((query) => query.run_id === undefined || query.cursor === undefined, {
    message: 'run_id and cursor are mutually exclusive',
  });
export type ConversationListQuery = z.infer<typeof ConversationListQuerySchema>;
export type ConversationMessagesQuery = z.infer<typeof ConversationMessagesQuerySchema>;
export type ConversationRunsQuery = z.infer<typeof ConversationRunsQuerySchema>;

export const ConversationListItemSchema = z
  .object({
    conversation_id: uuid,
    status: z.enum(['open', 'closed']),
    title: z.string(),
    title_message_id: uuid.nullable(),
    created_at: utcMicrosecond,
    last_activity_at: utcMicrosecond.nullable(),
  })
  .strict();
export const MessageHistoryItemSchema = z
  .object({
    message_id: uuid,
    role: z.enum(['user', 'assistant']),
    content: z.string(),
    created_at: utcMicrosecond,
    source_run_id: uuid.optional(),
    reply_run_id: uuid.optional(),
    skill: SkillSelectionSchema.extend({ name: SkillMetadataSchema.shape.name }).optional(),
    page_context: MessagePageContextSchema.optional(),
    attachments: z.array(MessageAttachmentViewSchema).max(5).optional(),
  })
  .strict();
const originalMessage = z
  .object({ message_id: uuid, content: z.string(), created_at: utcMicrosecond })
  .strict();
const searchItem = BrowserSearchPublicWebPayloadSchema.shape.items.element.shape;
const publicWebResearchSource = z
  .object({
    url: searchItem.url,
    title: searchItem.title,
    snippet: searchItem.snippet,
    evidence: z.enum(['search_summary', 'page_read', 'page_excerpt']),
  })
  .strict();
export const PublicWebResearchReceiptSchema = z
  .object({
    provider: z.literal('deepseek'),
    search_attempts: z.number().int().min(0).max(3),
    searches_completed: z.number().int().min(0).max(3),
    searches_failed: z.number().int().min(0).max(3),
    read_attempts: z.number().int().min(0).max(6),
    pages_read: z.number().int().min(0).max(6),
    page_reads_failed: z.number().int().min(0).max(6),
    sources: z.array(publicWebResearchSource).max(30),
  })
  .strict();
export type PublicWebResearchReceipt = z.infer<typeof PublicWebResearchReceiptSchema>;

// Negotiated owner-only metadata, never arguments, body, configuration or raw output.
const acceptedToolUsage = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('skill_loaded'),
      invocation_id: uuid,
      name: SkillMetadataSchema.shape.name,
      revision: SkillSelectionSchema.shape.revision,
    })
    .strict(),
  z
    .object({
      kind: z.literal('remote_mcp'),
      invocation_id: uuid,
      model_name: McpModelToolNameSchema,
      outcome: z.enum(['success', 'denied', 'failed']),
    })
    .strict(),
  // Independent external action proposal receipt (P1-06): never a 4th approval_ref or hanging wait.
  z
    .object({
      kind: z.literal('external_action_proposal'),
      invocation_id: uuid,
      approval_kind: z.literal('external_action'),
      approval_id: uuid,
      action_kind: ExternalActionKindSchema,
      presentation_hash: z.string().regex(/^[0-9a-f]{64}$/),
      expires_at: z.string().datetime(),
    })
    .strict(),
]);

export const ConversationRunHistoryItemSchema = z
  .object({
    run_id: uuid,
    conversation_id: uuid,
    execution: ExecutionKindSchema,
    model_selection: RunModelSelectionSchema,
    status: RunStatusSchema,
    created_at: utcMicrosecond,
    ended_at: utcMicrosecond.nullable(),
    wechat_delivery: RunViewSchema.shape.wechat_delivery,
    browser_report: RunViewSchema.shape.browser_report,
    browser_use: RunViewSchema.shape.browser_use,
    local_browser_lease_id: RunViewSchema.shape.local_browser_lease_id,
    public_web_research: PublicWebResearchReceiptSchema.optional(),
    tool_usage: z.array(acceptedToolUsage).optional(),
    original: z.discriminatedUnion('state', [
      z
        .object({
          state: z.literal('available'),
          message: originalMessage,
          source: z.enum(['input_message', 'idempotency_reference']),
        })
        .strict(),
      z.object({ state: z.literal('legacy_unavailable') }).strict(),
      z.object({ state: z.literal('invalid_reference') }).strict(),
    ]),
  })
  .strict();
export const ConversationListPageSchema = z
  .object({ items: z.array(ConversationListItemSchema).max(50), next_cursor: cursor.nullable() })
  .strict();
export const ConversationMessagePageSchema = z
  .object({ items: z.array(MessageHistoryItemSchema).max(50), next_cursor: cursor.nullable() })
  .strict();
export const ConversationRunPageSchema = z
  .object({
    items: z.array(ConversationRunHistoryItemSchema).max(50),
    next_cursor: cursor.nullable(),
  })
  .strict();
export type ConversationListItem = z.infer<typeof ConversationListItemSchema>;
export type MessageHistoryItem = z.infer<typeof MessageHistoryItemSchema>;
export type ConversationRunHistoryItem = z.infer<typeof ConversationRunHistoryItemSchema>;
export type ConversationListPage = z.infer<typeof ConversationListPageSchema>;
export type ConversationMessagePage = z.infer<typeof ConversationMessagePageSchema>;
export type ConversationRunPage = z.infer<typeof ConversationRunPageSchema>;
