'use client';

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ExternalLink,
  HelpCircle,
  LoaderCircle,
} from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { Label } from '@lorelum/lumen-ui/components/label';
import { Select } from '@lorelum/lumen-ui/components/select';
import { ErrorNotice } from '@/shared/ui/page';
import WorkspaceLink from '@/shell/view/workspace-link';
import {
  EMAIL_LOOKBACK_PRESETS,
  EMAIL_MAX_MESSAGES_PRESETS,
  EMAIL_PROVIDER_PRESETS,
  findEmailProviderPreset,
  formatEmailFolderLabel,
  matchEmailProviderPresetId,
  type EmailConnectionView,
  type EmailProviderPreset,
  type EmailTlsMode,
} from '../model/email-connector';
import type { useEmailConnector } from '../viewmodel/use-email-connector';
import {
  BoundaryContractCard,
  CollapsibleSection,
  OnboardingWizardDialog,
  SecretPasswordInput,
  WIZARD_BRAND_CTA_CLASS as brandCta,
  WIZARD_INPUT_CLASS as alongInput,
  WizardDoneStage,
  WizardHeader,
} from './connector-shell';
import { EmailProviderIcon } from './email-provider-icon';

type OnboardingStep = 'intro' | 'credentials' | 'scope' | 'done';

const STEP_ORDER: ReadonlyArray<{
  id: Exclude<OnboardingStep, 'done'>;
  num: number;
  label: string;
}> = [
  { id: 'intro', num: 1, label: '约定边界' },
  { id: 'credentials', num: 2, label: '验证连接' },
  { id: 'scope', num: 3, label: '选定范围' },
];

const STEP_INDEX: Record<OnboardingStep, number> = { intro: 0, credentials: 1, scope: 2, done: 3 };

const WILL_DO = [
  '仅按你勾选的目录和时间窗口读取邮件要点',
  '供「常事」按约定节律为你整理私人草稿',
  '加密保存授权码，并将巡检记录留存到「行迹与边界」',
] as const;

const WONT_DO = [
  '绝不改动邮件的未读状态、星标或标签',
  '绝不代你发送、回复、移动或删除任何邮件',
  '绝不默认开启自动记忆学习或跨账号共享',
] as const;

const TLS_MODE_ITEMS: { value: EmailTlsMode; label: string }[] = [
  { value: 'imaps', label: 'IMAPS (993)' },
  { value: 'starttls', label: 'STARTTLS (143/587)' },
];

export function EmailTlsSelect({
  id,
  value,
  disabled,
  triggerClassName,
  onChange,
}: {
  id: string;
  value: EmailTlsMode;
  disabled: boolean;
  triggerClassName: string;
  onChange: (next: EmailTlsMode) => void;
}) {
  return (
    <Select
      items={TLS_MODE_ITEMS}
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        if (next === 'imaps' || next === 'starttls') onChange(next);
      }}
    >
      <Select.Trigger id={id} variant="glass" className={triggerClassName}>
        <Select.Value />
      </Select.Trigger>
      <Select.Content className="z-[60] border border-separator bg-surface! shadow-lg">
        {TLS_MODE_ITEMS.map((item) => (
          <Select.Item key={item.value} value={item.value}>
            {item.label}
          </Select.Item>
        ))}
      </Select.Content>
    </Select>
  );
}

