import { ArrowLeft } from 'lucide-react';
import { PageHeading } from '@/shared/ui/page';
import type { PageQuery } from '@/shared/session/navigation';
import Link from '@/shell/view/workspace-link';
import { readApprovals } from '../model/approvals.server';
import ApprovalList from './approval-list';
import { ApprovalStatusFilter } from './approval-status-filter';

export default async function ApprovalsScreen({ query }: { query: PageQuery }) {
  const data = await readApprovals(query);
  return (
    <section className="along-stagger min-w-0 space-y-4 text-sm leading-6">
      <PageHeading
        title="提醒确认"
        actions={
          <Link
            href="/tasks"
            className="along-control inline-flex h-8 items-center gap-1 rounded-full border border-separator/85 bg-surface px-3 text-xs font-medium text-secondary-foreground hover:border-brand/40 hover:text-foreground"
          >
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            返回提醒
          </Link>
        }
      />
      <ApprovalStatusFilter key={`filter-${data.status}`} status={data.status} />
      <ApprovalList key={`list-${data.status}`} {...data} />
    </section>
  );
}
