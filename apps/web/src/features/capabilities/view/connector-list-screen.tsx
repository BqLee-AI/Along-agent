'use client';

import { useState } from 'react';
import Image from 'next/image';
import { Check, ChevronRight, Plus } from 'lucide-react';
import { FeishuBotConnection } from './feishu-connection-screen';
import { EmailOnboardingDialog } from './email-onboarding-dialog';
import { EmailProviderIcon } from './email-provider-icon';
import WorkspaceLink from '@/shell/view/workspace-link';
import { PageHeading } from '@/shared/ui/page';
import { useOfficeLearningStatus } from '@/features/office-learning/viewmodel/use-office-learning-status';
import {
  EMAIL_PROVIDER_PRESETS,
  formatEmailFolderLabel,
  matchEmailProviderPresetId,
  type EmailProviderPreset,
  type EmailProviderPresetId,
} from '../model/email-connector';
import { useEmailConnector } from '../viewmodel/use-email-connector';

type DirectoryFilter = 'all' | 'email' | 'office';

const FILTERS: ReadonlyArray<{ id: DirectoryFilter; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'email', label: '个人邮箱' },
  { id: 'office', label: '办公协作' },
];

const tileClass =
  'flex items-center gap-3 rounded-2xl border border-separator bg-surface px-4 py-3.5 transition-colors hover:border-border';

const circleAddClass =
  'along-control grid size-9 shrink-0 place-items-center rounded-full bg-muted text-foreground hover:bg-secondary focus-visible:outline-2 focus-visible:outline-ring';

const circleConnectedClass =
  'along-control grid size-9 shrink-0 place-items-center rounded-full bg-(--along-selection) text-brand-ink hover:opacity-90 focus-visible:outline-2 focus-visible:outline-ring';

