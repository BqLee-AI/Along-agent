'use client';

import { useEffect, useRef, useState } from 'react';
import Image from 'next/image';
import {
  Brain,
  CalendarDays,
  Check,
  CheckCircle2,
  ChevronRight,
  ExternalLink,
  LoaderCircle,
  QrCode,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { OfficeDeviceCode } from '@/features/office-learning/view/office-device-code';
import { useOfficeLearning } from '@/features/office-learning/viewmodel/use-office-learning';
import { ErrorNotice } from '@/shared/ui/page';
import WorkspaceLink from '@/shell/view/workspace-link';
import {
  changeFeishuBotConnection,
  readFeishuBotStatus,
  type FeishuBotAction,
  type FeishuBotStatus,
} from '../model/feishu-connection';

const brandCta =
  'along-brand-action min-h-11! h-11! w-full rounded-control! type-label-md justify-center';

function UnifiedStepHeader({ step }: { step: 1 | 2 | 3 }) {
  const items = [
    { num: 1, label: '扫码绑定飞书' },
    { num: 2, label: '授权读取云盘与知识库' },
  ] as const;
  return (
    <ol
      aria-label="飞书连接步骤"
      className="grid grid-cols-2 gap-2.5 border-b border-separator pb-3.5"
    >
      {items.map((item) => {
        const done = step > item.num;
        const active = step === item.num;
        return (
          <li key={item.num} className="space-y-1.5">
            <div className="h-1 overflow-hidden rounded-full bg-separator">
              <div
                className={`h-full rounded-full bg-(--brand) transition-all duration-300 ${
                  done || active ? 'w-full' : 'w-0'
                }`}
              />
            </div>
            <div className="flex items-center gap-1.5">
              <span
                className={`grid size-4 shrink-0 place-items-center rounded-full text-[10px] font-semibold transition-colors ${
                  done
                    ? 'bg-(--brand) text-(--primary-foreground)'
                    : active
                      ? 'bg-(--along-selection) text-brand-ink'
                      : 'bg-muted text-muted-foreground'
                }`}
              >
                {done ? (
                  <Check className="size-2.5" strokeWidth={3} aria-hidden="true" />
                ) : (
                  item.num
                )}
              </span>
              <span
                className={`truncate text-xs transition-colors ${
                  active || done ? 'font-medium text-foreground' : 'text-muted-foreground'
                }`}
              >
                {item.label}
              </span>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function UnifiedFeishuFlow({
  onBotConnected,
  onBusyChange,
  onClose,
}: {
  onBotConnected?: (bot: FeishuBotStatus) => void;
  onBusyChange?: (busy: boolean) => void;
  onClose: () => void;
}) {
  const officeVm = useOfficeLearning();
  const { status: officeStatus } = officeVm;
  const [bot, setBot] = useState<FeishuBotStatus>();
  const [botError, setBotError] = useState('');
  const [botBusy, setBotBusy] = useState(false);
  const [botRevision, setBotRevision] = useState(0);
  const flowBusy = botBusy || officeVm.busy;
  useEffect(() => {
    onBusyChange?.(flowBusy);
    return () => onBusyChange?.(false);
  }, [flowBusy, onBusyChange]);
  const [confirmUpgrade, setConfirmUpgrade] = useState(false);
  const [minOfficeEpoch, setMinOfficeEpoch] = useState(0);
  const refreshedAfterBotRef = useRef(false);
  const onBotConnectedRef = useRef(onBotConnected);
  onBotConnectedRef.current = onBotConnected;
  const officeRefreshRef = useRef(officeVm.refresh);
  officeRefreshRef.current = officeVm.refresh;
  const officeEpochRef = useRef(officeVm.statusEpoch);
  officeEpochRef.current = officeVm.statusEpoch;

  // Poll Feishu bot pairing status while dialog is open; stop immediately once connected
  // and keep callbacks in refs so parent rerenders never trigger an unbounded request loop.
  useEffect(() => {
    if (botBusy) return;
    const abort = new AbortController();
    let next: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const data = await readFeishuBotStatus(abort.signal);
        if (abort.signal.aborted) return;
        setBot(data);
        if (data.state === 'connected') {
          onBotConnectedRef.current?.(data);
          if (!refreshedAfterBotRef.current) {
            refreshedAfterBotRef.current = true;
            setMinOfficeEpoch(officeEpochRef.current + 1);
            officeRefreshRef.current();
          }
          return;
        }
        if (data.state === 'preparing' || data.state === 'waiting') next = setTimeout(load, 2_000);
      } catch {
        if (!abort.signal.aborted) {
          setBot(undefined);
          setBotError('无法检查飞书连接状态，请重试。');
        }
      }
    }
    void load();
    return () => {
      abort.abort();
      clearTimeout(next);
    };
  }, [botBusy, botRevision]);

  async function actBot(action: FeishuBotAction) {
    setBotBusy(true);
    setBotError('');
    try {
      const next = await changeFeishuBotConnection(action);
      setBot(next);
      if (next.state === 'connected') {
        onBotConnected?.(next);
        refreshedAfterBotRef.current = true;
        setMinOfficeEpoch(officeEpochRef.current + 1);
        officeVm.refresh();
      }
    } catch (cause) {
      setBotError(
        cause instanceof Error && cause.name !== 'ZodError' ? cause.message : '操作失败，请重试。',
      );
    } finally {
      setBotBusy(false);
    }
  }

  async function upgradeLegacyBot() {
    setBotBusy(true);
    setBotError('');
    setConfirmUpgrade(false);
    try {
      await changeFeishuBotConnection('disconnect');
      refreshedAfterBotRef.current = false;
      const next = await changeFeishuBotConnection('scan');
      setBot(next);
    } catch (cause) {
      setBotError(
        cause instanceof Error && cause.name !== 'ZodError'
          ? cause.message
          : '重新扫码失败，请重试。',
      );
      setBotRevision((n) => n + 1);
    } finally {
      setBotBusy(false);
    }
  }

  const officeConfigured = Boolean(officeStatus?.configured);
  // Only classify a connected bot as needing destructive legacy upgrade after a fresh,
  // successful office-status read explicitly confirms configured === false.
  const officeVerifiedUnconfigured =
    officeStatus !== undefined &&
    !officeVm.statusError &&
    !officeVm.statusLoading &&
    officeVm.statusEpoch >= minOfficeEpoch &&
    !officeStatus.configured;
  const officeVerificationPending =
    bot?.state === 'connected' &&
    !officeConfigured &&
    !officeVm.statusError &&
    !officeVerifiedUnconfigured;
  const documentsConnected =
    officeConfigured && officeStatus?.connections.documents.state === 'connected';
  const calendarConnected =
    officeConfigured && officeStatus?.connections.calendar.state === 'connected';
  const docRoots = (officeStatus?.roots ?? []).filter((root) => root.kind !== 'calendar');
  const scanningCount = docRoots.filter(
    (root) => root.status === 'pending' || root.status === 'scanning',
  ).length;
  const syncedCount = docRoots.filter((root) => root.status === 'ready').length;
  const partialOrFailedCount = docRoots.filter(
    (root) =>
      root.status === 'partial' ||
      root.status === 'permission_denied' ||
      root.status === 'temporary_failure',
  ).length;
  const readDocCount = docRoots.reduce(
    (total, root) =>
      total +
      root.coverage
        .filter((item) => item.state === 'read')
        .reduce((sum, item) => sum + item.count, 0),
    0,
  );

  // Never auto-start mutating bot scans or device-auth attempts on dialog open/deep-link:
  // starting a new attempt invalidates any concurrent authorization in another tab.

  const currentStep: 1 | 2 | 3 = documentsConnected ? 3 : officeConfigured ? 2 : 1;
  const docDevice = officeVm.device?.purpose === 'documents' ? officeVm.device : undefined;
  const calendarDevice = officeVm.device?.purpose === 'calendar' ? officeVm.device : undefined;
  const loading = !officeStatus && !officeVm.statusError;

  return (
    <div className="space-y-4">
      <UnifiedStepHeader step={currentStep} />

      {officeVm.notice && (
        <p
          role="status"
          className="along-toast-enter rounded-xl border border-brand/25 bg-(--along-selection)/65 px-3.5 py-2.5 text-xs font-medium text-brand-ink"
        >
          {officeVm.notice}
        </p>
      )}
      {botError && <ErrorNotice message={botError} />}
      {officeVm.statusError && (
        <div className="space-y-2">
          <ErrorNotice message={officeVm.statusError} />
          <Button type="button" size="sm" variant="glass" onClick={officeVm.refresh}>
            重新检查状态
          </Button>
        </div>
      )}
      {officeVm.operationError && <ErrorNotice message={officeVm.operationError} />}

      {loading && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-2xl border border-separator bg-muted/30 px-4 py-5 text-xs text-muted-foreground"
        >
          <LoaderCircle
            className="along-spinner size-4 shrink-0 text-brand-ink"
            aria-hidden="true"
          />
          正在准备飞书扫码连接…
        </div>
      )}

      {/* Stage 1: Pair unified Feishu app (gives Along both Bot collaboration and App ID/Secret) */}
      {!loading && currentStep === 1 && (
        <div className="along-panel-switch space-y-3">
          {!bot && !botError && (
            <div
              role="status"
              className="flex items-center gap-2 rounded-2xl border border-separator bg-muted/30 px-4 py-5 text-xs text-muted-foreground"
            >
              <LoaderCircle
                className="along-spinner size-4 shrink-0 text-brand-ink"
                aria-hidden="true"
              />
              正在准备飞书扫码…
            </div>
          )}

          {bot?.state === 'preparing' && (
            <div
              role="status"
              className="flex flex-col items-center gap-3 rounded-2xl border border-separator bg-muted/25 px-4 py-8 text-center"
            >
              <LoaderCircle className="along-spinner size-6 text-brand-ink" aria-hidden="true" />
              <p className="text-xs text-muted-foreground">正在生成飞书绑定二维码…</p>
              <Button
                type="button"
                variant="glass"
                size="sm"
                disabled={botBusy}
                onClick={() => void actBot('cancel')}
              >
                取消扫码
              </Button>
            </div>
          )}

          {bot?.state === 'waiting' && (
            <div className="space-y-3 rounded-2xl border border-separator bg-muted/20 p-4 text-center">
              <div className="mx-auto w-fit rounded-2xl border border-separator bg-white p-3 shadow-2xs">
                {/* Locally generated PNG for the current sign-in session; never fetched from a third party. */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={bot.scan.qr} alt="连接飞书二维码" width={184} height={184} />
              </div>
              <div className="space-y-1">
                <p role="status" className="text-xs font-medium text-foreground">
                  打开飞书扫码，一键绑定你的飞书应用与机器人
                </p>
                <p className="text-[11px] text-muted-foreground">
                  绑定完成后将自动进入下一步，授权读取云盘与知识库并生成记忆
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-3 pt-0.5">
                <a
                  className="inline-flex items-center gap-1 text-xs font-medium text-brand-ink underline underline-offset-4"
                  href={bot.scan.url}
                  target="_blank"
                  rel="noreferrer"
                >
                  在飞书打开确认页
                  <ExternalLink className="size-3.5" aria-hidden="true" />
                </a>
                <Button
                  type="button"
                  variant="glass"
                  size="sm"
                  disabled={botBusy}
                  onClick={() => void actBot('cancel')}
                >
                  取消扫码
                </Button>
              </div>
            </div>
          )}

          {bot?.state === 'other_session' && (
            <div className="space-y-3 rounded-2xl border border-amber-500/35 bg-amber-500/8 p-4">
              <p role="status" className="text-xs text-amber-800 dark:text-amber-200">
                另一个登录会话正在进行飞书扫码。取消旧会话扫码后可在此重新生成。
              </p>
              <Button
                type="button"
                variant="glass"
                size="sm"
                disabled={botBusy}
                onClick={() => void actBot('cancel')}
              >
                取消旧扫码
              </Button>
            </div>
          )}

          {(bot?.state === 'idle' || bot?.state === 'failed') && (
            <div className="space-y-3">
              {bot.state === 'failed' && (
                <p
                  role="status"
                  className="rounded-xl border border-amber-500/35 bg-amber-500/8 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-200"
                >
                  上次扫码未完成，点击下方重新生成二维码。
                </p>
              )}
              <Button
                type="button"
                variant="solid"
                className={brandCta}
                disabled={botBusy}
                onClick={() => void actBot('scan')}
              >
                <QrCode className="size-4" aria-hidden="true" />
                生成飞书连接二维码
              </Button>
            </div>
          )}

          {bot?.state === 'connected' && officeVerificationPending && (
            <div
              role="status"
              className="flex items-center gap-2 rounded-2xl border border-separator bg-muted/25 p-4 text-xs text-muted-foreground"
            >
              <LoaderCircle
                className="along-spinner size-4 shrink-0 text-brand-ink"
                aria-hidden="true"
              />
              正在核验飞书云盘与知识库凭据状态…
            </div>
          )}

          {bot?.state === 'connected' && officeVm.statusError && !officeConfigured && (
            <div className="space-y-2.5 rounded-2xl border border-separator bg-muted/25 p-4">
              <p className="text-xs leading-5 text-secondary-foreground">
                暂时无法确认当前飞书「{bot.name}」的资料授权凭据状态，已暂停变更操作，请先重新核验。
              </p>
              <Button
                type="button"
                variant="glass"
                size="sm"
                disabled={officeVm.statusLoading}
                onClick={officeVm.refresh}
              >
                <RefreshCw className="size-3.5" aria-hidden="true" />
                重新核验状态
              </Button>
            </div>
          )}

          {bot?.state === 'connected' && officeVerifiedUnconfigured && (
            <div className="space-y-3 rounded-2xl border border-separator bg-muted/25 p-4">
              <p className="text-xs leading-5 text-secondary-foreground">
                你之前已连接飞书「{bot.name}
                」，但尚未保存云盘与知识库读取凭据。升级需要断开当前机器人连接并重新扫码创建绑定。
              </p>
              {confirmUpgrade ? (
                <div className="space-y-2.5 rounded-xl border border-amber-500/35 bg-amber-500/10 p-3">
                  <p className="text-xs leading-5 text-foreground">
                    确认立即断开现有飞书连接并重新生成扫码二维码？若中途放弃扫码，需重新完成连接。
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="solid"
                      color="danger"
                      size="sm"
                      disabled={botBusy}
                      onClick={() => void upgradeLegacyBot()}
                    >
                      确认断开并重新扫码
                    </Button>
                    <Button
                      type="button"
                      variant="glass"
                      size="sm"
                      disabled={botBusy}
                      onClick={() => setConfirmUpgrade(false)}
                    >
                      取消
                    </Button>
                  </div>
                </div>
              ) : (
                <Button
                  type="button"
                  variant="solid"
                  className={brandCta}
                  disabled={botBusy}
                  onClick={() => setConfirmUpgrade(true)}
                >
                  <RefreshCw className="size-4" aria-hidden="true" />
                  重新扫码启用自动记忆
                </Button>
              )}
            </div>
          )}

          {botError && (
            <Button
              type="button"
              variant="glass"
              size="sm"
              disabled={botBusy}
              onClick={() => {
                setBotError('');
                setBotRevision((n) => n + 1);
              }}
            >
              重新检查
            </Button>
          )}
        </div>
      )}

      {/* Stage 2: Authorize personal read access using the paired Feishu app */}
      {!loading && currentStep === 2 && (
        <div className="along-panel-switch space-y-3">
          {bot?.state === 'connected' && (
            <div className="flex items-center gap-2 rounded-xl border border-brand/25 bg-(--along-selection)/40 px-3 py-2 text-xs font-medium text-brand-ink">
              <CheckCircle2 className="size-4 shrink-0" aria-hidden="true" />
              <span>已绑定飞书「{bot.name}」，继续确认即可自动发现云盘与知识库</span>
            </div>
          )}

          {docDevice?.challenge ? (
            <div className="space-y-2.5">
              <OfficeDeviceCode
                key={docDevice.challenge.attempt.attemptId}
                attempt={docDevice.challenge.attempt}
                deadline={docDevice.challenge.deadline}
              />
              <div className="flex flex-wrap items-center justify-between gap-2 px-1">
                <button
                  type="button"
                  disabled={officeVm.busy}
                  onClick={() => officeVm.authorize('documents')}
                  className="along-control cursor-pointer text-xs font-medium text-muted-foreground underline underline-offset-4 hover:text-foreground"
                >
                  改用浏览器网页授权
                </button>
                <button
                  type="button"
                  disabled={officeVm.busy}
                  onClick={() => officeVm.startDevice('documents')}
                  className="along-control cursor-pointer text-xs font-medium text-brand-ink hover:opacity-80"
                >
                  刷新二维码
                </button>
              </div>
            </div>
          ) : docDevice ? (
            <div
              role="status"
              className="flex flex-col items-center gap-3 rounded-2xl border border-separator bg-muted/25 px-4 py-8 text-center"
            >
              <LoaderCircle className="along-spinner size-6 text-brand-ink" aria-hidden="true" />
              <p className="text-xs text-muted-foreground">正在生成飞书授权二维码…</p>
            </div>
          ) : (
            <div className="space-y-2.5">
              <Button
                type="button"
                variant="solid"
                className={brandCta}
                disabled={officeVm.busy}
                onClick={() => officeVm.startDevice('documents')}
              >
                <QrCode className="size-4" aria-hidden="true" />
                生成云盘与知识库授权码
              </Button>
              <button
                type="button"
                disabled={officeVm.busy}
                onClick={() => officeVm.authorize('documents')}
                className="along-control block w-full cursor-pointer py-1 text-center text-xs text-muted-foreground hover:text-foreground"
              >
                改用浏览器网页授权
              </button>
            </div>
          )}
        </div>
      )}

      {/* Stage 3: Connected & Auto-Learning Memories */}
      {!loading && currentStep === 3 && (
        <div className="along-panel-switch space-y-3.5">
          <div className="space-y-3 rounded-2xl border border-brand/30 bg-(--along-selection)/40 p-4">
            <div className="flex items-start gap-2.5">
              <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-xl bg-brand text-primary-foreground shadow-2xs">
                {scanningCount > 0 ? (
                  <Sparkles className="size-4" aria-hidden="true" />
                ) : (
                  <CheckCircle2 className="size-4" aria-hidden="true" />
                )}
              </span>
              <div className="min-w-0 flex-1 space-y-1">
                <p role="status" className="text-sm font-semibold text-foreground">
                  {officeStatus?.connections.documents.name
                    ? `已连接飞书「${officeStatus.connections.documents.name}」`
                    : '已连接飞书'}
                </p>
                <p className="text-xs leading-5 text-secondary-foreground">
                  {scanningCount > 0
                    ? `已发现 ${docRoots.length} 个资料空间，正在后台扫描并提炼记忆…`
                    : syncedCount > 0 && partialOrFailedCount === 0
                      ? `已完成同步 ${syncedCount} 个资料空间${readDocCount > 0 ? `（覆盖 ${readDocCount} 篇文档）` : ''}，记忆会持续自动更新。`
                      : partialOrFailedCount > 0
                        ? `已发现 ${docRoots.length} 个资料空间：${syncedCount} 个已完成，${partialOrFailedCount} 个部分完成或暂时受限，可在飞书管理页查看详情。`
                        : '已建立连接，随时可在飞书管理页查看或调整同步范围。'}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              <WorkspaceLink
                href="/memories"
                onClick={onClose}
                className="along-control along-brand-action inline-flex h-9 items-center gap-1.5 rounded-control px-3.5 text-xs font-medium"
              >
                <Brain className="size-3.5" aria-hidden="true" />
                前往记忆页查看
              </WorkspaceLink>
              <WorkspaceLink
                href="/connectors?app=feishu"
                onClick={onClose}
                className="along-control inline-flex h-9 items-center gap-1 rounded-control border border-separator bg-surface px-3 text-xs font-medium text-foreground hover:border-brand/40"
              >
                调整同步范围
                <ChevronRight className="size-3.5" aria-hidden="true" />
              </WorkspaceLink>
            </div>
          </div>

          {!calendarConnected && (
            <div className="space-y-2.5 rounded-2xl border border-separator bg-muted/20 p-3.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <CalendarDays
                    className="size-4 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-foreground">顺便接入飞书主日历</p>
                    <p className="truncate text-[11px] text-muted-foreground">
                      只读近期 14 天日程，让每日简报提前关注会议安排
                    </p>
                  </div>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="glass"
                  disabled={officeVm.busy || (!!calendarDevice && !calendarDevice.challenge)}
                  onClick={() => officeVm.startDevice('calendar')}
                >
                  {calendarDevice ? '刷新码' : '扫码接入'}
                </Button>
              </div>
              {calendarDevice?.challenge && (
                <div className="space-y-2 border-t border-separator pt-2.5">
                  <OfficeDeviceCode
                    key={calendarDevice.challenge.attempt.attemptId}
                    attempt={calendarDevice.challenge.attempt}
                    deadline={calendarDevice.challenge.deadline}
                  />
                  <Button type="button" size="sm" variant="clear" onClick={officeVm.cancelDevice}>
                    取消日历授权
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function FeishuOnboardingDialog({
  open,
  finalFocus,
  onOpenChange,
  onBotConnected,
}: {
  open: boolean;
  personalConnected?: boolean;
  botConnected?: boolean;
  finalFocus?: () => HTMLElement | null | undefined;
  onOpenChange: (open: boolean) => void;
  onBotConnected?: (bot: FeishuBotStatus) => void;
}) {
  const [dialogBusy, setDialogBusy] = useState(false);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && dialogBusy) return;
        onOpenChange(next);
      }}
    >
      <Dialog.Content
        data-testid="feishu-onboarding-dialog"
        finalFocus={finalFocus}
        showCloseButton={!dialogBusy}
        className="max-h-[88dvh] max-w-[468px] overflow-x-hidden overflow-y-auto rounded-2xl border border-separator bg-surface p-5 shadow-xl sm:p-6"
      >
        <div className="space-y-4">
          <div className="flex items-center gap-3.5 pr-7">
            <span className="grid size-11 shrink-0 place-items-center overflow-hidden rounded-xl border border-separator/70 bg-surface [&_img]:size-9">
              <Image src="/feishu.png" alt="" width={36} height={36} unoptimized />
            </span>
            <div className="min-w-0 space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <Dialog.Title className="type-title-md">连接飞书</Dialog.Title>
                <span className="inline-flex items-center rounded-full bg-(--along-selection) px-2 py-0.5 text-[11px] font-medium text-brand-ink">
                  扫码自动学记忆
                </span>
              </div>
              <Dialog.Description className="type-body-sm text-muted-foreground">
                飞书应用与个人资料合二为一，扫码后自动同步云盘与知识库并生成关于你的记忆。
              </Dialog.Description>
            </div>
          </div>

          {open && (
            <UnifiedFeishuFlow
              onBotConnected={onBotConnected}
              onBusyChange={setDialogBusy}
              onClose={() => {
                if (!dialogBusy) onOpenChange(false);
              }}
            />
          )}
        </div>
      </Dialog.Content>
    </Dialog>
  );
}
