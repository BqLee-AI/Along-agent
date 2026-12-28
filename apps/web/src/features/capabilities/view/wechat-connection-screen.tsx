'use client';

import Image from 'next/image';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  ArrowLeft,
  Bell,
  Bot,
  LoaderCircle,
  MessageSquareText,
  Send,
  ShieldCheck,
  Unlink2,
  type LucideIcon,
} from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { Select } from '@lorelum/lumen-ui/components/select';
import { Switch } from '@lorelum/lumen-ui/components/switch';
import { isConflictError } from '@/shared/http/client';
import { queryKeys, useAppQuery, useAppQueryClient } from '@/shared/http/query-client';
import { useAsyncAction, useCsrfMutation } from '@/shared/http/use-action';
import { ErrorNotice } from '@/shared/ui/page';
import {
  listWechatBots,
  pairWechat,
  pollWechat,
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
import {
  BoundaryContractCard,
  ConfirmableFooter,
  ConnectorDirectoryTile,
  ConnectorPageShell,
  DialogNoticeBanner,
  OnboardingWizardDialog,
  WIZARD_BRAND_CTA_CLASS as brandCta,
  WIZARD_INPUT_CLASS as alongInput,
  WizardDoneStage,
  WizardHeader,
} from './connector-shell';

type Pairing = WechatPair & { csrf: string };
type PairStatus = Exclude<WechatPoll['status'], 'bound'>;
type WechatStep = 'intro' | 'scan' | 'activate' | 'done';

interface WechatChannelData {
  bindingId: string | null;
  preferences: WechatChannelPreferences | null;
  inbound: WechatInboundState | null;
  bots: WechatBotOption[];
}

const STEP_ORDER: ReadonlyArray<{
  id: Exclude<WechatStep, 'done'>;
  num: number;
  label: string;
}> = [
  { id: 'intro', num: 1, label: '约定边界' },
  { id: 'scan', num: 2, label: '扫码确认' },
  { id: 'activate', num: 3, label: '发送激活' },
];
const STEP_INDEX: Record<WechatStep, number> = { intro: 0, scan: 1, activate: 2, done: 3 };

const WILL_DO = [
  '按你订阅的每日简报主题与时刻向微信推送',
  '支持随时发送测试消息核验推送状态',
  '随时可一键解绑，立即停止后续推送',
] as const;

const WONT_DO = [
  '绝不读取你的微信聊天记录、联系人或朋友圈',
  '绝不代你向他人或微信群发送任何消息',
  '绝不绕过订阅开关私自发送打扰消息',
] as const;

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

async function loadWechatChannel(signal: AbortSignal): Promise<WechatChannelData> {
  const { binding_id } = await readWechat(signal);
  if (!binding_id) {
    return { bindingId: null, preferences: null, inbound: null, bots: [] };
  }
  const [preferences, inbound, bots] = await Promise.all([
    readWechatPreferences(signal),
    readWechatInbound(signal),
    listWechatBots(signal),
  ]);
  return { bindingId: binding_id, preferences, inbound, bots };
}

function WechatLogo() {
  return (
    /* 微信官网页眉标志，来自 https://weixin.qq.com/。 */
    <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-[#2aae67]">
      <Image src="/wechat.svg" alt="" width={28} height={22} unoptimized />
    </span>
  );
}

function WechatToggleRow({
  icon: Icon,
  title,
  description,
  checked,
  disabled,
  onCheckedChange,
}: {
  icon: LucideIcon;
  title: string;
  description: string;
  checked: boolean;
  disabled: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-3 px-3.5 py-3 transition-colors duration-150 hover:bg-muted/25">
      <div className="flex min-w-0 items-center gap-3">
        <span
          className={`grid size-8 shrink-0 place-items-center rounded-xl transition-colors duration-200 ${
            checked ? 'bg-(--along-selection) text-brand-ink' : 'bg-muted/65 text-muted-foreground'
          }`}
        >
          <Icon className="size-4" aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground">{title}</p>
          <p className="truncate text-xs text-muted-foreground">{description}</p>
        </div>
      </div>
      <Switch
        color="success"
        aria-label={title}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onCheckedChange}
      />
    </div>
  );
}

export function WechatConnectionScreen() {
  const queryClient = useAppQueryClient();
  const triggerRef = useRef<HTMLElement | null>(null);

  const [selectedBotId, setSelectedBotId] = useState('');
  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogMode, setDialogMode] = useState<'onboard' | 'manage'>('onboard');
  const [step, setStep] = useState<WechatStep>('intro');
  const [stepDirection, setStepDirection] = useState(1);
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [pairStatus, setPairStatus] = useState<PairStatus>('waiting');
  const [pin, setPin] = useState('');
  const [confirmUnbind, setConfirmUnbind] = useState(false);
  const [pollError, setPollError] = useState('');

  const query = useAppQuery(
    {
      queryKey: queryKeys.wechatChannel,
      queryFn: ({ signal }) => loadWechatChannel(signal),
    },
    queryClient,
  );

  const channel = query.data;
  const bindingId = channel ? channel.bindingId : undefined;
  const preferences = channel?.preferences ?? null;
  const inbound = channel?.inbound ?? null;
  const bots = channel?.bots ?? [];

  useEffect(() => {
    if (!channel?.bindingId) return;
    setSelectedBotId((prev) =>
      channel.inbound?.default_bot_id &&
      channel.bots.some((b) => b.id === channel.inbound!.default_bot_id)
        ? channel.inbound.default_bot_id
        : prev && channel.bots.some((b) => b.id === prev)
          ? prev
          : (channel.bots[0]?.id ?? ''),
    );
  }, [channel]);

  const mutation = useCsrfMutation({
    missingSessionMessage: '请重新登录 Along。',
    formatError: failureMessage,
  });
  const pinAction = useAsyncAction({ formatError: failureMessage });
  const busy = mutation.busy || pinAction.busy;
  const error =
    mutation.error ?? pinAction.error ?? (query.isError ? failureMessage(query.error) : null);
  const message = mutation.notice ?? pinAction.notice ?? '';

  const goToStep = useCallback((next: WechatStep) => {
    setStep((prev) => {
      setStepDirection(STEP_INDEX[next] >= STEP_INDEX[prev] ? 1 : -1);
      return next;
    });
  }, []);

  const syncChannelAfterConflict = useCallback(
    async (signal: AbortSignal, messageText: string) => {
      try {
        const latest = await readWechat(signal);
        if (signal.aborted) return;
        if (!latest.binding_id) {
          queryClient.setQueryData<WechatChannelData>(queryKeys.wechatChannel, {
            bindingId: null,
            preferences: null,
            inbound: null,
            bots: [],
          });
          setSelectedBotId('');
        } else {
          const [latestPrefs, latestInbound] = await Promise.all([
            readWechatPreferences(signal),
            readWechatInbound(signal),
          ]);
          if (signal.aborted) return;
          queryClient.setQueryData<WechatChannelData>(queryKeys.wechatChannel, (prev) => ({
            bindingId: latest.binding_id,
            preferences: latestPrefs,
            inbound: latestInbound,
            bots: prev?.bots ?? [],
          }));
          setSelectedBotId(latestInbound.default_bot_id ?? '');
        }
      } catch {
        void query.refetch();
      }
      mutation.setError(messageText);
    },
    [mutation, query, queryClient],
  );

  const applyPoll = useCallback(
    (result: WechatPoll) => {
      if (result.status === 'bound') {
        if (result.binding_id) {
          queryClient.setQueryData<WechatChannelData>(queryKeys.wechatChannel, (prev) => ({
            bindingId: result.binding_id ?? null,
            preferences: prev?.preferences ?? null,
            inbound: prev?.inbound ?? null,
            bots: prev?.bots ?? [],
          }));
        } else {
          void query.refetch();
        }
        setPairing(null);
        setPin('');
        mutation.setNotice('微信已绑定。');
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
    [goToStep, mutation, query, queryClient],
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

  function startPairing() {
    void mutation.mutate(async (csrf, signal) => {
      const result = await pairWechat(csrf, signal);
      if (signal.aborted) return;
      setPollError('');
      setPin('');
      setPairStatus('waiting');
      setPairing({ ...result, csrf });
    });
  }

  function handleDialogOpenChange(open: boolean) {
    setDialogOpen(open);
    if (open) return;
    mutation.abort();
    pinAction.abort();
    setPairing(null);
    setPin('');
    setPollError('');
    mutation.setError(null);
    pinAction.setError(null);
    setConfirmUnbind(false);
    void query.refetch();
  }

  function submitPin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!pairing) return;
    void pinAction.run(async (signal) => {
      const result = await pollWechat(pairing.pair_id, pairing.csrf, signal, pin);
      if (signal.aborted) return;
      setPin('');
      applyPoll(result);
      if (result.status === 'pin_required') pinAction.setError('验证码未通过验证，请检查后重试。');
    });
  }

  function sendTest() {
    void mutation.mutate(async (csrf, signal) => {
      const { status } = await testWechat(csrf, signal);
      if (!signal.aborted) mutation.setNotice(testLabels[status]);
    });
  }

  function togglePreference(sourceKind: 'reminder' | 'approval_notice', enabled: boolean) {
    if (enabled && !bindingId) {
      mutation.setError('当前未检测到有效的微信绑定，请刷新状态后重试。');
      return;
    }
    void mutation.mutate(async (csrf, signal) => {
      try {
        const saved = await writeWechatPreference(
          enabled
            ? { source_kind: sourceKind, enabled: true, binding_id: bindingId! }
            : { source_kind: sourceKind, enabled: false },
          csrf,
          signal,
        );
        if (signal.aborted) return;
        queryClient.setQueryData<WechatChannelData>(queryKeys.wechatChannel, (prev) =>
          prev
            ? {
                ...prev,
                preferences: {
                  binding_id: saved.binding_id ?? prev.preferences?.binding_id ?? bindingId ?? null,
                  reminder:
                    sourceKind === 'reminder'
                      ? saved.enabled
                      : (prev.preferences?.reminder ?? false),
                  approval_notice:
                    sourceKind === 'approval_notice'
                      ? saved.enabled
                      : (prev.preferences?.approval_notice ?? false),
                },
              }
            : prev,
        );
        const label = sourceKind === 'reminder' ? '到点提醒' : '审批通知';
        mutation.setNotice(saved.enabled ? `已开启${label}。` : `已关闭${label}。`);
      } catch (failure) {
        if (signal.aborted) return;
        if (isConflictError(failure)) {
          await syncChannelAfterConflict(
            signal,
            '微信绑定已变更，已刷新最新连接与开关状态，请确认后重试。',
          );
          return;
        }
        throw failure;
      }
    });
  }

  function updateInbound(enabled: boolean, botId?: string) {
    const targetBotId = botId ?? selectedBotId;
    if (!bindingId) {
      mutation.setError('当前未检测到有效的微信绑定，请刷新状态后重试。');
      return;
    }
    if (enabled && !targetBotId) {
      mutation.setError('开启双向微信对话前，请选择一个可用的默认助手并确认当前微信绑定。');
      return;
    }
    const previousBotId = inbound?.default_bot_id ?? selectedBotId;
    void mutation.mutate(async (csrf, signal) => {
      try {
        const saved = await writeWechatInbound(
          enabled
            ? { enabled: true, binding_id: bindingId, default_bot_id: targetBotId }
            : { enabled: false, binding_id: bindingId },
          csrf,
          signal,
        );
        if (signal.aborted) return;
        queryClient.setQueryData<WechatChannelData>(queryKeys.wechatChannel, (prev) =>
          prev ? { ...prev, inbound: saved } : prev,
        );
        if (saved.default_bot_id) setSelectedBotId(saved.default_bot_id);
        mutation.setNotice(saved.enabled ? '已开启微信聊天。' : '已关闭微信聊天。');
      } catch (failure) {
        if (signal.aborted) return;
        if (isConflictError(failure)) {
          await syncChannelAfterConflict(
            signal,
            '微信绑定或授权状态已变更，已刷新最新状态，请确认后重试。',
          );
          return;
        }
        if (previousBotId) setSelectedBotId(previousBotId);
        throw failure;
      }
    });
  }

  function unbind() {
    void mutation.mutate(async (csrf, signal) => {
      const result = await unbindWechat(csrf, signal);
      if (signal.aborted) return;
      queryClient.setQueryData<WechatChannelData>(queryKeys.wechatChannel, {
        bindingId: result.binding_id,
        preferences: null,
        inbound: null,
        bots: [],
      });
      setConfirmUnbind(false);
      setDialogOpen(false);
      mutation.setNotice('微信已解绑。');
    });
  }

  function readStatusAgain() {
    mutation.clearFeedback();
    pinAction.clearFeedback();
    void query.refetch();
  }

  const tileStatus = bindingId
    ? 'connected'
    : bindingId === null
      ? 'disconnected'
      : error
        ? 'error'
        : 'loading';
  const subtitle = bindingId
    ? '已绑定 · 支持提醒通知与私聊对话'
    : bindingId === null
      ? '扫码绑定，接收提醒通知或私聊助手'
      : error
        ? '状态暂不可用，请重试'
        : '正在检查连接状态…';

  return (
    <ConnectorPageShell
      title="聊天工具"
      description="绑定微信，接收提醒通知或直接私聊助手。"
      maxWidthClassName=""
      className="along-stagger"
      error={!dialogOpen && bindingId === undefined ? error : null}
      errorAction={
        <Button type="button" variant="glass" size="sm" onClick={readStatusAgain}>
          重新读取
        </Button>
      }
      notice={!dialogOpen ? message || null : null}
    >
      <section aria-labelledby="channels-heading" className="space-y-3">
        <h2 id="channels-heading" className="type-label-sm text-muted-foreground">
          已接入通道
        </h2>

        <div className="along-stagger grid grid-cols-1 gap-3 @xl/workspace:grid-cols-2">
          <ConnectorDirectoryTile
            name="微信"
            tag="简报推送"
            subtitle={subtitle}
            logo={<WechatLogo />}
            status={tileStatus}
            manageLabel="管理微信"
            connectLabel="连接微信"
            retryLabel="重新读取微信状态"
            onManage={() => {
              setDialogMode('manage');
              mutation.clearFeedback();
              pinAction.clearFeedback();
              setConfirmUnbind(false);
              setDialogOpen(true);
            }}
            onConnect={() => {
              setDialogMode('onboard');
              setStep('intro');
              setStepDirection(1);
              mutation.clearFeedback();
              pinAction.clearFeedback();
              setPollError('');
              setConfirmUnbind(false);
              setDialogOpen(true);
            }}
            onRetry={readStatusAgain}
            triggerRef={(node) => {
              triggerRef.current = node;
            }}
          />
        </div>
      </section>

      <OnboardingWizardDialog
        open={dialogOpen}
        onOpenChange={handleDialogOpenChange}
        testId="wechat-onboarding-dialog"
        finalFocus={() => triggerRef.current ?? undefined}
        steps={dialogMode === 'onboard' ? STEP_ORDER : undefined}
        activeStepIndex={
          dialogMode === 'onboard' ? STEP_ORDER.findIndex((item) => item.id === step) : undefined
        }
        stepBarAriaLabel="微信绑定步骤"
        hideStepBar={dialogMode === 'manage' || step === 'done'}
        stepKey={dialogMode === 'onboard' ? step : undefined}
        stepDirection={stepDirection}
        stageClassName={dialogMode === 'onboard' && step !== 'done' ? 'pt-4' : ''}
      >
        {dialogMode === 'manage' ? (
          <div className="along-stagger space-y-4">
            <WizardHeader
              className="pr-7"
              logo={
                <span className="along-avatar-live rounded-xl!">
                  <WechatLogo />
                </span>
              }
              title="管理微信"
              badge={
                <span className="inline-flex items-center gap-1.5 rounded-full bg-(--along-selection) px-2 py-0.5 text-[11px] font-medium text-brand-ink">
                  <span className="along-presence-dot" aria-hidden="true" />
                  已绑定
                </span>
              }
              description="管理微信通知与私聊对话。"
            />

            <DialogNoticeBanner error={error} notice={message || null} />

            <div className="space-y-1.5">
              <p className="px-1 text-[11px] font-medium text-muted-foreground">通知推送</p>
              <div className="along-record-list divide-y divide-separator overflow-hidden rounded-2xl!">
                <WechatToggleRow
                  icon={Bell}
                  title="到点提醒"
                  description="提醒到点时发到微信"
                  checked={Boolean(preferences?.reminder)}
                  disabled={busy || confirmUnbind || preferences === null}
                  onCheckedChange={(checked) => togglePreference('reminder', checked)}
                />
                <WechatToggleRow
                  icon={ShieldCheck}
                  title="审批通知"
                  description="有待确认操作时发链接到微信"
                  checked={Boolean(preferences?.approval_notice)}
                  disabled={busy || confirmUnbind || preferences === null}
                  onCheckedChange={(checked) => togglePreference('approval_notice', checked)}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <p className="px-1 text-[11px] font-medium text-muted-foreground">私聊对话</p>
              <div className="along-settings-surface divide-y divide-separator overflow-hidden rounded-2xl!">
                <WechatToggleRow
                  icon={MessageSquareText}
                  title="微信聊天"
                  description="在微信私聊里直接和助手对话"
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
                        if (inbound?.enabled) updateInbound(true, nextBotId);
                        else setSelectedBotId(nextBotId);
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

            <ConfirmableFooter
              confirming={confirmUnbind}
              message="解绑后将停止推送和私聊"
              confirmLabel="确认解绑"
              busy={busy}
              onConfirm={unbind}
              onCancel={() => setConfirmUnbind(false)}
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
            </ConfirmableFooter>
          </div>
        ) : step === 'intro' ? (
          <div className="space-y-5">
            <WizardHeader
              logo={<WechatLogo />}
              title="接入微信"
              badge={
                <span className="inline-flex items-center rounded-md bg-(--along-selection) px-2 py-0.5 text-[11px] font-medium text-brand-ink">
                  简报推送
                </span>
              }
              description="绑定前先约定推送边界，后续随时可测试通道或一键解绑。"
            />
            <BoundaryContractCard
              testId="wechat-boundary-contract"
              willDo={WILL_DO}
              wontDo={WONT_DO}
            />
            <Button
              type="button"
              variant="solid"
              className={brandCta}
              onClick={() => {
                goToStep('scan');
                startPairing();
              }}
            >
              同意边界并获取二维码
            </Button>
          </div>
        ) : step === 'scan' ? (
          <div className="space-y-4">
            <button
              type="button"
              onClick={() => {
                mutation.abort();
                pinAction.abort();
                setPairing(null);
                setPin('');
                setPollError('');
                mutation.setError(null);
                goToStep('intro');
              }}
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
                {busy ? (pairing ? '正在处理…' : '正在获取二维码…') : pairLabels[pairStatus]}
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
                  <label htmlFor="wechat-pair-pin" className="type-label-md block text-foreground">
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
                <Button type="submit" variant="solid" disabled={busy} className={brandCta}>
                  提交验证码
                </Button>
              </form>
            )}

            {error && <ErrorNotice message={error} />}
            {pollError && (
              <ErrorNotice message={pollError}>
                <Button type="button" variant="glass" size="sm" onClick={() => setPollError('')}>
                  继续检查扫码状态
                </Button>
              </ErrorNotice>
            )}
            {!busy && (pairStatus === 'expired' || (!pairing && error)) && (
              <Button type="button" variant="solid" className={brandCta} onClick={startPairing}>
                重新获取二维码
              </Button>
            )}
          </div>
        ) : step === 'activate' ? (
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
              <LoaderCircle className="along-spinner size-3.5 text-brand-ink" aria-hidden="true" />
              正在等待微信确认…
            </div>
            {pollError && (
              <ErrorNotice message={pollError}>
                <Button type="button" variant="glass" size="sm" onClick={() => setPollError('')}>
                  继续检查状态
                </Button>
              </ErrorNotice>
            )}
          </div>
        ) : (
          <WizardDoneStage
            title="微信已绑定"
            description="后续每日简报将推送到这个微信，你也可以立即发送一条测试消息确认。"
          >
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
          </WizardDoneStage>
        )}
      </OnboardingWizardDialog>
    </ConnectorPageShell>
  );
}
