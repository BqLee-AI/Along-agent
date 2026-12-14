'use client';

import { useEffect, useRef, useState } from 'react';
import Image from 'next/image';
import { AlertCircle, ChevronRight, PanelRight, Plus, ShieldCheck } from 'lucide-react';
import type { ExtensionTokenView } from '@along/contracts';
import { Button } from '@lorelum/lumen-ui/components/button';
import { listExtensionTokens } from '@/features/account/model/extension-tokens';
import { ExtensionOnboardingDialog } from '@/features/account/view/extension-onboarding-dialog';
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
  { id: 'all', label: '全部来源' },
  { id: 'email', label: '个人邮箱' },
  { id: 'office', label: '办公与浏览器' },
];

const tileClass =
  'flex items-center gap-3.5 rounded-2xl border border-separator bg-surface px-4 py-3.5 transition-colors hover:border-brand/35 hover:bg-(--along-sidebar)/60';

const boundaryTagClass =
  'inline-flex shrink-0 items-center rounded-md bg-(--along-selection) px-1.5 py-0.5 text-[11px] font-medium text-brand-ink';

const connectChipClass =
  'along-control grid size-9 shrink-0 place-items-center rounded-control bg-(--along-selection) text-brand-ink hover:bg-(--brand) hover:text-(--primary-foreground) focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-40';

const manageChipClass =
  'along-control inline-flex h-8 shrink-0 items-center gap-1.5 rounded-control border border-brand/35 bg-surface px-3 text-xs font-medium text-brand-ink hover:bg-(--along-selection)/60 focus-visible:outline-2 focus-visible:outline-ring';

