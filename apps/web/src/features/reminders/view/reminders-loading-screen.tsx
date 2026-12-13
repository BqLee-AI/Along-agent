import { Skeleton } from '@lorelum/lumen-ui/components/skeleton';
import { PageHeading } from '@/shared/ui/page';

export function RemindersLoadingScreen() {
  return (
    <section className="min-w-0 space-y-6" aria-busy="true" aria-label="正在读取提醒任务">
      <PageHeading
        eyebrow="事项 / 提醒"
        title="提醒任务"
        description="正在读取冻结时间与任务记录…"
      />
      <Skeleton animate={false} className="along-pulse h-11 w-56 max-w-full" />
      <div className="along-pulse divide-y divide-separator" aria-hidden="true">
        {[0, 1, 2].map((row) => (
          <div key={row} className="min-w-0 space-y-3 py-5">
            <Skeleton animate={false} className="h-6 w-48 max-w-full" />
            <Skeleton animate={false} className="h-5 w-64 max-w-full" />
            <Skeleton animate={false} className="h-5 w-28" />
          </div>
        ))}
      </div>
    </section>
  );
}
