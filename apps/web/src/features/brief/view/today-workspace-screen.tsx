import { Suspense } from 'react';
import { PageHeading } from '@/shared/ui/page';
import { AccountModelGuideBanner } from '@/features/model-settings/view/model-setup-guide';
import type { PageQuery } from '@/shared/session/navigation';
import { loadTodayWorkspace } from '../model/brief-server';
import { BriefSections } from './brief-sections';
import { OfficeDailyDigest } from './office-daily-digest';
import { BriefLoading } from './today-workspace-loading-screen';

export function TodayWorkspaceScreen({ query }: { query: PageQuery }) {
  const workspace = loadTodayWorkspace(query);
  return (
    <div className="w-full min-w-0 space-y-5 [overflow-wrap:anywhere]">
      <PageHeading title="概览" />
      <AccountModelGuideBanner compact />
      <section aria-label="日期简报" className="min-w-0">
        <Suspense fallback={<BriefLoading />}>
          <BriefSections workspace={workspace} digest={<OfficeDailyDigest />} />
        </Suspense>
      </section>
    </div>
  );
}
