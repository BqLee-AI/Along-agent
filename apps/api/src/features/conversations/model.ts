import { z } from 'zod';
import { ThreadEventSchema } from '@along/stream-protocol';
export {
  ConversationListPageSchema,
  ConversationMessagePageSchema,
  ConversationRunPageSchema,
  FollowupPageSchema,
  FollowupViewSchema,
  RunViewSchema,
} from '@along/contracts';
export {
  SendMessageBodySchema,
  CancelRunBodySchema,
  ResumeRunBodySchema,
  PauseRunBodySchema,
  ContinueRunBodySchema,
  CompactRunBodySchema,
} from './schemas.js';
export const ConversationBotQuerySchema = z.object({ include_kind: z.literal('1').optional() });
export const ConversationBotSchema = z
  .object({ bot_id: z.string().uuid(), kind: z.enum(['ordinary', 'proactive']).optional() })
  .strict();
export const CancelFollowupBodySchema = z.object({}).strict();
export const ConversationDetailSchema = z.object({
  conversation_id: z.string(),
  status: z.string(),
  confirmed_timezone_id: z.string().nullable(),
  anchor_received_at_utc: z.string().nullable(),
  events: z.array(ThreadEventSchema),
  next_after_seq: z.number().nullable(),
});
export const CompactResultSchema = z.union([
  z.object({
    status: z.literal('published'),
    summary_id: z.string().uuid(),
    revision: z.number().int().positive(),
    covered_count: z.number().int().positive(),
  }),
  z.object({
    status: z.literal('no_content'),
    summary_id: z.null(),
    revision: z.null(),
    covered_count: z.literal(0),
  }),
]);
export const PauseResultSchema = z.object({
  status: z.enum(['pending', 'paused']),
  pause_id: z.string(),
});
