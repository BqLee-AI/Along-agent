import { redirect } from 'next/navigation';
import type { PageQuery } from '@/shared/session/navigation';
import { loadOversight } from '@/features/oversight/model/oversight-server';
import { OversightScreen } from '@/features/oversight/view/oversight-screen';

export const dynamic = 'force-dynamic';

function first(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

export default async function ActivityPage({ searchParams }: { searchParams: Promise<PageQuery> }) {
  const query = await searchParams;
  // Reminder events open inside the floating detail panel on /tasks.
  if (query.task_id !== undefined || query.view === 'reminders') {
    const taskId = first(query.task_id);
    if (taskId) {
      const params = new URLSearchParams({ task_id: taskId, tab: 'events' });
      redirect(`/tasks?${params.toString()}`);
    }
    redirect('/tasks');
  }
  return <OversightScreen initial={await loadOversight(query)} />;
}
