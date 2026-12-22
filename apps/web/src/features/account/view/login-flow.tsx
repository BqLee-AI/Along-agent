'use client';

import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { AuthStatus } from '@along/contracts';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  Compass,
  Eye,
  EyeOff,
  HelpCircle,
  LoaderCircle,
  LockKeyhole,
  Mail,
  UserRound,
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { Alert } from '@lorelum/lumen-ui/components/alert';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Label } from '@lorelum/lumen-ui/components/label';
import WorkspaceLink from '@/shell/view/workspace-link';
import { loginHref } from '@/shared/session/navigation';
import { Brand } from '@/shared/ui/brand';
import { instant, useReducedContentMotion } from '@/shared/ui/content-motion';
import { ThemeToggle } from '@/shared/ui/theme-toggle';
import { validateSignInIdentifier, type SignInMethod } from '../model/account-operation';
import { readClientRegistrationStatus, registrationOpen } from '../model/registration';
import { useAccountOperation } from '../viewmodel/use-account-operation';
import { AccountDiagnostics, AccountMaintenance } from './account-support';

type LoginStep = 'identify' | 'password';

const STEP_EASE = [0.22, 1, 0.36, 1] as const;

function identityInitial(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return 'A';
  return trimmed.slice(0, 1).toUpperCase();
}

