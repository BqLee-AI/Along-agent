import { DesktopPairingPanel } from '@/features/account/view/desktop-pairing-panel';
import { ConnectorListScreen } from '@/features/capabilities/view/connector-list-screen';
import { EmailConnectionScreen } from '@/features/capabilities/view/email-connection-screen';
import { FeishuConnectionScreen } from '@/features/capabilities/view/feishu-connection-screen';
import { TencentDocsConnectionScreen } from '@/features/capabilities/view/tencent-docs-connection-screen';
import { McpServerScreen } from '@/features/capabilities/view/mcp-server-screen';
import type { PageQuery } from '@/shared/session/navigation';

export default async function ConnectorsPage({
  searchParams,
}: {
  searchParams: Promise<PageQuery>;
}) {
  const { app, open } = await searchParams;
  if (app === 'email') return <EmailConnectionScreen />;
  if (app === 'mcp') return <McpServerScreen showBackToConnectors />;
  if (app === 'desktop') return <DesktopPairingPanel showBackToConnectors />;
  if (app === 'feishu') return <FeishuConnectionScreen />;
  if (app === 'tencent-docs') return <TencentDocsConnectionScreen />;
  const initialOpen = open === 'feishu' || open === 'tencent-docs' ? open : undefined;
  return <ConnectorListScreen initialOpen={initialOpen} />;
}
