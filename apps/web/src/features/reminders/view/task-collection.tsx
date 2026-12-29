'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  ChevronRight,
  Clock3,
  History,
  Plus,
  XCircle,
  type LucideIcon,
} from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import type { TaskListItem } from '../model/types';
import {
  formatFrozenWallTime,
  TaskListPageSchema,
  taskListRequest,
  taskScheduleSummary,
  taskStateLabel,
} from '../model/data';
import type { PageSnapshot, TaskFilter } from '../model/data';
import { PageControls, ResourceError } from './resource-ui';
import { ElapsedBasis } from './elapsed-basis';
import {
  ReminderDetailDialog,
  type ObservedTaskUpdate,
  type ReminderDialogTab,
} from './reminder-detail-dialog';
import { QuickReminderForm } from './quick-reminder-form';
import { useReminderPages } from '../viewmodel/use-reminder-pages';

const taskIdentity = (task: TaskListItem) => task.task_id;

function reminderVisual(state: string): {
  icon: LucideIcon;
  ring: string;
  pill: string;
} {
  if (state === 'scheduled' || state === 'fired') {
    return {
      icon: state === 'fired' ? CheckCircle2 : Bell,
      ring: 'bg-(--along-selection) text-brand-ink',
      pill: 'bg-(--along-selection) text-brand-ink',
    };
  }
  if (state === 'pending_schedule' || state === 'cancel_pending') {
    return {
      icon: Clock3,
      ring: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
      pill: 'border border-amber-500/30 bg-amber-500/12 text-amber-800 dark:text-amber-200',
    };
  }
  if (state === 'missed') {
    return {
      icon: AlertTriangle,
      ring: 'bg-red-500/12 text-red-600 dark:text-red-400',
      pill: 'border border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300',
    };
  }
  return {
    icon: state === 'cancelled' ? XCircle : Bell,
    ring: 'bg-muted text-muted-foreground',
    pill: 'bg-muted/80 text-muted-foreground',
  };
}

