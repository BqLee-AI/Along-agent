import { ConnectorListScreen } from '@/features/capabilities/view/connector-list-screen';
import { FeishuConnectionScreen } from '@/features/capabilities/view/feishu-connection-screen';
import { TencentDocsConnectionScreen } from '@/features/capabilities/view/tencent-docs-connection-screen';
import type { PageQuery } from '@/shared/session/navigation';

export default async function ConnectorsPage({
  searchParams,
}: {
  searchParams: Promise<PageQuery>;
}) {
  const { app } = await searchParams;
  if (app === 'feishu') return <FeishuConnectionScreen />;
  if (app === 'tencent-docs') return <TencentDocsConnectionScreen />;
  return <ConnectorListScreen />;
}