export function ConnectorListScreen() {
  const { status, error: officeError } = useOfficeLearningStatus();
  const emailVm = useEmailConnector();
  const [filter, setFilter] = useState<DirectoryFilter>('all');
  const [dialogMounted, setDialogMounted] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [extDialogMounted, setExtDialogMounted] = useState(false);
  const [extDialogOpen, setExtDialogOpen] = useState(false);
  const [extItems, setExtItems] = useState<ExtensionTokenView[] | null>(null);
  const [extLoadState, setExtLoadState] = useState<'loading' | 'ready' | 'error'>('loading');
  const extListSeqRef = useRef(0);
  const extAbortRef = useRef<AbortController | null>(null);
  const extTriggerRef = useRef<HTMLElement | null>(null);
  const triggerRefs = useRef<Partial<Record<EmailProviderPresetId, HTMLElement | null>>>({});
  const lastOpenedPresetRef = useRef<EmailProviderPresetId>('qq');

  useEffect(() => {
    const controller = new AbortController();
    extAbortRef.current = controller;
    const seq = ++extListSeqRef.current;
    listExtensionTokens(controller.signal)
      .then((items) => {
        if (controller.signal.aborted || seq !== extListSeqRef.current) return;
        setExtItems(items);
        setExtLoadState('ready');
      })
      .catch(() => {
        if (controller.signal.aborted || seq !== extListSeqRef.current) return;
        setExtLoadState('error');
      });
    return () => {
      extListSeqRef.current += 1;
      controller.abort();
    };
  }, []);

  const activeExtCount = extItems?.filter((item) => item.status === 'active').length ?? 0;

  function openExtensionOnboarding() {
    setExtDialogMounted(true);
    setExtDialogOpen(true);
  }

  const emailReady = emailVm.items !== null && emailVm.ownerId !== null;
  const emailLoading = emailVm.items === null && emailVm.pending === 'load';
  const emailLoadFailed = emailVm.items === null && emailVm.pending !== 'load';
  const emailBusy = emailVm.pending !== null;
  const emails = emailVm.items ?? [];

  const personalConnected =
    status?.configured &&
    (status.connections.documents.state === 'connected' ||
      status.connections.calendar.state === 'connected');
  const personalRootCount = status?.roots.length ?? 0;

  function openEmailOnboarding(preset: EmailProviderPreset) {
    if (!emailReady || emailBusy) return;
    lastOpenedPresetRef.current = preset.id;
    emailVm.resetCreateFlow(preset);
    setDialogMounted(true);
    setDialogOpen(true);
  }

  function handleSelectPreset(preset: EmailProviderPreset) {
    lastOpenedPresetRef.current = preset.id;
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
          ? personalRootCount > 0
            ? `已选 ${personalRootCount} 个学习范围`
            : '已授权，待选择学习范围'
          : '按勾选空间学习文档与日程';

  return (
    <div className="w-full min-w-0 space-y-5">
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
                className={`along-control min-h-7 rounded-lg px-3 text-xs font-medium focus-visible:outline-2 focus-visible:outline-ring ${
                  active
                    ? 'bg-surface text-foreground shadow-2xs'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {item.label}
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

      {showEmailSection && (
        <section aria-labelledby="connectors-email-heading" className="space-y-3">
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

          {!dialogOpen && emailLoadFailed && (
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

          <div className="grid grid-cols-1 gap-3 @xl/workspace:grid-cols-2">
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
                <article key={preset.id} className={tileClass} aria-label={preset.label}>
                  <EmailProviderIcon presetId={preset.id} size="md" />
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center gap-1.5">
                      <h3 className="type-title-sm truncate text-foreground">{preset.label}</h3>
                      <span className={boundaryTagClass}>只读</span>
                    </div>
                    <p className="type-body-sm truncate text-muted-foreground">{subtitle}</p>
                  </div>
                  {connected ? (
                    <WorkspaceLink
                      ref={(node) => {
                        triggerRefs.current[preset.id] = node;
                      }}
                      href="/connectors?app=email"
                      aria-label={`管理${preset.label}`}
                      className={manageChipClass}
                    >
                      <span className="size-1.5 rounded-full bg-(--brand)" aria-hidden="true" />
                      管理
                    </WorkspaceLink>
                  ) : (
                    <button
                      ref={(node) => {
                        triggerRefs.current[preset.id] = node;
                      }}
                      type="button"
                      aria-label={`连接${preset.label}`}
                      disabled={!emailReady || emailBusy}
                      onClick={() => openEmailOnboarding(preset)}
                      className={connectChipClass}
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
            办公与浏览器 · 按授权范围访问
          </h2>

          <div className="grid grid-cols-1 gap-3 @xl/workspace:grid-cols-2">
            <article className={tileClass} aria-label="浏览器侧栏">
              <span
                aria-hidden="true"
                className="grid size-11 shrink-0 place-items-center rounded-xl bg-(--along-selection) text-brand-ink"
              >
                <PanelRight className="size-5" strokeWidth={1.9} />
              </span>
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex items-center gap-1.5">
                  <h3 className="type-title-sm truncate text-foreground">浏览器侧栏</h3>
                  <span className={boundaryTagClass}>按需读取</span>
                </div>
                <p className="type-body-sm truncate text-muted-foreground">
                  {activeExtCount > 0
                    ? `已配对 ${activeExtCount} 个 Chrome / Edge 侧栏`
                    : extLoadState === 'error'
                      ? '状态暂不可用，可前往管理页查看或配对'
                      : '浏览网页时随时提问，仅点击时读取当前页'}
                </p>
              </div>
              {activeExtCount > 0 || extLoadState === 'error' ? (
                <WorkspaceLink
                  ref={(node) => {
                    extTriggerRef.current = node;
                  }}
                  href="/connectors?app=extension"
                  aria-label="管理浏览器侧栏"
                  className={manageChipClass}
                >
                  {activeExtCount > 0 && (
                    <span className="size-1.5 rounded-full bg-(--brand)" aria-hidden="true" />
                  )}
                  管理
                </WorkspaceLink>
              ) : (
                <button
                  ref={(node) => {
                    extTriggerRef.current = node;
                  }}
                  type="button"
                  aria-label="连接浏览器侧栏"
                  onClick={openExtensionOnboarding}
                  className={connectChipClass}
                >
                  <Plus className="size-4" strokeWidth={2.2} aria-hidden="true" />
                </button>
              )}
            </article>

            <article className={tileClass} aria-label="本人飞书资料">
              <span className="grid size-11 shrink-0 place-items-center overflow-hidden rounded-xl border border-separator/70 bg-surface [&_img]:size-9">
                <Image src="/feishu.png" alt="" width={36} height={36} unoptimized />
              </span>
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex items-center gap-1.5">
                  <h3 className="type-title-sm truncate text-foreground">本人飞书资料</h3>
                  <span className={boundaryTagClass}>按范围</span>
                </div>
                <p className="type-body-sm truncate text-muted-foreground">{personalDetail}</p>
              </div>
              <WorkspaceLink
                href="/connectors?app=feishu"
                aria-label={personalConnected ? '管理本人飞书资料' : '连接本人飞书资料'}
                className={personalConnected ? manageChipClass : connectChipClass}
              >
                {personalConnected ? (
                  <>
                    <span className="size-1.5 rounded-full bg-(--brand)" aria-hidden="true" />
                    管理
                  </>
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
                <div className="flex items-center gap-1.5">
                  <h3 className="type-title-sm truncate text-foreground">腾讯文档</h3>
                  <span className={boundaryTagClass}>按空间</span>
                </div>
                <p className="type-body-sm truncate text-muted-foreground">
                  按选定文档空间查阅与整理内容
                </p>
              </div>
              <WorkspaceLink
                href="/connectors?app=tencent-docs"
                aria-label="连接腾讯文档"
                className={connectChipClass}
              >
                <Plus className="size-4" strokeWidth={2.2} aria-hidden="true" />
              </WorkspaceLink>
            </article>

            <FeishuBotConnection layout="tile" />
          </div>
        </section>
      )}

      {dialogMounted && (
        <EmailOnboardingDialog
          open={dialogOpen}
          vm={emailVm}
          finalFocus={() => triggerRefs.current[lastOpenedPresetRef.current] ?? undefined}
          onOpenChange={setDialogOpen}
          onSelectPreset={handleSelectPreset}
        />
      )}

      {extDialogMounted && (
        <ExtensionOnboardingDialog
          open={extDialogOpen}
          finalFocus={() => extTriggerRef.current ?? undefined}
          onOpenChange={setExtDialogOpen}
          onIssued={(item) => {
            extListSeqRef.current += 1;
            extAbortRef.current?.abort();
            setExtLoadState('ready');
            setExtItems((prev) => [
              item,
              ...(prev ?? []).filter((existing) => existing.id !== item.id),
            ]);
          }}
        />
      )}
    </div>
  );
}
