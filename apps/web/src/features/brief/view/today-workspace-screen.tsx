import { Suspense } from 'react';
import { History, Newspaper } from 'lucide-react';
import Link from '@/shell/view/workspace-link';
import { PageHeading } from '@/shared/ui/page';
import type { PageQuery } from '@/shared/session/navigation';
import { loadTodayWorkspace } from '../model/brief-server';
import { BriefSections } from './brief-sections';
import { BriefLoading } from './today-workspace-loading-screen';
import { ProactiveBrief } from '@/features/proactive-service/view/proactive-brief';
import { StandingEveningBrief } from '@/features/standing-tasks/view/standing-evening-brief';

export function TodayWorkspaceScreen({ query }: { query: PageQuery }) {
  const workspace = loadTodayWorkspace(query);
  return (
    <div className="w-full min-w-0 space-y-5 [overflow-wrap:anywhere]">
      <PageHeading
        title="概览"
        actions={
          <Link
            href="/news"
            className="along-control inline-flex min-h-11 items-center gap-2 rounded-control bg-muted px-3 text-sm font-medium text-foreground hover:bg-(--along-selection) focus-visible:outline-2 focus-visible:outline-ring lg:min-h-8"
          >
            <Newspaper className="size-4 text-brand" aria-hidden="true" />
            每日简报
          </Link>
        }
      />
      <Link
        href="/activity"
        prefetch={false}
        className="along-workspace-card along-control flex min-h-11 items-center gap-3 px-4 py-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        <History className="size-5 shrink-0 text-brand" aria-hidden="true" />
        <span className="type-title-sm">行迹与边界</span>
      </Link>
      <section aria-label="日期简报" className="min-w-0">
        <Suspense fallback={<BriefLoading />}>
          <BriefSections workspace={workspace} />
        </Suspense>
      </section>
      <StandingEveningBrief />
      <ProactiveBrief />
    </div>
  );
}