export function ConnectorListScreen() {
  const { status, error: officeError } = useOfficeLearningStatus();
  const emailVm = useEmailConnector();
  const [filter, setFilter] = useState<DirectoryFilter>('all');
  const [dialogOpen, setDialogOpen] = useState(false);
  const [activePresetId, setActivePresetId] = useState<EmailProviderPresetId>('qq');

  const emails = emailVm.items ?? [];
  const personalConnected =
    status?.configured &&
    (status.connections.documents.state === 'connected' ||
      status.connections.calendar.state === 'connected');

  function openEmailOnboarding(preset: EmailProviderPreset) {
    setActivePresetId(preset.id);
    emailVm.resetCreateFlow(preset);
    setDialogOpen(true);
  }

  function handleSelectPreset(preset: EmailProviderPreset) {
    setActivePresetId(preset.id);
    emailVm.applyPreset(preset);
  }

  const showEmailSection = filter === 'all' || filter === 'email';
  const showOfficeSection = filter === 'all' || filter === 'office';

  const personalDetail = officeError
    ? '管理个人飞书学习范围'
    : !status
      ? '正在检查本人授权…'
      : !status.configured
        ? '当前部署未配置本人授权'
        : personalConnected
          ? '已连接 · 已开启个人资料学习范围'
          : '查找工作资料，安排日程';

  return (
    <div className="w-full min-w-0 space-y-5">
      <PageHeading
        title="连接应用"
        description="接入常用邮箱与办公资料，让 Along 按你确认的只读范围协助整理。"
      />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="应用分类筛选">
          {FILTERS.map((item) => {
            const active = filter === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={active}
                onClick={() => setFilter(item.id)}
                className={`along-control min-h-8 rounded-full px-3.5 text-xs font-medium focus-visible:outline-2 focus-visible:outline-ring ${
                  active
                    ? 'bg-foreground text-background'
                    : 'bg-muted text-secondary-foreground hover:bg-secondary'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </div>

        {emails.length > 0 && (
          <WorkspaceLink
            href="/connectors?app=email"
            className="along-control inline-flex min-h-8 items-center gap-1 rounded-full border border-separator bg-surface px-3 text-xs font-medium text-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
          >
            管理已连接邮箱（{emails.length}）
            <ChevronRight className="size-3.5 text-muted-foreground" aria-hidden="true" />
          </WorkspaceLink>
        )}
      </div>

      {showEmailSection && (
        <section aria-labelledby="connectors-email-heading" className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 id="connectors-email-heading" className="type-label-sm text-muted-foreground">
              个人邮箱（严格只读）
            </h2>
          </div>

          <div className="grid grid-cols-1 gap-3 @xl/workspace:grid-cols-2">
            {EMAIL_PROVIDER_PRESETS.map((preset) => {
              const matched = emails.filter((c) => matchEmailProviderPresetId(c) === preset.id);
              const connected = matched.length > 0;
              const subtitle = connected
                ? matched.length === 1
                  ? `已连接 · ${matched[0]!.emailAddress}（${matched[0]!.folders.map((f) => formatEmailFolderLabel(f).primary).join('、') || '未选目录'}）`
                  : `已连接 ${matched.length} 个邮箱`
                : preset.subtitle;

              return (
                <article key={preset.id} className={tileClass} aria-label={preset.label}>
                  <EmailProviderIcon presetId={preset.id} size="md" />
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <h3 className="type-title-sm truncate text-foreground">{preset.label}</h3>
                    <p className="type-body-sm truncate text-muted-foreground">{subtitle}</p>
                  </div>
                  {connected ? (
                    <WorkspaceLink
                      href="/connectors?app=email"
                      aria-label={`管理${preset.label}`}
                      className={circleConnectedClass}
                    >
                      <Check className="size-4" strokeWidth={2.4} aria-hidden="true" />
                    </WorkspaceLink>
                  ) : (
                    <button
                      type="button"
                      aria-label={`连接${preset.label}`}
                      onClick={() => openEmailOnboarding(preset)}
                      className={circleAddClass}
                    >
                      <Plus className="size-4" strokeWidth={2.2} aria-hidden="true" />
                    </button>
                  )}
                </article>
              );
            })}
          </div>
        </section>
      )}

      {showOfficeSection && (
        <section aria-labelledby="connectors-office-heading" className="space-y-3">
          <h2 id="connectors-office-heading" className="type-label-sm text-muted-foreground">
            办公协作
          </h2>

          <div className="grid grid-cols-1 gap-3 @xl/workspace:grid-cols-2">
            <article className={tileClass} aria-label="本人飞书资料">
              <span className="grid size-11 shrink-0 place-items-center overflow-hidden rounded-xl border border-separator/70 bg-surface [&_img]:size-9">
                <Image src="/feishu.png" alt="" width={36} height={36} unoptimized />
              </span>
              <div className="min-w-0 flex-1 space-y-0.5">
                <h3 className="type-title-sm truncate text-foreground">本人飞书资料</h3>
                <p className="type-body-sm truncate text-muted-foreground">{personalDetail}</p>
              </div>
              <WorkspaceLink
                href="/connectors?app=feishu"
                aria-label={personalConnected ? '管理本人飞书资料' : '连接本人飞书资料'}
                className={personalConnected ? circleConnectedClass : circleAddClass}
              >
                {personalConnected ? (
                  <Check className="size-4" strokeWidth={2.4} aria-hidden="true" />
                ) : (
                  <Plus className="size-4" strokeWidth={2.2} aria-hidden="true" />
                )}
              </WorkspaceLink>
            </article>

            <article className={tileClass} aria-label="腾讯文档">
              <span className="grid size-11 shrink-0 place-items-center overflow-hidden rounded-xl border border-separator/70 bg-surface [&_img]:size-8">
                <Image src="/tencent-docs.ico" alt="" width={32} height={32} unoptimized />
              </span>
              <div className="min-w-0 flex-1 space-y-0.5">
                <h3 className="type-title-sm truncate text-foreground">腾讯文档</h3>
                <p className="type-body-sm truncate text-muted-foreground">
                  查找文档，整理和更新内容
                </p>
              </div>
              <WorkspaceLink
                href="/connectors?app=tencent-docs"
                aria-label="连接腾讯文档"
                className={circleAddClass}
              >
                <Plus className="size-4" strokeWidth={2.2} aria-hidden="true" />
              </WorkspaceLink>
            </article>

            <FeishuBotConnection layout="tile" />
          </div>
        </section>
      )}

      <EmailOnboardingDialog
        open={dialogOpen}
        presetId={activePresetId}
        vm={emailVm}
        onOpenChange={setDialogOpen}
        onSelectPreset={handleSelectPreset}
      />
    </div>
  );
}
