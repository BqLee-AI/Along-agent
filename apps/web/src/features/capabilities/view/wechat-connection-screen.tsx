'use client';

import Image from 'next/image';
import { useRef, type FormEvent, type ReactNode } from 'react';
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
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { Select } from '@lorelum/lumen-ui/components/select';
import { Switch } from '@lorelum/lumen-ui/components/switch';
import { ErrorNotice } from '@/shared/ui/page';
import {
  useWechatConnector,
  type PairStatus,
  type WechatStep,
} from '../viewmodel/use-wechat-connector';
import { ConnectorPageHeader } from './connector-page-header';
import {
  CONNECTOR_BOUNDARY_TAG_CLASS as boundaryTagClass,
  CONNECTOR_CONNECT_CHIP_CLASS as connectChipClass,
  CONNECTOR_MANAGE_CHIP_CLASS as manageChipClass,
  CONNECTOR_TILE_CLASS as tileClass,
} from './connection-card';
import {
  StepBar,
  WIZARD_BRAND_CTA_CLASS as brandCta,
  WIZARD_INPUT_CLASS as alongInput,
} from './onboarding-wizard';

const STEP_ORDER: ReadonlyArray<{ id: Exclude<WechatStep, 'done'>; num: number; label: string }> = [
  { id: 'intro', num: 1, label: '约定边界' },
  { id: 'scan', num: 2, label: '扫码确认' },
  { id: 'activate', num: 3, label: '发送激活' },
];

const PAIR_LABELS: Record<PairStatus, string> = {
  waiting: '请用微信扫描下方二维码。',
  scanned: '已扫码，请在微信中确认绑定。',
  pin_required: '请输入微信中显示的验证码。',
  activation_required: '请在刚连接的微信助手会话里发送一次「绑定」。',
  expired: '此二维码已过期，请重新获取。',
};

const WILL_DO = [
  '按你订阅的每日简报主题与时刻向微信推送',
  '支持随时发送测试消息核验推送状态',
  '随时可一键解绑，立即停止后续推送',
];

const NEVER_DO = [
  '绝不读取你的微信聊天记录、联系人或朋友圈',
  '绝不代你向他人或微信群发送任何消息',
  '绝不绕过订阅开关私自发送打扰消息',
];

