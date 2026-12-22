'use client';

import { useState } from 'react';
import { formatLocalTime } from '@/shared/format/local-time';
import { useHistoryPage } from '@/shared/http/use-page';
import { ReadControls } from '@/shared/ui/read-controls';
import {
  describeAuditEvent,
  filters,
  matchesAuditFilter,
  readAuditEvents,
  type Filter,
} from '../model/audit-events';

export function AccountAuditLog() {
  const [filter, setFilter] = useState<Filter>('全部');
  // The server cursor covers all categories. Changing filters must keep every loaded page.
  const { state, read } = useHistoryPage('account-audit', readAuditEvents);
  const visible = state.items.filter((event) => matchesAuditFilter(event, filter));
  return (
    <div className="space-y-4 wrap-anywhere">
      <div role="group" aria-label="事件类别" className="flex flex-wrap gap-1.5">
        {filters.map((label) => (
          <button
            key={label}
            type="button"
            aria-pressed={label === filter}
            onClick={() => setFilter(label)}
            className="along-control min-h-9 cursor-pointer rounded-full border border-separator px-3 text-xs font-medium text-secondary-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring aria-pressed:border-brand/30 aria-pressed:bg-(--along-selection) aria-pressed:text-brand-ink"
          >
            {label}
          </button>
        ))}
      </div>
      <p className="text-xs leading-5 text-muted-foreground">
        记录只追加，不可修改。仅展示脱敏摘要，不含 IP 地址、请求 ID 或原始元数据。
      </p>
      {visible.length ? (
        <ol className="along-settings-surface along-record-list px-4">
          {visible.map((item) => {
            const { title, outcome, detail } = describeAuditEvent(item);
            return (
              <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="type-title-sm">{title}</h3>
                    <span
                      className={`rounded-full px-2 py-0.5 text-xs font-medium ${item.outcome === 'succeeded' ? 'bg-(--along-selection) text-brand-ink' : 'bg-destructive/10 text-destructive'}`}
                    >
                      {outcome}
                    </span>
                  </div>
                  {detail && <p className="text-xs text-secondary-foreground">{detail}</p>}
                </div>
                <time
                  dateTime={item.recorded_at_utc}
                  className="text-xs tabular-nums text-muted-foreground"
                >
                  {formatLocalTime(item.recorded_at_utc)}
                </time>
              </li>
            );
          })}
        </ol>
      ) : state.loaded && !state.reading ? (
        <p
          role="status"
          className="rounded-xl bg-muted/40 p-4 text-center text-sm text-muted-foreground"
        >
          {state.nextCursor
            ? '已加载的记录中没有此类事件，可加载更多。'
            : '暂无符合条件的安全事件。'}
        </p>
      ) : null}
      <ReadControls state={state} read={read} label="审计记录" compact showRefresh={false} />
    </div>
  );
}
