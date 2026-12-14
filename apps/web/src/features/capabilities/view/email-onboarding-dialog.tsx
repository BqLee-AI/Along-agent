'use client';

import { useEffect, useId, useRef, useState } from 'react';
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Eye,
  EyeOff,
  LoaderCircle,
  Lock,
  Sparkles,
} from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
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
import { EmailProviderIcon } from './email-provider-icon';

type OnboardingStep = 'intro' | 'credentials' | 'scope' | 'done';

const softInput =
  'h-12 w-full rounded-2xl border border-transparent bg-muted px-4 text-sm text-foreground placeholder:text-muted-foreground transition-colors focus-visible:border-foreground/30 focus-visible:bg-surface focus-visible:outline-none disabled:opacity-50';

const primaryPill =
  'along-primary-action min-h-11! h-11! w-full rounded-full! type-label-md justify-center';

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
  // Single source of truth: provider header/guide always reflects the actual createForm preset.
  const preset = findEmailProviderPreset(vm.createForm.presetId);
  const busy = vm.pending !== null;

  const [step, setStep] = useState<OnboardingStep>(initialStep);
  const [guideOpen, setGuideOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(preset.showAdvancedByDefault);
  const [showPassword, setShowPassword] = useState(false);
  const [pagehideNotice, setPagehideNotice] = useState<string | null>(null);
  const [created, setCreated] = useState<EmailConnectionView | null>(null);

  const { clearSecrets, resetCreateFlow, sessionResetSeq } = vm;
  const wasOpenRef = useRef(false);
  const flowGenRef = useRef(0);
  const lastSessionResetSeqRef = useRef(sessionResetSeq);

  // Reset local wizard state only when the dialog opens fresh (false -> true),
  // so switching providers inside Step 2 stays on Step 2 without kicking back to intro.
  useEffect(() => {
    const opening = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!opening) return;
    flowGenRef.current += 1;
    setStep(initialStep);
    setGuideOpen(false);
    setAdvancedOpen(preset.showAdvancedByDefault);
    setShowPassword(false);
    setPagehideNotice(null);
    setCreated(null);
  }, [open, initialStep, preset.showAdvancedByDefault]);

  // Close the dialog immediately if the Along session became invalid or switched accounts.
  useEffect(() => {
    if (sessionResetSeq === lastSessionResetSeqRef.current) return;
    lastSessionResetSeqRef.current = sessionResetSeq;
    if (!open) return;
    flowGenRef.current += 1;
    if (passwordRef.current) passwordRef.current.value = '';
    setShowPassword(false);
    setGuideOpen(false);
    setPagehideNotice(null);
    setCreated(null);
    onOpenChange(false);
  }, [sessionResetSeq, open, onOpenChange]);

  // Ensure secrets are wiped immediately on pagehide while the dialog is open;
  // if we were on Step 3 (scope), step back to credentials with a clear notice instead of an empty list.
  useEffect(() => {
    if (!open) return;
    function handlePageHide() {
      if (passwordRef.current) passwordRef.current.value = '';
      setShowPassword(false);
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
      setShowPassword(false);
      setGuideOpen(false);
      setPagehideNotice(null);
      setCreated(null);
      resetCreateFlow();
    }
    onOpenChange(next);
  }

  function handleSwitchPreset(nextPreset: EmailProviderPreset) {
    if (passwordRef.current) passwordRef.current.value = '';
    setShowPassword(false);
    setGuideOpen(false);
    setPagehideNotice(null);
    setAdvancedOpen(nextPreset.showAdvancedByDefault);
    onSelectPreset(nextPreset);
  }

  async function handleProbeSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const gen = flowGenRef.current;
    setPagehideNotice(null);
    const ok = await vm.probeNew();
    if (gen !== flowGenRef.current) return;
    if (ok) {
      setShowPassword(false);
      setStep('scope');
    }
  }

  async function handleSaveScope() {
    const gen = flowGenRef.current;
    const saved = await vm.saveNew();
    if (gen !== flowGenRef.current) return;
    if (saved) {
      if (passwordRef.current) passwordRef.current.value = '';
      setShowPassword(false);
      setCreated(saved);
      setStep('done');
      onConnected?.(saved);
    }
  }

  const selectableFolders = (vm.probedFolders ?? []).filter((f) => f.selectable);
  const isAuthError = Boolean(vm.error && /认证|授权码|密码|登录/.test(vm.error));
  const donePreset = created
    ? findEmailProviderPreset(matchEmailProviderPresetId(created))
    : preset;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <Dialog.Content
        data-testid="email-onboarding-dialog"
        finalFocus={finalFocus}
        className="max-h-[88dvh] max-w-[440px] overflow-y-auto rounded-3xl border border-separator bg-surface p-6 shadow-xl sm:p-7"
      >
        {step === 'intro' && (
          <div className="space-y-6">
            <Dialog.Header className="items-center space-y-2 pr-0! text-center">
              <div className="mx-auto">
                <EmailProviderIcon presetId={preset.id} size="lg" />
              </div>
              <Dialog.Title className="type-title-lg pt-1">{preset.label}</Dialog.Title>
              <Dialog.Description className="type-body-sm text-muted-foreground">
                {preset.subtitle}
              </Dialog.Description>
            </Dialog.Header>

            <ul className="space-y-4">
              <li className="flex items-start gap-3">
                <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg bg-muted text-foreground">
                  <Sparkles className="size-4" aria-hidden="true" />
                </span>
                <div className="min-w-0 space-y-0.5">
                  <p className="type-title-sm text-foreground">让 Along 更好地帮你</p>
                  <p className="type-body-sm text-muted-foreground">
                    连接 {preset.label} 后，Along
                    可按你确认的只读范围查找邮件、提炼重点、整理待跟进事项，不会改动未读状态或代发邮件。
                  </p>
                </div>
              </li>
              <li className="flex items-start gap-3">
                <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg bg-muted text-foreground">
                  <Lock className="size-4" aria-hidden="true" />
                </span>
                <div className="min-w-0 space-y-0.5">
                  <p className="type-title-sm text-foreground">数据由你掌控</p>
                  <p className="type-body-sm text-muted-foreground">
                    授权码会加密保存，仅供你本人只读使用，绝不与他人共享。你可以随时在「连接应用」或「行迹与边界」中断开或暂停。
                  </p>
                </div>
              </li>
              <li className="flex items-start gap-3">
                <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg bg-muted text-foreground">
                  <Eye className="size-4" aria-hidden="true" />
                </span>
                <div className="min-w-0 space-y-0.5">
                  <p className="type-title-sm text-foreground">需要保持关注</p>
                  <p className="type-body-sm text-muted-foreground">
                    AI 可能会出错，请核实重要邮件原文与结论。
                  </p>
                </div>
              </li>
            </ul>

            <div className="space-y-3 pt-1">
              <p className="type-body-sm text-center text-muted-foreground">
                严格只读连接：绝不发信、不改未读状态、不移动或删除邮件。
              </p>
              <Button
                type="button"
                variant="solid"
                className={primaryPill}
                onClick={() => setStep('credentials')}
              >
                继续
              </Button>
            </div>
          </div>
        )}

        {step === 'credentials' && (
          <div className="space-y-5">
            <div className="relative flex items-center justify-center">
              <button
                type="button"
                aria-label="返回上一步"
                disabled={busy}
                onClick={() => setStep('intro')}
                className="along-control absolute left-0 grid size-9 place-items-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-40"
              >
                <ArrowLeft className="size-4" aria-hidden="true" />
              </button>
              <Dialog.Title className="type-title-lg px-10 text-center">
                连接 {preset.label}
              </Dialog.Title>
            </div>

            {showProviderSwitcher && (
              <div
                className="flex flex-wrap justify-center gap-1.5"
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
                      className={`along-control rounded-full px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring ${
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
            )}

            <div className="space-y-2.5">
              <p className="type-body-sm text-muted-foreground">
                {preset.guideLead}
                <button
                  type="button"
                  aria-expanded={guideOpen}
                  onClick={() => setGuideOpen((prev) => !prev)}
                  className="mx-0.5 inline font-medium text-foreground underline decoration-foreground/50 underline-offset-4 transition-colors hover:text-brand-ink hover:decoration-brand-ink focus-visible:outline-2 focus-visible:outline-ring"
                >
                  {preset.guideTrigger}
                </button>
                {preset.guideTail}
              </p>

              {guideOpen && (
                <div
                  data-testid="imap-onboarding-guide"
                  className="along-reveal space-y-2.5 rounded-2xl border border-separator bg-muted/60 p-3.5"
                >
                  <p className="type-label-sm text-foreground">获取步骤</p>
                  <ol className="space-y-1.5 text-xs/5 text-secondary-foreground">
                    {preset.guideSteps.map((stepText, idx) => (
                      <li key={stepText} className="flex gap-2">
                        <span className="mt-0.5 grid size-4 shrink-0 place-items-center rounded-full bg-surface text-[11px] font-semibold text-foreground">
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
              )}
            </div>

            <form className="space-y-3" onSubmit={(event) => void handleProbeSubmit(event)}>
              <div className="space-y-1">
                <label htmlFor={`${id}-email`} className="sr-only">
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
                  className={softInput}
                />
              </div>

              <div className="relative">
                <label htmlFor={`${id}-password`} className="sr-only">
                  {preset.passwordLabel}
                </label>
                <input
                  id={`${id}-password`}
                  ref={passwordRef}
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  required
                  maxLength={1024}
                  placeholder={preset.passwordPlaceholder}
                  disabled={busy}
                  value={vm.createForm.password}
                  onChange={(e) => vm.updateCreateField('password', e.target.value)}
                  className={`${softInput} pr-11`}
                />
                <button
                  type="button"
                  aria-label={showPassword ? '隐藏授权码' : '显示授权码'}
                  aria-pressed={showPassword}
                  disabled={busy}
                  onClick={() => setShowPassword((prev) => !prev)}
                  className="along-control absolute top-1/2 right-2 grid size-8 -translate-y-1/2 place-items-center rounded-full text-muted-foreground hover:bg-surface/80 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-40"
                >
                  {showPassword ? (
                    <EyeOff className="size-4" aria-hidden="true" />
                  ) : (
                    <Eye className="size-4" aria-hidden="true" />
                  )}
                </button>
              </div>

              {!preset.showAdvancedByDefault && (
                <button
                  type="button"
                  aria-expanded={advancedOpen}
                  disabled={busy}
                  onClick={() => setAdvancedOpen((prev) => !prev)}
                  className="flex w-full items-center justify-between rounded-xl px-1 py-1 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <span>
                    高级服务器参数（已自动填好：{vm.createForm.imapHost || '待填写'}:
                    {vm.createForm.imapPort}）
                  </span>
                  {advancedOpen ? (
                    <ChevronUp className="size-3.5 shrink-0" aria-hidden="true" />
                  ) : (
                    <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
                  )}
                </button>
              )}

              {advancedOpen && (
                <div className="space-y-2.5 rounded-2xl border border-separator bg-muted/40 p-3">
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
                      className="h-10 w-full rounded-xl border border-separator bg-surface px-3 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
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
                        className="h-10 w-full rounded-xl border border-separator bg-surface px-3 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
                      />
                    </div>
                    <div className="space-y-1">
                      <label htmlFor={`${id}-tls`} className="type-label-sm block text-foreground">
                        加密方式
                      </label>
                      <select
                        id={`${id}-tls`}
                        disabled={busy}
                        value={vm.createForm.tlsMode}
                        onChange={(e) =>
                          vm.updateCreateField('tlsMode', e.target.value as EmailTlsMode)
                        }
                        className="h-10 w-full rounded-xl border border-separator bg-surface px-3 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
                      >
                        <option value="imaps">IMAPS (993)</option>
                        <option value="starttls">STARTTLS (143/587)</option>
                      </select>
                    </div>
                  </div>
                  <p className="text-xs/5 text-muted-foreground">
                    仅支持加密只读连接，拒绝明文降级。个人 Outlook.com / Microsoft 365 需
                    OAuth2，当前暂不支持。
                  </p>
                </div>
              )}

              <p className="type-body-sm text-muted-foreground">
                授权码会加密保存，保存后不再显示。
              </p>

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
                    <p className="rounded-xl bg-muted/70 px-3 py-2 text-xs/5 text-secondary-foreground">
                      {preset.authTip}
                    </p>
                  )}
                </div>
              )}

              <div className="pt-1">
                <Button
                  type="submit"
                  variant="solid"
                  className={primaryPill}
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
                      正在验证并读取文件夹…
                    </>
                  ) : (
                    '验证并连接'
                  )}
                </Button>
              </div>
            </form>
          </div>
        )}

        {step === 'scope' && (
          <div className="space-y-5">
            <div className="relative flex items-center justify-center">
              <button
                type="button"
                aria-label="返回修改凭据"
                disabled={busy}
                onClick={() => setStep('credentials')}
                className="along-control absolute left-0 grid size-9 place-items-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-40"
              >
                <ArrowLeft className="size-4" aria-hidden="true" />
              </button>
              <Dialog.Title className="type-title-lg px-10 text-center">确认只读范围</Dialog.Title>
            </div>

            <p className="type-body-sm text-center text-muted-foreground">
              仅读取你勾选的文件夹，其余文件夹绝不会被扫描；后续随时可收窄或断开。
            </p>

            <fieldset disabled={busy} className="space-y-2">
              <legend className="type-label-sm text-muted-foreground">
                允许读取的文件夹（已选 {vm.selectedCreateFolders.length} 个）
              </legend>
              <div className="max-h-48 space-y-1.5 overflow-y-auto pr-1">
                {selectableFolders.map((folder) => {
                  const checked = vm.selectedCreateFolders.includes(folder.name);
                  const display = formatEmailFolderLabel(folder);
                  return (
                    <label
                      key={folder.name}
                      className={`along-control flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-2xl border px-3.5 py-2.5 text-sm ${
                        checked
                          ? 'border-brand/50 bg-(--along-selection) text-foreground'
                          : 'border-separator bg-surface text-foreground hover:bg-muted/50'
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

            <div className="space-y-3">
              <div className="space-y-1.5">
                <p className="type-label-sm text-muted-foreground">回看时间窗口</p>
                <div className="grid grid-cols-4 gap-1.5" role="group" aria-label="回看时间窗口">
                  {EMAIL_LOOKBACK_PRESETS.map((days) => {
                    const active = vm.createForm.lookbackDays === days;
                    return (
                      <button
                        key={days}
                        type="button"
                        disabled={busy}
                        aria-pressed={active}
                        onClick={() => vm.updateCreateField('lookbackDays', days)}
                        className={`along-control min-h-9 rounded-full border text-xs font-medium focus-visible:outline-2 focus-visible:outline-ring ${
                          active
                            ? 'border-foreground bg-foreground text-background'
                            : 'border-separator bg-surface text-secondary-foreground hover:bg-muted'
                        }`}
                      >
                        近 {days} 天
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-1.5">
                <p className="type-label-sm text-muted-foreground">单次最多读取封数</p>
                <div
                  className="grid grid-cols-3 gap-1.5"
                  role="group"
                  aria-label="单次最多读取封数"
                >
                  {EMAIL_MAX_MESSAGES_PRESETS.map((cap) => {
                    const active = vm.createForm.maxMessagesPerRead === cap;
                    return (
                      <button
                        key={cap}
                        type="button"
                        disabled={busy}
                        aria-pressed={active}
                        onClick={() => vm.updateCreateField('maxMessagesPerRead', cap)}
                        className={`along-control min-h-9 rounded-full border text-xs font-medium focus-visible:outline-2 focus-visible:outline-ring ${
                          active
                            ? 'border-foreground bg-foreground text-background'
                            : 'border-separator bg-surface text-secondary-foreground hover:bg-muted'
                        }`}
                      >
                        最多 {cap} 封
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-1">
                <label
                  htmlFor={`${id}-label`}
                  className="type-label-sm block text-muted-foreground"
                >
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
                  className="h-10 w-full rounded-xl border border-transparent bg-muted px-3.5 text-sm text-foreground placeholder:text-muted-foreground focus-visible:border-foreground/30 focus-visible:bg-surface focus-visible:outline-none disabled:opacity-50"
                />
              </div>
            </div>

            {vm.error && <ErrorNotice message={vm.error} />}

            <Button
              type="button"
              variant="solid"
              className={primaryPill}
              disabled={busy || vm.selectedCreateFolders.length === 0}
              onClick={() => void handleSaveScope()}
            >
              {vm.pending === 'save' ? (
                <>
                  <LoaderCircle className="along-spinner size-4" aria-hidden="true" />
                  正在加密保存只读范围…
                </>
              ) : (
                '确认开启只读连接'
              )}
            </Button>
          </div>
        )}

        {step === 'done' && created && (
          <div className="space-y-6 text-center">
            <div className="space-y-2.5 pt-2">
              <div className="mx-auto grid size-14 place-items-center rounded-full bg-(--along-selection) text-brand-ink">
                <Check className="size-7" strokeWidth={2.4} aria-hidden="true" />
              </div>
              <Dialog.Title className="type-title-lg">已连接 {donePreset.label}</Dialog.Title>
              <Dialog.Description className="type-body-sm text-muted-foreground">
                Along 仅按你确认的范围只读整理邮件，不会改动未读状态或代发邮件。
              </Dialog.Description>
            </div>

            <div className="space-y-1.5 rounded-2xl border border-separator bg-muted/50 px-4 py-3 text-left">
              <p className="type-title-sm text-foreground [overflow-wrap:anywhere]">
                {created.emailAddress}
              </p>
              <p className="type-body-sm text-muted-foreground">
                只读范围：
                {created.folders.map((f) => formatEmailFolderLabel(f).primary).join('、')} · 回看近{' '}
                {created.lookbackDays} 天 · 单次最多 {created.maxMessagesPerRead} 封
              </p>
            </div>

            <div className="space-y-2">
              <Button
                render={<WorkspaceLink href="/tasks?tab=standing" />}
                nativeButton={false}
                role="link"
                variant="solid"
                className={primaryPill}
                onClick={() => handleOpenChange(false)}
              >
                去「常事」开启定时邮件巡检
              </Button>
              <Button
                type="button"
                variant="clear"
                className="min-h-10! h-10! w-full justify-center rounded-full!"
                onClick={() => handleOpenChange(false)}
              >
                完成
              </Button>
            </div>
          </div>
        )}
      </Dialog.Content>
    </Dialog>
  );
}
