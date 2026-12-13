'use client';

import { useEffect } from 'react';
import type { BackgroundPauseAction, BackgroundPauseState, Oversight } from '@along/contracts';
import { Badge } from '@lorelum/lumen-ui/components/badge';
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

function BackgroundPause({
  pause,
  model,
}: {
  pause: BackgroundPauseState;
  model: OversightViewModel;
}) {
  const { request, failure, changePause } = model;
  return (
    <section
      aria-labelledby="background-pause-title"
      className="along-workspace-card space-y-3 p-4"
    >
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="background-pause-title" className="type-title-md">
          暂停后台
        </h2>
        <Badge variant="glass" role="status">
          {failure ? '最新状态未确认' : pause.paused ? '后台已暂停' : '后台未暂停'}
        </Badge>
      </header>
      {pause.paused && (
        <p className="type-body-sm" aria-live="polite">
          {failure ? '上次确认的暂停：' : ''}
          {pause.until ? (
            <>
              <span>截止时间：</span>
              <time dateTime={pause.until}>{utcTime(pause.until)}</time>
            </>
          ) : (
            '没有截止时间，需手动恢复。'
          )}
        </p>
      )}
      <p className="type-body-sm text-muted-foreground">
        暂停只作用于你的账号；已发起的调用不保证撤回。你仍可取消提醒，恢复后不会补发暂停期间错过的后台通知。
      </p>
      {!pause.paused && (
        <p className="type-body-sm text-muted-foreground">
          “暂停到明天”持续至账户时区的次日 08:00。
        </p>
      )}
      {request === 'write' && (
        <p className="type-body-sm text-muted-foreground" role="status">
          正在等待服务端确认…
        </p>
      )}
      {failure ? (
        <ErrorNotice message={failure.message}>
          <Button
            type="button"
            variant="glass"
            color="default"
            disabled={request !== null}
            onClick={() => void changePause(failure.action)}
          >
            重试：{actionNames[failure.action]}
          </Button>
        </ErrorNotice>
      ) : (
        <div className="flex flex-wrap gap-2">
          {(pause.paused ? resumeActions : pauseActions).map((action) => (
            <Button
              key={action}
              type="button"
              variant={action === 'two-hours' ? 'solid' : 'glass'}
              color="default"
              className="max-lg:min-h-11"
              aria-disabled={request !== null}
              onClick={() => void changePause(action)}
            >
              {actionNames[action]}
            </Button>
          ))}
        </div>
      )}
    </section>
  );
}

export function OversightScreen({ initial }: { initial: ApiResult<Oversight> }) {
  const model = useOversight(initial);
  const { result, request, failure, refresh } = model;

  useEffect(() => {
    // Fragments are invisible to the server. Preserve the old hash-only links
    // by choosing the reminder view without losing the browser scroll target.
    function openReminderFragment() {
      if (window.location.hash !== '#task-events' && window.location.hash !== '#task-index') return;
      const url = new URL(window.location.href);
      url.searchParams.set('view', 'reminders');
      window.location.replace(url.href);
    }
    openReminderFragment();
    window.addEventListener('hashchange', openReminderFragment);
    return () => window.removeEventListener('hashchange', openReminderFragment);
  }, []);

  return (
    <div className="min-w-0 space-y-6 [overflow-wrap:anywhere]">
      <PageHeading title="行迹与边界" description="查看助理在后台做过什么，以及你仍授权了什么。" />
      <nav aria-label="活动管理" className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="glass"
          color="default"
          aria-disabled={request !== null}
          aria-busy={request === 'read'}
          onClick={() => void refresh()}
        >
          {!result.ok || failure ? '重新读取' : '刷新行迹与边界'}
        </Button>
        <Button
          variant="clear"
          color="default"
          nativeButton={false}
          render={<Link href="/activity?view=reminders#task-index" prefetch={false} />}
        >
          核对提醒事件
        </Button>
      </nav>
      {result.ok ? (
        <>
          <BackgroundPause pause={result.data.pause} model={model} />
          <ActivityTimeline timeline={result.data.timeline} />
          <OversightBoundaries boundaries={result.data.boundaries} />
        </>
      ) : (
        <ErrorNotice message={result.message} />
      )}
    </div>
  );
}
