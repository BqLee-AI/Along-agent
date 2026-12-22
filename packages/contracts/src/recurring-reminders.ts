import { z } from 'zod';

const date = z.string().date();
const wall = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/)
  .refine((v) => date.safeParse(v.slice(0, 10)).success);
const positive = z.number().int().positive().safe();
const fold = z.enum(['first', 'second']);
export const RecurringRuleSchema = z
  .strictObject({
    start_local_date: date,
    time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
    timezone_id: z.string().trim().min(1).max(128),
    frequency: z.enum(['daily', 'weekly', 'monthly']),
    interval: positive.optional(),
    weekdays: z.array(positive.max(7)).min(1).max(7).optional(),
    day: positive.max(31).optional(),
    count: positive.optional(),
    until_local_date: date.optional(),
    fold: z.enum(['ask', 'first', 'second']),
    skip_nonexistent: z.boolean().optional(),
  })
  .refine(
    (r) =>
      (r.frequency === 'weekly') === !!r.weekdays &&
      (r.frequency === 'monthly') === !!r.day &&
      (!r.weekdays || r.weekdays.every((d, i, a) => !i || d > a[i - 1])) &&
      (!r.until_local_date || (!r.count && r.until_local_date >= r.start_local_date)) &&
      (r.frequency !== 'monthly' || (r.interval ?? 1) === 1),
    '请核对重复间隔、星期、日期和结束条件。',
  );
export type RecurringRule = z.infer<typeof RecurringRuleSchema>;
const id = z.string().uuid();
const key = { idempotency_key: id };
const target = { ...key, series_id: id, revision: positive };
const definition = { note: z.string().trim().min(1).max(2000), rule: RecurringRuleSchema };
export const RecurringCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({ ...key, action: z.literal('create'), ...definition }),
  z.strictObject({ ...target, action: z.literal('replace'), ...definition }),
  z.strictObject({ ...target, action: z.literal('pause') }),
  z.strictObject({ ...target, action: z.literal('resume') }),
  z.strictObject({ ...target, action: z.literal('stop') }),
  z.strictObject({ ...target, action: z.literal('skip'), original_slot_wall_time: wall }),
  z.strictObject({
    ...target,
    action: z.literal('override'),
    original_slot_wall_time: wall,
    wall_time: wall,
    fold: fold.optional(),
  }),
]);
export type RecurringCommand = z.infer<typeof RecurringCommandSchema>;
export const RecurringReminderSchema = z.strictObject({
  series_id: id,
  revision: positive,
  ...definition,
  state: z.enum(['active', 'paused', 'stopped', 'completed', 'schedule_error']),
  error: z.strictObject({ code: z.string(), details: z.unknown().optional() }).nullable(),
  current: z
    .strictObject({
      task_id: id,
      state: z.enum([
        'saved',
        'pending_schedule',
        'scheduled',
        'fired',
        'missed',
        'cancel_pending',
        'cancelled',
      ]),
      original_slot_wall_time: wall,
      wall_time: wall,
      fire_at_utc: z.string().datetime(),
      fold: z.union([z.literal(0), z.literal(1)]),
      resolved_utc_offset_seconds: z.number().int(),
      tzdb_version: z.string().min(1),
    })
    .nullable(),
  exceptions: z.array(
    z.strictObject({
      original_slot_wall_time: wall,
      kind: z.enum(['skip', 'override', 'restore']),
      wall_time: wall.nullable(),
    }),
  ),
});
export type RecurringReminder = z.infer<typeof RecurringReminderSchema>;
export const RecurringReminderListSchema = z.strictObject({
  items: z.array(RecurringReminderSchema),
});
