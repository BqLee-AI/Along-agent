'use client';

import { useEffect, useState } from 'react';
import Image from 'next/image';
import { Mail } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { ConnectionCard } from './connection-card';
import { FeishuBotConnection } from './feishu-connection-screen';
import WorkspaceLink from '@/shell/view/workspace-link';
import { PageHeading } from '@/shared/ui/page';
import { useOfficeLearningStatus } from '@/features/office-learning/viewmodel/use-office-learning-status';
import { emailConnectorApi, type EmailConnectionView } from '../model/email-connector';

export function ConnectorListScreen() {
  const { status, error } = useOfficeLearningStatus();
  const [emails, setEmails] = useState<EmailConnectionView[] | null>(null);
  const [emailError, setEmailError] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    emailConnectorApi
      .list(controller.signal)
      .then((res) => {
        setEmails(res.items);
        setEmailError(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) setEmailError(true);
      });
    return () => controller.abort();
  }, []);

  const personalConnected =
    status?.configured &&
    (status.connections.documents.state === 'connected' ||
      status.connections.calendar.state === 'connected');
  const emailConnected = (emails?.length ?? 0) > 0;
  const emailDetail = emailError
    ? '管理只读 IMAP 邮箱与允许读取的文件夹范围。'
    : emails === null
      ? '正在检查个人邮箱连接…'
      : emails.length === 0
        ? '标准只读 IMAP（QQ/163/Gmail/Outlook/企业邮箱），仅读确认文件夹。'
        : emails
            .map(
              (c) =>
                `${c.emailAddress}（${c.folders.map((f) => f.displayName).join('、') || '未选文件夹'}）`,
            )
            .join('；');

  return (
    <div className="w-full min-w-0">
      <PageHeading
        title="连接应用"
        description="管理个人邮箱、本人飞书学习范围、机器人和腾讯文档空间。"
      />
      <div className="along-settings-surface [&>section]:rounded-none [&>section]:border-0 [&>section]:bg-transparent [&>section+section]:border-t">
        <ConnectionCard
          name="个人邮箱"
          connected={emailConnected}
          logo={
            <span className="flex size-11 items-center justify-center rounded-xl border border-separator text-foreground">
              <Mail className="size-5" aria-hidden="true" />
            </span>
          }
          detail={emailDetail}
          actions={
            <Button
              render={<WorkspaceLink href="/connectors?app=email" />}
              nativeButton={false}
              role="link"
              variant={emailConnected ? 'glass' : 'solid'}
              aria-label={emailConnected ? '管理个人邮箱' : '连接个人邮箱'}
            >
              {emailConnected ? '管理范围' : '连接'}
            </Button>
          }
        />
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
