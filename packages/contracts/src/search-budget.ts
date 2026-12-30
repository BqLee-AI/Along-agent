import { z } from 'zod';

export const SEARCH_BUDGET_MAX_SETTING = 1_000_000;
export const BAIDU_COST_MILLI_YUAN = 36;

const count = z.number().int().nonnegative();
const setting = count.max(SEARCH_BUDGET_MAX_SETTING);

export const SearchBudgetSettingsSchema = z
  .object({
    personalDailyLimit: setting,
    freeDailyCalls: setting,
    paidDailyBudgetFen: setting,
  })
  .strict();

const usage = z.object({ used: count, limit: count, remaining: count });

export const SearchBudgetViewSchema = z.object({
  backend: z.enum(['deepseek', 'baidu', 'free', 'unavailable']),
  dailyUsage: z
    .array(z.object({ date: z.string().date(), searches: count, pages: count }))
    .length(7),
  personal: usage,
  resetsAt: z.string().datetime({ offset: true }),
  resetsAtDisplay: z.string().min(1),
  admin: SearchBudgetSettingsSchema.extend({
    ...usage.shape,
    estimatedPaidMilliYuan: count,
  }).optional(),
});

export type SearchBudgetSettings = z.infer<typeof SearchBudgetSettingsSchema>;
export type SearchBudgetView = z.infer<typeof SearchBudgetViewSchema>;