export function LoginFlow({
  returnTo,
  destinationLabel,
}: {
  returnTo: string;
  destinationLabel: string;
}) {
  const state = useAccountOperation({ operation: 'sign-in', csrfToken: null, returnTo });
  const reduced = useReducedContentMotion();

  const [step, setStep] = useState<LoginStep>('identify');
  const [direction, setDirection] = useState<1 | -1>(1);
  const [method, setMethod] = useState<SignInMethod>('login_name');
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [stepError, setStepError] = useState<string | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [registrationStatus, setRegistrationStatus] = useState<AuthStatus | null>(null);

  const identifierRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const successRef = useRef<HTMLDivElement>(null);
  const hasInteracted = useRef(false);
  const footerRef = useRef<HTMLElement>(null);

  const stepTransition = reduced ? instant : { duration: 0.24, ease: STEP_EASE };
  const subtleTransition = reduced ? instant : { duration: 0.18, ease: STEP_EASE };
  const locked = state.busy || state.rereadRequired;

  useEffect(() => {
    if (!hasInteracted.current) return;
    if (step === 'password') {
      passwordRef.current?.focus();
    } else {
      identifierRef.current?.focus();
      identifierRef.current?.select();
    }
  }, [step]);

  useEffect(() => {
    if (state.failure) errorRef.current?.focus();
  }, [state.failure]);

  useEffect(() => {
    if (state.workspacePending) successRef.current?.focus();
  }, [state.workspacePending]);

  useEffect(() => {
    const controller = new AbortController();
    async function readRegistrationStatus() {
      try {
        const status = await readClientRegistrationStatus(controller.signal);
        if (!controller.signal.aborted) setRegistrationStatus(status);
      } catch {
        // Registration discovery is optional and must never interrupt sign-in.
      }
    }
    // The registration link belongs to the footer; defer its independent status read
    // until the footer is visible, without involving the identifier/password steps.
    const footer = footerRef.current;
    const observer =
      footer && typeof window.IntersectionObserver === 'function'
        ? new window.IntersectionObserver((entries) => {
            if (controller.signal.aborted || !entries.some((entry) => entry.isIntersecting)) return;
            observer?.disconnect();
            void readRegistrationStatus();
          })
        : null;
    if (observer && footer) observer.observe(footer);
    else if (footer) void readRegistrationStatus();
    return () => {
      observer?.disconnect();
      controller.abort();
    };
  }, []);

  const canRegister = registrationOpen(registrationStatus);

  function switchMethod(nextMethod: SignInMethod) {
    if (locked || nextMethod === method) return;
    hasInteracted.current = true;
    setMethod(nextMethod);
    setStepError(null);
    state.clearTransientError();
    queueMicrotask(() => identifierRef.current?.focus());
  }

  function advanceToPassword() {
    if (locked) return;
    hasInteracted.current = true;
    // Step 1 performs local contract validation only; never probe the server for account existence.
    const checked = validateSignInIdentifier(method, identifier);
    if (!checked.ok) {
      setStepError(checked.message);
      identifierRef.current?.focus();
      return;
    }
    setIdentifier(checked.value);
    setStepError(null);
    state.clearTransientError();
    setDirection(1);
    setStep('password');
  }

  function returnToIdentify() {
    if (locked) return;
    hasInteracted.current = true;
    setPassword('');
    setShowPassword(false);
    setStepError(null);
    state.clearTransientError();
    setDirection(-1);
    setStep('identify');
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    if (step === 'identify') {
      event.preventDefault();
      advanceToPassword();
      return;
    }
    void state.submit(event);
  }

  const methodLabel = method === 'email' ? '已验证联系邮箱' : '用户名';
  const passwordError = state.fieldErrors.password ?? null;
  const activeStepIndex = step === 'identify' ? 1 : 2;

  if (state.workspacePending) {
    return (
      <div
        className="along-login-typography mx-auto w-full max-w-lg"
        ref={successRef}
        tabIndex={-1}
      >
        <div className="along-login-card overflow-hidden rounded-[28px]">
          <div className="along-login-progress-track">
            <div className="h-full w-full bg-brand" />
          </div>
          <div className="space-y-6 p-7 sm:p-10">
            <Brand height={28} />
            <Alert role="status" variant="glass" className="along-feedback">
              <Alert.Content>
                <Alert.Title>账户设置已接受，当前会话已核验</Alert.Title>
                <Alert.Description>
                  原身份和历史继续保留。接下来由部署者完成本机资料登记，而不是再次提交账户表单。
                </Alert.Description>
              </Alert.Content>
            </Alert>
            <AccountMaintenance pending />
            <Button
              className="along-login-cta w-full"
              role="link"
              nativeButton={false}
              render={<WorkspaceLink href="/account" />}
            >
              查看账户与工作区状态
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <motion.div
      className="along-login-typography mx-auto w-full min-w-0 max-w-[900px] space-y-4"
      initial={reduced ? false : { opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={reduced ? instant : { duration: 0.34, ease: STEP_EASE }}
    >
      <div
        className="along-login-card overflow-hidden rounded-[28px] wrap-anywhere"
        data-testid="login-card"
        data-step={step}
      >
        {/* Top linear progress bar: reflects step progress at rest, glides while authenticating. */}
        <div className="along-login-progress-track" aria-hidden="true">
          {state.busy ? (
            <div className="along-login-progress-indeterminate" />
          ) : (
            <motion.div
              className="h-full rounded-e-full bg-brand"
              initial={false}
              animate={{ width: step === 'identify' ? '50%' : '100%' }}
              transition={reduced ? instant : { duration: 0.36, ease: STEP_EASE }}
            />
          )}
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,0.96fr)_minmax(0,1.08fr)]">
          {/* Left column: brand, dynamic step heading, identity chip, and 2-step guide. */}
          <aside className="flex flex-col justify-between gap-8 border-b border-separator/70 px-6 py-7 sm:px-9 sm:py-9 lg:border-e lg:border-b-0 lg:px-10 lg:py-11">
            <div className="space-y-6">
              <div className="flex items-center justify-between gap-3">
                <a
                  href="/"
                  aria-label="Along 首页"
                  className="inline-flex min-h-10 items-center rounded-control focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                >
                  <Brand height={28} />
                </a>
                <span className="type-label-sm inline-flex items-center rounded-full border border-separator bg-muted/70 px-2.5 py-1 text-secondary-foreground lg:hidden">
                  第 {activeStepIndex} / 2 步
                </span>
              </div>

              <div className="min-h-[124px]">
                {step === 'identify' ? (
                  <motion.div
                    key="heading-identify"
                    initial={reduced ? false : { opacity: 0, y: direction > 0 ? 8 : -8 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={subtleTransition}
                    className="space-y-3"
                  >
                    <h1 className="text-[1.875rem] leading-[1.2] font-semibold tracking-tight text-foreground">
                      登录
                    </h1>
                    <p className="text-[0.9375rem] leading-6 text-secondary-foreground">
                      使用你的 Along 账户继续
                    </p>
                    {returnTo !== '/' ? (
                      <div className="pt-1">
                        <span className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border/70 bg-(--along-selection)/75 px-3 py-1 text-xs font-medium text-brand-ink">
                          <Compass className="size-3.5 shrink-0" aria-hidden="true" />
                          <span className="truncate">登录后前往 · {destinationLabel}</span>
                        </span>
                      </div>
                    ) : null}
                  </motion.div>
                ) : (
                  <motion.div
                    key="heading-password"
                    initial={reduced ? false : { opacity: 0, y: direction > 0 ? 8 : -8 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={subtleTransition}
                    className="space-y-3.5"
                  >
                    <h1 className="text-[1.875rem] leading-[1.2] font-semibold tracking-tight text-foreground">
                      欢迎回来
                    </h1>
                    <div>
                      <button
                        type="button"
                        onClick={returnToIdentify}
                        disabled={locked}
                        aria-label={`切换登录账号，当前为 ${identifier}`}
                        title="点击返回修改账号"
                        data-testid="login-identity-chip"
                        className="along-control group inline-flex max-w-full cursor-pointer items-center gap-2.5 rounded-full border border-border/80 bg-muted/65 py-1.5 ps-1.5 pe-3 text-sm font-medium text-foreground hover:border-brand/50 hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        <span
                          className="grid size-7 shrink-0 place-items-center rounded-full bg-brand text-xs font-semibold text-primary-foreground"
                          aria-hidden="true"
                        >
                          {identityInitial(identifier)}
                        </span>
                        <span className="max-w-[14rem] truncate">{identifier}</span>
                        <ChevronDown
                          className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 group-hover:translate-y-0.5"
                          aria-hidden="true"
                        />
                      </button>
                    </div>
                    <p className="text-sm leading-6 text-secondary-foreground">
                      为保护你的工作区，请输入密码完成验证。
                    </p>
                  </motion.div>
                )}
              </div>
            </div>

            {/* Two-step progress guide rail (desktop). */}
            <div className="hidden lg:block">
              <ol className="space-y-3.5" aria-label="登录步骤">
                <li className="flex items-start gap-3">
                  <span
                    className={`mt-0.5 grid size-6 shrink-0 place-items-center rounded-full text-xs font-semibold transition-colors duration-200 ${
                      step === 'password'
                        ? 'bg-brand text-primary-foreground'
                        : 'bg-brand text-primary-foreground ring-4 ring-brand/15'
                    }`}
                    aria-hidden="true"
                  >
                    {step === 'password' ? <Check className="size-3.5" strokeWidth={2.5} /> : '1'}
                  </span>
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-foreground">确认身份</p>
                    <p className="text-xs leading-5 text-muted-foreground">输入用户名或邮箱</p>
                  </div>
                </li>
                <li className="flex items-start gap-3">
                  <span
                    className={`mt-0.5 grid size-6 shrink-0 place-items-center rounded-full text-xs font-semibold transition-colors duration-200 ${
                      step === 'password'
                        ? 'bg-brand text-primary-foreground ring-4 ring-brand/15'
                        : 'border border-border bg-background text-muted-foreground'
                    }`}
                    aria-hidden="true"
                  >
                    2
                  </span>
                  <div className="min-w-0">
                    <p
                      className={`text-sm font-medium transition-colors duration-200 ${
                        step === 'password' ? 'text-foreground' : 'text-muted-foreground'
                      }`}
                    >
                      验证密码
                    </p>
                    <p className="text-xs leading-5 text-muted-foreground">进入你的工作区</p>
                  </div>
                </li>
              </ol>
            </div>
          </aside>

          {/* Right column: focused single-step interactive form stage. */}
          <div className="flex flex-col justify-center px-6 py-7 sm:px-9 sm:py-9 lg:px-10 lg:py-11">
            <form
              method="post"
              className="min-w-0"
              onSubmit={handleSubmit}
              aria-busy={state.busy}
              noValidate
            >
              {/* Carry step-1 identity through native FormData when submitting step 2. */}
              <input type="hidden" name="login_method" value={method} />
              {step === 'password' ? (
                <input type="hidden" name={method} value={identifier} />
              ) : null}

              <div className="min-h-[264px]">
                {/* Single active step in the DOM prevents exiting inputs from shadowing FormData or focus. */}
                {step === 'identify' ? (
                  <motion.div
                    key="step-identify"
                    initial={reduced ? false : { opacity: 0, x: direction > 0 ? 24 : -24 }}
                    animate={{ opacity: 1, x: 0 }}
                    transition={stepTransition}
                    className="space-y-6"
                  >
                    <fieldset className="min-w-0 space-y-5">
                      <legend className="sr-only">确认登录身份</legend>

                      {/* Segmented method switcher with shared-layout sliding pill. */}
                      <div
                        role="radiogroup"
                        aria-label="登录方式"
                        className="grid grid-cols-2 gap-1 rounded-full border border-separator bg-muted/70 p-1"
                      >
                        {(
                          [
                            { id: 'login_name', label: '用户名', icon: UserRound },
                            { id: 'email', label: '已验证邮箱', icon: Mail },
                          ] as const
                        ).map((option) => {
                          const selected = method === option.id;
                          const Icon = option.icon;
                          return (
                            <button
                              key={option.id}
                              type="button"
                              role="radio"
                              aria-checked={selected}
                              disabled={locked}
                              onClick={() => switchMethod(option.id)}
                              className={`relative flex min-h-10 cursor-pointer items-center justify-center gap-2 rounded-full px-3 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-60 ${
                                selected
                                  ? 'text-foreground'
                                  : 'text-muted-foreground hover:text-foreground'
                              }`}
                            >
                              {selected ? (
                                <motion.span
                                  layoutId="along-login-method-pill"
                                  transition={
                                    reduced
                                      ? instant
                                      : { type: 'spring', stiffness: 460, damping: 34 }
                                  }
                                  className="absolute inset-0 rounded-full border border-border/70 bg-surface shadow-xs"
                                  aria-hidden="true"
                                />
                              ) : null}
                              <Icon className="relative z-10 size-4 shrink-0" aria-hidden="true" />
                              <span className="relative z-10">{option.label}</span>
                            </button>
                          );
                        })}
                      </div>

                      <div className="space-y-2">
                        <Label htmlFor={method} className="text-sm font-medium text-foreground">
                          {methodLabel}
                        </Label>
                        <div className="relative">
                          <span
                            className="pointer-events-none absolute start-3.5 top-1/2 z-10 -translate-y-1/2 text-muted-foreground"
                            aria-hidden="true"
                          >
                            {method === 'email' ? (
                              <Mail className="size-[18px]" />
                            ) : (
                              <UserRound className="size-[18px]" />
                            )}
                          </span>
                          <Input
                            ref={identifierRef}
                            key={method}
                            id={method}
                            name={method}
                            type={method === 'email' ? 'email' : 'text'}
                            value={identifier}
                            onChange={(event) => {
                              setIdentifier(event.target.value);
                              if (stepError) setStepError(null);
                            }}
                            placeholder={method === 'email' ? 'name@example.com' : '输入你的用户名'}
                            autoComplete="username"
                            autoCapitalize="none"
                            autoCorrect="off"
                            spellCheck={false}
                            required
                            maxLength={method === 'email' ? 254 : 128}
                            readOnly={locked}
                            aria-invalid={Boolean(stepError)}
                            aria-describedby={stepError ? `${method}-error` : undefined}
                            variant="flat"
                            size="lg"
                            className="ps-10 text-base"
                          />
                        </div>
                        <AnimatePresence initial={false}>
                          {stepError ? (
                            <motion.p
                              id={`${method}-error`}
                              role="alert"
                              initial={reduced ? false : { opacity: 0, y: -4 }}
                              animate={{ opacity: 1, y: 0 }}
                              exit={reduced ? { opacity: 0 } : { opacity: 0, y: -4 }}
                              transition={subtleTransition}
                              className="text-sm leading-5 font-medium text-destructive"
                            >
                              {stepError}
                            </motion.p>
                          ) : null}
                        </AnimatePresence>
                      </div>
                    </fieldset>

                    <div className="flex flex-wrap items-center justify-between gap-3 pt-4">
                      <WorkspaceLink
                        href="/forgot-password"
                        className="along-control -ms-2.5 inline-flex min-h-10 items-center rounded-full px-3.5 text-sm font-medium text-brand-ink hover:bg-(--along-selection)/80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                      >
                        忘记密码？
                      </WorkspaceLink>
                      <Button
                        type="submit"
                        color="primary"
                        size="lg"
                        className="along-login-cta group min-w-[7.5rem] rounded-full"
                        disabled={locked}
                      >
                        <span>下一步</span>
                        <ArrowRight
                          className="size-4 transition-transform duration-150 group-hover:translate-x-0.5"
                          aria-hidden="true"
                        />
                      </Button>
                    </div>
                  </motion.div>
                ) : (
                  <motion.div
                    key="step-password"
                    initial={reduced ? false : { opacity: 0, x: direction > 0 ? 24 : -24 }}
                    animate={{ opacity: 1, x: 0 }}
                    transition={stepTransition}
                    className="space-y-5"
                  >
                    {state.failure ? (
                      <Alert
                        ref={errorRef}
                        tabIndex={-1}
                        color="danger"
                        role="alert"
                        className="along-feedback focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                        variant="glass"
                      >
                        <Alert.Content className="space-y-2.5">
                          <Alert.Title>
                            <h2>{state.rereadRequired ? '请先核对账户状态' : '本次登录未完成'}</h2>
                          </Alert.Title>
                          <Alert.Description className="space-y-2.5">
                            <p>{state.failure.message}</p>
                            <AccountDiagnostics failure={state.failure} />
                            {state.rereadRequired ? (
                              <div className="flex flex-wrap gap-2 pt-1">
                                <Button
                                  variant="glass"
                                  color="default"
                                  role="link"
                                  nativeButton={false}
                                  render={<WorkspaceLink href="/account" />}
                                >
                                  只读核对账户状态
                                </Button>
                                {state.failure.status === 401 ? (
                                  <Button
                                    variant="clear"
                                    color="default"
                                    role="link"
                                    nativeButton={false}
                                    render={<WorkspaceLink href={loginHref('/account')} />}
                                  >
                                    重新登录
                                  </Button>
                                ) : null}
                              </div>
                            ) : state.failure.status === 401 ? (
                              <div className="pt-0.5">
                                <button
                                  type="button"
                                  onClick={returnToIdentify}
                                  className="text-xs font-medium text-brand-ink underline underline-offset-4 hover:opacity-80 focus-visible:rounded focus-visible:outline-2 focus-visible:outline-ring"
                                >
                                  换个账号试试
                                </button>
                              </div>
                            ) : null}
                          </Alert.Description>
                        </Alert.Content>
                      </Alert>
                    ) : null}

                    <fieldset className="min-w-0 space-y-2">
                      <legend className="sr-only">输入账户密码</legend>
                      <Label htmlFor="password" className="text-sm font-medium text-foreground">
                        密码
                      </Label>
                      <div className="relative isolate">
                        <span
                          className="pointer-events-none absolute start-3.5 top-1/2 z-10 -translate-y-1/2 text-muted-foreground"
                          aria-hidden="true"
                        >
                          <LockKeyhole className="size-[18px]" />
                        </span>
                        <Input
                          ref={passwordRef}
                          id="password"
                          name="password"
                          type={showPassword ? 'text' : 'password'}
                          value={password}
                          onChange={(event) => setPassword(event.target.value)}
                          placeholder="输入你的密码"
                          autoComplete="current-password"
                          required
                          minLength={8}
                          maxLength={128}
                          readOnly={locked}
                          aria-invalid={Boolean(passwordError)}
                          aria-describedby={passwordError ? 'password-error' : undefined}
                          variant="flat"
                          size="lg"
                          className="ps-10 pe-12 text-base"
                        />
                        <Button
                          type="button"
                          variant="clear"
                          color="default"
                          size="icon"
                          className="along-login-icon-btn absolute end-1.5 top-1/2 z-10 -translate-y-1/2"
                          aria-label={showPassword ? '隐藏密码' : '显示密码'}
                          aria-controls="password"
                          aria-pressed={showPassword}
                          onClick={() => setShowPassword((visible) => !visible)}
                        >
                          {showPassword ? (
                            <EyeOff className="size-[18px]" aria-hidden="true" />
                          ) : (
                            <Eye className="size-[18px]" aria-hidden="true" />
                          )}
                        </Button>
                      </div>
                      {passwordError ? (
                        <p
                          id="password-error"
                          role="alert"
                          className="text-sm leading-5 font-medium text-destructive"
                        >
                          {passwordError}
                        </p>
                      ) : null}
                    </fieldset>

                    <div className="flex flex-wrap items-center justify-between gap-3 pt-4">
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={locked}
                          onClick={returnToIdentify}
                          className="along-control -ms-2.5 inline-flex min-h-10 cursor-pointer items-center gap-1.5 rounded-full px-3.5 text-sm font-medium text-secondary-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          <ArrowLeft className="size-4" aria-hidden="true" />
                          <span>上一步</span>
                        </button>
                        <WorkspaceLink
                          href="/forgot-password"
                          className="along-control inline-flex min-h-10 items-center rounded-full px-3 text-sm font-medium text-brand-ink hover:bg-(--along-selection)/80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                        >
                          忘记密码？
                        </WorkspaceLink>
                      </div>

                      <Button
                        type="submit"
                        color="primary"
                        size="lg"
                        className="along-login-cta group min-w-[7.5rem] rounded-full"
                        disabled={locked}
                        aria-describedby={state.busy ? 'login-submit-status' : undefined}
                      >
                        {state.busy ? (
                          <>
                            <LoaderCircle className="along-spinner size-4" aria-hidden="true" />
                            <span>正在登录…</span>
                          </>
                        ) : (
                          <>
                            <span>登录</span>
                            <ArrowRight
                              className="size-4 transition-transform duration-150 group-hover:translate-x-0.5"
                              aria-hidden="true"
                            />
                          </>
                        )}
                      </Button>
                    </div>

                    {state.busy ? (
                      <p
                        id="login-submit-status"
                        role="status"
                        className="text-right text-xs text-muted-foreground"
                      >
                        正在核验身份与会话，请稍候…
                      </p>
                    ) : null}
                  </motion.div>
                )}
              </div>
            </form>
          </div>
        </div>
      </div>

      {/* Subtle outer footer beneath the sign-in card. */}
      <footer ref={footerRef} className="space-y-3 px-2">
        <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-secondary-foreground">
          <button
            type="button"
            aria-expanded={helpOpen}
            aria-controls="along-login-help-panel"
            onClick={() => setHelpOpen((open) => !open)}
            className="along-control inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-full px-3 py-1.5 font-medium text-secondary-foreground hover:bg-surface/70 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <HelpCircle className="size-3.5" aria-hidden="true" />
            <span>登录帮助</span>
            <ChevronDown
              className={`size-3.5 transition-transform duration-200 ${helpOpen ? 'rotate-180' : ''}`}
              aria-hidden="true"
            />
          </button>

          {canRegister ? (
            <p className="flex flex-wrap items-center gap-1">
              <span>还没有账户？</span>
              <WorkspaceLink
                href="/sign-up"
                className="along-control inline-flex min-h-9 items-center rounded-full px-2 font-medium text-brand-ink hover:bg-(--along-selection)/80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                创建账户
              </WorkspaceLink>
            </p>
          ) : null}

          <ThemeToggle className="rounded-full! bg-surface/65" />
        </div>

        <AnimatePresence initial={false}>
          {helpOpen ? (
            <motion.div
              id="along-login-help-panel"
              initial={reduced ? false : { opacity: 0, y: -6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reduced ? { opacity: 0 } : { opacity: 0, y: -6 }}
              transition={subtleTransition}
              className="rounded-2xl border border-separator/80 bg-surface/80 px-5 py-4 text-xs leading-6 text-secondary-foreground backdrop-blur-md"
            >
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="space-y-1">
                  <p className="font-medium text-foreground">关于登录账号</p>
                  <p>
                    用户名不区分大小写。受邀者可通过邮件链接设置账户。
                    {canRegister
                      ? '新用户也可注册并验证邮箱。'
                      : registrationStatus?.registration_mode === 'invite_only'
                        ? '本实例不开放公众注册。'
                        : ''}
                  </p>
                </div>
                <div className="space-y-1">
                  <p className="font-medium text-foreground">密码与自动填充</p>
                  <p>支持密码管理器自动填充和粘贴，登录名与密码仅在最后一步一并提交核验。</p>
                </div>
                <div className="space-y-1">
                  <p className="font-medium text-foreground">登录后去向</p>
                  <p>登录后将只读返回{destinationLabel}，不会自动发送消息或提交待确认批准。</p>
                </div>
              </div>
            </motion.div>
          ) : null}
        </AnimatePresence>
      </footer>
    </motion.div>
  );
}
