'use client';

import { useEffect, useState } from 'react';
import type { BackgroundPauseAction, BackgroundPauseState, Oversight } from '@along/contracts';
import { Activity, AlertTriangle, Info, PauseCircle, PlayCircle, RefreshCw } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import Link from '@/shell/view/workspace-link';
import type { ApiResult } from '@/shared/http/result';
import { ErrorNotice, PageHeading } from '@/shared/ui/page';
import { utcTime } from '../viewmodel/presentation';
import { useOversight } from '../viewmodel/use-oversight';
import type { OversightViewModel } from '../viewmodel/use-oversight';
import { ActivityTimeline } from './activity-timeline';
import { OversightBoundaries } from './oversight-boundaries';

const actionNames: Record<BackgroundPauseAction, string> = {
  'two-hours': '暂停 2 小时',
  'until-tomorrow': '暂停到明天',
  indefinite: '无限期暂停',
  resume: '恢复后台',
};
const pauseActions = ['two-hours', 'until-tomorrow', 'indefinite'] as const;
const resumeActions = ['resume'] as const;

function RetryButton({
  request,
  refresh,
  label,
}: Pick<OversightViewModel, 'request' | 'refresh'> & { label: string }) {
  const reading = request === 'read';
  return (
    <button
      type="button"
      aria-disabled={request !== null}
      aria-busy={reading}
      onClick={() => void refresh()}
      className="along-control inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-surface px-3.5 text-xs font-medium text-foreground shadow-2xs hover:border-brand/45 hover:bg-muted/40 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
    >
      <RefreshCw
        aria-hidden="true"
        className={reading ? 'size-3.5 motion-safe:animate-spin' : 'size-3.5'}
      />
      {label}
    </button>
  );
}

