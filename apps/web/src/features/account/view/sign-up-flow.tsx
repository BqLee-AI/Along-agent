'use client';

import { useEffect, useRef, useState } from 'react';
import Script from 'next/script';
import { ArrowRight, Eye, EyeOff, LoaderCircle } from 'lucide-react';
import { Alert } from '@lorelum/lumen-ui/components/alert';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Label } from '@lorelum/lumen-ui/components/label';
import WorkspaceLink from '@/shell/view/workspace-link';
import { useThemeMode } from '@/shared/ui/app-theme';
import { Brand } from '@/shared/ui/brand';
import { ThemeToggle } from '@/shared/ui/theme-toggle';
import { useSignUp } from '../viewmodel/use-sign-up';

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
    onToken('');
    setMessage('请完成人机验证。');
    const reset = (msg: string) => () => {
      if (!active) return;
      onToken('');
      setMessage(msg);
    };
    const id = turnstile.render(container.current, {
      sitekey,
      size: 'compact',
      theme: mode,
      language: 'zh-cn',
      callback: (token) => {
        if (!active) return;
        onToken(token);
        setMessage('人机验证已完成。');
      },
      'expired-callback': reset('人机验证已过期，请重新验证。'),
      'error-callback': reset('人机验证暂未完成；若持续失败，请刷新页面重试。'),
      'timeout-callback': reset('人机验证超时，请重新验证。'),
    });
    return () => {
      active = false;
      turnstile.remove(id);
    };
  }, [loaded, sitekey, attempt, onToken, mode]);

  return (
    <div className="space-y-1.5">
      <Script
        id="along-turnstile"
        src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"
        strategy="afterInteractive"
        onReady={() => setLoaded(true)}
        onError={() => setMessage('人机验证未能载入，请刷新页面重试。')}
      />
      <div ref={container} aria-label="Cloudflare Turnstile 人机验证" />
      <p role="status" className="text-xs text-muted-foreground">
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

export function SignUpFlow() {
  const siteKey = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
  const s = useSignUp(Boolean(siteKey));
  const loginLink = (
    <WorkspaceLink href="/login" className="text-sm font-medium text-brand-ink">
      返回登录
    </WorkspaceLink>
  );

  if (!s.open) {
    const setupRequired = s.status?.state === 'setup_required';
    const closedCopy =
      s.status?.state === 'legacy_claim_required'
        ? '此实例需先完成原账户设置，暂不能创建新账户。'
        : s.status?.registration_mode === 'invite_only'
          ? '本实例不开放公众注册。请联系管理员获取邀请邮件，或使用已有账户登录。'
          : '暂未确认此实例开放注册，请联系管理员了解账户准入方式。';
    return (
      <div className="along-login-typography mx-auto w-full min-w-0 max-w-md space-y-4">
        <div className="along-login-card space-y-5 rounded-[28px] p-7 wrap-anywhere sm:p-9">
          <Brand height={28} />
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            {setupRequired ? '请先完成首次设置' : '创建账户'}
          </h1>
          {s.statusError ? (
            <>
              <p role="alert" className="text-sm text-secondary-foreground">
                暂时无法获取注册状态，请重试。
              </p>
              <Button type="button" variant="glass" onClick={s.retryStatus}>
                重新读取
              </Button>
            </>
          ) : !s.status ? (
            <p role="status" className="flex items-center gap-2 text-sm text-secondary-foreground">
              <LoaderCircle className="along-spinner size-4" aria-hidden="true" /> 正在读取注册状态…
            </p>
          ) : setupRequired ? (
            <>
              <p className="text-sm text-secondary-foreground">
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
          ) : (
            <p className="text-sm text-secondary-foreground">{closedCopy}</p>
          )}
          <div>{loginLink}</div>
        </div>
        <footer className="flex justify-end px-2">
          <ThemeToggle className="rounded-full! bg-surface/65" />
        </footer>
      </div>
    );
  }

  return (
    <div className="along-login-typography mx-auto w-full min-w-0 max-w-md space-y-4">
      <div
        className="along-login-card space-y-6 rounded-[28px] p-7 wrap-anywhere sm:p-9"
        data-testid="signup-card"
        data-step={s.accepted ? 'accepted' : 'details'}
      >
        <header className="space-y-4">
          <div className="flex items-center justify-between gap-3">
            <a href="/" aria-label="Along 首页" className="inline-flex min-h-10 items-center">
              <Brand height={28} />
            </a>
            <span className="text-xs text-muted-foreground">第 {s.accepted ? 2 : 1} / 2 步</span>
          </div>
          <div className="space-y-1.5">
            <h1 className="text-2xl font-semibold tracking-tight text-foreground">
              {s.accepted ? '验证你的邮箱' : '创建账户'}
            </h1>
            <p className="text-sm text-secondary-foreground">
              {s.accepted
                ? '请从邮件中打开验证链接，完成账户创建。'
                : '设置你的 Along 账户，通过邮件验证后即可登录。'}
            </p>
          </div>
        </header>

        {s.accepted ? (
          <div ref={s.successRef} tabIndex={-1} className="space-y-5">
            <Alert role="status" variant="glass" className="along-feedback">
              <Alert.Content className="space-y-2">
                <Alert.Title>注册请求已接受</Alert.Title>
                <Alert.Description className="space-y-1.5">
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
            className="space-y-4"
            onSubmit={(e) => void s.submit(e)}
            aria-busy={s.busy}
            noValidate
          >
            {s.error ? (
              <Alert color="danger" role="alert" variant="glass" className="along-feedback">
                <Alert.Content>
                  <Alert.Description>{s.error}</Alert.Description>
                </Alert.Content>
              </Alert>
            ) : null}

            <div className="space-y-1.5">
              <Label htmlFor="signup-email">邮箱</Label>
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
                readOnly={s.busy}
                aria-invalid={Boolean(s.fieldErrors.email)}
                aria-describedby={s.fieldErrors.email ? 'signup-email-error' : undefined}
                variant="flat"
                size="lg"
              />
              {s.fieldErrors.email ? (
                <p role="alert" id="signup-email-error" className="text-sm text-destructive">
                  {s.fieldErrors.email}
                </p>
              ) : null}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="signup-display-name">
                显示名称 <span className="text-muted-foreground">（选填）</span>
              </Label>
              <Input
                id="signup-display-name"
                name="display_name"
                autoComplete="nickname"
                placeholder="你的称呼"
                maxLength={128}
                readOnly={s.busy}
                aria-invalid={Boolean(s.fieldErrors.display_name)}
                aria-describedby={
                  s.fieldErrors.display_name ? 'signup-display-name-error' : undefined
                }
                variant="flat"
                size="lg"
              />
              {s.fieldErrors.display_name ? (
                <p role="alert" id="signup-display-name-error" className="text-sm text-destructive">
                  {s.fieldErrors.display_name}
                </p>
              ) : null}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="signup-password">密码</Label>
              <div className="relative">
                <Input
                  id="signup-password"
                  name="password"
                  type={s.showPassword ? 'text' : 'password'}
                  autoComplete="new-password"
                  value={s.password}
                  onChange={(e) => s.setPassword(e.target.value)}
                  placeholder="至少 8 位"
                  required
                  minLength={8}
                  maxLength={128}
                  readOnly={s.busy}
                  aria-invalid={Boolean(s.fieldErrors.password)}
                  aria-describedby={`signup-password-hint${s.fieldErrors.password ? ' signup-password-error' : ''}`}
                  variant="flat"
                  size="lg"
                  className="pe-12"
                />
                <Button
                  type="button"
                  color="default"
                  variant="clear"
                  size="icon"
                  className="along-login-icon-btn absolute end-1.5 top-1/2 -translate-y-1/2"
                  aria-label={s.showPassword ? '隐藏密码' : '显示密码'}
                  aria-controls="signup-password"
                  aria-pressed={s.showPassword}
                  onClick={() => s.setShowPassword((v) => !v)}
                >
                  {s.showPassword ? (
                    <EyeOff className="size-4" aria-hidden="true" />
                  ) : (
                    <Eye className="size-4" aria-hidden="true" />
                  )}
                </Button>
              </div>
              <p id="signup-password-hint" className="text-xs text-muted-foreground">
                {passwordHint(s.password)}
              </p>
              {s.fieldErrors.password ? (
                <p role="alert" id="signup-password-error" className="text-sm text-destructive">
                  {s.fieldErrors.password}
                </p>
              ) : null}
            </div>

            {siteKey ? (
              <CaptchaField
                sitekey={siteKey}
                attempt={s.captchaAttempt}
                onToken={s.setCaptchaToken}
              />
            ) : (
              <p className="text-xs text-muted-foreground">此页面未启用 Turnstile 人机验证。</p>
            )}

            <div className="flex items-center justify-between gap-3 pt-2">
              {loginLink}
              <Button
                type="submit"
                color="primary"
                size="lg"
                className="along-login-cta rounded-full"
                disabled={s.locked}
              >
                {s.busy ? (
                  <>
                    <LoaderCircle className="along-spinner size-4" aria-hidden="true" /> 正在提交…
                  </>
                ) : s.remaining > 0 ? (
                  `${s.remaining} 秒后重试`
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
      <footer className="flex justify-end px-2">
        <ThemeToggle className="rounded-full! bg-surface/65" />
      </footer>
    </div>
  );
}
