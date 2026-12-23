import Link from '@/shell/view/workspace-link';
import { PageHeading, ErrorNotice } from '@/shared/ui/page';
import { Button } from '@lorelum/lumen-ui/components/button';
import { readExternalActionApproval } from '../model/approvals.server';
import ExternalActionApproval from './external-action-approval';
import type { PageQuery } from '@/shared/session/navigation';

export default async function ExternalActionApprovalScreen({
  id,
  query,
}: {
  id: string;
  query: PageQuery;
}) {
  const data = await readExternalActionApproval(id, query);
  if (!data.detail || !data.me)
    return (
      <section className="min-w-0 space-y-6">
        <PageHeading
          eyebrow="外部行动"
          title="暂时无法核验批准"
          description="本页没有提交决议或执行外部动作。"
        />
        <ErrorNotice message={data.error ?? '冻结内容或身份无法核验。'}>
          <Button
            variant="glass"
            color="default"
            role="link"
            nativeButton={false}
            render={<Link href={data.returnTo} />}
          >
            重新读取原批准
          </Button>
          <Button
            variant="clear"
            color="default"
            role="link"
            nativeButton={false}
            render={<Link href="/activity" />}
          >
            返回行迹
          </Button>
        </ErrorNotice>
      </section>
    );
  return (
    <ExternalActionApproval
      key={`${data.detail.approval_id}:${data.detail.presentation_hash}:${data.me.user.id}`}
      detail={data.detail}
      me={data.me}
    />
  );
}
