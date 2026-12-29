'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { AuthStatus } from '@along/contracts';
import { ArrowLeft, ArrowRight, ChevronDown, Eye, EyeOff, LoaderCircle } from 'lucide-react';
import { Alert } from '@lorelum/lumen-ui/components/alert';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Label } from '@lorelum/lumen-ui/components/label';
import WorkspaceLink from '@/shell/view/workspace-link';
import { loginHref } from '@/shared/session/navigation';
import { Brand } from '@/shared/ui/brand';
import { ThemeToggle } from '@/shared/ui/theme-toggle';
import { validateSignInIdentifier, type SignInMethod } from '../model/account-operation';
import { readClientRegistrationStatus, registrationOpen } from '../model/registration';
import { useAccountOperation } from '../viewmodel/use-account-operation';
import { AccountDiagnostics, AccountMaintenance } from './account-support';

const METHODS: ReadonlyArray<{ id: SignInMethod; label: string }> = [
  { id: 'login_name', label: '用户名' },
  { id: 'email', label: '已验证邮箱' },
];

export function LoginFlow({
  returnTo,
  destinationLabel,
}: {
  returnTo: string;
  destinationLabel: string;
}) {
  const state = useAccountOperation({ operation: 'sign-in', csrfToken: null, returnTo });
  const [step, setStep] = useState<'identify' | 'password'>('identify');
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

  const locked = state.busy || state.rereadRequired;
  const isPasswordStep = step === 'password';
  const canRegister = registrationOpen(registrationStatus);
  const passwordError = state.fieldErrors.password ?? null;

  useEffect(() => {
    if (!hasInteracted.current) return;
    if (isPasswordStep) passwordRef.current?.focus();
    else {
      identifierRef.current?.focus();
      identifierRef.current?.select();
    }
  }, [isPasswordStep]);

  useEffect(() => {
    if (state.failure) errorRef.current?.focus();
  }, [state.failure]);

  useEffect(() => {
    if (state.workspacePending) successRef.current?.focus();
  }, [state.workspacePending]);

  useEffect(() => {
    const controller = new AbortController();
    const readStatus = async () => {
      try {
        const status = await readClientRegistrationStatus(controller.signal);
        if (!controller.signal.aborted) setRegistrationStatus(status);
      } catch {
        // Registration discovery is optional and must never interrupt sign-in.
      }
    };
    const footer = footerRef.current;
    const observer =
      footer && typeof window.IntersectionObserver === 'function'
        ? new window.IntersectionObserver((entries) => {
            if (controller.signal.aborted || !entries.some((e) => e.isIntersecting)) return;
            observer?.disconnect();
            void readStatus();
          })
        : null;
    if (observer && footer) observer.observe(footer);
    else if (footer) void readStatus();
    return () => {
      observer?.disconnect();
      controller.abort();
    };
  }, []);

  function switchMethod(next: SignInMethod) {
    if (locked || next === method) return;
    hasInteracted.current = true;
    setMethod(next);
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
    setStep('password');
  }

  function returnToIdentify() {
    if (locked) return;
    hasInteracted.current = true;
    setPassword('');
    setShowPassword(false);
    setStepError(null);
    state.clearTransientError();
    setStep('identify');
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    if (!isPasswordStep) {
      event.preventDefault();
      advanceToPassword();
      return;
    }
    void state.submit(event);
  }

  if (state.workspacePending) {
    return (
      <div
        ref={successRef}
        tabIndex={-1}
        className="along-login-typography along-login-card mx-auto w-full max-w-lg space-y-6 rounded-[28px] p-7 sm:p-10"
      >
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
    );
  }

  return (
    <div className="along-login-typography mx-auto w-full min-w-0 max-w-md space-y-4">
      <div
        className="along-login-card space-y-6 rounded-[28px] p-7 wrap-anywhere sm:p-9"
        data-testid="login-card"
        data-step={step}
      >
        <header className="space-y-4">
          <div className="flex items-center justify-between gap-3">
            <a href="/" aria-label="Along 首页" className="inline-flex min-h-10 items-center">
              <Brand height={28} />
            </a>
            <span className="text-xs text-muted-foreground">
              第 {isPasswordStep ? 2 : 1} / 2 步
            </span>
          </div>
          <div className="space-y-2">
            <h1 className="text-2xl font-semibold tracking-tight text-foreground">
              {isPasswordStep ? '欢迎回来' : '登录'}
            </h1>
            {isPasswordStep ? (
              <>
                <button
                  type="button"
                  onClick={returnToIdentify}
                  disabled={locked}
                  aria-label={`切换登录账号，当前为 ${identifier}`}
                  title="点击返回修改账号"
                  data-testid="login-identity-chip"
                  className="along-control inline-flex max-w-full cursor-pointer items-center gap-2 rounded-full border border-border/80 bg-muted/65 px-3 py-1.5 text-sm font-medium text-foreground hover:bg-muted disabled:opacity-60"
                >
                  <span className="truncate">{identifier}</span>
                  <ChevronDown
                    className="size-3.5 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                </button>
                <p className="text-sm text-secondary-foreground">
                  为保护你的工作区，请输入密码完成验证。
                </p>
              </>
            ) : (
              <p className="text-sm text-secondary-foreground">
                使用你的 Along 账户继续
                {returnTo !== '/' ? ` · 登录后前往 ${destinationLabel}` : ''}
              </p>
            )}
          </div>
        </header>

        <form
          method="post"
          className="space-y-5"
          onSubmit={handleSubmit}
          aria-busy={state.busy}
          noValidate
        >
          <input type="hidden" name="login_method" value={method} />
          {isPasswordStep ? <input type="hidden" name={method} value={identifier} /> : null}

          {!isPasswordStep ? (
            <>
              <fieldset className="space-y-4">
                <legend className="sr-only">确认登录身份</legend>
                <div
                  role="radiogroup"
                  aria-label="登录方式"
                  className="grid grid-cols-2 gap-1 rounded-full border border-separator bg-muted/70 p-1"
                >
                  {METHODS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={method === opt.id}
                      disabled={locked}
                      onClick={() => switchMethod(opt.id)}
                      className={`min-h-9 cursor-pointer rounded-full px-3 text-sm font-medium transition-colors disabled:opacity-60 ${
                        method === opt.id
                          ? 'bg-surface text-foreground shadow-xs'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={method}>{method === 'email' ? '已验证联系邮箱' : '用户名'}</Label>
                  <Input
                    ref={identifierRef}
                    key={method}
                    id={method}
                    name={method}
                    type={method === 'email' ? 'email' : 'text'}
                    value={identifier}
                    onChange={(e) => {
                      setIdentifier(e.target.value);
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
                  />
                  {stepError ? (
                    <p id={`${method}-error`} role="alert" className="text-sm text-destructive">
                      {stepError}
                    </p>
                  ) : null}
                </div>
              </fieldset>

              <div className="flex items-center justify-between gap-3 pt-2">
                <WorkspaceLink
                  href="/forgot-password"
                  className="text-sm font-medium text-brand-ink"
                >
                  忘记密码？
                </WorkspaceLink>
                <Button
                  type="submit"
                  color="primary"
                  size="lg"
                  className="along-login-cta rounded-full"
                  disabled={locked}
                >
                  下一步 <ArrowRight className="size-4" aria-hidden="true" />
                </Button>
              </div>
            </>
          ) : (
            <>
              {state.failure ? (
                <Alert
                  ref={errorRef}
                  tabIndex={-1}
                  color="danger"
                  role="alert"
                  variant="glass"
                  className="along-feedback"
                >
                  <Alert.Content className="space-y-2">
                    <Alert.Title>
                      <h2>{state.rereadRequired ? '请先核对账户状态' : '本次登录未完成'}</h2>
                    </Alert.Title>
                    <Alert.Description className="space-y-2">
                      <p>{state.failure.message}</p>
                      <AccountDiagnostics failure={state.failure} />
                      {state.rereadRequired ? (
                        <div className="flex flex-wrap gap-2">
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
                        <button
                          type="button"
                          onClick={returnToIdentify}
                          className="text-xs font-medium text-brand-ink underline"
                        >
                          换个账号试试
                        </button>
                      ) : null}
                    </Alert.Description>
                  </Alert.Content>
                </Alert>
              ) : null}

              <fieldset className="space-y-1.5">
                <legend className="sr-only">输入账户密码</legend>
                <Label htmlFor="password">密码</Label>
                <div className="relative">
                  <Input
                    ref={passwordRef}
                    id="password"
                    name="password"
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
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
                    className="pe-12"
                  />
                  <Button
                    type="button"
                    variant="clear"
                    color="default"
                    size="icon"
                    className="along-login-icon-btn absolute end-1.5 top-1/2 -translate-y-1/2"
                    aria-label={showPassword ? '隐藏密码' : '显示密码'}
                    aria-controls="password"
                    aria-pressed={showPassword}
                    onClick={() => setShowPassword((v) => !v)}
                  >
                    {showPassword ? (
                      <EyeOff className="size-4" aria-hidden="true" />
                    ) : (
                      <Eye className="size-4" aria-hidden="true" />
                    )}
                  </Button>
                </div>
                {passwordError ? (
                  <p id="password-error" role="alert" className="text-sm text-destructive">
                    {passwordError}
                  </p>
                ) : null}
              </fieldset>

              <div className="flex items-center justify-between gap-3 pt-2">
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    disabled={locked}
                    onClick={returnToIdentify}
                    className="inline-flex cursor-pointer items-center gap-1 text-sm text-secondary-foreground hover:text-foreground disabled:opacity-50"
                  >
                    <ArrowLeft className="size-4" aria-hidden="true" /> 上一步
                  </button>
                  <WorkspaceLink
                    href="/forgot-password"
                    className="text-sm font-medium text-brand-ink"
                  >
                    忘记密码？
                  </WorkspaceLink>
                </div>
                <Button
                  type="submit"
                  color="primary"
                  size="lg"
                  className="along-login-cta rounded-full"
                  disabled={locked}
                  aria-describedby={state.busy ? 'login-submit-status' : undefined}
                >
                  {state.busy ? (
                    <>
                      <LoaderCircle className="along-spinner size-4" aria-hidden="true" /> 正在登录…
                    </>
                  ) : (
                    <>
                      登录 <ArrowRight className="size-4" aria-hidden="true" />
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
            </>
          )}
        </form>
      </div>

      <footer ref={footerRef} className="space-y-3 px-2 text-xs text-secondary-foreground">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            aria-expanded={helpOpen}
            aria-controls="along-login-help-panel"
            onClick={() => setHelpOpen((o) => !o)}
            className="inline-flex cursor-pointer items-center gap-1 font-medium hover:text-foreground"
          >
            登录帮助
            <ChevronDown
              className={`size-3.5 ${helpOpen ? 'rotate-180' : ''}`}
              aria-hidden="true"
            />
          </button>
          {canRegister ? (
            <p>
              还没有账户？{' '}
              <WorkspaceLink href="/sign-up" className="font-medium text-brand-ink">
                创建账户
              </WorkspaceLink>
            </p>
          ) : null}
          <ThemeToggle className="rounded-full! bg-surface/65" />
        </div>
        {helpOpen ? (
          <div
            id="along-login-help-panel"
            className="space-y-2 rounded-2xl border border-separator/80 bg-surface/80 p-4 leading-5"
          >
            <p>
              用户名不区分大小写；受邀者可通过邮件链接设置账户。
              {canRegister
                ? '新用户也可注册并验证邮箱。'
                : registrationStatus?.registration_mode === 'invite_only'
                  ? '本实例不开放公众注册。'
                  : ''}
            </p>
            <p>
              登录名与密码仅在最后一步一并提交核验；登录后将只读返回{destinationLabel}
              ，不会自动发送消息或提交待确认批准。
            </p>
          </div>
        ) : null}
      </footer>
    </div>
  );
}
