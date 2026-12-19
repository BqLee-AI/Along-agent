import { useState } from 'react';
import { motion } from 'motion/react';
import {
  Bell,
  CheckCircle2,
  ChevronDown,
  Clock,
  Compass,
  Download,
  Eye,
  Layers,
  Send,
  ShieldCheck,
  Sparkles,
  type LucideIcon,
} from 'lucide-react';
import type { ActivityEntry, ActivityStatus, Oversight } from '@along/contracts';
import Link from '@/shell/view/workspace-link';
import { safeReturnTo } from '@/shared/session/navigation';
import { standingReasonLabel } from '@/features/standing-tasks/viewmodel/run-reason';
import { instant, pillSpring, useReducedContentMotion } from '@/shared/ui/content-motion';
import { ErrorNotice } from '@/shared/ui/page';
import { activityBadge, categories, timelineItems, utcTime } from '../viewmodel/presentation';
import type { ActivityFilter } from '../viewmodel/presentation';

const filters = Object.keys(categories) as ActivityFilter[];
const timeClass = 'text-[11px] text-muted-foreground tabular-nums';
const recordLinkClass =
  'inline-flex items-center gap-1.5 text-foreground underline decoration-separator underline-offset-4 hover:text-brand-ink hover:decoration-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring';
// Only a canonical draft attachment may bypass the workspace navigation allowlist.
const draftPath =
  /^\/api\/v1\/proactive-service\/matters\/[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\/drafts\/([1-9][0-9]{0,9})$/;

const standingChannels = { conversation: '会话草稿', brief: '晚报', wechat: '微信' };

const categoryIcons: Record<ActivityEntry['category'], LucideIcon> = {
  reminder: Bell,
  approval: ShieldCheck,
  proactive: Sparkles,
  quiet: Eye,
  standing: Clock,
  delivery: Send,
};

const filterIcons: Record<ActivityFilter, LucideIcon> = {
  all: Layers,
  ...categoryIcons,
};

function statusTone(status: ActivityStatus): 'ok' | 'warn' | 'danger' | 'muted' {
  if (
    status === 'approved' ||
    status === 'accepted' ||
    status === 'received' ||
    status === 'checked' ||
    status === 'draft'
  )
    return 'ok';
  if (
    status === 'pending' ||
    status === 'queued' ||
    status === 'running' ||
    status === 'sending' ||
    status === 'unknown'
  )
    return 'warn';
  if (
    status === 'failed' ||
    status === 'rejected' ||
    status === 'revoked' ||
    status === 'blocked' ||
    status === 'budget' ||
    status === 'interrupted' ||
    status === 'missed'
  )
    return 'danger';
  return 'muted';
}

function statusPillClass(status: ActivityStatus): string {
  const tone = statusTone(status);
  if (tone === 'ok') return 'bg-(--along-selection) text-brand-ink';
  if (tone === 'warn')
    return 'border border-amber-500/30 bg-amber-500/12 text-amber-800 dark:text-amber-200';
  if (tone === 'danger')
    return 'border border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300';
  return 'bg-muted/75 text-muted-foreground';
}

function nodeRingClass(status: ActivityStatus): string {
  const tone = statusTone(status);
  if (tone === 'ok') return 'border-brand/35 bg-(--along-selection) text-brand-ink';
  if (tone === 'warn')
    return 'border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300';
  if (tone === 'danger') return 'border-red-500/40 bg-red-500/12 text-red-600 dark:text-red-400';
  return 'border-separator bg-muted text-muted-foreground';
}

function StandingFacts({ entry }: { entry: ActivityEntry }) {
  const { standingRun, standingDelivery } = entry;
  const factsClass = 'mt-1.5 space-y-0.5 text-xs text-muted-foreground';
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

function TimelineRecord({ entry, nested = false }: { entry: ActivityEntry; nested?: boolean }) {
  const masked = entry.status === 'revoked' || entry.status === 'unverifiable';
  const target = masked ? null : entry.href;
  const draft = target && draftPath.exec(target);
  const downloadHref = draft && Number(draft[1]) <= 2_147_483_647 ? draft[0] : null;
  const href = target && !downloadHref ? safeReturnTo(target) : null;
  const Icon = categoryIcons[entry.category];

  if (nested) {
    return (
      <div className="px-3.5 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="text-[11px] font-medium text-muted-foreground">
              {categories[entry.category]}
            </span>
            <span
              className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${statusPillClass(entry.status)}`}
            >
              {activityBadge(entry)}
            </span>
          </div>
          <time dateTime={entry.recordedAt} className={timeClass}>
            {utcTime(entry.recordedAt)}
          </time>
        </div>
        <p className="mt-1 text-xs font-medium text-foreground">
          {downloadHref ? (
            <a href={downloadHref} download className={recordLinkClass}>
              <Download className="size-3 shrink-0" aria-hidden="true" />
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
          <p className="mt-1 text-xs whitespace-pre-wrap text-muted-foreground">{entry.detail}</p>
        )}
      </div>
    );
  }

  return (
    <div className="relative flex gap-3 pb-4 last:pb-0">
      {/* Semantic node on the vertical timeline spine */}
      <span
        className={`relative z-10 mt-1 grid size-7 shrink-0 place-items-center rounded-full border shadow-2xs ${nodeRingClass(entry.status)}`}
        aria-hidden="true"
      >
        <Icon className="size-3.5" strokeWidth={2} />
      </span>

      {/* Event bubble card */}
      <div className="along-card-interactive min-w-0 flex-1 rounded-2xl border border-separator/85 bg-surface px-4 py-3 shadow-2xs">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="text-[11px] font-medium text-muted-foreground">
              {categories[entry.category]}
            </span>
            <span
              className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium ${statusPillClass(entry.status)}`}
            >
              {activityBadge(entry)}
            </span>
          </div>
          <time dateTime={entry.recordedAt} className={timeClass}>
            {utcTime(entry.recordedAt)}
          </time>
        </div>

        <p className="type-title-sm mt-1.5 text-foreground">
          {downloadHref ? (
            <a href={downloadHref} download className={recordLinkClass}>
              <Download className="size-3.5 shrink-0 text-brand-ink" aria-hidden="true" />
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
          <p className="mt-1.5 text-xs leading-5 whitespace-pre-wrap text-muted-foreground">
            {entry.detail}
          </p>
        )}
      </div>
    </div>
  );
}

function QuietRun({ entries }: { entries: ActivityEntry[] }) {
  const first = entries[0]!;
  if (entries.length === 1) return <TimelineRecord entry={first} />;
  const last = entries[entries.length - 1]!;
  return (
    <div className="relative flex gap-3 pb-4 last:pb-0">
      <span
        className="relative z-10 mt-1 grid size-7 shrink-0 place-items-center rounded-full border border-separator bg-muted text-muted-foreground shadow-2xs"
        aria-hidden="true"
      >
        <CheckCircle2 className="size-3.5" strokeWidth={2} />
      </span>

      <details className="along-disclosure group min-w-0 flex-1 overflow-hidden rounded-2xl border border-separator/85 bg-muted/25 shadow-2xs">
        <summary className="flex min-h-11 cursor-pointer items-center justify-between gap-3 px-4 py-2.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
          <span className="min-w-0">
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="type-title-sm text-foreground">
                静默巡检 · 连续 {entries.length} 次核对
              </span>
              <span className="rounded-full bg-(--along-selection)/80 px-2 py-0.5 text-[10px] font-medium text-brand-ink">
                已核对，无需打扰
              </span>
            </span>
            <span className={`mt-0.5 block ${timeClass}`}>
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
        <ol className="divide-y divide-separator/70 border-t border-separator/75 bg-surface/85">
          {entries.map((entry) => (
            <li key={entry.id}>
              <TimelineRecord entry={entry} nested />
            </li>
          ))}
        </ol>
      </details>
    </div>
  );
}

function RepeatRun({ entries }: { entries: ActivityEntry[] }) {
  const first = entries[0]!;
  if (entries.length === 1) return <TimelineRecord entry={first} />;
  const last = entries[entries.length - 1]!;
  const sameLabel = entries.every((entry) => entry.label === first.label);
  const summaryTitle = sameLabel
    ? `${first.label} · 连续 ${entries.length} 次`
    : `主动核对重试 · 连续 ${entries.length} 次未完成/暂不可核验`;
  const Icon = categoryIcons[first.category];
  return (
    <div className="relative flex gap-3 pb-4 last:pb-0">
      <span
        className={`relative z-10 mt-1 grid size-7 shrink-0 place-items-center rounded-full border shadow-2xs ${nodeRingClass(first.status)}`}
        aria-hidden="true"
      >
        <Icon className="size-3.5" strokeWidth={2} />
      </span>

      <details className="along-disclosure group min-w-0 flex-1 overflow-hidden rounded-2xl border border-separator/85 bg-surface/90 shadow-2xs">
        <summary className="flex min-h-11 cursor-pointer items-center justify-between gap-3 px-4 py-2.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
          <span className="min-w-0">
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="type-title-sm text-foreground">{summaryTitle}</span>
              <span
                className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium ${statusPillClass(first.status)}`}
              >
                {activityBadge(first)}
              </span>
            </span>
            <span className={`mt-0.5 block ${timeClass}`}>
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
        <ol className="divide-y divide-separator/70 border-t border-separator/75 bg-surface/85">
          {entries.map((entry) => (
            <li key={entry.id}>
              <TimelineRecord entry={entry} nested />
            </li>
          ))}
        </ol>
      </details>
    </div>
  );
}

const DEFAULT_VISIBLE_ITEMS = 10;

export function ActivityTimeline({ timeline }: { timeline: Oversight['timeline'] }) {
  const [filter, setFilter] = useState<ActivityFilter>('all');
  const [expanded, setExpanded] = useState(false);
  const reduced = useReducedContentMotion();
  const items = timelineItems(timeline.entries, filter);
  const visibleItems = expanded ? items : items.slice(0, DEFAULT_VISIBLE_ITEMS);
  const hiddenCount = Math.max(0, items.length - visibleItems.length);
  const unavailable = timeline.unavailable.length > 0;

  return (
    <section aria-labelledby="activity-timeline-title" className="space-y-3.5">
      <header className="flex flex-wrap items-baseline justify-between gap-2 px-0.5">
        <h2
          id="activity-timeline-title"
          className="type-label-sm tracking-wide text-muted-foreground"
        >
          行迹时间线
        </h2>
      </header>

      {/* Unified single-row icon dock (no multi-row tag wrap) */}
      <div
        role="group"
        aria-label="行迹筛选"
        className="flex items-center gap-0.5 overflow-x-auto rounded-2xl border border-separator/85 bg-muted/45 p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {filters.map((key) => {
          const active = filter === key;
          const Icon = filterIcons[key];
          return (
            <button
              key={key}
              type="button"
              aria-pressed={active}
              onClick={() => {
                setFilter(key);
                setExpanded(false);
              }}
              className={`along-control relative inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-xl px-2.5 text-xs font-medium whitespace-nowrap ${
                active ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {active && (
                <motion.span
                  layoutId="along-activity-filter-pill"
                  transition={reduced ? instant : pillSpring}
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 rounded-xl border border-border/70 bg-surface shadow-2xs"
                />
              )}
              <Icon
                className={`relative z-10 size-3.5 shrink-0 ${active ? 'text-brand-ink' : 'opacity-65'}`}
                aria-hidden="true"
              />
              <span className="relative z-10">{categories[key]}</span>
            </button>
          );
        })}
      </div>

      {unavailable && (
        <ErrorNotice
          message={`以下行迹暂不可读取：${timeline.unavailable.join('、')}。已核验的记录仍会显示。`}
        />
      )}

      {items.length > 0 ? (
        <div className="space-y-3">
          <ol
            key={filter}
            className="along-panel-switch along-stagger relative before:pointer-events-none before:absolute before:bottom-4 before:start-[13px] before:top-4 before:w-px before:bg-separator"
            aria-label="活动记录"
          >
            {visibleItems.map((item) =>
              'quiet' in item ? (
                <li key={item.quiet[0]!.id}>
                  <QuietRun entries={item.quiet} />
                </li>
              ) : 'repeat' in item ? (
                <li key={item.repeat[0]!.id}>
                  <RepeatRun entries={item.repeat} />
                </li>
              ) : (
                <li key={item.id}>
                  <TimelineRecord entry={item} />
                </li>
              ),
            )}
          </ol>
          {hiddenCount > 0 || (expanded && items.length > DEFAULT_VISIBLE_ITEMS) ? (
            <div className="flex justify-center">
              <button
                type="button"
                onClick={() => setExpanded((prev) => !prev)}
                className="along-control inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-separator/85 bg-surface px-4 text-xs font-medium text-muted-foreground shadow-2xs hover:border-brand/40 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
              >
                <ChevronDown
                  className={`size-3.5 transition-transform ${expanded ? 'rotate-180' : ''}`}
                  aria-hidden="true"
                />
                {expanded ? '收起较早记录' : `展开其余 ${hiddenCount} 条记录`}
              </button>
            </div>
          ) : null}
        </div>
      ) : (
        /* Calm visual empty illustration */
        <div
          key={filter}
          className="along-panel-switch flex flex-col items-center justify-center rounded-[22px] border border-dashed border-border/85 bg-muted/20 px-6 py-8 text-center"
        >
          <div
            className="relative grid size-14 place-items-center rounded-full bg-(--along-selection)/45"
            aria-hidden="true"
          >
            <div className="grid size-10 place-items-center rounded-full bg-surface text-brand-ink shadow-2xs">
              <Compass className="size-5" strokeWidth={1.8} />
            </div>
          </div>
          <p className="mt-3 text-xs font-medium text-muted-foreground" role="status">
            {unavailable
              ? '目前没有可显示的已核验记录。'
              : filter === 'all'
                ? '暂无活动记录。'
                : '这个分类暂无活动记录。'}
          </p>
        </div>
      )}
    </section>
  );
}
