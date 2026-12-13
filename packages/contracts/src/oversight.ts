import { z } from 'zod';

export const BackgroundPauseStateSchema = z.object({
  paused: z.boolean(),
  until: z.string().datetime().nullable(),
  updatedAt: z.string().datetime().nullable(),
});
export type BackgroundPauseState = z.infer<typeof BackgroundPauseStateSchema>;

export const BackgroundPauseCommandSchema = z.strictObject({
  action: z.enum(['two-hours', 'until-tomorrow', 'indefinite', 'resume']),
});
export type BackgroundPauseAction = z.infer<typeof BackgroundPauseCommandSchema>['action'];

export const ActivityEntrySchema = z.object({
  id: z.string(),
  recordedAt: z.string().datetime(),
  category: z.enum(['reminder', 'approval', 'proactive', 'quiet', 'standing', 'delivery']),
  status: z.enum([
    'recorded',
    'checked',
    'draft',
    'pending',
    'approved',
    'rejected',
    'accepted',
    'failed',
    'unknown',
    'received',
    'revoked',
    'unverifiable',
    'skipped',
    'queued',
    'running',
    'silent',
    'blocked',
    'budget',
    'interrupted',
    'missed',
    'sending',
  ]),
  label: z.string(),
  standingRun: z
    .object({
      trigger: z.enum(['scheduled', 'trial']),
      slotAt: z.string().datetime().nullable(),
      slotDisplay: z.string().nullable(),
      startedAt: z.string().datetime(),
      reason: z.string().nullable(),
    })
    .optional(),
  standingDelivery: z
    .object({
      channel: z.enum(['conversation', 'brief', 'wechat']),
      dueAt: z.string().datetime(),
      permittedAt: z.string().datetime().nullable(),
      reason: z.string().nullable(),
    })
    .optional(),
  detail: z.string().optional(),
  href: z
    .string()
    .startsWith('/')
    .refine((value) => !/^\/[\\/]/.test(value))
    .optional(),
});
export type ActivityEntry = z.infer<typeof ActivityEntrySchema>;
export type ActivityStatus = ActivityEntry['status'];

const usage = z.object({
  timezone: z.literal('UTC'),
  calls: z.number().int().nonnegative(),
  callsComplete: z.boolean(),
  callLimit: z.number().int().positive(),
  tokenLimit: z.number().int().positive(),
  estimatedTokens: z.number().nonnegative().nullable(),
  measurement: z.enum(['complete', 'partial', 'unknown']),
});
export type BackgroundUsage = z.infer<typeof usage>;

export const OversightSchema = z.object({
  pause: BackgroundPauseStateSchema,
  timeline: z.object({ entries: z.array(ActivityEntrySchema), unavailable: z.array(z.string()) }),
  boundaries: z.object({
    items: z.array(
      z.object({ id: z.string(), label: z.string(), state: z.string(), href: z.string() }),
    ),
    unavailable: z.array(z.string()),
    usage: usage.nullable(),
  }),
});
export type Oversight = z.infer<typeof OversightSchema>;
export type BoundaryItem = Oversight['boundaries']['items'][number];
