import { Skeleton } from '@lorelum/lumen-ui/components/skeleton';
import { PageHeading } from '@/shared/ui/page';

export default function ActivityLoading() {
  return (
    <div className="min-w-0">
      <PageHeading title="行迹与边界" />
      <div role="status" className="min-w-0">
        <span className="sr-only">正在读取活动记录…</span>
        <div aria-hidden="true" className="along-pulse space-y-6">
          <div className="flex flex-wrap gap-2">
            <Skeleton animate={false} className="h-11 w-40" />
            <Skeleton animate={false} className="h-11 w-28" />
          </div>
          <div className="along-workspace-card space-y-3 p-4">
            <Skeleton animate={false} className="h-6 w-24" />
            <Skeleton animate={false} className="h-5 w-full max-w-lg" />
            <Skeleton animate={false} className="h-11 w-32" />
          </div>
          <div className="space-y-3">
            <Skeleton animate={false} className="h-6 w-16" />
            <Skeleton animate={false} className="h-5 w-full max-w-sm" />
            <Skeleton animate={false} className="h-20 w-full" />
          </div>
        </div>
      </div>
    </div>
  );
}
