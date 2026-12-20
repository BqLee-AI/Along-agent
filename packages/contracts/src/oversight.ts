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

export const OversightSchema = z.object({
  pause: BackgroundPauseStateSchema,
  timeline: z.object({ entries: z.array(ActivityEntrySchema), unavailable: z.array(z.string()) }),
  boundaries: z.object({
    items: z.array(
      z.object({ id: z.string(), label: z.string(), state: z.string(), href: z.string() }),
    ),
    unavailable: z.array(z.string()),
  }),
});
export type Oversight = z.infer<typeof OversightSchema>;
export type BoundaryItem = Oversight['boundaries']['items'][number];

export const AccountInferenceFeatureSourceSchema = z.enum([
  'standing_task',
  'account_memory',
  'proactive_service',
  'bot_opening',
]);
export type AccountInferenceFeatureSource = z.infer<typeof AccountInferenceFeatureSourceSchema>;

const usageCount = z.number().int().safe().nonnegative();

export const UsageSummarySchema = z.object({
  scope: z.literal('account_inference'),
  period: z.literal('all_time'),
  isBillingLedger: z.literal(false),
  groups: z.array(
    z.object({
      modelId: z.string().nullable(),
      featureSource: AccountInferenceFeatureSourceSchema.nullable(),
      purpose: z.enum(['memory', 'service', 'opening']),
      dispatchedCalls: usageCount,
      unknownDispatchCalls: usageCount,
      reported: z.object({
        promptTokens: usageCount.nullable(),
        completionTokens: usageCount.nullable(),
        totalTokens: usageCount.nullable(),
        promptReportedCalls: usageCount,
        completionReportedCalls: usageCount,
        totalReportedCalls: usageCount,
      }),
      // Reserve estimate for confirmed dispatches with no provider-reported total.
      estimatedReserveTokens: usageCount.nullable(),
      estimatedCalls: usageCount,
    }),
  ),
});
export type UsageSummary = z.infer<typeof UsageSummarySchema>;
