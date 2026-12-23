'use client';

import { useEffect, useRef, useState } from 'react';
import Image from 'next/image';
import { motion } from 'motion/react';
import { AlertCircle, ChevronRight, PanelRight, Plus, ShieldCheck } from 'lucide-react';
import type { ExtensionTokenView } from '@along/contracts';
import { Button } from '@lorelum/lumen-ui/components/button';
import { listExtensionTokens } from '@/features/account/model/extension-tokens';
import { ExtensionOnboardingDialog } from '@/features/account/view/extension-onboarding-dialog';
import { instant, pillSpring, useReducedContentMotion } from '@/shared/ui/content-motion';
import { EmailOnboardingDialog } from './email-onboarding-dialog';
import { EmailProviderIcon } from './email-provider-icon';
import { FeishuOnboardingDialog } from './feishu-onboarding-dialog';
import { TencentDocsOnboardingDialog } from './tencent-docs-onboarding-dialog';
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
import { readFeishuBotStatus, type FeishuBotStatus } from '../model/feishu-connection';
import { tencentDocs, type TencentDocsConnection } from '../model/tencent-docs';
import { useEmailConnector } from '../viewmodel/use-email-connector';

type DirectoryFilter = 'all' | 'email' | 'office';

const FILTERS: ReadonlyArray<{ id: DirectoryFilter; label: string }> = [
  { id: 'all', label: '全部来源' },
  { id: 'email', label: '个人邮箱' },
  { id: 'office', label: '办公与浏览器' },
];

const tileClass =
  'along-card-interactive flex items-center gap-3.5 rounded-2xl border border-separator bg-surface px-4 py-3.5 hover:bg-(--along-sidebar)/60';

const boundaryTagClass =
  'inline-flex shrink-0 items-center rounded-md bg-(--along-selection) px-1.5 py-0.5 text-[11px] font-medium text-brand-ink';

const connectChipClass =
  'along-control grid size-9 shrink-0 place-items-center rounded-control bg-(--along-selection) text-brand-ink hover:bg-(--brand) hover:text-(--primary-foreground) focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-40';

const manageChipClass =
  'along-control inline-flex h-8 shrink-0 items-center gap-1.5 rounded-control border border-brand/35 bg-surface px-3 text-xs font-medium text-brand-ink hover:bg-(--along-selection)/60 focus-visible:outline-2 focus-visible:outline-ring';

