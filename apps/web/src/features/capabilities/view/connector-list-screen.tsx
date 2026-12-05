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
      <PageHeading title="连接应用" />
      <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,18rem),18rem))] items-start gap-3">
        <FeishuBotConnection />
        <ConnectionCard
          name="腾讯文档"
          connected={false}
          logo={<Image src="/tencent-docs.ico" alt="" width={44} height={44} unoptimized />}
          actions={
            <Button
              render={<WorkspaceLink href="/connectors?app=tencent-docs" />}
              nativeButton={false}
              role="link"
              variant="glass"
              size="sm"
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
