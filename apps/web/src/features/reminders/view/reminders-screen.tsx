import type { PageQuery } from '@/shared/session/navigation';
import { loadReminders } from '../model/reminder-server';
import { TaskCollection } from './task-collection';
import { TaskStatusFilter } from './task-status-filter';

function first(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

export async function RemindersScreen({ query }: { query: PageQuery }) {
  const { status, returnTo, initial } = await loadReminders(query);
  const initialTaskId = first(query.task_id) ?? null;
  const initialDialogTab = first(query.tab) === 'events' ? 'events' : 'overview';
  return (
    <section aria-label="提醒列表" className="along-stagger min-w-0 space-y-4">
      <TaskStatusFilter status={status} />
      <TaskCollection
        key={status}
        initial={initial}
        status={status}
        returnTo={returnTo}
        initialTaskId={initialTaskId}
        initialDialogTab={initialDialogTab}
      />
    </section>
  );
}
