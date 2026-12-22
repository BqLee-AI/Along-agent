import { PageHeading } from '@/shared/ui/page';
import { Skeleton } from '@lorelum/lumen-ui/components/skeleton';

export default function LoadingExternalActionApproval() {
  return (
    <section className="min-w-0 space-y-6" aria-busy="true" aria-label="正在读取外部行动批准">
      <PageHeading
        title="外部行动批准"
        description="正在读取本人身份和完整冻结影响；未经核验前不能提交决议。"
      />
      <div className="along-pulse space-y-6 border-t border-border pt-6" aria-hidden="true">
        <Skeleton animate={false} className="h-6 w-2/3" />
        <Skeleton animate={false} className="h-64 w-full" />
        <Skeleton animate={false} className="h-6 w-1/3" />
        <Skeleton animate={false} className="h-36 w-full" />
      </div>
    </section>
  );
}
