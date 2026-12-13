'use client';

import { Button } from '@lorelum/lumen-ui/components/button';
import Link from '@/shell/view/workspace-link';
import { getStandingBrief, standingError, standingHref } from '../model/standing-task';
import { useStandingResource } from '../viewmodel/use-standing-task';

export function StandingEveningBrief() {
  const brief = useStandingResource(getStandingBrief);
  return (
    <section className="min-w-0 space-y-3" aria-labelledby="standing-evening-brief">
      <h2 id="standing-evening-brief" className="type-title-md">
        晚报 · 常事
      </h2>
      {brief.error ? (
        <div className="along-workspace-card space-y-2 p-4 text-sm" role="alert">
          <p>{standingError(brief.error)}</p>
          <Button type="button" variant="glass" color="default" onClick={brief.reload}>
            重新读取常事晚报
          </Button>
        </div>
      ) : null}
      {brief.loading ? (
        <p role="status" className="text-sm text-muted-foreground">
          正在读取晚报…
        </p>
      ) : null}
      {brief.value?.length === 0 ? (
        <p className="along-workspace-card px-4 py-3 text-sm text-muted-foreground">
          暂无汇入晚报的常事草稿。
        </p>
      ) : null}
      {brief.value?.length ? (
        <ul className="along-workspace-card divide-y divide-separator">
          {brief.value.map((item) => (
            <li key={item.runId} className="min-w-0 px-4 py-3">
              <Link
                className="along-control inline-flex min-h-8 items-center text-sm text-brand-ink underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-ring max-lg:min-h-11"
                href={standingHref(item.taskId, item.runId)}
              >
                {item.title} · 查看运行与草稿
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
