import Link from '@/shell/view/workspace-link';
import { ArrowLeft } from 'lucide-react';
import type { PageQuery } from '@/shared/session/navigation';
import { loadReminderDetail } from '../model/reminder-server';
import { TaskContent } from './task-content';
import { TaskEvents } from './task-events';
import { TaskRecovery } from './task-recovery';

export async function ReminderDetailScreen({ id, query }: { id: string; query: PageQuery }) {
  const { returnTo, detail, events, me } = await loadReminderDetail(id, query);
  const backHref = detail.ok && detail.data.series_id ? '/tasks?tab=recurring' : '/tasks';
  return (
    <div className="along-stagger min-w-0 space-y-5">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <Link
            href={backHref}
            className="along-control inline-flex h-8 shrink-0 items-center gap-1 rounded-full border border-separator/85 bg-surface px-3 text-xs font-medium text-secondary-foreground transition-colors hover:border-brand/40 hover:text-foreground"
          >
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            返回提醒
          </Link>
          <h1 className="type-title-md truncate text-foreground">提醒详情</h1>
        </div>
      </div>
      {detail.ok ? (
        <TaskContent task={detail.data} meResult={me} />
      ) : (
        <TaskRecovery
          key={id}
          taskId={id}
          initialError={detail}
          meResult={me}
          returnTo={returnTo}
        />
      )}
      <TaskEvents key={id} taskId={id} initial={events} returnTo={returnTo} />
    </div>
  );
}
