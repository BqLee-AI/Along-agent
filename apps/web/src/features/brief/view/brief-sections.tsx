'use client';

import { use, type ReactNode } from 'react';
import Link from '@/shell/view/workspace-link';
import { Activity, Bell, CalendarDays, ChevronRight, Clock, RefreshCw } from 'lucide-react';
import { Alert } from '@lorelum/lumen-ui/components/alert';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { ErrorNotice } from '@/shared/ui/page';
import { ElapsedBasis } from '@/features/reminders/view/elapsed-basis';
import type { TodayWorkspace } from '../model/brief-server';

const helperClass = 'text-xs leading-5 text-muted-foreground';
const linkClass =
  'along-control inline-flex items-center gap-1 rounded-full text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring';

export function BriefSections({
  workspace,
  digest,
}: {
  workspace: TodayWorkspace;
  digest?: ReactNode;
}) {
  const response = use(workspace.result);
  if (!response.ok) {
    return (
      <div className="min-w-0 space-y-5 [overflow-wrap:anywhere]">
        <ErrorNotice message={response.message}>
          <Link href={workspace.refreshHref} className={linkClass}>
            <RefreshCw className="size-3.5" aria-hidden="true" />
            重新读取简报
          </Link>
        </ErrorNotice>
        {digest}
      </div>
    );
  }
  const { brief, groups } = response.data;
  const remindersGroup = groups.find((g) => g.id === 'reminders');
  const reminderCount = remindersGroup?.items.length ?? 0;

  return (
    <div className="along-stagger min-w-0 space-y-5 [overflow-wrap:anywhere]">
      {/* Elevated Date + 3-KPI Visual Summary Hero */}
      <header className="along-account-hero overflow-hidden rounded-[22px] border border-border/75 p-4.5">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <span
              className="grid size-10 shrink-0 place-items-center rounded-2xl bg-brand text-primary-foreground shadow-xs"
              aria-hidden="true"
            >
              <CalendarDays className="size-5" strokeWidth={1.9} />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="type-title-md tabular-nums text-foreground">
                  <time dateTime={brief.date}>{brief.date}</time>
                </h2>
                <span className="rounded-full bg-surface/85 px-2 py-0.5 text-[11px] font-medium text-secondary-foreground shadow-2xs">
                  {brief.timezone_id}
                </span>
              </div>
            </div>
          </div>

          <nav aria-label="简报操作" className="shrink-0">
            <Link
              href={workspace.refreshHref}
              aria-label="刷新简报"
              title="刷新简报"
              className="along-control inline-flex size-8 items-center justify-center rounded-full border border-separator/80 bg-surface/90 text-muted-foreground shadow-2xs hover:border-brand/40 hover:text-foreground"
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
            </Link>
          </nav>
        </div>

        {/* 2 visual KPI tiles */}
        <div className="mt-4 grid grid-cols-2 gap-2.5">
          <Link
            href="/tasks"
            className="along-card-interactive rounded-2xl border border-separator/75 bg-surface/85 px-3.5 py-2.5 hover:bg-surface"
          >
            <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <Bell className="size-3 text-brand-ink" aria-hidden="true" />
              今日提醒
            </span>
            <span className="mt-1 block text-lg font-semibold tabular-nums text-foreground">
              {reminderCount}
            </span>
          </Link>

          <Link
            href="/tasks?status=fired"
            className="along-card-interactive rounded-2xl border border-separator/75 bg-surface/85 px-3.5 py-2.5 hover:bg-surface"
          >
            <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <Activity className="size-3 text-muted-foreground" aria-hidden="true" />
              已记录触发
            </span>
            <span className="mt-1 block text-lg font-semibold tabular-nums text-foreground">
              {brief.summary.fired_count}
            </span>
          </Link>
        </div>
      </header>

      {brief.meta.timezone_note && (
        <Alert variant="glass">
          <Alert.Content>{brief.meta.timezone_note}</Alert.Content>
        </Alert>
      )}
      {brief.meta.brief_state === 'stale' && (
        <Alert color="warning" variant="glass" className="along-feedback">
          <Alert.Content>
            <Alert.Title>简报可能过期</Alert.Title>
            <Alert.Description className={helperClass}>
              <p>显示上次读取的记录，请刷新。</p>
              {brief.meta.stale_reason && <p className="mt-1">{brief.meta.stale_reason}</p>}
            </Alert.Description>
          </Alert.Content>
        </Alert>
      )}

      {digest}

      {groups.map(({ id, title, href, items, empty }) => (
        <section key={id} aria-labelledby={`brief-${id}`} className="min-w-0 space-y-2.5">
          <div className="flex items-center justify-between gap-2 px-0.5">
            <div className="flex min-w-0 items-center gap-2">
              <h2
                id={`brief-${id}`}
                className="type-label-sm shrink-0 tracking-wide text-muted-foreground"
              >
                {title}
              </h2>
            </div>
            {href && (
              <Link href={href} aria-label={`查看全部${title}`} className={`shrink-0 ${linkClass}`}>
                查看全部
                <ChevronRight className="size-3" aria-hidden="true" />
              </Link>
            )}
          </div>

          {items.length === 0 ? (
            <div className="flex items-center gap-2.5 rounded-2xl border border-dashed border-separator/90 bg-muted/20 px-4 py-3 text-xs text-muted-foreground">
              <span className="size-1.5 rounded-full bg-muted-foreground/40" aria-hidden="true" />
              {id === 'reminders' ? '暂无今日提醒' : empty}
            </div>
          ) : (
            <ul className="overflow-hidden rounded-[20px] border border-separator/90 bg-surface shadow-2xs divide-y divide-separator/70">
              {items.map((item) => (
                <li key={item.id} className="min-w-0 px-4 py-3 transition-colors hover:bg-muted/25">
                  <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="size-2 shrink-0 rounded-full bg-brand" aria-hidden="true" />
                      {item.href ? (
                        <Link
                          href={item.href}
                          className="type-title-sm min-w-0 text-foreground hover:text-brand-ink hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                        >
                          {item.title}
                        </Link>
                      ) : (
                        <p className="type-title-sm text-foreground">{item.title}</p>
                      )}
                      {item.status && <Badge variant="glass">{item.status}</Badge>}
                      {item.seriesId && <Badge variant="glass">重复提醒</Badge>}
                    </div>
                    {item.time && (
                      <p className="inline-flex items-center gap-1 text-xs tabular-nums text-muted-foreground">
                        <Clock className="size-3" aria-hidden="true" />
                        {item.time}
                      </p>
                    )}
                  </div>
                  {item.warning && <p className={`mt-1 pl-4 ${helperClass}`}>{item.warning}</p>}
                  {item.frozenTimezone && (
                    <p className={`mt-1 pl-4 ${helperClass}`}>冻结时区：{item.frozenTimezone}</p>
                  )}
                  <ElapsedBasis basis={item.timeBasis} className={`mt-1 pl-4 ${helperClass}`} />
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}
    </div>
  );
}
