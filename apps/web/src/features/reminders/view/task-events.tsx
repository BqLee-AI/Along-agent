'use client';

import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  Clock3,
  History,
  RefreshCw,
  XCircle,
  type LucideIcon,
} from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { EmptyState } from '@/shared/ui/page';
import type { TaskEventItem } from '../model/types';
import { formatFrozenUtc, TaskEventsPageSchema, taskEventsRequest } from '../model/data';
import type { PageSnapshot } from '../model/data';
import { PageControls, ResourceError } from './resource-ui';
import { useReminderPages } from '../viewmodel/use-reminder-pages';

const eventIdentity = (event: TaskEventItem) => event.event_id;

const EVENT_META: Record<
  string,
  { label: string; icon: LucideIcon; tone: 'ok' | 'warn' | 'danger' | 'muted' }
> = {
  created: { label: '提醒已创建', icon: Bell, tone: 'ok' },
  scheduled: { label: '已排期', icon: CheckCircle2, tone: 'ok' },
  fired: { label: '已触发', icon: Clock3, tone: 'ok' },
  missed: { label: '已错过', icon: AlertTriangle, tone: 'danger' },
  cancel_requested: { label: '已申请取消', icon: AlertTriangle, tone: 'warn' },
  cancelled: { label: '已取消', icon: XCircle, tone: 'muted' },
  reconciliation_run: { label: '对账记录', icon: RefreshCw, tone: 'muted' },
};

function nodeClass(tone: 'ok' | 'warn' | 'danger' | 'muted') {
  if (tone === 'ok') return 'border-brand/35 bg-(--along-selection) text-brand-ink';
  if (tone === 'warn')
    return 'border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300';
  if (tone === 'danger') return 'border-red-500/40 bg-red-500/12 text-red-600 dark:text-red-400';
  return 'border-separator bg-muted text-muted-foreground';
}

export function TaskEvents({
  taskId,
  initial,
  returnTo,
  embedded = false,
}: {
  taskId: string;
  initial: PageSnapshot<TaskEventItem>;
  returnTo: string;
  embedded?: boolean;
}) {
  const { page, error, busy, load } = useReminderPages(
    taskEventsRequest(taskId),
    initial,
    TaskEventsPageSchema,
    eventIdentity,
  );
  return (
    <section
      className={
        embedded ? 'min-w-0 space-y-4' : 'min-w-0 space-y-5 border-t border-separator pt-6'
      }
      aria-labelledby="events-heading"
      aria-busy={busy}
    >
      {!embedded && (
        <div className="flex items-center justify-between gap-2">
          <h2
            id="events-heading"
            className="flex items-center gap-1.5 type-label-sm text-muted-foreground"
          >
            <History className="size-3.5 text-brand-ink" aria-hidden="true" />
            状态记录
          </h2>
          <span className="text-[11px] text-muted-foreground">仅记录已发生的系统步骤</span>
        </div>
      )}
      {embedded && (
        <h2 id="events-heading" className="sr-only">
          提醒事件记录
        </h2>
      )}
      {page?.items.length === 0 ? (
        <EmptyState title="此提醒尚无事件记录" description="本次读取暂未查到事件。" />
      ) : null}
      {!page && !error ? (
        <Button variant="glass" color="default" disabled={busy} onClick={() => void load()}>
          {busy ? '正在读取…' : '读取此任务事件'}
        </Button>
      ) : null}
      {page && page.items.length > 0 ? (
        <ol className="along-stagger relative min-w-0 before:pointer-events-none before:absolute before:bottom-4 before:start-[13px] before:top-4 before:w-px before:bg-separator">
          {page.items.map((event) => {
            const meta = EVENT_META[event.type] ?? {
              label: event.type,
              icon: History,
              tone: 'muted' as const,
            };
            const Icon = meta.icon;
            return (
              <li
                key={event.event_id}
                className="relative flex min-w-0 gap-3 pb-3.5 last:pb-0 [overflow-wrap:anywhere]"
              >
                <span
                  className={`relative z-10 mt-1 grid size-7 shrink-0 place-items-center rounded-full border shadow-2xs ${nodeClass(meta.tone)}`}
                  aria-hidden="true"
                >
                  <Icon className="size-3.5" strokeWidth={2} />
                </span>
                <div className="min-w-0 flex-1 rounded-2xl border border-separator/85 bg-surface px-3.5 py-2.5 shadow-2xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold text-foreground">{meta.label}</h3>
                    <time
                      className="font-mono text-[11px] tabular-nums text-muted-foreground"
                      dateTime={event.recorded_at_utc}
                    >
                      {formatFrozenUtc(event.recorded_at_utc)}
                    </time>
                  </div>
                  <details className="along-disclosure mt-1.5 text-[11px] text-muted-foreground">
                    <summary className="cursor-pointer py-0.5">技术信息</summary>
                    <dl className="mt-1 space-y-0.5 font-mono text-[11px]">
                      <div>
                        <dt className="inline text-muted-foreground">type: </dt>
                        <dd className="inline">{event.type}</dd>
                      </div>
                      {event.evidence_ref ? (
                        <div>
                          <dt className="inline text-muted-foreground">evidence: </dt>
                          <dd className="inline select-text">{event.evidence_ref}</dd>
                        </div>
                      ) : null}
                      <div>
                        <dt className="inline text-muted-foreground">event_id: </dt>
                        <dd className="inline select-text">{event.event_id}</dd>
                      </div>
                      <div>
                        <dt className="inline text-muted-foreground">state_version: </dt>
                        <dd className="inline">{event.state_version}</dd>
                      </div>
                    </dl>
                  </details>
                </div>
              </li>
            );
          })}
        </ol>
      ) : null}
      {error ? (
        <ResourceError error={error} returnTo={returnTo}>
          <Button variant="glass" color="default" disabled={busy} onClick={() => void load()}>
            {busy ? '正在读取…' : '重新读取未成功事件页'}
          </Button>
        </ResourceError>
      ) : null}
      {page ? (
        <PageControls
          count={page.items.length}
          nextCursor={page.next_cursor}
          busy={busy}
          load={load}
          noun="事件"
        />
      ) : null}
    </section>
  );
}
