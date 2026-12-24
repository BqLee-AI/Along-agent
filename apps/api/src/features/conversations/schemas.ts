// Conversation HTTP contracts (issue #9): docs/api/conversations.
import { z } from 'zod';
import {
  ATTACHMENT_MAX_COUNT,
  BrowserUseUrlSchema,
  ChatFilesSchema,
  chatMessageLimit,
  encodeChatMessage,
  ModelSelectionSchema,
  PageContextSchema,
  SkillSelectionSchema,
  workspaceSummarySchema,
} from '@along/contracts';

export const SendMessageBodySchema = z
  .object({
    conversation_id: z.string().uuid(),
    execution: z.literal('harness').default('harness'),
    model_selection: ModelSelectionSchema.optional(),
    authorization_revision: z.literal('delegation/1').default('delegation/1'),
    workspace_ids: z
      .array(workspaceSummarySchema.shape.workspace_id)
      .min(1)
      .refine((ids) => new Set(ids).size === ids.length)
      .optional(),
    raw_text: z.string().min(1).max(chatMessageLimit),
    files: ChatFilesSchema.optional(),
    attachment_ids: z
      .array(z.string().uuid())
      .min(1)
      .max(ATTACHMENT_MAX_COUNT)
      .refine((ids) => new Set(ids).size === ids.length, {
        message: 'attachment_ids must not contain duplicate IDs',
      })
      .optional(),
    page_context: PageContextSchema.optional(),
    browser_use: z.object({ url: BrowserUseUrlSchema }).strict().optional(),
    local_browser_lease_id: z.string().uuid().optional(),
    news_edition_id: z.string().uuid().optional(),
    skill: SkillSelectionSchema.transform(({ id, revision }) => ({
      id: id.toLowerCase(),
      revision,
    })).optional(),
    card_ref: z.string().min(1).max(200).optional(),
    confirmed_timezone_id: z.string().min(1).max(100).nullable().optional(),
    confirmed_timezone: z.string().min(1).max(100).nullable().optional(),
    fold_choice: z.enum(['first', 'second', 'none']).default('none'),
    clarification_of_run_id: z.string().uuid().optional(),
    idempotency_key: z.string().uuid().optional(),
    client_sent_at: z.string().max(100).optional(),
  })
  .strict()
  .refine(
    (input) =>
      !input.browser_use ||
      (!input.skill &&
        !input.files &&
        !input.attachment_ids &&
        !input.workspace_ids &&
        !input.card_ref &&
        !input.news_edition_id &&
        !input.clarification_of_run_id),
    {
      message: 'interactive browsing requires a standalone delegated chat request',
      path: ['browser_use'],
    },
  )
  .refine(
    (input) =>
      !input.files ||
      (!input.attachment_ids &&
        !input.workspace_ids &&
        !input.clarification_of_run_id &&
        Boolean(input.raw_text.trim()) &&
        encodeChatMessage(input.raw_text, input.files).length <= chatMessageLimit),
    {
      message: 'files require a standalone chat message within the message size limit',
      path: ['files'],
    },
  )
  .refine(
    (input) =>
      !input.attachment_ids ||
      (!input.files &&
        !input.browser_use &&
        !input.page_context &&
        !input.news_edition_id &&
        !input.workspace_ids &&
        !input.clarification_of_run_id &&
        Boolean(input.raw_text.trim())),
    {
      message:
        'attachment_ids cannot be combined with files, browser_use, page_context, news_edition_id, workspaces, or clarification replies and requires non-empty raw_text',
      path: ['attachment_ids'],
    },
  )
  .refine(
    (input) =>
      !input.page_context ||
      (!input.browser_use &&
        !input.files &&
        !input.attachment_ids &&
        !input.news_edition_id &&
        !input.workspace_ids),
    {
      message:
        'page_context cannot be combined with files, attachments, workspaces, news editions, or browser_use',
      path: ['page_context'],
    },
  )
  .refine(
    (input) =>
      !input.local_browser_lease_id ||
      (!input.browser_use &&
        !input.page_context &&
        !input.files &&
        !input.attachment_ids &&
        !input.workspace_ids &&
        !input.news_edition_id &&
        !input.skill &&
        !input.card_ref &&
        !input.clarification_of_run_id),
    {
      message: 'local_browser_lease_id requires a standalone controlled browser chat request',
      path: ['local_browser_lease_id'],
    },
  );

export type SendMessageBody = z.infer<typeof SendMessageBodySchema>;

export const ConversationEventsQuerySchema = z
  .object({
    after_seq: z
      .string()
      .regex(/^[0-9]+$/)
      .transform(Number)
      .pipe(z.number().int().nonnegative().safe())
      .optional(),
    limit: z
      .string()
      .regex(/^[0-9]+$/)
      .default('200')
      .transform(Number)
      .pipe(z.number().int().min(1).max(500)),
    run_id: z.string().uuid().optional(),
  })
  .strict();

export const HistoryCursorSchema = z
  .object({
    v: z.literal('1'),
    kind: z.enum(['conversations', 'messages', 'runs']),
    owner: z.string().uuid(),
    parent: z.union([z.string().uuid(), z.literal('')]),
    upper_at: z.string().datetime({ precision: 6 }),
    upper_id: z.string().uuid(),
    last_at: z.string().datetime({ precision: 6 }),
    last_id: z.string().uuid(),
  })
  .strict()
  .refine(
    (cursor) =>
      (cursor.kind === 'conversations' || cursor.parent !== '') &&
      (cursor.last_at < cursor.upper_at ||
        (cursor.last_at === cursor.upper_at &&
          cursor.last_id.toLowerCase() <= cursor.upper_id.toLowerCase())),
    { message: 'invalid cursor boundary' },
  );
export type HistoryCursor = z.infer<typeof HistoryCursorSchema>;

export const CancelRunBodySchema = z
  .object({
    idempotency_key: z.string().uuid(),
    reason: z.string().min(1).max(200).optional(),
  })
  .strict();

export const ResumeRunBodySchema = z
  .object({
    checkpoint_id: z.string().uuid(),
    idempotency_key: z.string().uuid(),
  })
  .strict();

export const PauseRunBodySchema = z
  .object({
    reason: z.literal('user'),
    purpose: z.literal('none'),
  })
  .strict();
export const ContinueRunBodySchema = z.object({ pause_id: z.string().uuid() }).strict();
export const ActionKeySchema = z.string().uuid();
export const CompactRunBodySchema = z.object({}).strict();