function BackgroundPause({
  pause,
  model,
}: {
  pause: BackgroundPauseState;
  model: OversightViewModel;
}) {
  const { request, failure, changePause, refresh } = model;
  const [showNote, setShowNote] = useState(false);
  const unknown = failure?.kind === 'unknown';
  const statusText = unknown ? '最新状态未确认' : pause.paused ? '后台已暂停' : '后台未暂停';

  return (
    <section
      aria-labelledby="background-pause-title"
      className={`relative overflow-hidden rounded-[22px] border p-4 shadow-2xs ${
        unknown
          ? 'border-amber-500/40 bg-amber-500/6'
          : pause.paused
            ? 'border-amber-500/35 bg-surface'
            : 'along-account-hero border-border/75'
      }`}
    >
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <span
            className={`grid size-9 shrink-0 place-items-center rounded-xl shadow-xs ${
              unknown || pause.paused
                ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                : 'bg-brand text-primary-foreground'
            }`}
            aria-hidden="true"
          >
            {unknown ? (
              <AlertTriangle className="size-4.5" strokeWidth={1.9} />
            ) : pause.paused ? (
              <PauseCircle className="size-4.5" strokeWidth={1.9} />
            ) : (
              <Activity className="size-4.5" strokeWidth={1.9} />
            )}
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id="background-pause-title" className="type-title-sm text-foreground">
                后台运行
              </h2>
              <span
                role="status"
                className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                  unknown || pause.paused
                    ? 'border border-amber-500/30 bg-amber-500/12 text-amber-800 dark:text-amber-200'
                    : 'bg-(--along-selection) text-brand-ink'
                }`}
              >
                {statusText}
              </span>
              {!unknown && (
                <button
                  type="button"
                  aria-label="暂停边界说明"
                  aria-expanded={showNote}
                  onClick={() => setShowNote((v) => !v)}
                  className="inline-flex size-5 cursor-pointer items-center justify-center rounded-full text-muted-foreground/75 hover:bg-muted hover:text-foreground"
                >
                  <Info className="size-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
            {pause.paused && (
              <p className="mt-0.5 text-xs text-secondary-foreground" aria-live="polite">
                {unknown ? '上次确认的暂停：' : ''}
                {pause.until ? (
                  <>
                    <span>截止：</span>
                    <time dateTime={pause.until} className="tabular-nums">
                      {utcTime(pause.until)}
                    </time>
                  </>
                ) : (
                  '需手动恢复'
                )}
              </p>
            )}
          </div>
        </div>

        {!unknown && (
          <div className="flex flex-wrap items-center gap-1.5">
            {(pause.paused ? resumeActions : pauseActions).map((action) => (
              <button
                key={action}
                type="button"
                title={action === 'until-tomorrow' ? '暂停至账户时区的次日 08:00' : undefined}
                aria-disabled={request !== null}
                onClick={() => void changePause(action)}
                className={`along-control inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors aria-disabled:cursor-not-allowed aria-disabled:opacity-50 ${
                  action === 'resume'
                    ? 'bg-brand text-primary-foreground shadow-xs hover:opacity-92'
                    : 'border border-separator/90 bg-surface text-foreground hover:border-brand/45 hover:bg-muted/45'
                }`}
              >
                {action === 'resume' && <PlayCircle className="size-3.5" aria-hidden="true" />}
                {actionNames[action]}
              </button>
            ))}
          </div>
        )}
      </header>

      {showNote && !unknown && (
        <p className="along-panel-switch mt-3 border-t border-separator/60 pt-2.5 text-[11px] leading-4.5 text-muted-foreground">
          暂停仅作用于当前账号，已发起调用不保证撤回；「暂停到明天」持续至次日
          08:00，恢复后不补发期间通知。
        </p>
      )}

      {request === 'write' && (
        <p className="mt-2 text-xs text-muted-foreground" aria-live="polite">
          正在同步服务端状态…
        </p>
      )}

      {failure && (
        <div className="mt-3">
          <ErrorNotice message={failure.message}>
            {failure.kind === 'unknown' ? (
              <RetryButton request={request} refresh={refresh} label="重新读取状态" />
            ) : failure.accountTimezoneRequired ? (
              <Button
                variant="glass"
                color="default"
                size="sm"
                role="link"
                nativeButton={false}
                render={<Link href="/account" prefetch={false} />}
              >
                前往账户设置
              </Button>
            ) : null}
          </ErrorNotice>
        </div>
      )}
    </section>
  );
}

export function OversightScreen({ initial }: { initial: ApiResult<Oversight> }) {
  const model = useOversight(initial);
  const { result, request, refresh } = model;
  const paused = result.ok && result.data.pause.paused;
  const pauseUnknown = model.failure?.kind === 'unknown';

  useEffect(() => {
    // Fragments are invisible to the server. Forward old hash-only reminder links
    // straight into /tasks where reminder details and events open in a floating panel.
    function openReminderFragment() {
      if (window.location.hash !== '#task-events' && window.location.hash !== '#task-index') return;
      const url = new URL('/tasks', window.location.origin);
      window.location.replace(url.href);
    }
    openReminderFragment();
    window.addEventListener('hashchange', openReminderFragment);
    return () => window.removeEventListener('hashchange', openReminderFragment);
  }, []);

  return (
    <div className="along-stagger min-w-0 space-y-5 pb-4 [overflow-wrap:anywhere]">
      <PageHeading
        title="行迹"
        actions={
          result.ok ? (
            <span className="inline-flex h-7 items-center gap-1.5 rounded-full border border-separator/80 bg-surface px-2.5 text-[11px] font-medium text-secondary-foreground">
              <span className="relative flex size-2" aria-hidden="true">
                {!paused && !pauseUnknown && (
                  <span className="absolute inline-flex size-full rounded-full bg-brand opacity-55 motion-safe:animate-ping" />
                )}
                <span
                  className={`relative inline-flex size-2 rounded-full ${
                    pauseUnknown ? 'bg-muted-foreground' : paused ? 'bg-amber-500' : 'bg-brand'
                  }`}
                />
              </span>
              {pauseUnknown ? '状态未确认' : paused ? '已暂停' : '实时监控'}
            </span>
          ) : (
            <RetryButton request={request} refresh={refresh} label="重新读取" />
          )
        }
      />

      {result.ok ? (
        <>
          <BackgroundPause pause={result.data.pause} model={model} />
          <ActivityTimeline timeline={result.data.timeline} />
          <OversightBoundaries boundaries={result.data.boundaries} />
        </>
      ) : (
        <ErrorNotice message={result.message}>
          {(result.code || result.requestId) && (
            <details className="along-disclosure text-muted-foreground">
              <summary className="min-h-11 cursor-pointer py-2">诊断信息</summary>
              <dl className="space-y-1">
                {result.code && (
                  <div>
                    <dt className="inline">错误代码：</dt>
                    <dd className="inline font-mono">{result.code}</dd>
                  </div>
                )}
                {result.requestId && (
                  <div>
                    <dt className="inline">请求 ID：</dt>
                    <dd className="inline font-mono">{result.requestId}</dd>
                  </div>
                )}
              </dl>
            </details>
          )}
        </ErrorNotice>
      )}
    </div>
  );
}
