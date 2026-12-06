'use client';

import Image from 'next/image';
import { Button } from '@lorelum/lumen-ui/components/button';
import { ConnectionCard } from './connection-card';
import { FeishuBotConnection } from './feishu-connection-screen';
import WorkspaceLink from '@/shell/view/workspace-link';
import { PageHeading } from '@/shared/ui/page';

export function ConnectorListScreen() {
  return (
    <div className="w-full min-w-0">
      <PageHeading title="连接应用" description="管理飞书机器人和腾讯文档空间的连接。" />
      <div className="along-settings-surface [&>section]:rounded-none [&>section]:border-0 [&>section]:bg-transparent [&>section+section]:border-t">
        <FeishuBotConnection />
        <ConnectionCard
          name="腾讯文档"
          connected={false}
          detail="查看或设置文档空间"
          logo={<Image src="/tencent-docs.ico" alt="" width={44} height={44} unoptimized />}
          actions={
            <Button
              render={<WorkspaceLink href="/connectors?app=tencent-docs" />}
              nativeButton={false}
              role="link"
              variant="solid"
              aria-label="连接腾讯文档"
            >
              连接
            </Button>
          }
        />
      </div>
    </div>
  );
}
