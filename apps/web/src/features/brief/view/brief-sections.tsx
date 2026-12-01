'use client';

import { use } from 'react';
import Link from '@/shell/view/workspace-link';
import { CalendarDays, History, RefreshCw } from 'lucide-react';
import { Alert } from '@lorelum/lumen-ui/components/alert';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { SectionIcon } from '@/shared/ui/workspace-icons';
import { ErrorNotice } from '@/shared/ui/page';
import { ElapsedBasis } from '@/features/reminders/view/elapsed-basis';
import type { TodayWorkspace } from '../model/brief-server';

const helperClass = 'text-[13px] leading-5 text-muted-foreground';
const linkClass =
  'along-control inline-flex items-center gap-1 rounded-control text-[13px] leading-5 text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-lg:min-h-11';
const panelClass = 'along-workspace-card';

export function BriefSections({ workspace }: { workspace: TodayWorkspace }) {
  const response = use(workspace.result);
  if (!response.ok) {
    return (
      <ErrorNotice message={response.message}>
        <Link href={workspace.refreshHref} className={linkClass}>
          <RefreshCw className="size-3.5" aria-hidden="true" />
          重新读取简报
        </Link>
      </ErrorNotice>
    );
  }
  const { brief, groups } = response.data;
  return (
    <div className="min-w-0 space-y-5 [overflow-wrap:anywhere]">
      <header className="along-reveal">
        <div className="mb-3 flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-4">
            <SectionIcon icon={CalendarDays} className="size-9" />
            <h2 className="text-sm font-semibold">
              <time className="block tabular-nums" dateTime={brief.date}>
                {brief.date}
              </time>
              <span className="block text-xs font-normal text-secondary-foreground">
                {brief.timezone_id}
              </span>
            </h2>
          </div>
          <nav aria-label="简报操作" className="flex shrink-0 flex-wrap justify-end gap-2">
            <Link href={workspace.refreshHref} className={linkClass}>
              <RefreshCw className="size-4" aria-hidden="true" />
              刷新
            </Link>
            <Link href="/activity" className={linkClass}>
              <History className="size-4" aria-hidden="true" />
              活动记录
            </Link>
          </nav>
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
      {groups.map(({ id, title, href, items, empty }) => (
        <section key={id} aria-labelledby={`brief-${id}`} className="min-w-0">
          <div className="mb-3 flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-baseline gap-2">
              <h2
                id={`brief-${id}`}
                className="shrink-0 text-sm leading-5 font-semibold whitespace-nowrap"
              >
                {title}
              </h2>
              {id === 'approvals' && (
                <span className="text-xs text-muted-foreground tabular-nums">
                  {brief.summary.pending_count}
                </span>
              )}
            </div>
            {href && (
              <Link href={href} aria-label={`查看全部${title}`} className={`shrink-0 ${linkClass}`}>
                查看全部
              </Link>
            )}
          </div>
          {items.length === 0 ? (
            <p className={`along-workspace-card px-4 py-3 ${helperClass}`}>
              {id === 'approvals' ? '暂无待确认事项' : id === 'reminders' ? '暂无提醒' : empty}
            </p>
          ) : (
            <ul className={`${panelClass} divide-y divide-separator`}>
              {items.map((item) => (
                <li key={item.id} className="min-w-0 px-4 py-3">
                  <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1">
                    <div className="flex min-w-0 items-center gap-2">
                      {item.href ? (
                        <Link
                          href={item.href}
                          className="min-w-0 text-sm leading-5 font-medium hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-lg:inline-flex max-lg:min-h-11 max-lg:items-center"
                        >
                          {item.title}
                        </Link>
                      ) : (
                        <p className="text-sm leading-5 font-medium">{item.title}</p>
                      )}
                      {item.status && <Badge variant="glass">{item.status}</Badge>}
                    </div>
                    {item.time && (
                      <p className="font-mono text-[13px] leading-5 text-muted-foreground tabular-nums">
                        {item.time}
                      </p>
                    )}
                  </div>
                  {item.warning && <p className={`mt-1 ${helperClass}`}>{item.warning}</p>}
                  {item.frozenTimezone && (
                    <p className={`mt-1 ${helperClass}`}>冻结时区：{item.frozenTimezone}</p>
                  )}
                  <ElapsedBasis basis={item.timeBasis} className={`mt-1 ${helperClass}`} />
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}
      <Link href="/activity" className={linkClass}>
        已记录触发 <span className="font-semibold tabular-nums">{brief.summary.fired_count}</span>
      </Link>
    </div>
  );
}
