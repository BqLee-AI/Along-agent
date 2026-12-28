'use client';

import { useEffect, useRef, useState } from 'react';
import Image from 'next/image';
import { motion } from 'motion/react';
import { AlertCircle, ChevronRight, ShieldCheck } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { instant, pillSpring, useReducedContentMotion } from '@/shared/ui/content-motion';
import { queryKeys, useAppQuery, useAppQueryClient } from '@/shared/http/query-client';
import { PageHeading } from '@/shared/ui/page';
import WorkspaceLink from '@/shell/view/workspace-link';
import { useOfficeLearningStatus } from '@/features/office-learning/viewmodel/use-office-learning-status';
import {
  EMAIL_PROVIDER_PRESETS,
  formatEmailFolderLabel,
  matchEmailProviderPresetId,
  type EmailProviderPreset,
  type EmailProviderPresetId,
} from '../model/email-connector';
import { tencentDocs, type TencentDocsConnection } from '../model/tencent-docs';
import { useEmailConnector } from '../viewmodel/use-email-connector';
import { useFeishuBotStatus } from '../viewmodel/use-feishu-bot-status';
import { ConnectorDirectoryTile } from './connector-shell';
import { EmailOnboardingDialog } from './email-onboarding-dialog';
import { EmailProviderIcon } from './email-provider-icon';
import { FeishuOnboardingDialog } from './feishu-onboarding-dialog';
import { TencentDocsOnboardingDialog } from './tencent-docs-onboarding-dialog';

type DirectoryFilter = 'all' | 'email' | 'office';

const FILTERS: ReadonlyArray<{ id: DirectoryFilter; label: string }> = [
  { id: 'all', label: '全部来源' },
  { id: 'email', label: '个人邮箱' },
  { id: 'office', label: '办公应用' },
];

