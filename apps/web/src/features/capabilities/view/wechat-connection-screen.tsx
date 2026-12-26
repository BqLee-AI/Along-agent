'use client';

import Image from 'next/image';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Ban,
  Bell,
  Bot,
  Check,
  CheckCircle2,
  LoaderCircle,
  MessageSquareText,
  Plus,
  RefreshCw,
  Send,
  ShieldCheck,
  Unlink2,
} from 'lucide-react';
import { AnimatePresence, motion, useIsPresent, usePresenceData } from 'motion/react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { Select } from '@lorelum/lumen-ui/components/select';
import { Switch } from '@lorelum/lumen-ui/components/switch';
import { ApiReadError } from '@/shared/http/client';
import { instant, softSpring, useReducedContentMotion } from '@/shared/ui/content-motion';
import { ErrorNotice, PageHeading } from '@/shared/ui/page';
import {
  listWechatBots,
  pairWechat,
  pollWechat,
  readNewsCsrf,
  readWechat,
  readWechatInbound,
  readWechatPreferences,
  testWechat,
  unbindWechat,
  writeWechatInbound,
  writeWechatPreference,
  type WechatBotOption,
  type WechatChannelPreferences,
  type WechatInboundState,
  type WechatPair,
  type WechatPoll,
  type WechatTestStatus,
} from '@/features/news/model/news-api';

type Pairing = WechatPair & { csrf: string };
type PairStatus = Exclude<WechatPoll['status'], 'bound'>;
type WechatStep = 'intro' | 'scan' | 'activate' | 'done';

const STEP_ORDER: ReadonlyArray<{
  id: Exclude<WechatStep, 'done'>;
  num: number;
  label: string;
}> = [
  { id: 'intro', num: 1, label: '约定边界' },
  { id: 'scan', num: 2, label: '扫码确认' },
  { id: 'activate', num: 3, label: '发送激活' },
];

const STEP_INDEX: Record<WechatStep, number> = {
  intro: 0,
  scan: 1,
  activate: 2,
  done: 3,
};

const stepArrive = [0.22, 0.75, 0.25, 1] as const;
const stepDepart = [0.32, 0, 0.67, 0] as const;

const tileClass =
  'along-card-interactive flex items-center gap-3.5 rounded-2xl border border-separator bg-surface px-4 py-3.5 hover:bg-(--along-sidebar)/60';

const boundaryTagClass =
  'inline-flex shrink-0 items-center rounded-md bg-(--along-selection) px-1.5 py-0.5 text-[11px] font-medium text-brand-ink';

const connectChipClass =
  'along-control grid size-9 shrink-0 cursor-pointer place-items-center rounded-control bg-(--along-selection) text-brand-ink hover:bg-(--brand) hover:text-(--primary-foreground) focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-40';

const manageChipClass =
  'along-control inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-control border border-brand/35 bg-surface px-3 text-xs font-medium text-brand-ink hover:bg-(--along-selection)/60 focus-visible:outline-2 focus-visible:outline-ring';

const alongInput =
  'h-11 w-full rounded-control border border-border bg-surface px-3.5 text-sm text-foreground placeholder:text-muted-foreground transition-colors focus-visible:border-brand focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50';

const brandCta =
  'along-brand-action min-h-11! h-11! w-full rounded-control! type-label-md justify-center';

const pairLabels: Record<PairStatus, string> = {
  waiting: '请用微信扫描下方二维码。',
  scanned: '已扫码，请在微信中确认绑定。',
  pin_required: '请输入微信中显示的验证码。',
  activation_required: '请在刚连接的微信助手会话里发送一次「绑定」。',
  expired: '此二维码已过期，请重新获取。',
};

const testLabels: Record<WechatTestStatus, string> = {
  accepted: '测试消息已发出，请在微信查看。',
  failed: '发送失败，请稍后重试。',
  unknown: '状态暂未确认，请先在微信查看。',
};

const failureMessage = (failure: unknown) =>
  failure instanceof Error ? failure.message : '操作失败，请重新读取连接状态。';

function StepStage({ reduced, children }: { reduced: boolean; children: React.ReactNode }) {
  const present = useIsPresent();
  const customDirection = usePresenceData();
  const direction = typeof customDirection === 'number' ? customDirection : 1;
  const enterX = direction >= 0 ? 24 : -24;
  const exitX = direction >= 0 ? -18 : 18;

  return (
    <motion.div
      inert={!present}
      aria-hidden={!present || undefined}
      className={
        present ? 'relative z-[1] min-w-0' : 'pointer-events-none absolute inset-x-0 top-0 min-w-0'
      }
      initial={reduced ? false : { opacity: 0, x: enterX }}
      animate={{
        opacity: 1,
        x: 0,
        transition: reduced ? instant : { duration: 0.22, ease: stepArrive },
      }}
      exit={
        reduced
          ? undefined
          : {
              opacity: 0,
              x: exitX,
              transition: { duration: 0.14, ease: stepDepart },
            }
      }
    >
      {children}
    </motion.div>
  );
}

