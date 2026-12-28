'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { Bell, Clock3, FileText, History, LoaderCircle, RefreshCw, X } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import type { ApiResult } from '@/shared/http/result';
import { MeSchema, type Me } from '@/shared/session/identity';
import { instant, pillSpring, useReducedContentMotion } from '@/shared/ui/content-motion';
import {
  readNextPage,
  readReminder,
  readTask,
  TaskEventsPageSchema,
  taskEventsRequest,
  type PageSnapshot,
  type ResourceFailure,
} from '../model/data';
import type { TaskDetail, TaskEventItem, TaskListItem } from '../model/types';
import { ResourceError, TaskState } from './resource-ui';
import { TaskContent } from './task-content';
import { TaskEvents } from './task-events';

export type ReminderDialogTab = 'overview' | 'events';

type LoadedReminder = {
  detail: ApiResult<TaskDetail>;
  events: PageSnapshot<TaskEventItem>;
  me: ApiResult<Me>;
};

const eventIdentity = (event: TaskEventItem) => event.event_id;

const TABS: ReadonlyArray<{ id: ReminderDialogTab; label: string; icon: typeof FileText }> = [
  { id: 'overview', label: '详情与通知', icon: FileText },
  { id: 'events', label: '事件记录', icon: History },
];

export interface ObservedTaskUpdate {
  taskId: string;
  state: string;
  scheduleReceipt?: string | null;
}

