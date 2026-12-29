'use client';

import { useEffect, useId, useRef, useState } from 'react';
import {
  ArrowLeft,
  Ban,
  Check,
  ChevronDown,
  ExternalLink,
  HelpCircle,
  LoaderCircle,
  ShieldCheck,
} from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { ErrorNotice } from '@/shared/ui/page';
import { SecretInput } from '@/shared/ui/secret-input';
import WorkspaceLink from '@/shell/view/workspace-link';
import {
  EMAIL_PROVIDER_PRESETS,
  findEmailProviderPreset,
  formatEmailFolderLabel,
  matchEmailProviderPresetId,
  type EmailConnectionView,
  type EmailProviderPreset,
} from '../model/email-connector';
import type { useEmailConnector } from '../viewmodel/use-email-connector';
import { EmailProviderIcon } from './email-provider-icon';
import { EmailImapFields, EmailScopeFields } from './email-scope-fields';
import {
  StepBar,
  WIZARD_BRAND_CTA_CLASS as brandCta,
  WIZARD_INPUT_CLASS as alongInput,
} from './onboarding-wizard';

type OnboardingStep = 'intro' | 'credentials' | 'scope' | 'done';

const STEP_ORDER = [
  { id: 'intro', num: 1, label: '约定边界' },
  { id: 'credentials', num: 2, label: '验证连接' },
  { id: 'scope', num: 3, label: '选定范围' },
] as const;

const BOUNDARY_DO = [
  '仅按你勾选的目录和时间窗口读取邮件要点',
  '供「常事」按约定节律为你整理私人草稿',
  '加密保存授权码，并将巡检记录留存到「行迹与边界」',
] as const;

const BOUNDARY_DONT = [
  '绝不改动邮件的未读状态、星标或标签',
  '绝不代你发送、回复、移动或删除任何邮件',
  '绝不默认开启自动记忆学习或跨账号共享',
] as const;

