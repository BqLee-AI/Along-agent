import 'server-only';

import { readServerEnvelope } from '@/shared/http/server';
import { pageReturnTo, type PageQuery } from '@/shared/session/navigation';
import { MeSchema } from '@/shared/session/identity';
import { TaskDetailSchema } from './types';
import { snapshot, taskFilter, TaskListPageSchema, TaskEventsPageSchema } from './data';

const readTaskById = (id: string, returnTo: string) =>
  readServerEnvelope((api) => api.api.v1.tasks({ id: encodeURIComponent(id) }).get(), {
    returnTo,
    schema: TaskDetailSchema,
    validate: (data) => data.task_id === id,
  });

const readTaskEvents = (id: string, returnTo: string) =>
  readServerEnvelope(
    (api) =>
      api.api.v1.tasks({ id: encodeURIComponent(id) }).events.get({ query: { limit: '50' } }),
    { returnTo, schema: TaskEventsPageSchema },
  );

export async function loadReminders(query: PageQuery) {
  const status = taskFilter(Array.isArray(query.status) ? query.status[0] : query.status);
  const returnTo = pageReturnTo('/tasks', query);
  const result = await readServerEnvelope(
    (api) => api.api.v1.tasks.get({ query: { status, limit: '50' } }),
    { returnTo, schema: TaskListPageSchema },
  );
  return { status, returnTo, initial: snapshot(result) };
}

export async function loadReminderDetail(id: string, query: PageQuery) {
  const returnTo = pageReturnTo(`/tasks/${encodeURIComponent(id)}`, query);
  const [detail, events, me] = await Promise.all([
    readTaskById(id, returnTo),
    readTaskEvents(id, returnTo),
    readServerEnvelope((api) => api.api.v1.me.get(), { returnTo, schema: MeSchema }),
  ]);
  return { returnTo, detail, events: snapshot(events), me };
}

export async function loadReminderActivity(query: PageQuery) {
  const selectedId = Array.isArray(query.task_id) ? query.task_id[0] : query.task_id;
  const returnTo = pageReturnTo('/tasks', { ...query, tab: 'events' });
  // Read a deep-linked task directly, even outside the loaded index. Never fan out event reads.
  const [tasks, detail] = await Promise.all([
    readServerEnvelope((api) => api.api.v1.tasks.get({ query: { status: 'all', limit: '50' } }), {
      returnTo,
      schema: TaskListPageSchema,
    }),
    selectedId ? readTaskById(selectedId, returnTo) : Promise.resolve(null),
  ]);
  const events =
    selectedId && detail?.ok ? snapshot(await readTaskEvents(selectedId, returnTo)) : null;
  return { selectedId, returnTo, initial: snapshot(tasks), detail, events };
}
