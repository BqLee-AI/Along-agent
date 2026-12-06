'use client';

import Link from '@/shell/view/workspace-link';
import { CalendarDays, ChevronRight, Clock3 } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { EmptyState } from '@/shared/ui/page';
import { WorkspaceEmpty } from '@/shared/ui/workspace-icons';
import type { TaskListItem } from '../model/types';
import { TaskListPageSchema, taskListRequest, taskStateLabel } from '../model/data';
import type { PageSnapshot, TaskFilter } from '../model/data';
import { PageControls, ResourceError, TaskState } from './resource-ui';
import { ElapsedBasis } from './elapsed-basis';
import { useReminderPages } from '../viewmodel/use-reminder-pages';

const taskIdentity = (task: TaskListItem) => task.task_id;
export function TaskCollection({
  initial,
  status = 'all',
  index = false,
  selectedId,
  returnTo,
}: {
  initial: PageSnapshot<TaskListItem>;
  status?: TaskFilter;
  index?: boolean;
  selectedId?: string;
  returnTo: string;
}) {
  const { page, error, busy, load } = useReminderPages(
    taskListRequest(status),
    initial,
    TaskListPageSchema,
    taskIdentity,
  );
  return (
    <div className="min-w-0 space-y-4" aria-busy={busy}>
      {index && (
        <p className="text-[13px] leading-5 text-muted-foreground">
          当前获取的提醒范围。选择一项才读取其事件，不代表全局活动。
        </p>
      )}
      {page?.items.length === 0 ? (
        index ? (
          <WorkspaceEmpty
            icon={CalendarDays}
            title={status === 'all' ? '暂无提醒' : '此状态暂无提醒'}
          />
        ) : (
          <div className="rounded-(--radius) bg-surface">
            <EmptyState title={status === 'all' ? '暂无提醒' : '此状态暂无提醒'} />
          </div>
        )
      ) : null}
      {page && page.items.length > 0 && !index ? (
        <ul className="along-record-list">
          {page.items.map((task) => (
            <li key={task.task_id} className="px-2 py-1">
              <Link
                href={`/tasks/${encodeURIComponent(task.task_id)}`}
                className="along-control grid min-h-14 min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-2 rounded-lg px-2 py-2 hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring @sm/workspace:grid-cols-[minmax(0,1fr)_auto_auto] @sm/workspace:items-center"
              >
                <div className="col-start-1 row-start-1 min-w-0 [overflow-wrap:anywhere]">
                  <p className="type-title-sm">提醒 · {task.task_id.slice(0, 8)}</p>
                  <p className="type-body-md tabular-nums">{task.fire_at_local}</p>
                  <p className="type-body-sm text-muted-foreground">{task.timezone_id}</p>
                  <ElapsedBasis basis={task.time_basis} />
                </div>
                <Badge
                  variant="solid"
                  className="col-start-1 row-start-2 justify-self-start @sm/workspace:col-start-2 @sm/workspace:row-start-1"
                >
                  {taskStateLabel(task.state)}
                </Badge>
                <ChevronRight
                  aria-hidden="true"
                  className="col-start-2 row-start-1 mt-1 size-4 text-muted-foreground @sm/workspace:col-start-3 @sm/workspace:mt-0"
                />
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
      {page && page.items.length > 0 && index ? (
        <ul className="space-y-3">
          {page.items.map((task) => (
            <li key={task.task_id} className="min-w-0">
              <article className="along-workspace-card min-w-0 p-4">
                <div className="flex min-w-0 flex-wrap items-start justify-between gap-4">
                  <div className="flex min-w-0 items-start gap-3 [overflow-wrap:anywhere]">
                    <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-(--along-selection) text-brand">
                      <Clock3 className="size-4" strokeWidth={1.75} aria-hidden="true" />
                    </span>
                    <div className="min-w-0">
                      <p className="flex flex-wrap items-center gap-2 text-sm leading-5 font-semibold">
                        <span className="font-mono tabular-nums">{task.fire_at_local}</span>
                        {selectedId === task.task_id ? (
                          <Badge variant="glass" color="primary">
                            当前任务
                          </Badge>
                        ) : null}
                      </p>
                      <p className="mt-0.5 text-[13px] leading-5 text-muted-foreground">
                        {task.timezone_id}
                      </p>
                      <ElapsedBasis basis={task.time_basis} />
                    </div>
                  </div>
                  <div className="flex min-w-0 flex-col items-end gap-1">
                    <TaskState state={task.state} />
                    <p className="text-[13px] leading-5 text-muted-foreground">
                      {task.schedule_receipt ? '有调度登记回执' : '无调度登记回执'}
                    </p>
                  </div>
                </div>
                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-separator pt-3">
                  <details className="along-disclosure min-w-0 text-[13px] text-muted-foreground">
                    <summary className="cursor-pointer py-1">
                      技术信息 · {task.task_id.slice(0, 8)}
                    </summary>
                    <p className="select-text font-mono [overflow-wrap:anywhere]">
                      task_id: {task.task_id}
                    </p>
                  </details>
                  <Button
                    variant="clear"
                    color="default"
                    className="along-control shrink-0 justify-between aria-[current=true]:text-primary"
                    role="link"
                    nativeButton={false}
                    render={
                      <Link
                        aria-current={selectedId === task.task_id ? 'true' : undefined}
                        href={`/activity?${new URLSearchParams({ task_id: task.task_id })}#task-events`}
                      />
                    }
                  >
                    查看此任务事件
                    <span className="sr-only">
                      {' '}
                      · {task.fire_at_local} · {task.task_id}
                    </span>
                  </Button>
                </div>
              </article>
            </li>
          ))}
        </ul>
      ) : null}
      {error ? (
        <ResourceError error={error} returnTo={returnTo}>
          <Button variant="glass" color="default" disabled={busy} onClick={() => void load()}>
            {busy ? '正在读取…' : page ? '重新读取未成功页' : '重新读取任务范围'}
          </Button>
        </ResourceError>
      ) : null}
      {page && (index || page.next_cursor !== null) ? (
        <PageControls
          count={page.items.length}
          nextCursor={page.next_cursor}
          busy={busy}
          load={load}
          noun="任务"
        />
      ) : null}
    </div>
  );
}
