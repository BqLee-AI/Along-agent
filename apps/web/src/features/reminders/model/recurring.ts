import {
  RecurringReminderListSchema,
  RecurringReminderSchema,
  type RecurringCommand,
} from '@along/contracts';
import { ApiReadError, postWithCsrf, readEnvelope } from '@/shared/http/client';

const endpoint = '/api/v1/recurring-reminders';

export async function listRecurring(signal?: AbortSignal) {
  return RecurringReminderListSchema.parse(
    await readEnvelope(await fetch(endpoint, { cache: 'no-store', signal })),
  ).items;
}

export async function changeRecurring(command: RecurringCommand) {
  return RecurringReminderSchema.parse(await postWithCsrf(endpoint, command));
}

export function recurringError(error: unknown) {
  return error instanceof ApiReadError
    ? error.publicMessage
    : '未能确认请求结果。请重试或刷新记录。';
}
