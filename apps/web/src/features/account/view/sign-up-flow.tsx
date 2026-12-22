'use client';

import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import Script from 'next/script';
import {
  ArrowRight,
  Check,
  Eye,
  EyeOff,
  LoaderCircle,
  LockKeyhole,
  Mail,
  UserRound,
} from 'lucide-react';
import { Alert } from '@lorelum/lumen-ui/components/alert';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Label } from '@lorelum/lumen-ui/components/label';
import WorkspaceLink from '@/shell/view/workspace-link';
import { useThemeMode } from '@/shared/ui/app-theme';
import { Brand } from '@/shared/ui/brand';
import { ThemeToggle } from '@/shared/ui/theme-toggle';
import { useSignUp } from '../viewmodel/use-sign-up';

const inputIconClass =
  'pointer-events-none absolute start-3.5 top-1/2 z-10 size-[18px] -translate-y-1/2 text-muted-foreground';
const linkClass =
  'along-control inline-flex min-h-10 items-center rounded-full px-3 text-sm font-medium text-brand-ink hover:bg-(--along-selection)/80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring';

type Turnstile = {
  render: (
    element: HTMLElement,
    options: {
      sitekey: string;
      size: 'compact';
      theme: 'light' | 'dark';
      language: 'zh-cn';
      callback: (token: string) => void;
      'expired-callback': () => void;
      'error-callback': () => void;
      'timeout-callback': () => void;
    },
  ) => string;
  remove: (id: string) => void;
};

function CaptchaField({
  sitekey,
  attempt,
  onToken,
}: {
  sitekey: string;
  attempt: number;
  onToken: (token: string) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const { mode } = useThemeMode();
  const [loaded, setLoaded] = useState(false);
  const [message, setMessage] = useState('正在载入人机验证…');

  useEffect(() => {
    if (!loaded || !container.current) return;
    const turnstile = (window as Window & { turnstile?: Turnstile }).turnstile;
    if (!turnstile) {
      setMessage('人机验证未能载入，请刷新页面重试。');
      return;
    }
    let active = true;
    // Remounting a widget (including an app theme change) invalidates its old token.
    onToken('');
    setMessage('请完成人机验证。');
    const id = turnstile.render(container.current, {
      sitekey,
      // Compact widgets also fit narrow mobile form gutters.
      size: 'compact',
      theme: mode,
      language: 'zh-cn',
      callback: (token) => {
        if (!active) return;
        onToken(token);
        setMessage('人机验证已完成。');
      },
      'expired-callback': () => {
        if (!active) return;
        onToken('');
        setMessage('人机验证已过期，请重新验证。');
      },
      'error-callback': () => {
        if (!active) return;
        onToken('');
        setMessage('人机验证暂未完成；若持续失败，请刷新页面重试。');
      },
      'timeout-callback': () => {
        if (!active) return;
        onToken('');
        setMessage('人机验证超时，请重新验证。');
      },
    });
    return () => {
      active = false;
      turnstile.remove(id);
    };
  }, [loaded, sitekey, attempt, onToken, mode]);

  return (
    <div className="space-y-2">
      <Script
        id="along-turnstile"
        src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"
        strategy="afterInteractive"
        onReady={() => setLoaded(true)}
        onError={() => setMessage('人机验证未能载入，请刷新页面重试。')}
      />
      <div ref={container} aria-label="Cloudflare Turnstile 人机验证" />
      <p role="status" className="text-xs leading-5 text-muted-foreground">
        {message}
      </p>
    </div>
  );
}

function passwordHint(password: string): string {
  if (!password) return '至少 8 位，建议使用独立的长密码。';
  if (password.length < 8) return '长度不足：至少需要 8 位。';
  const variety =
    Number(/[a-z]/i.test(password)) +
    Number(/\d/.test(password)) +
    Number(/[^a-z\d]/i.test(password));
  return password.length >= 12 && variety >= 2
    ? '强度参考：较高。请勿与其他账户共用密码。'
    : '强度参考：一般。建议增加长度，混合不同类型的字符。';
}

function GuideCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="along-login-card overflow-hidden rounded-[28px] wrap-anywhere">
      <div className="along-login-progress-track" aria-hidden="true" />
      <div className="space-y-5 p-7 sm:p-10">
        <Brand height={28} />
        <h1 className="text-[1.875rem] leading-[1.2] font-semibold tracking-tight text-foreground">
          {title}
        </h1>
        {children}
      </div>
    </div>
  );
}

