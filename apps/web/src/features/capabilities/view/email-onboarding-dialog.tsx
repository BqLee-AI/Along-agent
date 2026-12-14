'use client';

import { useEffect, useId, useRef, useState } from 'react';
import {
  ArrowLeft,
  Ban,
  Check,
  ChevronDown,
  ExternalLink,
  Eye,
  EyeOff,
  HelpCircle,
  LoaderCircle,
  ShieldCheck,
} from 'lucide-react';
import { AnimatePresence, motion, useIsPresent, usePresenceData } from 'motion/react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { Select } from '@lorelum/lumen-ui/components/select';
import { instant, useReducedContentMotion } from '@/shared/ui/content-motion';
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

const STEP_ORDER: ReadonlyArray<{
  id: Exclude<OnboardingStep, 'done'>;
  num: number;
  label: string;
}> = [
  { id: 'intro', num: 1, label: '约定边界' },
  { id: 'credentials', num: 2, label: '验证连接' },
  { id: 'scope', num: 3, label: '选定范围' },
];

const STEP_INDEX: Record<OnboardingStep, number> = {
  intro: 0,
  credentials: 1,
  scope: 2,
  done: 3,
};

const TLS_MODE_ITEMS: { value: EmailTlsMode; label: string }[] = [
  { value: 'imaps', label: 'IMAPS (993)' },
  { value: 'starttls', label: 'STARTTLS (143/587)' },
];

const stepArrive = [0.22, 0.75, 0.25, 1] as const;
const stepDepart = [0.32, 0, 0.67, 0] as const;

const alongInput =
  'h-11 w-full rounded-control border border-border bg-surface px-3.5 text-sm text-foreground placeholder:text-muted-foreground transition-colors focus-visible:border-brand focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50';

const brandCta =
  'along-brand-action min-h-11! h-11! w-full rounded-control! type-label-md justify-center';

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

