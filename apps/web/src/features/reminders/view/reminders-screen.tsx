import Link from '@/shell/view/workspace-link';
import { ClipboardCheck, History } from 'lucide-react';
import type { PageQuery } from '@/shared/session/navigation';
import { loadReminders } from '../model/reminder-server';
import { TaskCollection } from './task-collection';
import { TaskStatusFilter } from './task-status-filter';

const iconLinkClass =
  'along-control inline-flex min-h-8 items-center gap-1.5 rounded-control px-2 text-sm text-secondary-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring max-lg:min-h-11';
export async function RemindersScreen({ query }: { query: PageQuery }) {
  const { status, returnTo, initial } = await loadReminders(query);
  return (
    <section aria-labelledby="reminders-heading" className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="reminders-heading" className="type-title-md">
          提醒
        </h2>
        <nav aria-label="提醒关联页面" className="flex flex-wrap items-center gap-1">
          <Link href="/approvals" className={iconLinkClass}>
            <ClipboardCheck className="size-4" aria-hidden="true" />
            待确认
          </Link>
          <Link href="/activity?view=reminders" prefetch={false} className={iconLinkClass}>
            <History className="size-4" aria-hidden="true" />
            活动记录
          </Link>
        </nav>
      </div>
      <TaskStatusFilter status={status} />
      <TaskCollection key={status} initial={initial} status={status} returnTo={returnTo} />
    </section>
  );
}
