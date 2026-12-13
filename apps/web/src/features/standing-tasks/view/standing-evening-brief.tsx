'use client';

import { Button } from '@lorelum/lumen-ui/components/button';
import { formatLocalTime } from '@/shared/format/local-time';
import { ErrorNotice } from '@/shared/ui/page';
import Link from '@/shell/view/workspace-link';
import { getStandingBrief, standingError, standingHref } from '../model/standing-task';
import { useStandingResource } from '../viewmodel/use-standing-task';
import { linkClass, muted } from './standing-task-presentation';

export function StandingEveningBrief() {
  const brief = useStandingResource(getStandingBrief);
  if (!brief.error && !brief.value?.length) return null;
  return (
    <section className="min-w-0 space-y-3" aria-labelledby="standing-evening-brief">
      <h2 id="standing-evening-brief" className="type-title-md">
        晚报 · 常事
      </h2>
      {brief.error ? (
        <ErrorNotice message={standingError(brief.error)}>
          <Button type="button" variant="glass" color="default" onClick={brief.reload}>
            重新读取常事晚报
          </Button>
        </ErrorNotice>
      ) : null}
      {brief.value?.length ? (
        <ul className="along-workspace-card divide-y divide-separator">
          {brief.value.map((item) => {
            const availableAt = formatLocalTime(item.availableAt);
            return (
              <li
                key={item.runId}
                className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 px-4 py-3"
              >
                <Link className={linkClass} href={standingHref(item.taskId, item.runId)}>
                  {item.title} · 查看运行与草稿
                </Link>
                {availableAt ? (
                  <time className={`${muted} tabular-nums`} dateTime={item.availableAt}>
                    {availableAt}
                  </time>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