function StepBar({ step, reduced }: { step: Exclude<WechatStep, 'done'>; reduced: boolean }) {
  const activeIdx = STEP_ORDER.findIndex((item) => item.id === step);
  return (
    <ol
      aria-label="微信绑定步骤"
      className="grid grid-cols-3 gap-2 border-b border-separator pr-7 pb-3.5"
    >
      {STEP_ORDER.map((item, idx) => {
        const done = idx < activeIdx;
        const active = idx === activeIdx;
        const filled = done || active;
        return (
          <li key={item.id} className="space-y-1.5">
            <div className="h-1 overflow-hidden rounded-full bg-separator">
              <motion.div
                className="h-full w-full origin-left rounded-full bg-(--brand)"
                initial={false}
                animate={{ scaleX: filled ? 1 : 0 }}
                transition={reduced ? instant : { duration: 0.26, ease: stepArrive }}
              />
            </div>
            <div className="flex items-center gap-1.5">
              <motion.span
                key={done ? 'done' : 'pending'}
                initial={done && !reduced ? { scale: 0.82 } : false}
                animate={{ scale: 1 }}
                transition={reduced ? instant : { duration: 0.2, ease: stepArrive }}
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
              </motion.span>
              <span
                className={`truncate text-xs transition-colors ${
                  active ? 'font-semibold text-foreground' : 'text-muted-foreground'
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

function WechatLogo() {
  return (
    /* 微信官网页眉标志，来自 https://weixin.qq.com/。 */
    <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-[#2aae67]">
      <Image src="/wechat.svg" alt="" width={28} height={22} unoptimized />
    </span>
  );
}

export function WechatConnectionScreen() {
  const reduced = useReducedContentMotion();
  const [bindingId, setBindingId] = useState<string | null>();
  const [preferences, setPreferences] = useState<WechatChannelPreferences | null>(null);
  const [inbound, setInbound] = useState<WechatInboundState | null>(null);
  const [bots, setBots] = useState<WechatBotOption[]>([]);
  const [selectedBotId, setSelectedBotId] = useState<string>('');
  const [revision, setRevision] = useState(0);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogMode, setDialogMode] = useState<'onboard' | 'manage'>('onboard');
  const [step, setStep] = useState<WechatStep>('intro');
  const [stepDirection, setStepDirection] = useState(1);
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [pairStatus, setPairStatus] = useState<PairStatus>('waiting');
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmUnbind, setConfirmUnbind] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [pollError, setPollError] = useState('');
  const request = useRef<AbortController | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const goToStep = useCallback((next: WechatStep) => {
    setStep((prev) => {
      setStepDirection(STEP_INDEX[next] >= STEP_INDEX[prev] ? 1 : -1);
      return next;
    });
  }, []);

  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    const controller = new AbortController();
    void readWechat(controller.signal).then(
      (value) => {
        if (controller.signal.aborted) return;
        setBindingId(value.binding_id);
        if (!value.binding_id) {
          setPreferences(null);
          setInbound(null);
          return;
        }
        void Promise.all([
          readWechatPreferences(controller.signal),
          readWechatInbound(controller.signal),
          listWechatBots(controller.signal),
        ]).then(
          ([prefs, inboundState, botList]) => {
            if (controller.signal.aborted) return;
            setPreferences(prefs);
            setInbound(inboundState);
            setBots(botList);
            setSelectedBotId((prev) =>
              inboundState.default_bot_id &&
              botList.some((b) => b.id === inboundState.default_bot_id)
                ? inboundState.default_bot_id
                : prev && botList.some((b) => b.id === prev)
                  ? prev
                  : (botList[0]?.id ?? ''),
            );
          },
          (failure) => {
            if (!controller.signal.aborted) setError(failureMessage(failure));
          },
        );
      },
      (failure) => {
        if (!controller.signal.aborted) setError(failureMessage(failure));
      },
    );
    return () => controller.abort();
  }, [revision]);

  const applyPoll = useCallback(
    (result: WechatPoll) => {
      if (result.status === 'bound') {
        if (result.binding_id) setBindingId(result.binding_id);
        else {
          setBindingId(undefined);
          setRevision((value) => value + 1);
        }
        setPairing(null);
        setPin('');
        setMessage('微信已绑定。');
        goToStep('done');
      } else {
        setPairStatus(result.status);
        if (result.status === 'activation_required') {
          goToStep('activate');
        } else if (result.status === 'expired') {
          setPairing(null);
          setPin('');
          goToStep('scan');
        }
      }
    },
    [goToStep],
  );

  const polling = Boolean(
    dialogOpen &&
    dialogMode === 'onboard' &&
    (step === 'scan' || step === 'activate') &&
    pairing &&
    !pollError &&
    pairStatus !== 'expired' &&
    pairStatus !== 'pin_required',
  );

  useEffect(() => {
    if (!pairing || !polling) return;
    const { pair_id, csrf } = pairing;
    const controller = new AbortController();
    let timer = window.setTimeout(tick, 2000);
    async function tick() {
      try {
        const result = await pollWechat(pair_id, csrf, controller.signal);
        if (controller.signal.aborted) return;
        applyPoll(result);
        if (
          result.status !== 'bound' &&
          result.status !== 'expired' &&
          result.status !== 'pin_required'
        ) {
          timer = window.setTimeout(tick, 2000);
        }
      } catch (failure) {
        if (!controller.signal.aborted) setPollError(failureMessage(failure));
      }
    }
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [applyPoll, pairing, polling]);

  async function perform(action: (signal: AbortSignal) => Promise<void>) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await action(controller.signal);
    } catch (failure) {
      if (!controller.signal.aborted) setError(failureMessage(failure));
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setBusy(false);
      }
    }
  }

  function startPairing() {
    void perform(async (signal) => {
      const csrf = await readNewsCsrf(signal);
      const result = await pairWechat(csrf, signal);
      if (signal.aborted) return;
      setPollError('');
      setPin('');
      setPairStatus('waiting');
      setPairing({ ...result, csrf });
    });
  }

  function openOnboarding() {
    setDialogMode('onboard');
    setStep('intro');
    setStepDirection(1);
    setError('');
    setPollError('');
    setMessage('');
    setConfirmUnbind(false);
    setDialogOpen(true);
  }

  function openManage() {
    setDialogMode('manage');
    setError('');
    setMessage('');
    setConfirmUnbind(false);
    setDialogOpen(true);
  }

  function handleDialogOpenChange(open: boolean) {
    setDialogOpen(open);
    if (open) return;
    request.current?.abort();
    request.current = null;
    setBusy(false);
    setPairing(null);
    setPin('');
    setPollError('');
    setError('');
    setConfirmUnbind(false);
    setRevision((value) => value + 1);
  }

  function proceedToScan() {
    goToStep('scan');
    startPairing();
  }

  function backToIntro() {
    request.current?.abort();
    request.current = null;
    setBusy(false);
    setPairing(null);
    setPin('');
    setPollError('');
    setError('');
    goToStep('intro');
  }

  function submitPin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!pairing) return;
    void perform(async (signal) => {
      const result = await pollWechat(pairing.pair_id, pairing.csrf, signal, pin);
      if (signal.aborted) return;
      setPin('');
      applyPoll(result);
      if (result.status === 'pin_required') setError('验证码未通过验证，请检查后重试。');
    });
  }

  function sendTest() {
    void perform(async (signal) => {
      const { status } = await testWechat(await readNewsCsrf(signal), signal);
      if (!signal.aborted) setMessage(testLabels[status]);
    });
  }

  function togglePreference(sourceKind: 'reminder' | 'approval_notice', enabled: boolean) {
    if (enabled && !bindingId) {
      setError('当前未检测到有效的微信绑定，请刷新状态后重试。');
      return;
    }
    void perform(async (signal) => {
      try {
        const saved = await writeWechatPreference(
          enabled
            ? { source_kind: sourceKind, enabled: true, binding_id: bindingId! }
            : { source_kind: sourceKind, enabled: false },
          await readNewsCsrf(signal),
          signal,
        );
        if (signal.aborted) return;
        setPreferences((prev) => ({
          binding_id: saved.binding_id ?? prev?.binding_id ?? bindingId ?? null,
          reminder: sourceKind === 'reminder' ? saved.enabled : (prev?.reminder ?? false),
          approval_notice:
            sourceKind === 'approval_notice' ? saved.enabled : (prev?.approval_notice ?? false),
        }));
        const label = sourceKind === 'reminder' ? '到点提醒' : '审批通知';
        setMessage(saved.enabled ? `已开启${label}。` : `已关闭${label}。`);
      } catch (failure) {
        if (signal.aborted) return;
        if (
          failure instanceof ApiReadError &&
          (failure.status === 409 || failure.code === 'STATE_CONFLICT')
        ) {
          // Re-sync binding and preferences so a stale tab cannot enable notices on a rebound account.
          try {
            const latest = await readWechat(signal);
            if (!signal.aborted) {
              setBindingId(latest.binding_id);
              if (!latest.binding_id) {
                setPreferences(null);
              } else {
                const latestPrefs = await readWechatPreferences(signal);
                if (!signal.aborted) setPreferences(latestPrefs);
              }
            }
          } catch {
            setRevision((value) => value + 1);
          }
          setError('微信绑定已变更，已刷新最新连接与开关状态，请确认后重试。');
          return;
        }
        throw failure;
      }
    });
  }

  function updateInbound(enabled: boolean, botId?: string) {
    const targetBotId = botId ?? selectedBotId;
    if (!bindingId) {
      setError('当前未检测到有效的微信绑定，请刷新状态后重试。');
      return;
    }
    if (enabled && !targetBotId) {
      setError('开启双向微信对话前，请选择一个可用的默认助手并确认当前微信绑定。');
      return;
    }
    const previousBotId = inbound?.default_bot_id ?? selectedBotId;
    void perform(async (signal) => {
      try {
        const saved = await writeWechatInbound(
          enabled
            ? { enabled: true, binding_id: bindingId, default_bot_id: targetBotId }
            : { enabled: false, binding_id: bindingId },
          await readNewsCsrf(signal),
          signal,
        );
        if (signal.aborted) return;
        setInbound(saved);
        if (saved.default_bot_id) setSelectedBotId(saved.default_bot_id);
        setMessage(saved.enabled ? '已开启微信聊天。' : '已关闭微信聊天。');
      } catch (failure) {
        if (signal.aborted) return;
        if (
          failure instanceof ApiReadError &&
          (failure.status === 409 || failure.code === 'STATE_CONFLICT')
        ) {
          try {
            const latest = await readWechat(signal);
            if (!signal.aborted) {
              setBindingId(latest.binding_id);
              if (!latest.binding_id) {
                setPreferences(null);
                setInbound(null);
                setSelectedBotId('');
              } else {
                const [latestPrefs, latestInbound] = await Promise.all([
                  readWechatPreferences(signal),
                  readWechatInbound(signal),
                ]);
                if (!signal.aborted) {
                  setPreferences(latestPrefs);
                  setInbound(latestInbound);
                  setSelectedBotId(latestInbound.default_bot_id ?? '');
                }
              }
            }
          } catch {
            setRevision((value) => value + 1);
          }
          setError('微信绑定或授权状态已变更，已刷新最新状态，请确认后重试。');
          return;
        }
        // Revert optimistic selection to the server-confirmed default Bot on non-409 failure.
        if (previousBotId) setSelectedBotId(previousBotId);
        throw failure;
      }
    });
  }

  function unbind() {
    void perform(async (signal) => {
      const result = await unbindWechat(await readNewsCsrf(signal), signal);
      if (signal.aborted) return;
      setBindingId(result.binding_id);
      setPreferences(null);
      setInbound(null);
      setConfirmUnbind(false);
      setDialogOpen(false);
      setMessage('微信已解绑。');
    });
  }

  function readStatusAgain() {
    setBindingId(undefined);
    setError('');
    setRevision((value) => value + 1);
  }

  const subtitle = bindingId
    ? '已绑定 · 支持提醒通知与私聊对话'
    : bindingId === null
      ? '扫码绑定，接收提醒通知或私聊助手'
      : error
        ? '状态暂不可用，请重试'
        : '正在检查连接状态…';

  return (
    <div className="along-stagger w-full min-w-0 space-y-5">
      <PageHeading title="聊天工具" description="绑定微信，接收提醒通知或直接私聊助手。" />

      <section aria-labelledby="channels-heading" className="space-y-3">
        <h2 id="channels-heading" className="type-label-sm text-muted-foreground">
          已接入通道
        </h2>

        {!dialogOpen && bindingId === undefined && error && (
          <ErrorNotice message={error}>
            <Button type="button" variant="glass" size="sm" onClick={readStatusAgain}>
              重新读取
            </Button>
          </ErrorNotice>
        )}

        {!dialogOpen && message && (
          <p
            role="status"
            className="along-toast-enter inline-flex items-center gap-1.5 rounded-full bg-(--along-selection)/75 px-3.5 py-1.5 text-xs font-medium text-brand-ink"
          >
            <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
            {message}
          </p>
        )}

        <div className="along-stagger grid grid-cols-1 gap-3 @xl/workspace:grid-cols-2">
          <article className={tileClass} aria-label="微信">
            <WechatLogo />
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex items-center gap-1.5">
                <h3 className="type-title-sm truncate text-foreground">微信</h3>
                <span className={boundaryTagClass}>简报推送</span>
              </div>
              <p className="type-body-sm truncate text-muted-foreground">{subtitle}</p>
            </div>
            {bindingId ? (
              <button
                ref={triggerRef}
                type="button"
                aria-label="管理微信"
                onClick={openManage}
                className={manageChipClass}
              >
                <span className="along-presence-dot" aria-hidden="true" />
                管理
              </button>
            ) : bindingId === null ? (
              <button
                ref={triggerRef}
                type="button"
                aria-label="连接微信"
                onClick={openOnboarding}
                className={connectChipClass}
              >
                <Plus className="size-4" strokeWidth={2.2} aria-hidden="true" />
              </button>
            ) : !error ? (
              <span
                role="status"
                aria-label="读取中"
                className="grid size-9 shrink-0 place-items-center text-muted-foreground"
              >
                <LoaderCircle className="along-spinner size-4" aria-hidden="true" />
              </span>
            ) : (
              <button
                type="button"
                aria-label="重新读取微信状态"
                onClick={readStatusAgain}
                className={connectChipClass}
              >
                <RefreshCw className="size-4" aria-hidden="true" />
              </button>
            )}
          </article>
        </div>
      </section>

      <Dialog open={dialogOpen} onOpenChange={handleDialogOpenChange}>
        <Dialog.Content
          data-testid="wechat-onboarding-dialog"
          finalFocus={() => triggerRef.current ?? undefined}
          className="max-h-[88dvh] max-w-[468px] overflow-x-hidden overflow-y-auto rounded-2xl border border-separator bg-surface p-5 shadow-xl sm:p-6"
        >
          {dialogMode === 'manage' ? (
            <div className="along-stagger space-y-4">
              {/* Header */}
              <div className="flex items-center gap-3.5 pr-7">
                <span className="along-avatar-live rounded-xl!">
                  <WechatLogo />
                </span>
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <Dialog.Title className="type-title-md">管理微信</Dialog.Title>
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-(--along-selection) px-2 py-0.5 text-[11px] font-medium text-brand-ink">
                      <span className="along-presence-dot" aria-hidden="true" />
                      已绑定
                    </span>
                  </div>
                  <Dialog.Description className="type-body-sm text-muted-foreground">
                    管理微信通知与私聊对话。
                  </Dialog.Description>
                </div>
              </div>

              {/* Feedback banner */}
              {error ? (
                <div className="along-pop-in">
                  <ErrorNotice message={error} />
                </div>
              ) : null}
              {message ? (
                <p
                  key={message}
                  role="status"
                  className="along-toast-enter flex items-center gap-2 rounded-xl border border-brand/25 bg-(--along-selection)/55 px-3 py-2 text-xs font-medium text-brand-ink"
                >
                  <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
                  {message}
                </p>
              ) : null}

              {/* Notification toggles */}
              <div className="space-y-1.5">
                <p className="px-1 text-[11px] font-medium text-muted-foreground">通知推送</p>
                <div className="along-record-list divide-y divide-separator overflow-hidden rounded-2xl!">
                  <div className="flex items-center justify-between gap-3 px-3.5 py-3 transition-colors duration-150 hover:bg-muted/25">
                    <div className="flex min-w-0 items-center gap-3">
                      <span
                        className={`grid size-8 shrink-0 place-items-center rounded-xl transition-colors duration-200 ${
                          preferences?.reminder
                            ? 'bg-(--along-selection) text-brand-ink'
                            : 'bg-muted/65 text-muted-foreground'
                        }`}
                      >
                        <Bell className="size-4" aria-hidden="true" />
                      </span>
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-foreground">到点提醒</p>
                        <p className="truncate text-xs text-muted-foreground">提醒到点时发到微信</p>
                      </div>
                    </div>
                    <Switch
                      color="success"
                      aria-label="到点提醒"
                      checked={Boolean(preferences?.reminder)}
                      disabled={busy || confirmUnbind || preferences === null}
                      onCheckedChange={(checked) => togglePreference('reminder', checked)}
                    />
                  </div>

                  <div className="flex items-center justify-between gap-3 px-3.5 py-3 transition-colors duration-150 hover:bg-muted/25">
                    <div className="flex min-w-0 items-center gap-3">
                      <span
                        className={`grid size-8 shrink-0 place-items-center rounded-xl transition-colors duration-200 ${
                          preferences?.approval_notice
                            ? 'bg-(--along-selection) text-brand-ink'
                            : 'bg-muted/65 text-muted-foreground'
                        }`}
                      >
                        <ShieldCheck className="size-4" aria-hidden="true" />
                      </span>
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-foreground">审批通知</p>
                        <p className="truncate text-xs text-muted-foreground">
                          有待确认操作时发链接到微信
                        </p>
                      </div>
                    </div>
                    <Switch
                      color="success"
                      aria-label="审批通知"
                      checked={Boolean(preferences?.approval_notice)}
                      disabled={busy || confirmUnbind || preferences === null}
                      onCheckedChange={(checked) => togglePreference('approval_notice', checked)}
                    />
                  </div>
                </div>
              </div>

              {/* Direct chat card */}
              <div className="space-y-1.5">
                <p className="px-1 text-[11px] font-medium text-muted-foreground">私聊对话</p>
                <div className="along-settings-surface divide-y divide-separator overflow-hidden rounded-2xl!">
                  <div className="flex items-center justify-between gap-3 px-3.5 py-3 transition-colors duration-150 hover:bg-muted/25">
                    <div className="flex min-w-0 items-center gap-3">
                      <span
                        className={`grid size-8 shrink-0 place-items-center rounded-xl transition-colors duration-200 ${
                          inbound?.enabled
                            ? 'bg-(--along-selection) text-brand-ink'
                            : 'bg-muted/65 text-muted-foreground'
                        }`}
                      >
                        <MessageSquareText className="size-4" aria-hidden="true" />
                      </span>
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-foreground">微信聊天</p>
                        <p className="truncate text-xs text-muted-foreground">
                          在微信私聊里直接和助手对话
                        </p>
                      </div>
                    </div>
                    <Switch
                      color="success"
                      aria-label="微信聊天"
                      checked={Boolean(inbound?.enabled)}
                      disabled={
                        busy ||
                        confirmUnbind ||
                        inbound === null ||
                        inbound.binding_status === 'needs_rebind' ||
                        (!inbound.enabled && !selectedBotId)
                      }
                      onCheckedChange={(checked) => updateInbound(checked)}
                    />
                  </div>

                  {inbound?.binding_status === 'needs_rebind' ? (
                    <p
                      role="alert"
                      className="along-feedback bg-amber-500/10 px-3.5 py-2.5 text-xs text-foreground"
                    >
                      连接已失效，请解绑后重新扫码。
                    </p>
                  ) : null}

                  <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                    <span
                      id="wechat-inbound-default-bot-label"
                      className="flex shrink-0 items-center gap-2 text-xs font-medium text-muted-foreground"
                    >
                      <Bot className="size-3.5" aria-hidden="true" />
                      默认助手
                    </span>
                    <div className="min-w-0 flex-1 max-w-52">
                      <Select
                        items={bots.map((bot) => ({ value: bot.id, label: bot.name }))}
                        value={selectedBotId}
                        disabled={
                          busy ||
                          confirmUnbind ||
                          bots.length === 0 ||
                          inbound?.binding_status === 'needs_rebind'
                        }
                        onValueChange={(nextBotId) => {
                          if (!nextBotId) return;
                          if (inbound?.enabled) {
                            // When enabled, wait for server confirmation before moving displayed default Bot.
                            updateInbound(true, nextBotId);
                          } else {
                            setSelectedBotId(nextBotId);
                          }
                        }}
                      >
                        <Select.Trigger
                          id="wechat-inbound-default-bot"
                          aria-labelledby="wechat-inbound-default-bot-label"
                          variant="glass"
                          className="along-control h-8! min-h-8! w-full rounded-control! border-separator! bg-surface! px-2.5 text-xs font-medium text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                        >
                          <Select.Value placeholder="暂无可用助手" />
                        </Select.Trigger>
                        <Select.Content className="z-[60] border border-separator bg-popover! shadow-lg">
                          {bots.map((bot) => (
                            <Select.Item key={bot.id} value={bot.id}>
                              {bot.name}
                            </Select.Item>
                          ))}
                        </Select.Content>
                      </Select>
                    </div>
                  </div>
                </div>
              </div>

              {/* Compact footer actions (Send test / Unbind with spring confirmation swap) */}
              <div className="pt-1">
                <AnimatePresence mode="wait" initial={false}>
                  {confirmUnbind ? (
                    <motion.div
                      key="confirm-unbind"
                      initial={reduced ? false : { opacity: 0, y: 6, scale: 0.985 }}
                      animate={{
                        opacity: 1,
                        y: 0,
                        scale: 1,
                        transition: reduced ? instant : softSpring,
                      }}
                      exit={
                        reduced
                          ? { opacity: 0 }
                          : { opacity: 0, y: 4, scale: 0.985, transition: { duration: 0.14 } }
                      }
                      className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-destructive/30 bg-destructive/8 px-3.5 py-3 text-xs"
                    >
                      <div className="flex items-center gap-2 text-foreground">
                        <AlertTriangle
                          className="size-4 shrink-0 text-destructive"
                          aria-hidden="true"
                        />
                        <span className="font-medium">解绑后将停止推送和私聊</span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <Button
                          type="button"
                          variant="clear"
                          size="sm"
                          disabled={busy}
                          onClick={() => setConfirmUnbind(false)}
                          className="along-control h-8 rounded-control!"
                        >
                          取消
                        </Button>
                        <Button
                          type="button"
                          color="danger"
                          size="sm"
                          disabled={busy}
                          onClick={unbind}
                          className="along-control h-8 rounded-control!"
                        >
                          确认解绑
                        </Button>
                      </div>
                    </motion.div>
                  ) : (
                    <motion.div
                      key="footer-actions"
                      initial={reduced ? false : { opacity: 0, y: -4 }}
                      animate={{
                        opacity: 1,
                        y: 0,
                        transition: reduced ? instant : { duration: 0.16 },
                      }}
                      exit={
                        reduced ? { opacity: 0 } : { opacity: 0, transition: { duration: 0.1 } }
                      }
                      className="flex items-center justify-between gap-2 border-t border-separator pt-3.5"
                    >
                      <Button
                        type="button"
                        variant="glass"
                        color="default"
                        size="sm"
                        disabled={busy}
                        onClick={sendTest}
                        className="along-control min-h-9 gap-1.5 rounded-control! px-3.5!"
                      >
                        {busy ? (
                          <LoaderCircle className="along-spinner size-3.5" aria-hidden="true" />
                        ) : (
                          <Send className="size-3.5" aria-hidden="true" />
                        )}
                        发送测试消息
                      </Button>

                      <Button
                        type="button"
                        variant="clear"
                        color="danger"
                        size="sm"
                        disabled={busy}
                        onClick={() => setConfirmUnbind(true)}
                        className="along-control min-h-9 gap-1.5 rounded-control! px-3! text-muted-foreground hover:text-destructive"
                      >
                        <Unlink2 className="size-3.5" aria-hidden="true" />
                        解绑微信
                      </Button>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            </div>
          ) : (
            <>
              {step !== 'done' && <StepBar step={step} reduced={reduced} />}

              <div className={`relative overflow-hidden ${step !== 'done' ? 'pt-4' : ''}`}>
                <AnimatePresence initial={false} custom={stepDirection}>
                  {step === 'intro' && (
                    <StepStage key="intro" reduced={reduced}>
                      <div className="space-y-5">
                        <div className="flex items-center gap-3.5">
                          <WechatLogo />
                          <div className="min-w-0 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <Dialog.Title className="type-title-md">接入微信</Dialog.Title>
                              <span className="inline-flex items-center rounded-md bg-(--along-selection) px-2 py-0.5 text-[11px] font-medium text-brand-ink">
                                简报推送
                              </span>
                            </div>
                            <Dialog.Description className="type-body-sm text-muted-foreground">
                              绑定前先约定推送边界，后续随时可测试通道或一键解绑。
                            </Dialog.Description>
                          </div>
                        </div>

                        <div
                          className="grid gap-3 sm:grid-cols-2"
                          data-testid="wechat-boundary-contract"
                        >
                          <div className="space-y-2.5 rounded-xl border border-brand/25 bg-(--along-selection)/45 p-3.5">
                            <p className="type-label-sm flex items-center gap-1.5 text-brand-ink">
                              <ShieldCheck className="size-3.5 shrink-0" aria-hidden="true" />
                              Along 会做
                            </p>
                            <ul className="space-y-2 text-xs/5 text-foreground">
                              <li className="flex items-start gap-2">
                                <Check
                                  className="mt-0.5 size-3.5 shrink-0 text-brand-ink"
                                  strokeWidth={2.4}
                                  aria-hidden="true"
                                />
                                <span>按你订阅的每日简报主题与时刻向微信推送</span>
                              </li>
                              <li className="flex items-start gap-2">
                                <Check
                                  className="mt-0.5 size-3.5 shrink-0 text-brand-ink"
                                  strokeWidth={2.4}
                                  aria-hidden="true"
                                />
                                <span>支持随时发送测试消息核验推送状态</span>
                              </li>
                              <li className="flex items-start gap-2">
                                <Check
                                  className="mt-0.5 size-3.5 shrink-0 text-brand-ink"
                                  strokeWidth={2.4}
                                  aria-hidden="true"
                                />
                                <span>随时可一键解绑，立即停止后续推送</span>
                              </li>
                            </ul>
                          </div>

                          <div className="space-y-2.5 rounded-xl border border-separator bg-muted/50 p-3.5">
                            <p className="type-label-sm flex items-center gap-1.5 text-muted-foreground">
                              <Ban className="size-3.5 shrink-0" aria-hidden="true" />
                              Along 绝不做
                            </p>
                            <ul className="space-y-2 text-xs/5 text-secondary-foreground">
                              <li className="flex items-start gap-2">
                                <Ban
                                  className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                                  aria-hidden="true"
                                />
                                <span>绝不读取你的微信聊天记录、联系人或朋友圈</span>
                              </li>
                              <li className="flex items-start gap-2">
                                <Ban
                                  className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                                  aria-hidden="true"
                                />
                                <span>绝不代你向他人或微信群发送任何消息</span>
                              </li>
                              <li className="flex items-start gap-2">
                                <Ban
                                  className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                                  aria-hidden="true"
                                />
                                <span>绝不绕过订阅开关私自发送打扰消息</span>
                              </li>
                            </ul>
                          </div>
                        </div>

                        <Button
                          type="button"
                          variant="solid"
                          className={brandCta}
                          onClick={proceedToScan}
                        >
                          同意边界并获取二维码
                        </Button>
                      </div>
                    </StepStage>
                  )}

                  {step === 'scan' && (
                    <StepStage key="scan" reduced={reduced}>
                      <div className="space-y-4">
                        <button
                          type="button"
                          onClick={backToIntro}
                          className="along-control inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
                        >
                          <ArrowLeft className="size-3.5" aria-hidden="true" />
                          返回边界说明
                        </button>

                        <div className="space-y-1 text-center">
                          <Dialog.Title className="type-title-sm text-foreground">
                            微信扫码确认绑定
                          </Dialog.Title>
                          <p role="status" className="type-body-sm text-muted-foreground">
                            {busy
                              ? pairing
                                ? '正在处理…'
                                : '正在获取二维码…'
                              : pairLabels[pairStatus]}
                          </p>
                        </div>

                        {(!pairing && busy) || (pairing && pairStatus !== 'expired') ? (
                          <div className="mx-auto grid aspect-square w-full max-w-52 place-items-center rounded-2xl border border-separator bg-muted/40 p-3">
                            {pairing ? (
                              <Image
                                src={pairing.qr_data_url}
                                alt="微信绑定二维码"
                                width={196}
                                height={196}
                                unoptimized
                                className="along-feedback h-auto w-full rounded-xl border-8 border-white bg-white"
                              />
                            ) : (
                              <LoaderCircle
                                className="along-spinner size-6 text-brand-ink"
                                aria-hidden="true"
                              />
                            )}
                          </div>
                        ) : null}

                        {pairing && pairStatus === 'pin_required' && (
                          <form onSubmit={submitPin} className="space-y-3">
                            <div className="space-y-1.5">
                              <label
                                htmlFor="wechat-pair-pin"
                                className="type-label-md block text-foreground"
                              >
                                微信验证码
                              </label>
                              <input
                                id="wechat-pair-pin"
                                name="pin"
                                required
                                pattern="[0-9]{1,16}"
                                maxLength={16}
                                autoComplete="one-time-code"
                                inputMode="numeric"
                                placeholder="输入微信中显示的验证码"
                                value={pin}
                                onChange={(event) => setPin(event.target.value)}
                                className={alongInput}
                              />
                            </div>
                            <Button
                              type="submit"
                              variant="solid"
                              disabled={busy}
                              className={brandCta}
                            >
                              提交验证码
                            </Button>
                          </form>
                        )}

                        {error && <ErrorNotice message={error} />}

                        {pollError && (
                          <ErrorNotice message={pollError}>
                            <Button
                              type="button"
                              variant="glass"
                              size="sm"
                              onClick={() => setPollError('')}
                            >
                              继续检查扫码状态
                            </Button>
                          </ErrorNotice>
                        )}

                        {!busy && (pairStatus === 'expired' || (!pairing && error)) && (
                          <Button
                            type="button"
                            variant="solid"
                            className={brandCta}
                            onClick={startPairing}
                          >
                            重新获取二维码
                          </Button>
                        )}
                      </div>
                    </StepStage>
                  )}

                  {step === 'activate' && (
                    <StepStage key="activate" reduced={reduced}>
                      <div className="space-y-4 py-2 text-center">
                        <span
                          className="mx-auto grid size-12 place-items-center rounded-2xl bg-(--along-selection) text-brand-ink"
                          aria-hidden="true"
                        >
                          <MessageSquareText className="size-6" />
                        </span>
                        <div className="space-y-1">
                          <Dialog.Title className="type-title-sm text-foreground">
                            最后一步：发送「绑定」
                          </Dialog.Title>
                          <p role="status" className="type-body-sm text-muted-foreground">
                            请在刚连接的微信助手会话里发送一次「绑定」，系统会自动确认完成。
                          </p>
                        </div>
                        <div className="inline-flex items-center gap-2 rounded-full border border-separator bg-muted/40 px-3.5 py-1.5 text-xs text-muted-foreground">
                          <LoaderCircle
                            className="along-spinner size-3.5 text-brand-ink"
                            aria-hidden="true"
                          />
                          正在等待微信确认…
                        </div>
                        {pollError && (
                          <ErrorNotice message={pollError}>
                            <Button
                              type="button"
                              variant="glass"
                              size="sm"
                              onClick={() => setPollError('')}
                            >
                              继续检查状态
                            </Button>
                          </ErrorNotice>
                        )}
                      </div>
                    </StepStage>
                  )}

                  {step === 'done' && (
                    <StepStage key="done" reduced={reduced}>
                      <div className="space-y-5 py-1">
                        <div className="flex items-start gap-3">
                          <span
                            className="grid size-11 shrink-0 place-items-center rounded-2xl bg-(--along-selection) text-brand-ink"
                            aria-hidden="true"
                          >
                            <CheckCircle2 className="size-6" />
                          </span>
                          <div className="min-w-0 space-y-1">
                            <Dialog.Title className="type-title-md">微信已绑定</Dialog.Title>
                            <Dialog.Description className="type-body-sm text-muted-foreground">
                              后续每日简报将推送到这个微信，你也可以立即发送一条测试消息确认。
                            </Dialog.Description>
                          </div>
                        </div>

                        {error && <ErrorNotice message={error} />}
                        {message && (
                          <p
                            role="status"
                            className="rounded-xl border border-brand/25 bg-(--along-selection)/50 px-3.5 py-2.5 text-xs font-medium text-brand-ink"
                          >
                            {message}
                          </p>
                        )}

                        <div className="flex flex-col gap-2">
                          <Button
                            type="button"
                            variant="solid"
                            disabled={busy}
                            className={brandCta}
                            onClick={sendTest}
                          >
                            {busy ? (
                              <LoaderCircle className="along-spinner size-4" aria-hidden="true" />
                            ) : (
                              <Send className="size-4" aria-hidden="true" />
                            )}
                            发送测试消息
                          </Button>
                          <Button
                            type="button"
                            variant="glass"
                            className="min-h-10 w-full justify-center"
                            onClick={() => handleDialogOpenChange(false)}
                          >
                            完成
                          </Button>
                        </div>
                      </div>
                    </StepStage>
                  )}
                </AnimatePresence>
              </div>
            </>
          )}
        </Dialog.Content>
      </Dialog>
    </div>
  );
}
