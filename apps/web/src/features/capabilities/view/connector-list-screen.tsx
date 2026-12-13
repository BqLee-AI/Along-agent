'use client';

import Image from 'next/image';
import { Button } from '@lorelum/lumen-ui/components/button';
import { ConnectionCard } from './connection-card';
import { FeishuBotConnection } from './feishu-connection-screen';
import WorkspaceLink from '@/shell/view/workspace-link';
import { PageHeading } from '@/shared/ui/page';
import { useOfficeLearningStatus } from '@/features/office-learning/viewmodel/use-office-learning-status';

export function ConnectorListScreen() {
  const { status, error } = useOfficeLearningStatus();
  const personalConnected =
    status?.configured &&
    (status.connections.documents.state === 'connected' ||
      status.connections.calendar.state === 'connected');
  return (
    <div className="w-full min-w-0">
      <PageHeading title="连接应用" description="管理本人飞书学习范围、机器人和腾讯文档空间。" />
      <div className="along-settings-surface [&>section]:rounded-none [&>section]:border-0 [&>section]:bg-transparent [&>section+section]:border-t">
        <ConnectionCard
          name="本人飞书资料"
          connected={personalConnected === true}
          logo={<Image src="/feishu.png" alt="" width={44} height={44} unoptimized />}
          detail={
            error
              ? '暂时无法查看本人授权状态。'
              : !status
                ? '正在检查本人授权…'
                : !status.configured
                  ? '当前部署未配置本人授权。'
                  : '选择学习范围，与机器人单独授权。'
          }
          actions={
            <Button
              render={<WorkspaceLink href="/connectors?app=feishu" />}
              nativeButton={false}
              role="link"
              variant="glass"
            >
              管理学习范围
            </Button>
          }
        />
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
