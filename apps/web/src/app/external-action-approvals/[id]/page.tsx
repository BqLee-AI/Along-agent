import ExternalActionApprovalScreen from '@/features/approvals/view/external-action-approval-screen';
import type { PageQuery } from '@/shared/session/navigation';

export const dynamic = 'force-dynamic';

export default async function ExternalActionApprovalPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<PageQuery>;
}) {
  const { id } = await params;
  return <ExternalActionApprovalScreen id={id} query={await searchParams} />;
}
