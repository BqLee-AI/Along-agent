import { z } from 'zod';
import { ApiReadError, postWithCsrf, readEnvelope } from '@/shared/http/client';
import { TaskListItemSchema, type TaskListItem } from './types';

export interface CreateManualReminderCommand {
  idempotency_key: string;
  note: string;
  wall_time: string;
  timezone_id: string;
  fold?: 'first' | 'second';
}

export const TaskCreationDefaultsSchema = z.object({
  timezone_id: z.string(),
  today_local_date: z.string(),
  today_weekday: z.number().int().min(1).max(7),
  today_day_of_month: z.number().int().min(1).max(31),
  presets: z.object({
    in_one_hour: z.string(),
    today_evening: z.string(),
    tomorrow_morning: z.string(),
  }),
});
export type TaskCreationDefaults = z.infer<typeof TaskCreationDefaultsSchema>;

export async function readTaskCreationDefaults(
  signal?: AbortSignal,
): Promise<TaskCreationDefaults | null> {
  try {
    const res = await fetch('/api/v1/tasks/defaults', { cache: 'no-store', signal });
    if (!res.ok) return null;
    return TaskCreationDefaultsSchema.parse(await readEnvelope(res));
  } catch {
    return null;
  }
}

export async function createManualReminder(
  command: CreateManualReminderCommand,
): Promise<TaskListItem> {
  return TaskListItemSchema.parse(await postWithCsrf('/api/v1/tasks', command));
}

export function manualReminderError(error: unknown): string {
  return error instanceof ApiReadError
    ? error.publicMessage
    : '未能确认提醒是否创建成功，请刷新列表或重试。';
}
