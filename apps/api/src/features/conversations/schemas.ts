// Conversation HTTP contracts (issue #9): docs/api/conversations.
import { z } from 'zod';
import {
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
    execution: z.enum(['business', 'harness']).optional(),
    model_selection: ModelSelectionSchema.optional(),
    authorization_revision: z.literal('delegation/1').optional(),
    workspace_id: workspaceSummarySchema.shape.workspace_id.optional(),
    workspace_ids: z
      .array(workspaceSummarySchema.shape.workspace_id)
      .min(1)
      .refine((ids) => new Set(ids).size === ids.length)
      .optional(),
    raw_text: z.string().min(1).max(chatMessageLimit),
    files: ChatFilesSchema.optional(),
    page_context: PageContextSchema.optional(),
    browser_use: z.object({ url: BrowserUseUrlSchema }).strict().optional(),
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
      (input.execution === 'harness' &&
        input.authorization_revision === 'delegation/1' &&
        !input.skill &&
        !input.files &&
        !input.workspace_id &&
        !input.workspace_ids &&
        !input.card_ref &&
        !input.news_edition_id &&
        !input.clarification_of_run_id),
    {
      message: 'interactive browsing requires a standalone delegated chat request',
      path: ['browser_use'],
    },
  )
  .refine((input) => !input.skill || input.execution === 'harness', {
    message: 'skill requires harness execution',
    path: ['skill'],
  })
  .refine(
    (input) =>
      !input.files ||
      (input.execution === 'harness' &&
        input.authorization_revision === 'delegation/1' &&
        !input.workspace_id &&
        !input.workspace_ids &&
        !input.clarification_of_run_id &&
        Boolean(input.raw_text.trim()) &&
        encodeChatMessage(input.raw_text, input.files).length <= chatMessageLimit),
    {
      message: 'files require a standalone chat message within the message size limit',
      path: ['files'],
    },
  )
  .refine((input) => input.model_selection === undefined || input.execution === 'harness', {
    message: 'model_selection requires harness execution',
    path: ['model_selection'],
  })
  .refine((input) => input.workspace_id === undefined || input.execution === 'harness', {
    message: 'workspace_id requires harness execution',
    path: ['workspace_id'],
  })
  .refine(
    (input) =>
      input.authorization_revision === undefined ||
      (input.execution === 'harness' && input.workspace_id === undefined),
    {
      message: 'delegation/1 currently requires non-workspace harness execution',
      path: ['authorization_revision'],
    },
  )
  .refine(
    (input) =>
      !input.page_context ||
      (input.execution === 'harness' &&
        !input.browser_use &&
        !input.files &&
        !input.news_edition_id &&
        !input.workspace_id &&
        !input.workspace_ids),
    {
      message:
        'page_context requires harness execution and cannot be combined with files, workspaces, news editions, or browser_use',
      path: ['page_context'],
    },
  )
  .refine(
    (input) =>
      input.workspace_ids === undefined ||
      (input.execution === 'harness' &&
        input.authorization_revision === 'delegation/1' &&
        input.workspace_id === undefined),
    { message: 'workspace_ids requires delegation harness execution', path: ['workspace_ids'] },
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