function StepBar({ step, reduced }: { step: Exclude<OnboardingStep, 'done'>; reduced: boolean }) {
  const activeIdx = STEP_ORDER.findIndex((item) => item.id === step);
  return (
    <ol
      aria-label="接入步骤"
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
  const [stepDirection, setStepDirection] = useState<number>(1);
  const stepRef = useRef<OnboardingStep>(initialStep);
  stepRef.current = step;
  const [guideOpen, setGuideOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(preset.showAdvancedByDefault);
  const [showPassword, setShowPassword] = useState(false);
  const [pagehideNotice, setPagehideNotice] = useState<string | null>(null);
  const [created, setCreated] = useState<EmailConnectionView | null>(null);
  const reduced = useReducedContentMotion();

  function goToStep(next: OnboardingStep) {
    setStepDirection(STEP_INDEX[next] >= STEP_INDEX[stepRef.current] ? 1 : -1);
    setStep(next);
  }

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
    setStepDirection(1);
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
      goToStep('scope');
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
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <Dialog.Content
        data-testid="email-onboarding-dialog"
        finalFocus={finalFocus}
        className="max-h-[88dvh] max-w-[468px] overflow-x-hidden overflow-y-auto rounded-2xl border border-separator bg-surface p-5 shadow-xl sm:p-6"
      >
        {step !== 'done' && <StepBar step={step} reduced={reduced} />}

        <div className="relative overflow-hidden">
          <AnimatePresence initial={false} custom={stepDirection}>
            {step === 'intro' && (
              <StepStage key="intro" reduced={reduced}>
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
                        <li className="flex items-start gap-2">
                          <Check
                            className="mt-0.5 size-3.5 shrink-0 text-brand-ink"
                            strokeWidth={2.4}
                            aria-hidden="true"
                          />
                          <span>仅按你勾选的目录和时间窗口读取邮件要点</span>
                        </li>
                        <li className="flex items-start gap-2">
                          <Check
                            className="mt-0.5 size-3.5 shrink-0 text-brand-ink"
                            strokeWidth={2.4}
                            aria-hidden="true"
                          />
                          <span>供「常事」按约定节律为你整理私人草稿</span>
                        </li>
                        <li className="flex items-start gap-2">
                          <Check
                            className="mt-0.5 size-3.5 shrink-0 text-brand-ink"
                            strokeWidth={2.4}
                            aria-hidden="true"
                          />
                          <span>加密保存授权码，并将巡检记录留存到「行迹与边界」</span>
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
                          <span>绝不改动邮件的未读状态、星标或标签</span>
                        </li>
                        <li className="flex items-start gap-2">
                          <Ban
                            className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                            aria-hidden="true"
                          />
                          <span>绝不代你发送、回复、移动或删除任何邮件</span>
                        </li>
                        <li className="flex items-start gap-2">
                          <Ban
                            className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                            aria-hidden="true"
                          />
                          <span>绝不默认开启自动记忆学习或跨账号共享</span>
                        </li>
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
                    onClick={() => goToStep('credentials')}
                  >
                    同意边界并继续
                  </Button>
                </div>
              </StepStage>
            )}

            {step === 'credentials' && (
              <StepStage key="credentials" reduced={reduced}>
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

                    <AnimatePresence initial={false}>
                      {guideOpen && (
                        <motion.div
                          key="imap-guide"
                          data-testid="imap-onboarding-guide"
                          initial={reduced ? false : { height: 0, opacity: 0 }}
                          animate={{
                            height: 'auto',
                            opacity: 1,
                            transition: reduced ? instant : { duration: 0.2, ease: stepArrive },
                          }}
                          exit={
                            reduced
                              ? undefined
                              : {
                                  height: 0,
                                  opacity: 0,
                                  transition: { duration: 0.14, ease: stepDepart },
                                }
                          }
                          className="overflow-hidden border-t border-brand/20 bg-surface/85"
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
                        </motion.div>
                      )}
                    </AnimatePresence>
                  </div>

                  <form className="space-y-3.5" onSubmit={(event) => void handleProbeSubmit(event)}>
                    <div className="space-y-1.5">
                      <label
                        htmlFor={`${id}-email`}
                        className="type-label-sm block text-foreground"
                      >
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
                      <label
                        htmlFor={`${id}-password`}
                        className="type-label-sm block text-foreground"
                      >
                        {preset.passwordLabel}
                      </label>
                      <div className="relative">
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
                          className={`${alongInput} pr-11`}
                        />
                        <button
                          type="button"
                          aria-label={showPassword ? '隐藏授权码' : '显示授权码'}
                          aria-pressed={showPassword}
                          disabled={busy}
                          onClick={() => setShowPassword((prev) => !prev)}
                          className="along-control absolute top-1/2 right-2 grid size-8 -translate-y-1/2 place-items-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-40"
                        >
                          {showPassword ? (
                            <EyeOff className="size-4" aria-hidden="true" />
                          ) : (
                            <Eye className="size-4" aria-hidden="true" />
                          )}
                        </button>
                      </div>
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

                    <AnimatePresence initial={false}>
                      {advancedOpen && (
                        <motion.div
                          key="advanced-params"
                          initial={reduced ? false : { height: 0, opacity: 0 }}
                          animate={{
                            height: 'auto',
                            opacity: 1,
                            transition: reduced ? instant : { duration: 0.22, ease: stepArrive },
                          }}
                          exit={
                            reduced
                              ? undefined
                              : {
                                  height: 0,
                                  opacity: 0,
                                  transition: { duration: 0.15, ease: stepDepart },
                                }
                          }
                          className="overflow-hidden"
                        >
                          <div className="space-y-2.5 rounded-xl border border-separator bg-muted/40 p-3">
                            <div className="space-y-1">
                              <label
                                htmlFor={`${id}-host`}
                                className="type-label-sm block text-foreground"
                              >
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
                                <label
                                  htmlFor={`${id}-port`}
                                  className="type-label-sm block text-foreground"
                                >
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
                                <label
                                  htmlFor={`${id}-tls`}
                                  className="type-label-sm block text-foreground"
                                >
                                  加密方式
                                </label>
                                <Select
                                  items={TLS_MODE_ITEMS}
                                  value={vm.createForm.tlsMode}
                                  disabled={busy}
                                  onValueChange={(next) => {
                                    if (next === 'imaps' || next === 'starttls') {
                                      vm.updateCreateField('tlsMode', next);
                                    }
                                  }}
                                >
                                  <Select.Trigger
                                    id={`${id}-tls`}
                                    variant="glass"
                                    className="h-10! min-h-10! w-full rounded-control! border-border! bg-surface! px-3 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                                  >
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
                              </div>
                            </div>
                            <p className="text-xs/5 text-muted-foreground">
                              仅支持加密只读连接，拒绝明文降级。个人 Outlook.com / Microsoft 365 需
                              OAuth2，当前暂不支持。
                            </p>
                          </div>
                        </motion.div>
                      )}
                    </AnimatePresence>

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
              </StepStage>
            )}

            {step === 'scope' && (
              <StepStage key="scope" reduced={reduced}>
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

                  <div className="space-y-3">
                    <div className="space-y-1.5">
                      <p className="type-label-sm text-muted-foreground">回看时间窗口</p>
                      <div
                        className="grid grid-cols-4 gap-1 rounded-xl border border-separator bg-muted/50 p-1"
                        role="group"
                        aria-label="回看时间窗口"
                      >
                        {EMAIL_LOOKBACK_PRESETS.map((days) => {
                          const active = vm.createForm.lookbackDays === days;
                          return (
                            <button
                              key={days}
                              type="button"
                              disabled={busy}
                              aria-pressed={active}
                              onClick={() => vm.updateCreateField('lookbackDays', days)}
                              className={`along-control min-h-8 rounded-lg text-xs font-medium focus-visible:outline-2 focus-visible:outline-ring ${
                                active
                                  ? 'bg-(--along-selection) text-brand-ink shadow-2xs'
                                  : 'text-secondary-foreground hover:text-foreground'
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
                        className="grid grid-cols-3 gap-1 rounded-xl border border-separator bg-muted/50 p-1"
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
                              className={`along-control min-h-8 rounded-lg text-xs font-medium focus-visible:outline-2 focus-visible:outline-ring ${
                                active
                                  ? 'bg-(--along-selection) text-brand-ink shadow-2xs'
                                  : 'text-secondary-foreground hover:text-foreground'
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
                        className="h-10 w-full rounded-control border border-border bg-surface px-3.5 text-sm text-foreground placeholder:text-muted-foreground focus-visible:border-brand focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
                      />
                    </div>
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
              </StepStage>
            )}

            {step === 'done' && created && (
              <StepStage key="done" reduced={reduced}>
                <div className="space-y-5">
                  <div className="flex items-start gap-3.5 pr-6">
                    <div className="grid size-11 shrink-0 place-items-center rounded-xl bg-(--along-selection) text-brand-ink">
                      <Check className="size-6" strokeWidth={2.4} aria-hidden="true" />
                    </div>
                    <div className="min-w-0 space-y-1">
                      <Dialog.Title className="type-title-md">
                        已接入 {donePreset.label}
                      </Dialog.Title>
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
              </StepStage>
            )}
          </AnimatePresence>
        </div>
      </Dialog.Content>
    </Dialog>
  );
}