export function SignUpFlow() {
  const siteKey = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
  const {
    status,
    statusError,
    retryStatus,
    open,
    password,
    setPassword,
    showPassword,
    setShowPassword,
    setCaptchaToken,
    captchaAttempt,
    busy,
    accepted,
    error,
    fieldErrors,
    remaining,
    successRef,
    locked,
    submit,
  } = useSignUp(Boolean(siteKey));

  const loginLink = (
    <WorkspaceLink href="/login" className={linkClass}>
      返回登录
    </WorkspaceLink>
  );

  if (!open) {
    return (
      <div className="along-login-typography mx-auto w-full min-w-0 max-w-lg space-y-4">
        <GuideCard title={status?.state === 'setup_required' ? '请先完成首次设置' : '创建账户'}>
          {statusError ? (
            <>
              <p role="alert" className="text-sm leading-6 text-secondary-foreground">
                暂时无法获取注册状态，请重试。
              </p>
              <Button type="button" variant="glass" onClick={retryStatus}>
                重新读取
              </Button>
            </>
          ) : !status ? (
            <p role="status" className="flex items-center gap-2 text-sm text-secondary-foreground">
              <LoaderCircle className="along-spinner size-4" aria-hidden="true" /> 正在读取注册状态…
            </p>
          ) : status.state === 'setup_required' ? (
            <>
              <p className="text-sm leading-6 text-secondary-foreground">
                此实例尚未初始化，请由管理员先完成首次账户设置。
              </p>
              <Button
                className="along-login-cta"
                role="link"
                nativeButton={false}
                render={<WorkspaceLink href="/setup" />}
              >
                前往首次设置
              </Button>
            </>
          ) : status.state === 'legacy_claim_required' ? (
            <p className="text-sm leading-6 text-secondary-foreground">
              此实例需先完成原账户设置，暂不能创建新账户。
            </p>
          ) : status.registration_mode === 'invite_only' ? (
            <p className="text-sm leading-6 text-secondary-foreground">
              本实例不开放公众注册。请联系管理员获取邀请邮件，或使用已有账户登录。
            </p>
          ) : (
            <p className="text-sm leading-6 text-secondary-foreground">
              暂未确认此实例开放注册，请联系管理员了解账户准入方式。
            </p>
          )}
          <div>{loginLink}</div>
        </GuideCard>
        <footer className="flex justify-end px-2">
          <ThemeToggle className="rounded-full! bg-surface/65" />
        </footer>
      </div>
    );
  }

  const step = accepted ? 2 : 1;
  return (
    <div className="along-login-typography mx-auto w-full min-w-0 max-w-[900px] space-y-4">
      <div
        className="along-login-card overflow-hidden rounded-[28px] wrap-anywhere"
        data-testid="signup-card"
        data-step={accepted ? 'accepted' : 'details'}
      >
        <div className="along-login-progress-track" aria-hidden="true">
          {busy ? (
            <div className="along-login-progress-indeterminate" />
          ) : (
            <div className={`h-full rounded-e-full bg-brand ${accepted ? 'w-full' : 'w-1/2'}`} />
          )}
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,0.96fr)_minmax(0,1.08fr)]">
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
                  第 {step} / 2 步
                </span>
              </div>
              <div className="space-y-3">
                <h1 className="text-[1.875rem] leading-[1.2] font-semibold tracking-tight text-foreground">
                  {accepted ? '验证你的邮箱' : '创建账户'}
                </h1>
                <p className="text-[0.9375rem] leading-6 text-secondary-foreground">
                  {accepted
                    ? '请从邮件中打开验证链接，完成账户创建。'
                    : '设置你的 Along 账户，通过邮件验证后即可登录。'}
                </p>
              </div>
            </div>
            <ol className="hidden space-y-3.5 lg:block" aria-label="注册步骤">
              <li className="flex items-start gap-3" aria-current={accepted ? undefined : 'step'}>
                <span
                  className={`mt-0.5 grid size-6 shrink-0 place-items-center rounded-full bg-brand text-xs font-semibold text-primary-foreground ${accepted ? '' : 'ring-4 ring-brand/15'}`}
                  aria-hidden="true"
                >
                  {accepted ? <Check className="size-3.5" strokeWidth={2.5} /> : '1'}
                </span>
                <div>
                  <p className="text-sm font-medium text-foreground">设置账户</p>
                  <p className="text-xs leading-5 text-muted-foreground">填写邮箱和密码</p>
                </div>
              </li>
              <li className="flex items-start gap-3" aria-current={accepted ? 'step' : undefined}>
                <span
                  className={`mt-0.5 grid size-6 shrink-0 place-items-center rounded-full text-xs font-semibold ${accepted ? 'bg-brand text-primary-foreground ring-4 ring-brand/15' : 'border border-border bg-background text-muted-foreground'}`}
                  aria-hidden="true"
                >
                  2
                </span>
                <div>
                  <p
                    className={`text-sm font-medium ${accepted ? 'text-foreground' : 'text-muted-foreground'}`}
                  >
                    验证邮箱
                  </p>
                  <p className="text-xs leading-5 text-muted-foreground">从邮件打开验证链接</p>
                </div>
              </li>
            </ol>
          </aside>
          <div className="flex min-w-0 flex-col justify-center px-6 py-7 sm:px-9 sm:py-9 lg:px-10 lg:py-11">
            {accepted ? (
              <div ref={successRef} tabIndex={-1} className="space-y-6">
                <Alert role="status" variant="glass" className="along-feedback">
                  <Alert.Content className="space-y-2">
                    <Alert.Title>注册请求已接受</Alert.Title>
                    <Alert.Description className="space-y-2">
                      <p>若邮箱符合注册条件，验证邮件已提交发送队列。</p>
                      <p>邮件不一定立即送达。请查看收件箱和垃圾邮件，完成验证后再登录。</p>
                    </Alert.Description>
                  </Alert.Content>
                </Alert>
                <Button
                  className="along-login-cta w-full"
                  role="link"
                  nativeButton={false}
                  render={<WorkspaceLink href="/login" />}
                >
                  返回登录 <ArrowRight className="size-4" aria-hidden="true" />
                </Button>
              </div>
            ) : (
              <form
                method="post"
                className="min-w-0 space-y-5"
                onSubmit={(event) => void submit(event)}
                aria-busy={busy}
                noValidate
              >
                {error ? (
                  <Alert color="danger" role="alert" variant="glass" className="along-feedback">
                    <Alert.Content>
                      <Alert.Description>{error}</Alert.Description>
                    </Alert.Content>
                  </Alert>
                ) : null}
                <div className="space-y-2">
                  <Label htmlFor="signup-email" className="text-sm font-medium text-foreground">
                    邮箱
                  </Label>
                  <div className="relative">
                    <Mail className={inputIconClass} aria-hidden="true" />
                    <Input
                      id="signup-email"
                      name="email"
                      type="email"
                      autoComplete="email"
                      autoCapitalize="none"
                      spellCheck={false}
                      placeholder="name@example.com"
                      required
                      maxLength={254}
                      readOnly={busy}
                      aria-invalid={Boolean(fieldErrors.email)}
                      aria-describedby={fieldErrors.email ? 'signup-email-error' : undefined}
                      variant="flat"
                      size="lg"
                      className="ps-10 text-base"
                    />
                  </div>
                  {fieldErrors.email ? (
                    <p role="alert" id="signup-email-error" className="text-sm text-destructive">
                      {fieldErrors.email}
                    </p>
                  ) : null}
                </div>
                <div className="space-y-2">
                  <Label
                    htmlFor="signup-display-name"
                    className="text-sm font-medium text-foreground"
                  >
                    显示名称 <span className="text-muted-foreground">（选填）</span>
                  </Label>
                  <div className="relative">
                    <UserRound className={inputIconClass} aria-hidden="true" />
                    <Input
                      id="signup-display-name"
                      name="display_name"
                      autoComplete="nickname"
                      placeholder="你的称呼"
                      maxLength={128}
                      readOnly={busy}
                      aria-invalid={Boolean(fieldErrors.display_name)}
                      aria-describedby={
                        fieldErrors.display_name ? 'signup-display-name-error' : undefined
                      }
                      variant="flat"
                      size="lg"
                      className="ps-10 text-base"
                    />
                  </div>
                  {fieldErrors.display_name ? (
                    <p
                      role="alert"
                      id="signup-display-name-error"
                      className="text-sm text-destructive"
                    >
                      {fieldErrors.display_name}
                    </p>
                  ) : null}
                </div>
                <div className="space-y-2">
                  <Label htmlFor="signup-password" className="text-sm font-medium text-foreground">
                    密码
                  </Label>
                  <div className="relative isolate">
                    <LockKeyhole className={inputIconClass} aria-hidden="true" />
                    <Input
                      id="signup-password"
                      name="password"
                      type={showPassword ? 'text' : 'password'}
                      autoComplete="new-password"
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                      placeholder="至少 8 位"
                      required
                      minLength={8}
                      maxLength={128}
                      readOnly={busy}
                      aria-invalid={Boolean(fieldErrors.password)}
                      aria-describedby={`signup-password-hint${fieldErrors.password ? ' signup-password-error' : ''}`}
                      variant="flat"
                      size="lg"
                      className="ps-10 pe-12 text-base"
                    />
                    <Button
                      type="button"
                      color="default"
                      variant="clear"
                      size="icon"
                      className="along-login-icon-btn absolute end-1.5 top-1/2 z-10 -translate-y-1/2"
                      aria-label={showPassword ? '隐藏密码' : '显示密码'}
                      aria-controls="signup-password"
                      aria-pressed={showPassword}
                      onClick={() => setShowPassword((shown) => !shown)}
                    >
                      {showPassword ? (
                        <EyeOff className="size-[18px]" aria-hidden="true" />
                      ) : (
                        <Eye className="size-[18px]" aria-hidden="true" />
                      )}
                    </Button>
                  </div>
                  <p id="signup-password-hint" className="text-xs leading-5 text-muted-foreground">
                    {passwordHint(password)}
                  </p>
                  {fieldErrors.password ? (
                    <p role="alert" id="signup-password-error" className="text-sm text-destructive">
                      {fieldErrors.password}
                    </p>
                  ) : null}
                </div>
                {siteKey ? (
                  <CaptchaField
                    sitekey={siteKey}
                    attempt={captchaAttempt}
                    onToken={setCaptchaToken}
                  />
                ) : (
                  <p className="text-xs leading-5 text-muted-foreground">
                    此页面未启用 Turnstile 人机验证。
                  </p>
                )}
                <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
                  {loginLink}
                  <Button
                    type="submit"
                    color="primary"
                    size="lg"
                    className="along-login-cta group min-w-[7.5rem] rounded-full"
                    disabled={locked}
                  >
                    {busy ? (
                      <>
                        <LoaderCircle className="along-spinner size-4" aria-hidden="true" />{' '}
                        正在提交…
                      </>
                    ) : remaining > 0 ? (
                      `${remaining} 秒后重试`
                    ) : (
                      <>
                        创建账户 <ArrowRight className="size-4" aria-hidden="true" />
                      </>
                    )}
                  </Button>
                </div>
              </form>
            )}
          </div>
        </div>
      </div>
      <footer className="flex justify-end px-2">
        <ThemeToggle className="rounded-full! bg-surface/65" />
      </footer>
    </div>
  );
}
