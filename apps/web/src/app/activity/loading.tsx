import { PageHeading } from '@/shared/ui/page';

export default function ActivityLoading() {
  return (
    <div aria-busy="true">
      <PageHeading title="行迹与边界" />
      <p role="status" className="type-body-sm text-muted-foreground">
        正在读取活动记录…
      </p>
    </div>
  );
}
