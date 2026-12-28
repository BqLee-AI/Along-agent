import { ApiReadError, getEnvelope, postWithCsrf } from '@/shared/http/client';
import type { ApiClient, EdenData } from '@/shared/http/eden';
import { TaskListItemSchema, type TaskListItem } from './types';

export interface CreateManualReminderCommand {
  idempotency_key: string;
  note: string;
  wall_time: string;
  timezone_id: string;
  fold?: 'first' | 'second';
}

export type TaskCreationDefaults = EdenData<ApiClient['api']['v1']['tasks']['defaults']['get']>;

export async function readTaskCreationDefaults(
  signal?: AbortSignal,
): Promise<TaskCreationDefaults | null> {
  try {
    return await getEnvelope<TaskCreationDefaults>('/api/v1/tasks/defaults', signal);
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