export function EmailScopeLimits({
  idPrefix,
  lookbackDays,
  maxMessagesPerRead,
  disabled,
  showNumericInputs = false,
  onLookbackChange,
  onMaxMessagesChange,
}: {
  idPrefix: string;
  lookbackDays: number;
  maxMessagesPerRead: number;
  disabled: boolean;
  showNumericInputs?: boolean;
  onLookbackChange: (days: number) => void;
  onMaxMessagesChange: (cap: number) => void;
}) {
  const numInputClass =
    'h-8 w-16 rounded-lg border border-separator bg-surface px-2 text-center text-xs font-medium text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50';
  const pillClass = (active: boolean) =>
    `along-control min-h-8 rounded-lg text-xs font-medium focus-visible:outline-2 focus-visible:outline-ring ${
      active
        ? 'bg-(--along-selection) text-brand-ink shadow-2xs'
        : 'text-secondary-foreground hover:text-foreground'
    }`;

  return (
    <div className={showNumericInputs ? 'grid gap-4 sm:grid-cols-2' : 'space-y-3'}>
      <div className="space-y-1.5">
        {showNumericInputs ? (
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor={`${idPrefix}-days`} className="type-label-sm text-muted-foreground">
              回看时间窗口（1–30 天）
            </Label>
            <div className="flex items-center gap-1.5">
              <input
                id={`${idPrefix}-days`}
                type="number"
                min={1}
                max={30}
                disabled={disabled}
                value={lookbackDays}
                onChange={(e) =>
                  onLookbackChange(Math.min(30, Math.max(1, Number(e.target.value) || 1)))
                }
                className={numInputClass}
              />
              <span className="text-xs text-muted-foreground">天</span>
            </div>
          </div>
        ) : (
          <p className="type-label-sm text-muted-foreground">回看时间窗口</p>
        )}
        <div
          className="grid grid-cols-4 gap-1 rounded-xl border border-separator bg-muted/50 p-1"
          role="group"
          aria-label="回看时间窗口"
        >
          {EMAIL_LOOKBACK_PRESETS.map((days) => (
            <button
              key={days}
              type="button"
              disabled={disabled}
              aria-pressed={lookbackDays === days}
              onClick={() => onLookbackChange(days)}
              className={pillClass(lookbackDays === days)}
            >
              {showNumericInputs ? `${days} 天` : `近 ${days} 天`}
            </button>
          ))}
        </div>
      </div>

      <div className="space-y-1.5">
        {showNumericInputs ? (
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor={`${idPrefix}-max`} className="type-label-sm text-muted-foreground">
              单次最多读取（1–20 封）
            </Label>
            <div className="flex items-center gap-1.5">
              <input
                id={`${idPrefix}-max`}
                type="number"
                min={1}
                max={20}
                disabled={disabled}
                value={maxMessagesPerRead}
                onChange={(e) =>
                  onMaxMessagesChange(Math.min(20, Math.max(1, Number(e.target.value) || 1)))
                }
                className={numInputClass}
              />
              <span className="text-xs text-muted-foreground">封</span>
            </div>
          </div>
        ) : (
          <p className="type-label-sm text-muted-foreground">单次最多读取封数</p>
        )}
        <div
          className="grid grid-cols-3 gap-1 rounded-xl border border-separator bg-muted/50 p-1"
          role="group"
          aria-label="单次最多读取封数"
        >
          {EMAIL_MAX_MESSAGES_PRESETS.map((cap) => (
            <button
              key={cap}
              type="button"
              disabled={disabled}
              aria-pressed={maxMessagesPerRead === cap}
              onClick={() => onMaxMessagesChange(cap)}
              className={pillClass(maxMessagesPerRead === cap)}
            >
              {showNumericInputs ? `${cap} 封` : `最多 ${cap} 封`}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

export function EmailOnboardingDialog({
  open,
  vm,
  initialStep = 'intro',
  showProviderSwitcher = false,
  finalFocus,
  onOpenChange,
  onSelectPreset,
  onConnected,
}: {
  open: boolean;
  vm: ReturnType<typeof useEmailConnector>;
  initialStep?: 'intro' | 'credentials';
  showProviderSwitcher?: boolean;
  finalFocus?: () => HTMLElement | null | undefined;
  onOpenChange: (open: boolean) => void;
  onSelectPreset: (preset: EmailProviderPreset) => void;
  onConnected?: (conn: EmailConnectionView) => void;
}) {
  const id = useId();
  const passwordRef = useRef<HTMLInputElement>(null);
  const preset = findEmailProviderPreset(vm.createForm.presetId);
  const busy = vm.pending !== null;

  const [step, setStep] = useState<OnboardingStep>(initialStep);
  const [stepDirection, setStepDirection] = useState<number>(1);
  const stepRef = useRef<OnboardingStep>(initialStep);
  stepRef.current = step;
  const [guideOpen, setGuideOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(preset.showAdvancedByDefault);
  const [pagehideNotice, setPagehideNotice] = useState<string | null>(null);
  const [created, setCreated] = useState<EmailConnectionView | null>(null);

  function goToStep(next: OnboardingStep) {
    setStepDirection(STEP_INDEX[next] >= STEP_INDEX[stepRef.current] ? 1 : -1);
    setStep(next);
  }

  const { clearSecrets, resetCreateFlow, sessionResetSeq } = vm;
  const wasOpenRef = useRef(false);
  const flowGenRef = useRef(0);
  const lastSessionResetSeqRef = useRef(sessionResetSeq);

  useEffect(() => {
    const opening = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!opening) return;
    flowGenRef.current += 1;
    setStepDirection(1);
    setStep(initialStep);
    setGuideOpen(false);
    setAdvancedOpen(preset.showAdvancedByDefault);
    setPagehideNotice(null);
    setCreated(null);
  }, [open, initialStep, preset.showAdvancedByDefault]);

  useEffect(() => {
    if (sessionResetSeq === lastSessionResetSeqRef.current) return;
    lastSessionResetSeqRef.current = sessionResetSeq;
    if (!open) return;
    flowGenRef.current += 1;
    if (passwordRef.current) passwordRef.current.value = '';
    setGuideOpen(false);
    setPagehideNotice(null);
    setCreated(null);
    onOpenChange(false);
  }, [sessionResetSeq, open, onOpenChange]);

  useEffect(() => {
    if (!open) return;
    function handlePageHide() {
      if (passwordRef.current) passwordRef.current.value = '';
      clearSecrets();
      setStep((current) => {
        if (current === 'scope') {
          setPagehideNotice('页面曾离开，已清空授权码与探测缓存，请重新输入授权码并验证。');
          return 'credentials';
        }
        return current;
      });
    }
    window.addEventListener('pagehide', handlePageHide);
    return () => window.removeEventListener('pagehide', handlePageHide);
  }, [open, clearSecrets]);

  function handleOpenChange(next: boolean) {
    if (!next) {
      flowGenRef.current += 1;
      if (passwordRef.current) passwordRef.current.value = '';
      setGuideOpen(false);
      setPagehideNotice(null);
      setCreated(null);
      resetCreateFlow();
    }
    onOpenChange(next);
  }

  function handleSwitchPreset(nextPreset: EmailProviderPreset) {
    if (passwordRef.current) passwordRef.current.value = '';
    setGuideOpen(false);
    setPagehideNotice(null);
    setAdvancedOpen(nextPreset.showAdvancedByDefault);
    onSelectPreset(nextPreset);
  }

  async function handleProbeSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const gen = flowGenRef.current;
    setPagehideNotice(null);
    const ok = await vm.probeNew();
    if (gen !== flowGenRef.current) return;
    if (ok) goToStep('scope');
  }

  async function handleSaveScope() {
    const gen = flowGenRef.current;
    const saved = await vm.saveNew();
    if (gen !== flowGenRef.current) return;
    if (saved) {
      if (passwordRef.current) passwordRef.current.value = '';
      setCreated(saved);
      goToStep('done');
      onConnected?.(saved);
    }
  }

  const selectableFolders = (vm.probedFolders ?? []).filter((f) => f.selectable);
  const isAuthError = Boolean(vm.error && /认证|授权码|密码|登录/.test(vm.error));
  const donePreset = created
    ? findEmailProviderPreset(matchEmailProviderPresetId(created))
    : preset;

  return (
    <OnboardingWizardDialog
      open={open}
      onOpenChange={handleOpenChange}
      testId="email-onboarding-dialog"
      finalFocus={finalFocus}
      steps={STEP_ORDER}
      activeStepIndex={STEP_ORDER.findIndex((item) => item.id === step)}
      stepBarAriaLabel="接入步骤"
      hideStepBar={step === 'done'}
      stepKey={step}
      stepDirection={stepDirection}
    >
      {step === 'intro' && (
        <div className="space-y-5">
          <WizardHeader
            logo={<EmailProviderIcon presetId={preset.id} size="md" />}
            title={`接入 ${preset.label}`}
            badge={
              <span className="inline-flex items-center rounded-md bg-(--along-selection) px-2 py-0.5 text-[11px] font-medium text-brand-ink">
                严格只读
              </span>
            }
            description="接入前先约定读取边界，后续随时可在「行迹与边界」暂停或断开。"
          />
          <BoundaryContractCard
            testId="email-boundary-contract"
            willDo={WILL_DO}
            wontDo={WONT_DO}
          />
          <p className="type-body-sm text-muted-foreground">
            AI 归纳可能存在遗漏，重要决策请以邮箱原文为准。
          </p>
          <Button
            type="button"
            variant="solid"
            className={brandCta}
            onClick={() => goToStep('credentials')}
          >
            同意边界并继续
          </Button>
        </div>
      )}

      {step === 'credentials' && (
        <div className="space-y-4">
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              aria-label="返回上一步"
              disabled={busy}
              onClick={() => goToStep('intro')}
              className="along-control grid size-8 shrink-0 place-items-center rounded-lg border border-separator bg-surface text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-40"
            >
              <ArrowLeft className="size-4" aria-hidden="true" />
            </button>
            <div className="flex min-w-0 items-center gap-2.5">
              <EmailProviderIcon presetId={preset.id} size="sm" />
              <Dialog.Title className="type-title-md truncate">验证 {preset.label}</Dialog.Title>
            </div>
          </div>

          {showProviderSwitcher && (
            <div
              className="inline-flex w-full flex-wrap gap-1 rounded-xl border border-separator bg-muted/60 p-1"
              role="group"
              aria-label="选择邮箱服务商"
            >
              {EMAIL_PROVIDER_PRESETS.map((item) => {
                const active = item.id === preset.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    disabled={busy}
                    aria-pressed={active}
                    onClick={() => handleSwitchPreset(item)}
                    className={`along-control flex-1 rounded-lg px-2.5 py-1.5 text-xs font-medium whitespace-nowrap focus-visible:outline-2 focus-visible:outline-ring ${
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
          )}

          <div className="overflow-hidden rounded-xl border border-brand/25 bg-(--along-selection)/45">
            <button
              type="button"
              aria-expanded={guideOpen}
              onClick={() => setGuideOpen((prev) => !prev)}
              className="along-control flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs font-medium text-brand-ink hover:bg-(--along-selection)/70 focus-visible:outline-2 focus-visible:outline-ring"
            >
              <span className="flex items-center gap-2">
                <HelpCircle className="size-3.5 shrink-0" aria-hidden="true" />
                <span>
                  {preset.id === 'custom'
                    ? '不知道 IMAP 参数和授权码在哪找？查看说明'
                    : `不知道「${preset.passwordLabel}」在哪找？3 步开启并获取`}
                </span>
              </span>
              <ChevronDown
                className={`along-control size-4 shrink-0 ${guideOpen ? 'rotate-180' : ''}`}
                aria-hidden="true"
              />
            </button>

            <CollapsibleSection
              open={guideOpen}
              motionKey="imap-guide"
              testId="imap-onboarding-guide"
              className="border-t border-brand/20 bg-surface/85"
            >
              <div className="space-y-2.5 px-3.5 py-3">
                <ol className="space-y-1.5 text-xs/5 text-secondary-foreground">
                  {preset.guideSteps.map((stepText, idx) => (
                    <li key={stepText} className="flex gap-2">
                      <span className="mt-0.5 grid size-4 shrink-0 place-items-center rounded-full bg-(--along-selection) text-[11px] font-semibold text-brand-ink">
                        {idx + 1}
                      </span>
                      <span className="min-w-0">{stepText}</span>
                    </li>
                  ))}
                </ol>
                {preset.guideUrl && preset.guideUrlLabel && (
                  <a
                    href={preset.guideUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 pt-0.5 text-xs font-medium text-brand-ink underline underline-offset-4 hover:opacity-80"
                  >
                    {preset.guideUrlLabel}
                    <ExternalLink className="size-3.5" aria-hidden="true" />
                  </a>
                )}
              </div>
            </CollapsibleSection>
          </div>

          <form className="space-y-3.5" onSubmit={(event) => void handleProbeSubmit(event)}>
            <div className="space-y-1.5">
              <label htmlFor={`${id}-email`} className="type-label-sm block text-foreground">
                邮箱地址
              </label>
              <input
                id={`${id}-email`}
                type="email"
                required
                autoComplete="email"
                placeholder={preset.emailPlaceholder}
                disabled={busy}
                value={vm.createForm.emailAddress}
                onChange={(e) => vm.updateCreateField('emailAddress', e.target.value)}
                className={alongInput}
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor={`${id}-password`} className="type-label-sm block text-foreground">
                {preset.passwordLabel}
              </label>
              <SecretPasswordInput
                id={`${id}-password`}
                inputRef={passwordRef}
                required
                maxLength={1024}
                placeholder={preset.passwordPlaceholder}
                disabled={busy}
                value={vm.createForm.password}
                onChange={(val) => vm.updateCreateField('password', val)}
                showLabel="显示授权码"
                hideLabel="隐藏授权码"
              />
              <p className="text-xs text-muted-foreground">
                仅在服务端加密保存，验证后绝不再明文回显。
              </p>
            </div>

            {!preset.showAdvancedByDefault && (
              <button
                type="button"
                aria-expanded={advancedOpen}
                disabled={busy}
                onClick={() => setAdvancedOpen((prev) => !prev)}
                className="along-control flex w-full items-center justify-between rounded-lg px-1 py-1 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
              >
                <span>
                  服务器参数（已自动填好：{vm.createForm.imapHost || '待填写'}:
                  {vm.createForm.imapPort}）
                </span>
                <ChevronDown
                  className={`along-control size-3.5 shrink-0 ${advancedOpen ? 'rotate-180' : ''}`}
                  aria-hidden="true"
                />
              </button>
            )}

            <CollapsibleSection open={advancedOpen} motionKey="advanced-params">
              <div className="space-y-2.5 rounded-xl border border-separator bg-muted/40 p-3">
                <div className="space-y-1">
                  <label htmlFor={`${id}-host`} className="type-label-sm block text-foreground">
                    IMAP 服务器地址
                  </label>
                  <input
                    id={`${id}-host`}
                    type="text"
                    required
                    placeholder="imap.example.com"
                    disabled={busy}
                    value={vm.createForm.imapHost}
                    onChange={(e) => vm.updateCreateField('imapHost', e.target.value)}
                    className="h-10 w-full rounded-control border border-border bg-surface px-3 text-sm text-foreground focus-visible:border-brand focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
                  />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <label htmlFor={`${id}-port`} className="type-label-sm block text-foreground">
                      端口
                    </label>
                    <input
                      id={`${id}-port`}
                      type="number"
                      min={1}
                      max={65535}
                      required
                      disabled={busy}
                      value={vm.createForm.imapPort}
                      onChange={(e) =>
                        vm.updateCreateField('imapPort', Number(e.target.value) || 993)
                      }
                      className="h-10 w-full rounded-control border border-border bg-surface px-3 text-sm text-foreground focus-visible:border-brand focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
                    />
                  </div>
                  <div className="space-y-1">
                    <label htmlFor={`${id}-tls`} className="type-label-sm block text-foreground">
                      加密方式
                    </label>
                    <EmailTlsSelect
                      id={`${id}-tls`}
                      value={vm.createForm.tlsMode}
                      disabled={busy}
                      triggerClassName="h-10! min-h-10! w-full rounded-control! border-border! bg-surface! px-3 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                      onChange={(next) => vm.updateCreateField('tlsMode', next)}
                    />
                  </div>
                </div>
                <p className="text-xs/5 text-muted-foreground">
                  仅支持加密只读连接，拒绝明文降级。个人 Outlook.com / Microsoft 365 需
                  OAuth2，当前暂不支持。
                </p>
              </div>
            </CollapsibleSection>

            {pagehideNotice && !vm.error && (
              <p
                role="status"
                className="rounded-xl border border-separator bg-muted/60 px-3 py-2 text-xs/5 text-foreground"
              >
                {pagehideNotice}
              </p>
            )}

            {vm.error && (
              <div className="space-y-2">
                <ErrorNotice message={vm.error} />
                {isAuthError && (
                  <p className="rounded-xl border border-brand/25 bg-(--along-selection)/45 px-3 py-2 text-xs/5 text-foreground">
                    {preset.authTip}
                  </p>
                )}
              </div>
            )}

            <Button
              type="submit"
              variant="solid"
              className={brandCta}
              disabled={
                busy ||
                !vm.createForm.emailAddress.trim() ||
                !vm.createForm.imapHost.trim() ||
                !vm.createForm.password
              }
            >
              {vm.pending === 'probe' ? (
                <>
                  <LoaderCircle className="along-spinner size-4" aria-hidden="true" />
                  正在验证并读取目录…
                </>
              ) : (
                '验证并读取目录'
              )}
            </Button>
          </form>
        </div>
      )}

      {step === 'scope' && (
        <div className="space-y-4">
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              aria-label="返回修改凭据"
              disabled={busy}
              onClick={() => goToStep('credentials')}
              className="along-control grid size-8 shrink-0 place-items-center rounded-lg border border-separator bg-surface text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-40"
            >
              <ArrowLeft className="size-4" aria-hidden="true" />
            </button>
            <div className="min-w-0">
              <Dialog.Title className="type-title-md">圈定只读目录与范围</Dialog.Title>
              <p className="type-body-sm text-muted-foreground">
                未勾选的目录绝不会被扫描；后续可随时收窄或断开。
              </p>
            </div>
          </div>

          <fieldset disabled={busy} className="space-y-2">
            <legend className="type-label-sm text-muted-foreground">
              允许读取的目录（已选 {vm.selectedCreateFolders.length} 个）
            </legend>
            <div className="max-h-48 space-y-1.5 overflow-y-auto pr-1">
              {selectableFolders.map((folder) => {
                const checked = vm.selectedCreateFolders.includes(folder.name);
                const display = formatEmailFolderLabel(folder);
                return (
                  <label
                    key={folder.name}
                    className={`along-control flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-xl border px-3.5 py-2 text-sm ${
                      checked
                        ? 'border-brand/50 bg-(--along-selection) text-foreground'
                        : 'border-separator bg-surface text-foreground hover:bg-muted/40'
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-2.5">
                      <input
                        type="checkbox"
                        className="size-4 shrink-0 accent-(--brand)"
                        checked={checked}
                        onChange={() => vm.toggleCreateFolder(folder.name)}
                      />
                      <span className="min-w-0 font-medium [overflow-wrap:anywhere]">
                        {display.primary}
                      </span>
                    </span>
                    {display.secondary && (
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {display.secondary}
                      </span>
                    )}
                  </label>
                );
              })}
            </div>
          </fieldset>

          <EmailScopeLimits
            idPrefix={`${id}-create`}
            lookbackDays={vm.createForm.lookbackDays}
            maxMessagesPerRead={vm.createForm.maxMessagesPerRead}
            disabled={busy}
            onLookbackChange={(days) => vm.updateCreateField('lookbackDays', days)}
            onMaxMessagesChange={(cap) => vm.updateCreateField('maxMessagesPerRead', cap)}
          />

          <div className="space-y-1">
            <label htmlFor={`${id}-label`} className="type-label-sm block text-muted-foreground">
              备注名称（可选）
            </label>
            <input
              id={`${id}-label`}
              type="text"
              maxLength={120}
              disabled={busy}
              placeholder={`例如：我的${preset.label}`}
              value={vm.createForm.label}
              onChange={(e) => vm.updateCreateField('label', e.target.value)}
              className="h-10 w-full rounded-control border border-border bg-surface px-3.5 text-sm text-foreground placeholder:text-muted-foreground focus-visible:border-brand focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
            />
          </div>

          {vm.error && <ErrorNotice message={vm.error} />}

          <Button
            type="button"
            variant="solid"
            className={brandCta}
            disabled={busy || vm.selectedCreateFolders.length === 0}
            onClick={() => void handleSaveScope()}
          >
            {vm.pending === 'save' ? (
              <>
                <LoaderCircle className="along-spinner size-4" aria-hidden="true" />
                正在加密保存只读范围…
              </>
            ) : (
              '开启只读连接'
            )}
          </Button>
        </div>
      )}

      {step === 'done' && created && (
        <WizardDoneStage
          title={`已接入 ${donePreset.label}`}
          description="已按约定范围开启严格只读连接，并纳入「行迹与边界」统一管控。"
          icon={<Check className="size-6" strokeWidth={2.4} />}
        >
          <div className="space-y-1.5 rounded-xl border border-brand/25 bg-(--along-selection)/40 px-4 py-3">
            <p className="type-title-sm text-foreground [overflow-wrap:anywhere]">
              {created.emailAddress}
            </p>
            <p className="type-body-sm text-secondary-foreground">
              只读范围：{created.folders.map((f) => formatEmailFolderLabel(f).primary).join('、')} ·
              回看近 {created.lookbackDays} 天 · 单次最多 {created.maxMessagesPerRead} 封
            </p>
          </div>

          <div className="space-y-2">
            <Button
              render={<WorkspaceLink href="/tasks?tab=standing" />}
              nativeButton={false}
              role="link"
              variant="solid"
              className={brandCta}
              onClick={() => handleOpenChange(false)}
            >
              去「常事」开启定时邮件巡检
            </Button>
            <div className="grid grid-cols-2 gap-2">
              <Button
                render={<WorkspaceLink href="/activity" />}
                nativeButton={false}
                role="link"
                variant="glass"
                className="min-h-10! h-10! justify-center rounded-control!"
                onClick={() => handleOpenChange(false)}
              >
                查看「行迹与边界」
              </Button>
              <Button
                type="button"
                variant="clear"
                className="min-h-10! h-10! justify-center rounded-control!"
                onClick={() => handleOpenChange(false)}
              >
                完成
              </Button>
            </div>
          </div>
        </WizardDoneStage>
      )}
    </OnboardingWizardDialog>
  );
}
