'use client';

import Link from '@/shell/view/workspace-link';
import { Button } from '@lorelum/lumen-ui/components/button';
import {
  ArrowUpRight,
  CheckCircle2,
  ClipboardCheck,
  Clock3,
  History,
  RefreshCw,
  XCircle,
  type LucideIcon,
} from 'lucide-react';
import { ErrorNotice } from '@/shared/ui/page';
import { approvalStatusLabels } from '../model/approval';
import { useApprovalList } from '../viewmodel/use-approval-list';
import type { ApprovalListProps } from '../viewmodel/use-approval-list';

function statusVisual(status: string): { icon: LucideIcon; ring: string; pill: string } {
  if (status === 'pending') {
    return {
      icon: Clock3,
      ring: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
      pill: 'border border-amber-500/30 bg-amber-500/12 text-amber-800 dark:text-amber-200',
    };
  }
  if (status === 'consumed') {
    return {
      icon: CheckCircle2,
      ring: 'bg-(--along-selection) text-brand-ink',
      pill: 'bg-(--along-selection) text-brand-ink',
    };
  }
  if (status === 'rejected') {
    return {
      icon: XCircle,
      ring: 'bg-red-500/12 text-red-600 dark:text-red-400',
      pill: 'border border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300',
    };
  }
  return {
    icon: History,
    ring: 'bg-muted text-muted-foreground',
    pill: 'bg-muted/80 text-muted-foreground',
  };
}

export default function ApprovalList(props: ApprovalListProps) {
  const { status } = props;
  const { state, readError, load } = useApprovalList(props);
  return (
    <div className="min-w-0 space-y-4" aria-busy={state.reading}>
      {/* Compact live summary strip + icon refresh */}
      <div className="flex items-center justify-between gap-2 px-0.5">
        <p className="text-xs text-muted-foreground" role="status" aria-atomic="true">
          {state.reading ? (
            '正在同步提醒提议…'
          ) : (
            <>
              <span className="font-medium tabular-nums text-foreground">{state.items.length}</span>{' '}
              条{approvalStatusLabels[status]}
              {state.loaded ? (state.nextCursor ? ' · 仍有更多' : ' · 已全部加载') : ''}
            </>
          )}
        </p>
        <button
          type="button"
          aria-label="重新读取首批"
          title="刷新提议"
          disabled={state.reading}
          onClick={() => void load(true)}
          className="along-control inline-flex size-7 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
        >
          <RefreshCw
            className={`size-3.5 ${state.reading ? 'along-spinner' : ''}`}
            aria-hidden="true"
          />
        </button>
      </div>

      {state.items.length ? (
        <ul className="along-stagger space-y-2.5">
          {state.items.map((item) => {
            const visual = statusVisual(item.status);
            const Icon = visual.icon;
            const statusLabel =
              approvalStatusLabels[item.status as keyof typeof approvalStatusLabels] ?? item.status;
            return (
              <li key={item.approval_id} className="min-w-0">
                <article className="along-card-interactive group relative rounded-[20px] border border-separator/90 bg-surface p-4 shadow-2xs">
                  <div className="flex min-w-0 items-start gap-3">
                    <span
                      className={`mt-0.5 grid size-9 shrink-0 place-items-center rounded-xl ${visual.ring}`}
                      aria-hidden="true"
                    >
                      <Icon className="size-4" strokeWidth={1.9} />
                    </span>

                    <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <h3 className="min-w-0 text-sm font-semibold leading-5 text-foreground">
                          <Link
                            className="text-foreground hover:text-brand-ink focus-visible:outline-none after:absolute after:inset-0 after:rounded-[20px] focus-visible:after:ring-2 focus-visible:after:ring-ring"
                            href={`/approvals/${item.approval_id}`}
                          >
                            {item.title}
                          </Link>
                        </h3>
                        <span
                          className={`inline-flex shrink-0 items-center rounded-full px-2.5 py-0.5 text-[11px] font-medium ${visual.pill}`}
                        >
                          {statusLabel}
                        </span>
                      </div>

                      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-separator/65 pt-2.5 text-[11px] text-muted-foreground">
                        <span className="inline-flex items-center gap-1 tabular-nums">
                          <Clock3 className="size-3 shrink-0" aria-hidden="true" />
                          有效期至 <time dateTime={item.expires_at}>{item.expires_at}</time>
                        </span>
                        <span className="inline-flex items-center gap-0.5 font-medium text-brand-ink transition-transform duration-150 group-hover:translate-x-0.5">
                          审阅提议
                          <ArrowUpRight className="size-3.5" aria-hidden="true" />
                        </span>
                      </div>
                    </div>
                  </div>
                </article>
              </li>
            );
          })}
        </ul>
      ) : state.loaded ? (
        <div className="along-panel-switch flex flex-col items-center justify-center rounded-[22px] border border-dashed border-border/85 bg-muted/20 px-6 py-10 text-center">
          <div
            className="grid size-14 place-items-center rounded-full bg-(--along-selection)/45"
            aria-hidden="true"
          >
            <div className="grid size-10 place-items-center rounded-full bg-surface text-brand-ink shadow-2xs">
              <ClipboardCheck className="size-5" strokeWidth={1.8} />
            </div>
          </div>
          <p className="mt-3 text-xs font-medium text-foreground">
            {status === 'pending'
              ? '暂无待确认的提醒'
              : `暂无${approvalStatusLabels[status]}的提议`}
          </p>
          <p className="mt-1 text-[11px] text-muted-foreground">
            需要你确认的提醒创建或取消提议会出现在这里。
          </p>
        </div>
      ) : null}

      {readError ? (
        <ErrorNotice message={readError}>
          <p className="text-xs text-muted-foreground">
            先前内容与后续游标已保留，重读仅发送 GET。
          </p>
          <Button
            variant="glass"
            color="default"
            size="sm"
            disabled={state.reading}
            onClick={() => void load(!state.loaded || state.resetting)}
          >
            重试{!state.loaded || state.resetting ? '首批读取' : '后续页'}
          </Button>
        </ErrorNotice>
      ) : null}

      {state.nextCursor ? (
        <div className="flex justify-center pt-1">
          <button
            type="button"
            disabled={state.reading}
            onClick={() => void load(false)}
            className="along-control inline-flex h-8 cursor-pointer items-center rounded-full border border-separator/85 bg-surface px-4 text-xs font-medium text-foreground hover:border-brand/40 hover:bg-muted/40 disabled:opacity-50"
          >
            继续读取提醒确认
          </button>
        </div>
      ) : null}
    </div>
  );
}
