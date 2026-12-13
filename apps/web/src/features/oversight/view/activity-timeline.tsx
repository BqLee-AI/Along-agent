import { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import type { ActivityEntry, Oversight } from '@along/contracts';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { Button } from '@lorelum/lumen-ui/components/button';
import Link from '@/shell/view/workspace-link';
import { safeReturnTo } from '@/shared/session/navigation';
import { standingReasonLabel } from '@/features/standing-tasks/viewmodel/run-reason';
import { ErrorNotice } from '@/shared/ui/page';
import { activityBadge, categories, timelineItems, utcTime } from '../viewmodel/presentation';
import type { ActivityFilter } from '../viewmodel/presentation';

const filters = Object.keys(categories) as ActivityFilter[];
const timeClass = 'type-label-sm text-muted-foreground tabular-nums';
const recordLinkClass =
  'inline-flex min-h-8 items-center rounded-control underline decoration-separator underline-offset-4 hover:decoration-current focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-lg:min-h-11';
// Only a canonical draft attachment may bypass the workspace navigation allowlist.
const draftPath =
  /^\/api\/v1\/proactive-service\/matters\/[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\/drafts\/([1-9][0-9]{0,9})$/;

const standingChannels = { conversation: '会话草稿', brief: '晚报', wechat: '微信' };

function StandingFacts({ entry }: { entry: ActivityEntry }) {
  const { standingRun, standingDelivery } = entry;
  const factsClass = 'type-body-sm text-muted-foreground';
  if (standingRun)
    return (
      <div className={factsClass}>
        {standingRun.slotAt && standingRun.slotDisplay && (
          <p>
            触发槽位：<time dateTime={standingRun.slotAt}>{standingRun.slotDisplay}</time>
          </p>
        )}
        {standingRun.startedAt !== entry.recordedAt && (
          <p>
            运行记录起点：
            <time dateTime={standingRun.startedAt}>{utcTime(standingRun.startedAt)}</time>
          </p>
        )}
        {standingRun.reason && <p>{standingReasonLabel(standingRun.reason, 'run')}</p>}
      </div>
    );
  if (standingDelivery)
    return (
      <div className={factsClass}>
        <p>
          {standingChannels[standingDelivery.channel]} · 计划投递：
          <time dateTime={standingDelivery.dueAt}>{utcTime(standingDelivery.dueAt)}</time>
        </p>
        {standingDelivery.permittedAt && (
          <p>
            获准发送：
            <time dateTime={standingDelivery.permittedAt}>
              {utcTime(standingDelivery.permittedAt)}
            </time>
          </p>
        )}
        {standingDelivery.reason && (
          <p>{standingReasonLabel(standingDelivery.reason, 'delivery')}</p>
        )}
      </div>
    );
  return null;
}

function TimelineRecord({ entry }: { entry: ActivityEntry }) {
  const masked = entry.status === 'revoked' || entry.status === 'unverifiable';
  const target = masked ? null : entry.href;
  const draft = target && draftPath.exec(target);
  const downloadHref = draft && Number(draft[1]) <= 2_147_483_647 ? draft[0] : null;
  const href = target && !downloadHref ? safeReturnTo(target) : null;
  return (
    <div className="px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="type-label-sm text-muted-foreground">{categories[entry.category]}</span>
          <Badge variant="glass">{activityBadge(entry)}</Badge>
        </div>
        <time dateTime={entry.recordedAt} className={timeClass}>
          {utcTime(entry.recordedAt)}
        </time>
      </div>
      <p className="type-title-sm mt-1">
        {downloadHref ? (
          <a href={downloadHref} download className={recordLinkClass}>
            {entry.label}
          </a>
        ) : href && href !== '/' ? (
          <Link href={href} prefetch={false} className={recordLinkClass}>
            {entry.label}
          </Link>
        ) : (
          entry.label
        )}
      </p>
      {!masked && <StandingFacts entry={entry} />}
      {!masked && entry.detail && (
        <p className="type-body-sm whitespace-pre-wrap text-muted-foreground">{entry.detail}</p>
      )}
    </div>
  );
}

function QuietRun({ entries }: { entries: ActivityEntry[] }) {
  const first = entries[0]!;
  if (entries.length === 1) return <TimelineRecord entry={first} />;
  const last = entries[entries.length - 1]!;
  return (
    <details className="along-disclosure group">
      <summary className="flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-control px-4 py-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
        <span className="min-w-0">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="type-title-sm">静默巡检 · 连续 {entries.length} 次核对</span>
            <Badge variant="glass">已核对，无需打扰</Badge>
          </span>
          <span className={`mt-1 block ${timeClass}`}>
            <time dateTime={last.recordedAt}>{utcTime(last.recordedAt)}</time>
            {' – '}
            <time dateTime={first.recordedAt}>{utcTime(first.recordedAt)}</time>
          </span>
        </span>
        <ChevronDown
          className="size-4 shrink-0 text-muted-foreground group-open:rotate-180 motion-safe:transition-transform"
          aria-hidden="true"
        />
      </summary>
      <ol className="divide-y divide-separator border-t border-separator pl-4">
        {entries.map((entry) => (
          <li key={entry.id}>
            <TimelineRecord entry={entry} />
          </li>
        ))}
      </ol>
    </details>
  );
}

export function ActivityTimeline({ timeline }: { timeline: Oversight['timeline'] }) {
  const [filter, setFilter] = useState<ActivityFilter>('all');
  const items = timelineItems(timeline.entries, filter);
  const unavailable = timeline.unavailable.length > 0;
  return (
    <section aria-labelledby="activity-timeline-title" className="space-y-3">
      <header>
        <h2 id="activity-timeline-title" className="type-title-md">
          行迹
        </h2>
        <p className="type-body-sm mt-1 text-muted-foreground">
          最近的后台事实，按记录时间排列。通道受理不等于接收端实收。
        </p>
      </header>
      <div role="group" aria-label="行迹筛选" className="flex flex-wrap gap-1">
        {filters.map((key) => (
          <Button
            key={key}
            type="button"
            color="default"
            variant={filter === key ? 'glass' : 'clear'}
            aria-pressed={filter === key}
            className="min-h-11"
            onClick={() => setFilter(key)}
          >
            {categories[key]}
          </Button>
        ))}
      </div>
      {unavailable && (
        <ErrorNotice
          message={`以下行迹暂不可读取：${timeline.unavailable.join('、')}。已核验的记录仍会显示。`}
        />
      )}
      {items.length > 0 ? (
        <ol className="along-workspace-card divide-y divide-separator" aria-label="活动记录">
          {items.map((item) =>
            'quiet' in item ? (
              <li key={item.quiet[0]!.id}>
                <QuietRun entries={item.quiet} />
              </li>
            ) : (
              <li key={item.id}>
                <TimelineRecord entry={item} />
              </li>
            ),
          )}
        </ol>
      ) : (
        <p
          className="along-workspace-card type-body-sm px-4 py-3 text-muted-foreground"
          role="status"
        >
          {unavailable
            ? '目前没有可显示的已核验记录。'
            : filter === 'all'
              ? '暂无活动记录。'
              : '这个分类暂无活动记录。'}
        </p>
      )}
    </section>
  );
}