export function TaskCollection({
  initial,
  status = 'all',
  returnTo,
  initialTaskId = null,
  initialDialogTab = 'overview',
}: {
  initial: PageSnapshot<TaskListItem>;
  status?: TaskFilter;
  returnTo: string;
  initialTaskId?: string | null;
  initialDialogTab?: ReminderDialogTab;
}) {
  const { page, error, busy, load } = useReminderPages(
    taskListRequest(status),
    initial,
    TaskListPageSchema,
    taskIdentity,
  );
  const [dialogState, setDialogState] = useState<{
    taskId: string;
    tab: ReminderDialogTab;
  } | null>(() => (initialTaskId ? { taskId: initialTaskId, tab: initialDialogTab } : null));
  // Propagate verified states and schedule receipts observed inside ReminderDetailDialog
  // so closing the dialog never leaves a stale badge or contradictory receipt in the list,
  // and reset in lockstep with useReminderPages when a fresh server `initial` snapshot arrives.
  const [taskOverrides, setTaskOverrides] = useState<
    Record<string, { state: string; schedule_receipt?: string | null }>
  >({});
  const [creating, setCreating] = useState(false);
  const [createdItems, setCreatedItems] = useState<TaskListItem[]>([]);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    setTaskOverrides({});
    setCreatedItems([]);
  }, [initial]);

  const handleTaskObserved = useCallback((update: ObservedTaskUpdate) => {
    setTaskOverrides((prev) => {
      const existing = prev[update.taskId];
      const nextReceipt =
        update.scheduleReceipt !== undefined ? update.scheduleReceipt : existing?.schedule_receipt;
      if (
        existing &&
        existing.state === update.state &&
        existing.schedule_receipt === nextReceipt
      ) {
        return prev;
      }
      return {
        ...prev,
        [update.taskId]: {
          state: update.state,
          ...(nextReceipt !== undefined ? { schedule_receipt: nextReceipt } : {}),
        },
      };
    });
  }, []);

  // Sync dialog selection when URL deep-link query params change (including navigating back to /tasks).
  const prevInitialTaskIdRef = useRef<string | null>(initialTaskId);
  useEffect(() => {
    if (initialTaskId) {
      setDialogState({ taskId: initialTaskId, tab: initialDialogTab });
    } else if (prevInitialTaskIdRef.current !== null) {
      setDialogState(null);
    }
    prevInitialTaskIdRef.current = initialTaskId;
  }, [initialTaskId, initialDialogTab]);

  const mergedItems = (() => {
    const base = page?.items ?? [];
    if (!createdItems.length) return base;
    const seen = new Set(base.map((item) => item.task_id));
    const extras = createdItems.filter((item) => !seen.has(item.task_id));
    return [...extras, ...base];
  })();

  const activePreview = dialogState
    ? (() => {
        const found = mergedItems.find((item) => item.task_id === dialogState.taskId);
        if (!found) return null;
        const override = taskOverrides[found.task_id];
        if (!override) return found;
        return {
          ...found,
          state: override.state,
          schedule_receipt:
            override.schedule_receipt !== undefined
              ? override.schedule_receipt
              : found.schedule_receipt,
        };
      })()
    : null;

  return (
    <div className="min-w-0 space-y-4" aria-busy={busy}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="type-label-sm tracking-wide text-muted-foreground">一次性提醒</span>
        <button
          type="button"
          disabled={creating}
          onClick={() => {
            setCreating(true);
            setNotice('');
          }}
          className="along-control inline-flex min-h-9 cursor-pointer items-center justify-center gap-1.5 rounded-full border border-brand bg-brand px-3.5 text-xs font-medium text-primary-foreground hover:opacity-95 disabled:opacity-50"
        >
          <Plus className="size-3.5" aria-hidden="true" />
          新建提醒
        </button>
      </div>
      {notice ? (
        <p role="status" className="along-toast-enter text-xs font-medium text-brand-ink">
          {notice}
        </p>
      ) : null}
      {creating ? (
        <QuickReminderForm
          onCreated={(created) => {
            setCreatedItems((prev) => [
              created,
              ...prev.filter((x) => x.task_id !== created.task_id),
            ]);
            setCreating(false);
            setNotice('提醒已创建。');
          }}
          onCancel={() => setCreating(false)}
        />
      ) : null}
      {mergedItems.length === 0 && page ? (
        <div className="along-panel-switch flex flex-col items-center justify-center rounded-[22px] border border-dashed border-border/85 bg-muted/20 px-6 py-10 text-center">
          <div
            className="grid size-14 place-items-center rounded-full bg-(--along-selection)/45"
            aria-hidden="true"
          >
            <div className="grid size-10 place-items-center rounded-full bg-surface text-brand-ink shadow-2xs">
              <Bell className="size-5" strokeWidth={1.8} />
            </div>
          </div>
          <p className="mt-3 text-xs font-medium text-foreground" role="status">
            {status === 'all' ? '暂无提醒' : '此状态暂无提醒'}
          </p>
          <p className="mt-1 text-[11px] text-muted-foreground">
            点右上角「新建提醒」手动添加，或直接在对话里告诉助手。
          </p>
        </div>
      ) : null}
      {mergedItems.length > 0 ? (
        <ul className="along-stagger space-y-2.5">
          {mergedItems.map((task) => {
            const override = taskOverrides[task.task_id];
            const effectiveState = override?.state ?? task.state;
            const effectiveReceipt =
              override?.schedule_receipt !== undefined
                ? override.schedule_receipt
                : task.schedule_receipt;
            const visual = reminderVisual(effectiveState);
            const Icon = visual.icon;
            return (
              <li key={task.task_id} className="min-w-0">
                <article
                  data-task-id={task.task_id}
                  className="along-card-interactive group relative rounded-[20px] border border-separator/90 bg-surface p-4 shadow-2xs"
                >
                  <div className="flex min-w-0 items-start gap-3">
                    <span
                      className={`mt-0.5 grid size-9 shrink-0 place-items-center rounded-xl ${visual.ring}`}
                      aria-hidden="true"
                    >
                      <Icon className="size-4" strokeWidth={1.9} />
                    </span>

                    <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => setDialogState({ taskId: task.task_id, tab: 'overview' })}
                          className="cursor-pointer text-left focus-visible:outline-none after:absolute after:inset-0 after:rounded-[20px] focus-visible:after:ring-2 focus-visible:after:ring-ring"
                        >
                          <span className="text-sm font-semibold text-foreground group-hover:text-brand-ink">
                            {task.note?.trim() || formatFrozenWallTime(task.fire_at_local)}
                          </span>
                        </button>
                        <span
                          className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-medium ${visual.pill}`}
                        >
                          {taskStateLabel(effectiveState)}
                        </span>
                      </div>

                      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                        {task.note?.trim() ? (
                          <>
                            <span className="font-mono tabular-nums text-secondary-foreground">
                              {formatFrozenWallTime(task.fire_at_local)}
                            </span>
                            <span aria-hidden="true">·</span>
                          </>
                        ) : null}
                        <span>{task.timezone_id}</span>
                      </div>
                      <ElapsedBasis basis={task.time_basis} />

                      <div className="mt-3 flex items-center justify-between gap-2 border-t border-separator/65 pt-2.5">
                        <span className="text-[11px] text-muted-foreground">
                          {taskScheduleSummary(effectiveState, effectiveReceipt)}
                        </span>
                        <div className="relative z-10 flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setDialogState({ taskId: task.task_id, tab: 'events' })}
                            className="along-control inline-flex h-7 cursor-pointer items-center gap-1 rounded-full border border-separator/85 bg-surface px-2.5 text-[11px] font-medium text-secondary-foreground hover:border-brand/40 hover:bg-(--along-selection)/45 hover:text-brand-ink"
                          >
                            <History className="size-3" aria-hidden="true" />
                            记录
                          </button>
                          <span
                            className="inline-flex size-7 items-center justify-center rounded-full text-muted-foreground transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-brand-ink"
                            aria-hidden="true"
                          >
                            <ChevronRight className="size-4" />
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>
                </article>
              </li>
            );
          })}
        </ul>
      ) : null}
      {error ? (
        <ResourceError error={error} returnTo={returnTo}>
          <Button variant="glass" color="default" disabled={busy} onClick={() => void load()}>
            {busy ? '正在读取…' : page ? '重新读取未成功页' : '重新读取任务范围'}
          </Button>
        </ResourceError>
      ) : null}
      {page && page.next_cursor !== null ? (
        <PageControls
          count={page.items.length}
          nextCursor={page.next_cursor}
          busy={busy}
          load={load}
          noun="任务"
        />
      ) : null}

      <ReminderDetailDialog
        taskId={dialogState?.taskId ?? null}
        preview={activePreview}
        initialTab={dialogState?.tab ?? 'overview'}
        returnTo={returnTo}
        onTaskObserved={handleTaskObserved}
        onClose={() => setDialogState(null)}
      />
    </div>
  );
}