function WechatLogo() {
  return (
    /* 微信官网页眉标志，来自 https://weixin.qq.com/。 */
    <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-[#2aae67]">
      <Image src="/wechat.svg" alt="" width={28} height={22} unoptimized />
    </span>
  );
}

function ToggleRow({
  icon,
  title,
  description,
  checked,
  disabled,
  onCheckedChange,
}: {
  icon: ReactNode;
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
          className={`grid size-8 shrink-0 place-items-center rounded-xl transition-colors duration-200 ${checked ? 'bg-(--along-selection) text-brand-ink' : 'bg-muted/65 text-muted-foreground'}`}
        >
          {icon}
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
  const vm = useWechatConnector();
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const subtitle = vm.bindingId
    ? '已绑定 · 支持提醒通知与私聊对话'
    : vm.bindingId === null
      ? '扫码绑定，接收提醒通知或私聊助手'
      : vm.error
        ? '状态暂不可用，请重试'
        : '正在检查连接状态…';

  const handlePinSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    vm.submitPin();
  };

  return (
    <div className="along-stagger w-full min-w-0 space-y-5">
      <ConnectorPageHeader
        showBack={false}
        title="聊天工具"
        description="绑定微信，接收提醒通知或直接私聊助手。"
        error={!vm.dialogOpen && vm.bindingId === undefined ? vm.error : null}
        notice={!vm.dialogOpen ? vm.notice : null}
        retryLabel={
          !vm.dialogOpen && vm.bindingId === undefined && vm.error ? '重新读取' : undefined
        }
        onRetry={vm.readStatusAgain}
      />

      <section aria-labelledby="channels-heading" className="space-y-3">
        <h2 id="channels-heading" className="type-label-sm text-muted-foreground">
          已接入通道
        </h2>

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
            {vm.bindingId ? (
              <button
                ref={triggerRef}
                type="button"
                aria-label="管理微信"
                onClick={vm.openManage}
                className={manageChipClass}
              >
                <span className="along-presence-dot" aria-hidden="true" />
                管理
              </button>
            ) : vm.bindingId === null ? (
              <button
                ref={triggerRef}
                type="button"
                aria-label="连接微信"
                onClick={vm.openOnboarding}
                className={connectChipClass}
              >
                <Plus className="size-4" strokeWidth={2.2} aria-hidden="true" />
              </button>
            ) : !vm.error ? (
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
                onClick={vm.readStatusAgain}
                className={connectChipClass}
              >
                <RefreshCw className="size-4" aria-hidden="true" />
              </button>
            )}
          </article>
        </div>
      </section>

      <Dialog open={vm.dialogOpen} onOpenChange={vm.handleDialogOpenChange}>
        <Dialog.Content
          data-testid="wechat-onboarding-dialog"
          finalFocus={() => triggerRef.current ?? undefined}
          className="along-dialog-surface max-h-[88dvh] max-w-[468px] overflow-x-hidden overflow-y-auto rounded-2xl border border-separator bg-surface p-5 shadow-xl sm:p-6"
        >
          {vm.dialogMode === 'manage' ? (
            <div className="space-y-4">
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

              {vm.error ? <ErrorNotice message={vm.error} /> : null}
              {vm.notice ? (
                <p
                  role="status"
                  className="flex items-center gap-2 rounded-xl border border-brand/25 bg-(--along-selection)/55 px-3 py-2 text-xs font-medium text-brand-ink"
                >
                  <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
                  {vm.notice}
                </p>
              ) : null}

              <div className="space-y-1.5">
                <p className="px-1 text-[11px] font-medium text-muted-foreground">通知推送</p>
                <div className="along-record-list divide-y divide-separator overflow-hidden rounded-2xl!">
                  <ToggleRow
                    icon={<Bell className="size-4" aria-hidden="true" />}
                    title="到点提醒"
                    description="提醒到点时发到微信"
                    checked={Boolean(vm.preferences?.reminder)}
                    disabled={vm.busy || vm.confirmUnbind || vm.preferences === null}
                    onCheckedChange={(checked) => vm.togglePreference('reminder', checked)}
                  />
                  <ToggleRow
                    icon={<ShieldCheck className="size-4" aria-hidden="true" />}
                    title="审批通知"
                    description="有待确认操作时发链接到微信"
                    checked={Boolean(vm.preferences?.approval_notice)}
                    disabled={vm.busy || vm.confirmUnbind || vm.preferences === null}
                    onCheckedChange={(checked) => vm.togglePreference('approval_notice', checked)}
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <p className="px-1 text-[11px] font-medium text-muted-foreground">私聊对话</p>
                <div className="along-settings-surface divide-y divide-separator overflow-hidden rounded-2xl!">
                  <ToggleRow
                    icon={<MessageSquareText className="size-4" aria-hidden="true" />}
                    title="微信聊天"
                    description="在微信私聊里直接和助手对话"
                    checked={Boolean(vm.inbound?.enabled)}
                    disabled={
                      vm.busy ||
                      vm.confirmUnbind ||
                      vm.inbound === null ||
                      vm.inbound.binding_status === 'needs_rebind' ||
                      (!vm.inbound.enabled && !vm.selectedBotId)
                    }
                    onCheckedChange={(checked) => vm.updateInbound(checked)}
                  />
                  {vm.inbound?.binding_status === 'needs_rebind' ? (
                    <p
                      role="alert"
                      className="bg-amber-500/10 px-3.5 py-2.5 text-xs text-foreground"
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
                    <div className="min-w-0 max-w-52 flex-1">
                      <Select
                        items={vm.bots.map((bot) => ({ value: bot.id, label: bot.name }))}
                        value={vm.selectedBotId}
                        disabled={
                          vm.busy ||
                          vm.confirmUnbind ||
                          vm.bots.length === 0 ||
                          vm.inbound?.binding_status === 'needs_rebind'
                        }
                        onValueChange={vm.selectDefaultBot}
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
                          {vm.bots.map((bot) => (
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

              <div className="pt-1">
                {vm.confirmUnbind ? (
                  <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-destructive/30 bg-destructive/8 px-3.5 py-3 text-xs">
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
                        disabled={vm.busy}
                        onClick={() => vm.setConfirmUnbind(false)}
                        className="along-control h-8 rounded-control!"
                      >
                        取消
                      </Button>
                      <Button
                        type="button"
                        color="danger"
                        size="sm"
                        disabled={vm.busy}
                        onClick={vm.unbind}
                        className="along-control h-8 rounded-control!"
                      >
                        确认解绑
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center justify-between gap-2 border-t border-separator pt-3.5">
                    <Button
                      type="button"
                      variant="glass"
                      color="default"
                      size="sm"
                      disabled={vm.busy}
                      onClick={vm.sendTest}
                      className="along-control min-h-9 gap-1.5 rounded-control! px-3.5!"
                    >
                      {vm.busy ? (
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
                      disabled={vm.busy}
                      onClick={() => vm.setConfirmUnbind(true)}
                      className="along-control min-h-9 gap-1.5 rounded-control! px-3! text-muted-foreground hover:text-destructive"
                    >
                      <Unlink2 className="size-3.5" aria-hidden="true" />
                      解绑微信
                    </Button>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <>
              {vm.step !== 'done' && (
                <StepBar
                  steps={STEP_ORDER}
                  activeIndex={STEP_ORDER.findIndex((item) => item.id === vm.step)}
                  ariaLabel="微信绑定步骤"
                />
              )}

              <div className={vm.step !== 'done' ? 'pt-4' : ''}>
                {vm.step === 'intro' && (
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
                          {WILL_DO.map((item) => (
                            <li key={item} className="flex items-start gap-2">
                              <Check
                                className="mt-0.5 size-3.5 shrink-0 text-brand-ink"
                                strokeWidth={2.4}
                                aria-hidden="true"
                              />
                              <span>{item}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                      <div className="space-y-2.5 rounded-xl border border-separator bg-muted/50 p-3.5">
                        <p className="type-label-sm flex items-center gap-1.5 text-muted-foreground">
                          <Ban className="size-3.5 shrink-0" aria-hidden="true" />
                          Along 绝不做
                        </p>
                        <ul className="space-y-2 text-xs/5 text-secondary-foreground">
                          {NEVER_DO.map((item) => (
                            <li key={item} className="flex items-start gap-2">
                              <Ban
                                className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                                aria-hidden="true"
                              />
                              <span>{item}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    </div>

                    <Button
                      type="button"
                      variant="solid"
                      className={brandCta}
                      onClick={vm.proceedToScan}
                    >
                      同意边界并获取二维码
                    </Button>
                  </div>
                )}

                {vm.step === 'scan' && (
                  <div className="space-y-4">
                    <button
                      type="button"
                      onClick={vm.backToIntro}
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
                        {vm.busy
                          ? vm.pairing
                            ? '正在处理…'
                            : '正在获取二维码…'
                          : PAIR_LABELS[vm.pairStatus]}
                      </p>
                    </div>

                    {(!vm.pairing && vm.busy) || (vm.pairing && vm.pairStatus !== 'expired') ? (
                      <div className="mx-auto grid aspect-square w-full max-w-52 place-items-center rounded-2xl border border-separator bg-muted/40 p-3">
                        {vm.pairing ? (
                          <Image
                            src={vm.pairing.qr_data_url}
                            alt="微信绑定二维码"
                            width={196}
                            height={196}
                            unoptimized
                            className="h-auto w-full rounded-xl border-8 border-white bg-white"
                          />
                        ) : (
                          <LoaderCircle
                            className="along-spinner size-6 text-brand-ink"
                            aria-hidden="true"
                          />
                        )}
                      </div>
                    ) : null}

                    {vm.pairing && vm.pairStatus === 'pin_required' && (
                      <form onSubmit={handlePinSubmit} className="space-y-3">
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
                            value={vm.pin}
                            onChange={(e) => vm.setPin(e.target.value)}
                            className={alongInput}
                          />
                        </div>
                        <Button
                          type="submit"
                          variant="solid"
                          disabled={vm.busy}
                          className={brandCta}
                        >
                          提交验证码
                        </Button>
                      </form>
                    )}

                    {vm.error && <ErrorNotice message={vm.error} />}
                    {vm.pollError && (
                      <ErrorNotice message={vm.pollError}>
                        <Button type="button" variant="glass" size="sm" onClick={vm.clearPollError}>
                          继续检查扫码状态
                        </Button>
                      </ErrorNotice>
                    )}
                    {!vm.busy && (vm.pairStatus === 'expired' || (!vm.pairing && vm.error)) && (
                      <Button
                        type="button"
                        variant="solid"
                        className={brandCta}
                        onClick={vm.startPairing}
                      >
                        重新获取二维码
                      </Button>
                    )}
                  </div>
                )}

                {vm.step === 'activate' && (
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
                    {vm.pollError && (
                      <ErrorNotice message={vm.pollError}>
                        <Button type="button" variant="glass" size="sm" onClick={vm.clearPollError}>
                          继续检查状态
                        </Button>
                      </ErrorNotice>
                    )}
                  </div>
                )}

                {vm.step === 'done' && (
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
                    {vm.error && <ErrorNotice message={vm.error} />}
                    {vm.notice && (
                      <p
                        role="status"
                        className="rounded-xl border border-brand/25 bg-(--along-selection)/50 px-3.5 py-2.5 text-xs font-medium text-brand-ink"
                      >
                        {vm.notice}
                      </p>
                    )}
                    <div className="flex flex-col gap-2">
                      <Button
                        type="button"
                        variant="solid"
                        disabled={vm.busy}
                        className={brandCta}
                        onClick={vm.sendTest}
                      >
                        {vm.busy ? (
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
                        onClick={() => vm.handleDialogOpenChange(false)}
                      >
                        完成
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </Dialog.Content>
      </Dialog>
    </div>
  );
}