export function ConnectorListScreen({
  initialOpen,
}: {
  initialOpen?: 'feishu' | 'tencent-docs' | 'extension';
} = {}) {
  const { status, error: officeError, refresh: refreshOffice } = useOfficeLearningStatus();
  const [feishuBotRefreshSeq, setFeishuBotRefreshSeq] = useState(0);
  const emailVm = useEmailConnector();
  const [filter, setFilter] = useState<DirectoryFilter>('all');
  const [dialogMounted, setDialogMounted] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [extDialogMounted, setExtDialogMounted] = useState(false);
  const [extDialogOpen, setExtDialogOpen] = useState(false);
  const [feishuDialogMounted, setFeishuDialogMounted] = useState(false);
  const [feishuDialogOpen, setFeishuDialogOpen] = useState(false);
  const [tencentDialogMounted, setTencentDialogMounted] = useState(false);
  const [tencentDialogOpen, setTencentDialogOpen] = useState(false);
  const [extItems, setExtItems] = useState<ExtensionTokenView[] | null>(null);
  const [extLoadState, setExtLoadState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [feishuBot, setFeishuBot] = useState<FeishuBotStatus | null>(null);
  const [tencentConnection, setTencentConnection] = useState<TencentDocsConnection | null>(null);
  const extListSeqRef = useRef(0);
  const extAbortRef = useRef<AbortController | null>(null);
  const extTriggerRef = useRef<HTMLElement | null>(null);
  const feishuTriggerRef = useRef<HTMLElement | null>(null);
  const tencentTriggerRef = useRef<HTMLElement | null>(null);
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

  useEffect(() => {
    const controller = new AbortController();
    readFeishuBotStatus(controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setFeishuBot(data);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [feishuBotRefreshSeq]);

  useEffect(() => {
    const controller = new AbortController();
    tencentDocs
      .status(controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setTencentConnection(data.connection);
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  const activeExtCount = extItems?.filter((item) => item.status === 'active').length ?? 0;

  // Support deep links from Activity boundaries (?open=feishu | ?open=tencent-docs | ?open=extension)
  // opening the 3-step onboarding modal post-mount so SettingsPanel registers first.
  useEffect(() => {
    if (initialOpen === 'feishu') {
      setFeishuDialogMounted(true);
      setFeishuDialogOpen(true);
    } else if (initialOpen === 'tencent-docs') {
      setTencentDialogMounted(true);
      setTencentDialogOpen(true);
    } else if (initialOpen === 'extension') {
      setExtDialogMounted(true);
      setExtDialogOpen(true);
    }
  }, [initialOpen]);

  function openExtensionOnboarding() {
    setExtDialogMounted(true);
    setExtDialogOpen(true);
  }

  function openFeishuOnboarding() {
    setFeishuDialogMounted(true);
    setFeishuDialogOpen(true);
  }

  function openTencentOnboarding() {
    setTencentDialogMounted(true);
    setTencentDialogOpen(true);
  }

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
    setDialogMounted(true);
    setDialogOpen(true);
  }

  function handleSelectPreset(preset: EmailProviderPreset) {
    lastOpenedPresetRef.current = preset.id;
    emailVm.applyPreset(preset);
  }

  const showEmailSection = filter === 'all' || filter === 'email';
  const showOfficeSection = filter === 'all' || filter === 'office';
  const reduced = useReducedContentMotion();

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

      <WorkspaceLink href="/connectors?app=mcp" className={`${tileClass} justify-between`}>
        <span>
          <span className="block font-semibold">远程 MCP 服务</span>
          <span className="block text-xs text-muted-foreground">
            管理服务凭据、同步只读工具目录，并在 Bot 设置中分配工具。
          </span>
        </span>
        <ChevronRight className="size-4 shrink-0" aria-hidden="true" />
      </WorkspaceLink>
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

      {showEmailSection && (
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
        <section
          key={`office-${filter}`}
          aria-labelledby="connectors-office-heading"
          className="along-panel-switch space-y-3"
        >
          <h2 id="connectors-office-heading" className="type-label-sm text-muted-foreground">
            办公与浏览器 · 按授权范围访问
          </h2>

          <div className="along-stagger grid grid-cols-1 gap-3 @xl/workspace:grid-cols-2">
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

            {/* Merged Feishu tile (Personal Docs/Calendar + Feishu Bot) */}
            <article className={tileClass} aria-label="飞书">
              <span className="grid size-11 shrink-0 place-items-center overflow-hidden rounded-xl border border-separator/70 bg-surface [&_img]:size-9">
                <Image src="/feishu.png" alt="" width={36} height={36} unoptimized />
              </span>
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex items-center gap-1.5">
                  <h3 className="type-title-sm truncate text-foreground">飞书</h3>
                  <span className={boundaryTagClass}>按范围</span>
                </div>
                <p className="type-body-sm truncate text-muted-foreground">{feishuDetail}</p>
              </div>
              {feishuConnected ? (
                <WorkspaceLink
                  ref={(node) => {
                    feishuTriggerRef.current = node;
                  }}
                  href="/connectors?app=feishu"
                  aria-label="管理飞书"
                  className={manageChipClass}
                >
                  <span className="size-1.5 rounded-full bg-(--brand)" aria-hidden="true" />
                  管理
                </WorkspaceLink>
              ) : (
                <button
                  ref={(node) => {
                    feishuTriggerRef.current = node;
                  }}
                  type="button"
                  aria-label="连接飞书"
                  onClick={openFeishuOnboarding}
                  className={connectChipClass}
                >
                  <Plus className="size-4" strokeWidth={2.2} aria-hidden="true" />
                </button>
              )}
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
                <p className="type-body-sm truncate text-muted-foreground">{tencentDetail}</p>
              </div>
              {tencentConnected ? (
                <WorkspaceLink
                  ref={(node) => {
                    tencentTriggerRef.current = node;
                  }}
                  href="/connectors?app=tencent-docs"
                  aria-label="管理腾讯文档"
                  className={manageChipClass}
                >
                  <span className="size-1.5 rounded-full bg-(--brand)" aria-hidden="true" />
                  管理
                </WorkspaceLink>
              ) : (
                <button
                  ref={(node) => {
                    tencentTriggerRef.current = node;
                  }}
                  type="button"
                  aria-label="连接腾讯文档"
                  onClick={openTencentOnboarding}
                  className={connectChipClass}
                >
                  <Plus className="size-4" strokeWidth={2.2} aria-hidden="true" />
                </button>
              )}
            </article>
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

      {feishuDialogMounted && (
        <FeishuOnboardingDialog
          open={feishuDialogOpen}
          personalConnected={personalConnected}
          botConnected={feishuBotConnected}
          finalFocus={() => feishuTriggerRef.current ?? undefined}
          onOpenChange={(next) => {
            setFeishuDialogOpen(next);
            // Re-sync both personal office-learning and bot pairing status on close so
            // completed personal auth or abandoned legacy upgrades never leave stale state.
            if (!next) {
              refreshOffice();
              setFeishuBotRefreshSeq((seq) => seq + 1);
            }
          }}
          onBotConnected={(bot) => setFeishuBot(bot)}
        />
      )}

      {tencentDialogMounted && (
        <TencentDocsOnboardingDialog
          open={tencentDialogOpen}
          finalFocus={() => tencentTriggerRef.current ?? undefined}
          onOpenChange={setTencentDialogOpen}
          onConnected={(connection) => setTencentConnection(connection)}
        />
      )}
    </div>
  );
}