const backBtnCls =
  'along-control grid size-8 shrink-0 place-items-center rounded-lg border border-separator bg-surface text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-40';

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
  const [guideOpen, setGuideOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(preset.showAdvancedByDefault);
  const [pagehideNotice, setPagehideNotice] = useState<string | null>(null);
  const [created, setCreated] = useState<EmailConnectionView | null>(null);

  const { clearSecrets, resetCreateFlow, sessionResetSeq } = vm;
  const wasOpenRef = useRef(false);
  const flowGenRef = useRef(0);
  const lastSessionResetSeqRef = useRef(sessionResetSeq);

  function wipeTransient() {
    if (passwordRef.current) passwordRef.current.value = '';
    setGuideOpen(false);
    setPagehideNotice(null);
    setCreated(null);
  }

  useEffect(() => {
    const opening = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!opening) return;
    flowGenRef.current += 1;
    setStep(initialStep);
    setAdvancedOpen(preset.showAdvancedByDefault);
    wipeTransient();
  }, [open, initialStep, preset.showAdvancedByDefault]);

  useEffect(() => {
    if (sessionResetSeq === lastSessionResetSeqRef.current) return;
    lastSessionResetSeqRef.current = sessionResetSeq;
    if (!open) return;
    flowGenRef.current += 1;
    wipeTransient();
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
      wipeTransient();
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

  async function handleProbeSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const gen = flowGenRef.current;
    setPagehideNotice(null);
    if ((await vm.probeNew()) && gen === flowGenRef.current) setStep('scope');
  }

  async function handleSaveScope() {
    const gen = flowGenRef.current;
    const saved = await vm.saveNew();
    if (!saved || gen !== flowGenRef.current) return;
    if (passwordRef.current) passwordRef.current.value = '';
    setCreated(saved);
    setStep('done');
    onConnected?.(saved);
  }

  const isAuthError = Boolean(vm.error && /认证|授权码|密码|登录/.test(vm.error));
  const donePreset = created
    ? findEmailProviderPreset(matchEmailProviderPresetId(created))
    : preset;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <Dialog.Content
        data-testid="email-onboarding-dialog"
        finalFocus={finalFocus}
        className="along-dialog-surface max-h-[88dvh] max-w-[468px] overflow-x-hidden overflow-y-auto rounded-2xl border border-separator bg-surface p-5 shadow-xl sm:p-6"
      >
        {step !== 'done' && (
          <StepBar
            steps={STEP_ORDER}
            activeIndex={STEP_ORDER.findIndex((item) => item.id === step)}
            ariaLabel="接入步骤"
          />
        )}

        <div className={step !== 'done' ? 'pt-4' : ''}>
          {step === 'intro' && (
            <div className="space-y-5">
              <div className="flex items-center gap-3.5">
                <EmailProviderIcon presetId={preset.id} size="md" />
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <Dialog.Title className="type-title-md">接入 {preset.label}</Dialog.Title>
                    <span className="inline-flex items-center rounded-md bg-(--along-selection) px-2 py-0.5 text-[11px] font-medium text-brand-ink">
                      严格只读
                    </span>
                  </div>
                  <Dialog.Description className="type-body-sm text-muted-foreground">
                    接入前先约定读取边界，后续随时可在「行迹与边界」暂停或断开。
                  </Dialog.Description>
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2" data-testid="email-boundary-contract">
                <div className="space-y-2.5 rounded-xl border border-brand/25 bg-(--along-selection)/45 p-3.5">
                  <p className="type-label-sm flex items-center gap-1.5 text-brand-ink">
                    <ShieldCheck className="size-3.5 shrink-0" aria-hidden="true" />
                    Along 会做
                  </p>
                  <ul className="space-y-2 text-xs/5 text-foreground">
                    {BOUNDARY_DO.map((text) => (
                      <li key={text} className="flex items-start gap-2">
                        <Check
                          className="mt-0.5 size-3.5 shrink-0 text-brand-ink"
                          strokeWidth={2.4}
                          aria-hidden="true"
                        />
                        <span>{text}</span>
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
                    {BOUNDARY_DONT.map((text) => (
                      <li key={text} className="flex items-start gap-2">
                        <Ban
                          className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                        <span>{text}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>

              <p className="type-body-sm text-muted-foreground">
                AI 归纳可能存在遗漏，重要决策请以邮箱原文为准。
              </p>
              <Button
                type="button"
                variant="solid"
                className={brandCta}
                onClick={() => setStep('credentials')}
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
                  onClick={() => setStep('intro')}
                  className={backBtnCls}
                >
                  <ArrowLeft className="size-4" aria-hidden="true" />
                </button>
                <div className="flex min-w-0 items-center gap-2.5">
                  <EmailProviderIcon presetId={preset.id} size="sm" />
                  <Dialog.Title className="type-title-md truncate">
                    验证 {preset.label}
                  </Dialog.Title>
                </div>
              </div>

              {showProviderSwitcher && (
                <div
                  className="inline-flex w-full flex-wrap gap-1 rounded-xl border border-separator bg-muted/60 p-1"
                  role="group"
                  aria-label="选择邮箱服务商"
                >
                  {EMAIL_PROVIDER_PRESETS.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      disabled={busy}
                      aria-pressed={item.id === preset.id}
                      onClick={() => handleSwitchPreset(item)}
                      className={`along-control flex-1 rounded-lg px-2.5 py-1.5 text-xs font-medium whitespace-nowrap focus-visible:outline-2 focus-visible:outline-ring ${
                        item.id === preset.id
                          ? 'bg-surface text-foreground shadow-2xs'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      {item.label}
                    </button>
                  ))}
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
                {guideOpen && (
                  <div
                    data-testid="imap-onboarding-guide"
                    className="space-y-2.5 border-t border-brand/20 bg-surface/85 px-3.5 py-3"
                  >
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
                )}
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
                  <SecretInput
                    id={`${id}-password`}
                    inputRef={passwordRef}
                    value={vm.createForm.password}
                    onValueChange={(v) => vm.updateCreateField('password', v)}
                    showLabel="显示授权码"
                    hideLabel="隐藏授权码"
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    required
                    maxLength={1024}
                    placeholder={preset.passwordPlaceholder}
                    disabled={busy}
                    className={alongInput}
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

                {advancedOpen && (
                  <EmailImapFields
                    idPrefix={id}
                    disabled={busy}
                    imapHost={vm.createForm.imapHost}
                    onHostChange={(host) => vm.updateCreateField('imapHost', host)}
                    imapPort={vm.createForm.imapPort}
                    onPortChange={(port) => vm.updateCreateField('imapPort', port)}
                    tlsMode={vm.createForm.tlsMode}
                    onTlsChange={(tls) => vm.updateCreateField('tlsMode', tls)}
                    footerNote="仅支持加密只读连接，拒绝明文降级。个人 Outlook.com / Microsoft 365 需 OAuth2，当前暂不支持。"
                  />
                )}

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
                  onClick={() => setStep('credentials')}
                  className={backBtnCls}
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

              <EmailScopeFields
                idPrefix={id}
                disabled={busy}
                legend={`允许读取的目录（已选 ${vm.selectedCreateFolders.length} 个）`}
                folders={vm.probedFolders ?? []}
                selectedFolders={vm.selectedCreateFolders}
                onToggleFolder={vm.toggleCreateFolder}
                lookbackDays={vm.createForm.lookbackDays}
                onLookbackChange={(days) => vm.updateCreateField('lookbackDays', days)}
                maxMessagesPerRead={vm.createForm.maxMessagesPerRead}
                onMaxMessagesChange={(max) => vm.updateCreateField('maxMessagesPerRead', max)}
              />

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
            <div className="space-y-5">
              <div className="flex items-start gap-3.5 pr-6">
                <div className="grid size-11 shrink-0 place-items-center rounded-xl bg-(--along-selection) text-brand-ink">
                  <Check className="size-6" strokeWidth={2.4} aria-hidden="true" />
                </div>
                <div className="min-w-0 space-y-1">
                  <Dialog.Title className="type-title-md">已接入 {donePreset.label}</Dialog.Title>
                  <Dialog.Description className="type-body-sm text-muted-foreground">
                    已按约定范围开启严格只读连接，并纳入「行迹与边界」统一管控。
                  </Dialog.Description>
                </div>
              </div>

              <div className="space-y-1.5 rounded-xl border border-brand/25 bg-(--along-selection)/40 px-4 py-3">
                <p className="type-title-sm text-foreground [overflow-wrap:anywhere]">
                  {created.emailAddress}
                </p>
                <p className="type-body-sm text-secondary-foreground">
                  只读范围：
                  {created.folders.map((f) => formatEmailFolderLabel(f).primary).join('、')} ·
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
            </div>
          )}
        </div>
      </Dialog.Content>
    </Dialog>
  );
}