export function ConnectorListScreen({
  initialOpen,
}: {
  initialOpen?: 'feishu' | 'tencent-docs';
} = {}) {
  const queryClient = useAppQueryClient();
  const { status, error: officeError, refresh: refreshOffice } = useOfficeLearningStatus();
  const feishuBotVm = useFeishuBotStatus({ poll: false });
  const feishuBot = feishuBotVm.bot ?? null;
  const tencentStatusQuery = useAppQuery(
    {
      queryKey: queryKeys.tencentDocsStatus,
      queryFn: ({ signal }) => tencentDocs.status(signal),
    },
    queryClient,
  );
  const tencentConnection: TencentDocsConnection | null =
    tencentStatusQuery.data?.connection ?? null;
  const emailVm = useEmailConnector();
  const [filter, setFilter] = useState<DirectoryFilter>('all');
  const [mountedDialog, setMountedDialog] = useState({
    email: false,
    feishu: false,
    tencent: false,
  });
  const [openDialog, setOpenDialog] = useState<'email' | 'feishu' | 'tencent' | null>(null);
  const feishuTriggerRef = useRef<HTMLElement | null>(null);
  const tencentTriggerRef = useRef<HTMLElement | null>(null);
  const triggerRefs = useRef<Partial<Record<EmailProviderPresetId, HTMLElement | null>>>({});
  const lastOpenedPresetRef = useRef<EmailProviderPresetId>('qq');
  const reduced = useReducedContentMotion();

  useEffect(() => {
    if (initialOpen === 'feishu') {
      setMountedDialog((prev) => ({ ...prev, feishu: true }));
      setOpenDialog('feishu');
    } else if (initialOpen === 'tencent-docs') {
      setMountedDialog((prev) => ({ ...prev, tencent: true }));
      setOpenDialog('tencent');
    }
  }, [initialOpen]);

  const emailReady = emailVm.items !== null && emailVm.ownerId !== null;
  const emailLoading = emailVm.items === null && emailVm.pending === 'load';
  const emailLoadFailed = emailVm.items === null && emailVm.pending !== 'load';
  const emailBusy = emailVm.pending !== null;
  const emails = emailVm.items ?? [];

  const personalConnected = Boolean(
    status?.configured &&
    (status.connections.documents.state === 'connected' ||
      status.connections.calendar.state === 'connected'),
  );
  const personalRootCount = status?.roots.length ?? 0;
  const feishuBotConnected = feishuBot?.state === 'connected';
  const feishuConnected = personalConnected || feishuBotConnected;
  const tencentConnected = Boolean(tencentConnection?.connected);

  function openEmailOnboarding(preset: EmailProviderPreset) {
    if (!emailReady || emailBusy) return;
    lastOpenedPresetRef.current = preset.id;
    emailVm.resetCreateFlow(preset);
    setMountedDialog((prev) => ({ ...prev, email: true }));
    setOpenDialog('email');
  }

  function handleSelectPreset(preset: EmailProviderPreset) {
    lastOpenedPresetRef.current = preset.id;
    emailVm.applyPreset(preset);
  }

  const feishuDetail =
    personalConnected && feishuBot?.state === 'connected'
      ? `文档日程（${personalRootCount > 0 ? `${personalRootCount} 个范围` : '已授权'}）· 机器人「${feishuBot.name}」`
      : personalConnected
        ? personalRootCount > 0
          ? `个人飞书已选 ${personalRootCount} 个学习范围`
          : '个人飞书已授权，待选择学习范围'
        : feishuBot?.state === 'connected'
          ? `已接入飞书机器人 · ${feishuBot.name}`
          : officeError
            ? '按范围学习文档与日程，或扫码接入机器人'
            : '按范围学习文档与日程，或扫码接入机器人协作';

  const tencentDetail = tencentConnection?.connected
    ? `已绑定空间 · ${tencentConnection.space.title}`
    : '按选定文档空间查阅原文与整理在线纪要';

  return (
    <div className="along-stagger w-full min-w-0 space-y-5">
      <PageHeading
        title="连接应用"
        description="按你圈定的边界接入常用邮箱与办公资料，所有读取与暂停均受「行迹与边界」统一管控。"
        actions={
          <WorkspaceLink
            href="/activity"
            className="along-control inline-flex min-h-8 items-center gap-1.5 rounded-control border border-separator bg-(--along-sidebar) px-3 text-xs font-medium text-brand-ink hover:border-brand/35 hover:bg-(--along-selection)/50 focus-visible:outline-2 focus-visible:outline-ring"
          >
            <ShieldCheck className="size-3.5" aria-hidden="true" />
            行迹与边界
            <ChevronRight className="size-3.5 opacity-70" aria-hidden="true" />
          </WorkspaceLink>
        }
      />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          className="inline-flex items-center gap-1 rounded-xl border border-separator bg-muted/60 p-1"
          role="group"
          aria-label="应用分类筛选"
        >
          {FILTERS.map((item) => {
            const active = filter === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={active}
                onClick={() => setFilter(item.id)}
                className={`along-control relative min-h-7 cursor-pointer rounded-lg px-3 text-xs font-medium focus-visible:outline-2 focus-visible:outline-ring ${
                  active ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {active ? (
                  <motion.span
                    layoutId="along-connector-filter-pill"
                    transition={reduced ? instant : pillSpring}
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 rounded-lg bg-surface shadow-2xs"
                  />
                ) : null}
                <span className="relative z-10">{item.label}</span>
              </button>
            );
          })}
        </div>

        <WorkspaceLink
          href="/connectors?app=email"
          className="along-control inline-flex min-h-8 items-center gap-1 rounded-control px-2.5 text-xs font-medium text-secondary-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        >
          {emails.length > 0 ? `管理已接入邮箱（${emails.length}）` : '全部个人邮箱设置'}
          <ChevronRight className="size-3.5 text-muted-foreground" aria-hidden="true" />
        </WorkspaceLink>
      </div>

      {(filter === 'all' || filter === 'email') && (
        <section
          key={`email-${filter}`}
          aria-labelledby="connectors-email-heading"
          className="along-panel-switch space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="connectors-email-heading" className="type-label-sm text-muted-foreground">
              个人邮箱 · 严格只读
            </h2>
            {emailLoading && (
              <span role="status" className="type-body-sm text-muted-foreground">
                正在检查个人邮箱状态…
              </span>
            )}
          </div>

          {openDialog !== 'email' && emailLoadFailed && (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-3"
            >
              <div className="flex min-w-0 items-center gap-2 text-destructive">
                <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
                <p className="type-body-sm">{emailVm.error ?? '暂时无法查看个人邮箱连接状态。'}</p>
              </div>
              <Button
                type="button"
                variant="glass"
                size="sm"
                disabled={emailBusy}
                onClick={() => void emailVm.load()}
              >
                重新读取邮箱状态
              </Button>
            </div>
          )}

          <div className="along-stagger grid grid-cols-1 gap-3 @xl/workspace:grid-cols-2">
            {EMAIL_PROVIDER_PRESETS.map((preset) => {
              const matched = emails.filter((c) => matchEmailProviderPresetId(c) === preset.id);
              const connected = emailReady && matched.length > 0;
              const subtitle = emailLoading
                ? '正在检查连接状态…'
                : emailLoadFailed
                  ? '状态暂不可用，请重试或前往设置页'
                  : connected
                    ? matched.length === 1
                      ? `${matched[0]!.emailAddress} · ${matched[0]!.folders.map((f) => formatEmailFolderLabel(f).primary).join('、') || '未选目录'}`
                      : `已接入 ${matched.length} 个邮箱`
                    : preset.subtitle;

              return (
                <ConnectorDirectoryTile
                  key={preset.id}
                  name={preset.label}
                  tag="只读"
                  subtitle={subtitle}
                  logo={<EmailProviderIcon presetId={preset.id} size="md" />}
                  status={connected ? 'connected' : 'disconnected'}
                  manageHref="/connectors?app=email"
                  manageLabel={`管理${preset.label}`}
                  connectLabel={`连接${preset.label}`}
                  disabled={!emailReady || emailBusy}
                  onConnect={() => openEmailOnboarding(preset)}
                  triggerRef={(node) => {
                    triggerRefs.current[preset.id] = node;
                  }}
                />
              );
            })}
          </div>
        </section>
      )}

      {(filter === 'all' || filter === 'office') && (
        <section
          key={`office-${filter}`}
          aria-labelledby="connectors-office-heading"
          className="along-panel-switch space-y-3"
        >
          <h2 id="connectors-office-heading" className="type-label-sm text-muted-foreground">
            办公应用 · 按授权范围访问
          </h2>

          <div className="along-stagger grid grid-cols-1 gap-3 @xl/workspace:grid-cols-2">
            <ConnectorDirectoryTile
              name="飞书"
              tag="按范围"
              subtitle={feishuDetail}
              logo={
                <span className="grid size-11 shrink-0 place-items-center overflow-hidden rounded-xl border border-separator/70 bg-surface [&_img]:size-9">
                  <Image src="/feishu.png" alt="" width={36} height={36} unoptimized />
                </span>
              }
              status={feishuConnected ? 'connected' : 'disconnected'}
              manageHref="/connectors?app=feishu"
              manageLabel="管理飞书"
              connectLabel="连接飞书"
              onConnect={() => {
                setMountedDialog((prev) => ({ ...prev, feishu: true }));
                setOpenDialog('feishu');
              }}
              triggerRef={(node) => {
                feishuTriggerRef.current = node;
              }}
            />

            <ConnectorDirectoryTile
              name="腾讯文档"
              tag="按空间"
              subtitle={tencentDetail}
              logo={
                <span className="grid size-11 shrink-0 place-items-center overflow-hidden rounded-xl border border-separator/70 bg-surface [&_img]:size-8">
                  <Image src="/tencent-docs.ico" alt="" width={32} height={32} unoptimized />
                </span>
              }
              status={tencentConnected ? 'connected' : 'disconnected'}
              manageHref="/connectors?app=tencent-docs"
              manageLabel="管理腾讯文档"
              connectLabel="连接腾讯文档"
              onConnect={() => {
                setMountedDialog((prev) => ({ ...prev, tencent: true }));
                setOpenDialog('tencent');
              }}
              triggerRef={(node) => {
                tencentTriggerRef.current = node;
              }}
            />
          </div>
        </section>
      )}

      {mountedDialog.email && (
        <EmailOnboardingDialog
          open={openDialog === 'email'}
          vm={emailVm}
          finalFocus={() => triggerRefs.current[lastOpenedPresetRef.current] ?? undefined}
          onOpenChange={(next) => setOpenDialog(next ? 'email' : null)}
          onSelectPreset={handleSelectPreset}
        />
      )}

      {mountedDialog.feishu && (
        <FeishuOnboardingDialog
          open={openDialog === 'feishu'}
          personalConnected={personalConnected}
          botConnected={feishuBotConnected}
          finalFocus={() => feishuTriggerRef.current ?? undefined}
          onOpenChange={(next) => {
            setOpenDialog(next ? 'feishu' : null);
            if (!next) {
              refreshOffice();
              feishuBotVm.refresh();
            }
          }}
          onBotConnected={(bot) => feishuBotVm.setBot(bot)}
        />
      )}

      {mountedDialog.tencent && (
        <TencentDocsOnboardingDialog
          open={openDialog === 'tencent'}
          finalFocus={() => tencentTriggerRef.current ?? undefined}
          onOpenChange={(next) => setOpenDialog(next ? 'tencent' : null)}
          onConnected={(connection) => {
            queryClient.setQueryData(queryKeys.tencentDocsStatus, { connection });
          }}
        />
      )}
    </div>
  );
}
