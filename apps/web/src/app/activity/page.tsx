import type { PageQuery } from '@/shared/session/navigation';
import { ReminderActivityScreen } from '@/features/reminders/view/reminder-activity-screen';
import { loadOversight } from '@/features/oversight/model/oversight-server';
import { OversightScreen } from '@/features/oversight/view/oversight-screen';

export const dynamic = 'force-dynamic';

export default async function ActivityPage({ searchParams }: { searchParams: Promise<PageQuery> }) {
  const query = await searchParams;
  if (query.task_id !== undefined || query.view === 'reminders') {
    return <ReminderActivityScreen query={query} />;
  }
  return <OversightScreen initial={await loadOversight(query)} />;
}
