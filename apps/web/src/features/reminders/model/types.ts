import { ElapsedTimeBasisSchema } from '@along/contracts';
import { z } from 'zod';

export type { ElapsedTimeBasis } from '@along/contracts';

// Frozen reminder fields are rendered exactly as returned by the API.
const taskRecordShape = {
  task_id: z.string().uuid(),
  state: z.string(),
  fire_at_utc: z.string(),
  fire_at_local: z.string(),
  timezone_id: z.string(),
  fold: z.number().int().optional(),
  resolved_utc_offset_seconds: z.number().int().optional(),
  tzdb_version: z.string().nullable().optional(),
  source_approval_id: z.string().nullable(),
  source_invocation_id: z.string().uuid().nullable(),
  schedule_receipt: z.string().nullable(),
  note: z.string().nullable().optional(),
  time_basis: ElapsedTimeBasisSchema.nullable().optional(),
  display_version: z.literal('elapsed/1').nullable().optional(),
};

export const TaskListItemSchema = z.object(taskRecordShape).strict();
export type TaskListItem = z.infer<typeof TaskListItemSchema>;

export const TaskDetailSchema = z
  .object({
    ...taskRecordShape,
    series_id: z.string().uuid().optional(),
    series_revision: z.number().int().positive().optional(),
    series_slot_key: z.string().optional(),
    kind: z.string(),
    state_version: z.number(),
    recreated_from: z.string().nullable(),
    created_at: z.string(),
    notifications: z.array(
      z
        .object({
          id: z.string().uuid(),
          title: z.string(),
          body: z.string(),
          status: z.enum(['pending', 'sent', 'failed']),
          sent_at: z.string().nullable(),
        })
        .strict(),
    ),
    external_deliveries: z
      .array(
        z
          .object({
            id: z.string().uuid(),
            channel_kind: z.enum(['wechat_ilink', 'feishu_bot']),
            status: z.enum(['pending', 'sending', 'accepted', 'failed', 'unknown', 'skipped']),
            failure_code: z.string().nullable(),
            client_id: z.string(),
            provider_receipt_id: z.string().nullable(),
            attempt_count: z.number().int().nonnegative().optional(),
            permitted_at: z.string().nullable(),
            created_at: z.string(),
            updated_at: z.string(),
          })
          .strict(),
      )
      .optional(),
  })
  .strict();
export type TaskDetail = z.infer<typeof TaskDetailSchema>;

export interface TaskEventItem {
  event_id: string;
  type: string;
  recorded_at_utc: string;
  state_version: number;
  evidence_ref: string;
}