export function ReminderDetailDialog({
  taskId,
  preview,
  initialTab = 'overview',
  returnTo,
  onTaskObserved,
  onClose,
}: {
  taskId: string | null;
  preview?: TaskListItem | null;
  initialTab?: ReminderDialogTab;
  returnTo: string;
  onTaskObserved?: (update: ObservedTaskUpdate) => void;
  onClose: () => void;
}) {
  const open = taskId !== null;
  const reduced = useReducedContentMotion();
  const popupRef = useRef<HTMLDivElement>(null);
  const [tab, setTab] = useState<ReminderDialogTab>(initialTab);
  const [loaded, setLoaded] = useState<
    (LoadedReminder & { taskId: string; generation: number }) | null
  >(null);
  // Retain the last verified TaskDetail for the active taskId so a failed manual refresh
  // surfaces an inline error without unmounting TaskContent / CancelAction (preserving
  // cancellation uncertainty state and idempotency keys).
  const [verifiedDetail, setVerifiedDetail] = useState<{
    taskId: string;
    detail: TaskDetail;
    me: ApiResult<Me>;
    stateVersion: number;
    meVersion: number;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [mutationBusy, setMutationBusy] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const committedGenRef = useRef(0);
  // Monotonic epoch incremented whenever a local cancel/recover starts so any refresh
  // started earlier is aborted and cannot commit stale pre-mutation state later.
  const mutationEpochRef = useRef(0);
  const onTaskObservedRef = useRef(onTaskObserved);
  onTaskObservedRef.current = onTaskObserved;

  useEffect(() => {
    setTab(initialTab);
  }, [taskId, initialTab]);

  const fetchAll = useCallback(async (id: string, signal: AbortSignal) => {
    const startEpoch = mutationEpochRef.current;
    setLoading(true);
    try {
      const [detail, events, me] = await Promise.all([
        readTask(id, signal),
        readNextPage<TaskEventItem>(
          taskEventsRequest(id),
          { page: null, error: null },
          TaskEventsPageSchema,
          eventIdentity,
          signal,
        ),
        readReminder((api) => api.api.v1.me.get({ fetch: { signal } }), MeSchema, signal),
      ]);
      if (!signal.aborted && startEpoch === mutationEpochRef.current) {
        committedGenRef.current += 1;
        const gen = committedGenRef.current;
        setLoaded({ taskId: id, generation: gen, detail, events, me });
        setVerifiedDetail((prev) => {
          if (detail.ok) {
            return { taskId: id, detail: detail.data, me, stateVersion: gen, meVersion: gen };
          }
          if (prev?.taskId === id) {
            return { ...prev, me, meVersion: gen };
          }
          return null;
        });
        if (detail.ok) {
          onTaskObservedRef.current?.({
            taskId: id,
            state: detail.data.state,
            scheduleReceipt: detail.data.schedule_receipt,
          });
        }
      }
    } catch (cause) {
      if (!signal.aborted) throw cause;
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    abortRef.current?.abort();
    if (!taskId) {
      setLoaded(null);
      setVerifiedDetail(null);
      setLoading(false);
      setMutationBusy(false);
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    void fetchAll(taskId, controller.signal);
    return () => {
      controller.abort();
    };
  }, [taskId, reloadNonce, fetchAll]);

  const handleMutationBusyChange = useCallback((busy: boolean) => {
    setMutationBusy(busy);
    if (busy) {
      mutationEpochRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      setLoading(false);
    }
  }, []);

  const currentLoaded = loaded?.taskId === taskId ? loaded : null;
  const activeVerified = verifiedDetail?.taskId === taskId ? verifiedDetail : null;
  const detail = activeVerified?.detail ?? null;
  const detailFailure: ResourceFailure | null =
    currentLoaded && !currentLoaded.detail.ok ? currentLoaded.detail : null;
  const titleTime = detail?.fire_at_local ?? preview?.fire_at_local ?? '提醒详情';
  const subtitleTz = detail?.timezone_id ?? preview?.timezone_id ?? null;
  const currentState = detail?.state ?? preview?.state ?? null;

  const handleLocalStateChange = useCallback(
    (nextState: string, scheduleReceipt?: string | null) => {
      if (!taskId) return;
      setVerifiedDetail((prev) =>
        prev && prev.taskId === taskId
          ? {
              ...prev,
              detail: {
                ...prev.detail,
                state: nextState,
                ...(scheduleReceipt !== undefined ? { schedule_receipt: scheduleReceipt } : {}),
              },
            }
          : prev,
      );
      onTaskObservedRef.current?.({
        taskId,
        state: nextState,
        ...(scheduleReceipt !== undefined ? { scheduleReceipt } : {}),
      });
    },
    [taskId],
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Dialog.Content
        material="panel"
        data-testid="reminder-detail-dialog"
        ref={popupRef}
        initialFocus={() => popupRef.current}
        showCloseButton={false}
        className="along-dialog-surface flex max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-2xl! flex-col gap-0 overflow-hidden! rounded-[24px] border border-border p-0 shadow-xl outline-none focus-visible:outline-none sm:max-h-[min(86dvh,760px)]"
      >
        {/* Dialog Header */}
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-separator/85 bg-(--along-sidebar) px-5 py-4 sm:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <span
              className="grid size-10 shrink-0 place-items-center rounded-2xl bg-(--along-selection) text-brand-ink shadow-2xs"
              aria-hidden="true"
            >
              {tab === 'events' ? (
                <History className="size-4.5" strokeWidth={1.9} />
              ) : (
                <Bell className="size-4.5" strokeWidth={1.9} />
              )}
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <Dialog.Title className="truncate font-mono text-base! font-semibold tabular-nums text-foreground">
                  {titleTime}
                </Dialog.Title>
                {currentState ? <TaskState state={currentState} /> : null}
              </div>
              <Dialog.Description className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                <Clock3 className="size-3 shrink-0" aria-hidden="true" />
                <span className="truncate">
                  {subtitleTz ? `${subtitleTz} · 冻结提醒` : `提醒 · ${taskId?.slice(0, 8) ?? ''}`}
                </span>
              </Dialog.Description>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {taskId ? (
              <button
                type="button"
                aria-label="刷新提醒详情与事件"
                title="刷新"
                disabled={loading || mutationBusy}
                onClick={() => setReloadNonce((n) => n + 1)}
                className="along-control inline-flex size-8 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
              >
                <RefreshCw
                  className={`size-4 ${loading ? 'along-spinner' : ''}`}
                  aria-hidden="true"
                />
              </button>
            ) : null}
            <Dialog.Close
              aria-label="关闭提醒详情"
              render={
                <Button
                  color="default"
                  variant="clear"
                  size="icon"
                  className="size-8 shrink-0 rounded-full"
                />
              }
            >
              <X className="size-4" aria-hidden="true" />
            </Dialog.Close>
          </div>
        </header>

        {/* Segmented 2-Tab Bar: Overview vs Event Ledger */}
        <div className="shrink-0 border-b border-separator/75 bg-surface px-5 py-3 sm:px-6">
          <div
            role="tablist"
            aria-label="提醒详情视图"
            className="grid grid-cols-2 rounded-full border border-separator/85 bg-muted/50 p-1"
          >
            {TABS.map(({ id, label, icon: Icon }) => {
              const active = tab === id;
              const eventCount =
                id === 'events' && loaded?.events.page ? loaded.events.page.items.length : null;
              return (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setTab(id)}
                  className={`along-control relative flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-full px-3 text-xs font-medium ${
                    active ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {active ? (
                    <motion.span
                      layoutId="along-reminder-panel-tab"
                      transition={reduced ? instant : pillSpring}
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 rounded-full border border-border/70 bg-surface shadow-xs"
                    />
                  ) : null}
                  <Icon className="relative z-10 size-3.5 shrink-0" aria-hidden="true" />
                  <span className="relative z-10">{label}</span>
                  {eventCount !== null ? (
                    <span
                      className={`relative z-10 rounded-full px-1.5 py-0.2 text-[10px] tabular-nums ${
                        active
                          ? 'bg-(--along-selection) text-brand-ink'
                          : 'bg-muted text-muted-foreground'
                      }`}
                    >
                      {eventCount}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>

        {/* Scrollable Panel Body — keep TaskContent mounted while switching to events tab
            so in-flight cancellation POSTs, uncertainty state, and idempotency keys survive. */}
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-5 sm:px-6">
          {!currentLoaded && loading ? (
            <div
              role="status"
              className="flex flex-col items-center justify-center gap-2.5 py-14 text-xs text-muted-foreground"
            >
              <LoaderCircle className="along-spinner size-5 text-brand-ink" aria-hidden="true" />
              <span>正在读取提醒详情与事件记录…</span>
            </div>
          ) : (
            <>
              <div className={tab === 'overview' ? 'along-panel-switch space-y-4' : 'hidden'}>
                {detailFailure ? (
                  <ResourceError error={detailFailure} returnTo={returnTo}>
                    <Button
                      type="button"
                      variant="glass"
                      color="default"
                      disabled={loading || mutationBusy}
                      onClick={() => setReloadNonce((n) => n + 1)}
                    >
                      重新读取提醒
                    </Button>
                  </ResourceError>
                ) : null}
                {activeVerified ? (
                  <TaskContent
                    key={activeVerified.detail.task_id}
                    task={activeVerified.detail}
                    meResult={activeVerified.me}
                    syncVersion={{
                      state: activeVerified.stateVersion,
                      me: activeVerified.meVersion,
                    }}
                    onStateChange={handleLocalStateChange}
                    onMutationBusyChange={handleMutationBusyChange}
                    compact
                  />
                ) : null}
              </div>
              {tab === 'events' ? (
                <div key="events" className="along-panel-switch">
                  {taskId && currentLoaded ? (
                    <TaskEvents
                      key={`${taskId}-${currentLoaded.generation}`}
                      taskId={taskId}
                      initial={currentLoaded.events}
                      returnTo={returnTo}
                      embedded
                    />
                  ) : null}
                </div>
              ) : null}
            </>
          )}
        </div>
      </Dialog.Content>
    </Dialog>
  );
}
