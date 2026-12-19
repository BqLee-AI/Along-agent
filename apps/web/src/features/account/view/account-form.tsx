'use client';

import { useEffect, useRef, useState } from 'react';
import { ArrowRight, Eye, EyeOff, LoaderCircle } from 'lucide-react';
import { Alert } from '@lorelum/lumen-ui/components/alert';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Label } from '@lorelum/lumen-ui/components/label';
import { Checkbox } from '@lorelum/lumen-ui/components/checkbox';
import { Radio } from '@lorelum/lumen-ui/components/radio';
import WorkspaceLink from '@/shell/view/workspace-link';
import { loginHref } from '@/shared/session/navigation';
import type { AccountOperation } from '../model/account-operation';
import { AccountDiagnostics, AccountMaintenance } from './account-support';
import { useAccountOperation } from '../viewmodel/use-account-operation';

export default function AccountForm({
  operation,
  csrfToken = null,
  returnTo = '/',
}: {
  operation: AccountOperation;
  csrfToken?: string | null;
  returnTo?: string;
}) {
  const state = useAccountOperation({ operation, csrfToken, returnTo });
  const [showPassword, setShowPassword] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [loginMethod, setLoginMethod] = useState<'login_name' | 'email'>('login_name');
  const errorRef = useRef<HTMLDivElement>(null);
  const successRef = useRef<HTMLDivElement>(null);
  const newPassword = operation === 'initialize' || operation === 'claim';
  const signingOut = operation === 'sign-out';
  const signingIn = operation === 'sign-in';
  const label =
    operation === 'initialize'
      ? '创建管理员账户'
      : operation === 'claim'
        ? '确认转正当前账户'
        : signingOut
          ? '退出当前会话'
          : '登录';
  const disabledReason = state.busy
    ? signingIn
      ? '正在登录，请稍候。'
      : `${label}请求正在提交，请等待回执。`
    : state.blocked
      ? '未核验可用于此操作的签名会话，请重新读取账户状态。'
      : state.rereadRequired
        ? '请先读取账户状态，核对已接受或未知的操作结果；此页不会重复提交。'
        : operation === 'claim' && !confirmed
          ? '请先确认原账户身份保留说明，再提交转正。'
          : null;
  const submitHelp =
    disabledReason ??
    (signingOut
      ? '打开本页不会退出；退出失败或丢失响应不表示已撤销。'
      : signingIn
        ? null
        : '会话固定七天到期，读取不会续期。成功登录后只读取返回页面，不自动重放业务操作。');

  useEffect(() => {
    if (state.failure) errorRef.current?.focus();
  }, [state.failure]);
  useEffect(() => {
    if (state.workspacePending) successRef.current?.focus();
  }, [state.workspacePending]);

  if (state.workspacePending) {
    return (
      <div className="space-y-6" ref={successRef} tabIndex={-1}>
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
          className="w-full"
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
    <form
      method="post"
      className="min-w-0 space-y-6"
      onSubmit={state.submit}
      aria-busy={state.busy}
      noValidate
    >
      {!signingIn ? (
        <header className="space-y-2">
          <h2 className="text-base font-semibold">{label}</h2>
          <p className="text-sm leading-[22px] text-muted-foreground">
            {signingOut
              ? '确认会话范围后，再明确提交退出。'
              : '填写此安装的登录凭据；账户与资料登记分开完成。'}
          </p>
        </header>
      ) : null}
      {state.failure ? (
        <Alert
          ref={errorRef}
          tabIndex={-1}
          color="danger"
          role="alert"
          className="along-feedback focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          variant="glass"
        >
          <Alert.Content className="space-y-3">
            <Alert.Title>
              <h2>{state.rereadRequired ? '请先核对账户状态' : '本次提交未完成'}</h2>
            </Alert.Title>
            <Alert.Description className="space-y-3">
              <p>{state.failure.message}</p>
              {Object.keys(state.fieldErrors).length ? (
                <ul className="space-y-1">
                  {Object.entries(state.fieldErrors).map(([name, message]) => (
                    <li key={name}>
                      <a
                        className="inline-flex min-h-8 max-lg:min-h-11 items-center text-primary underline underline-offset-4"
                        href={`#${name}`}
                      >
                        {message}
                      </a>
                    </li>
                  ))}
                </ul>
              ) : null}
              <AccountDiagnostics failure={state.failure} />
              {state.rereadRequired ? (
                <div className="flex flex-col gap-3">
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
                      前往正式登录
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
      {!signingOut ? (
        <fieldset className={signingIn ? 'min-w-0 space-y-4' : 'min-w-0 space-y-6'}>
          <legend className="sr-only">{signingIn ? '登录凭据' : '管理员登录凭据'}</legend>
          {operation === 'initialize' ? (
            <div className="space-y-2">
              <Label htmlFor="display_name">展示名（必填）</Label>
              <Input
                id="display_name"
                name="display_name"
                autoComplete="name"
                required
                maxLength={128}
                readOnly={state.busy || state.rereadRequired}
                aria-invalid={Boolean(state.fieldErrors.display_name)}
                aria-describedby="display_name-help display_name-error"
                variant="glass"
              />
              <p id="display_name-help" className="text-sm leading-[22px] text-muted-foreground">
                用于账户和导航显示，不会改变已有身份归属。
              </p>
              <p id="display_name-error" className="text-sm leading-[22px] text-destructive">
                {state.fieldErrors.display_name}
              </p>
            </div>
          ) : null}
          {signingIn ? (
            <Radio.Group<'login_name' | 'email'>
              aria-label="登录方式"
              name="login_method"
              value={loginMethod}
              onValueChange={setLoginMethod}
              disabled={state.busy || state.rereadRequired}
              className="grid grid-cols-2 gap-2"
            >
              <Label className="flex min-h-11 items-center gap-2">
                <Radio value="login_name" variant="solid" />
                用户名
              </Label>
              <Label className="flex min-h-11 items-center gap-2">
                <Radio value="email" variant="solid" />
                已验证邮箱
              </Label>
            </Radio.Group>
          ) : null}
          {signingIn && loginMethod === 'email' ? (
            <div className="space-y-2">
              <Label htmlFor="email">已验证联系邮箱</Label>
              <Input
                key="email"
                id="email"
                name="email"
                type="email"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                required
                maxLength={254}
                readOnly={state.busy || state.rereadRequired}
                aria-invalid={Boolean(state.fieldErrors.email || state.fieldErrors.form)}
                aria-describedby={
                  state.fieldErrors.email || state.fieldErrors.form ? 'email-error' : undefined
                }
                size="lg"
                className="text-base"
              />
              {state.fieldErrors.email || state.fieldErrors.form ? (
                <p id="email-error" className="text-sm leading-[22px] text-destructive">
                  {state.fieldErrors.email ?? state.fieldErrors.form}
                </p>
              ) : null}
            </div>
          ) : (
            <div className="space-y-2">
              <Label htmlFor="login_name">{signingIn ? '用户名' : '登录名（必填）'}</Label>
              <Input
                key="login_name"
                id="login_name"
                name="login_name"
                autoComplete="username"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                required
                maxLength={128}
                readOnly={state.busy || state.rereadRequired}
                aria-invalid={Boolean(state.fieldErrors.login_name)}
                aria-describedby={
                  signingIn
                    ? state.fieldErrors.login_name
                      ? 'login_name-error'
                      : undefined
                    : state.fieldErrors.login_name
                      ? 'login_name-help login_name-error'
                      : 'login_name-help'
                }
                size={signingIn ? 'lg' : undefined}
                variant={signingIn ? 'flat' : 'glass'}
                className={signingIn ? 'text-base' : undefined}
              />
              {!signingIn ? (
                <p id="login_name-help" className="text-sm leading-[22px] text-muted-foreground">
                  此安装的管理员登录名，不是邮箱；不区分大小写。
                </p>
              ) : null}
              {state.fieldErrors.login_name ? (
                <p id="login_name-error" className="text-sm leading-[22px] text-destructive">
                  {state.fieldErrors.login_name}
                </p>
              ) : null}
            </div>
          )}
          <div className="space-y-2">
            <Label htmlFor="password">{newPassword ? '设置密码（必填）' : '密码'}</Label>
            <div className="relative isolate">
              <Input
                id="password"
                name="password"
                className={signingIn ? 'pr-14 text-base' : 'pr-14'}
                type={showPassword ? 'text' : 'password'}
                autoComplete={newPassword ? 'new-password' : 'current-password'}
                required
                minLength={8}
                maxLength={128}
                readOnly={state.busy || state.rereadRequired}
                aria-invalid={Boolean(state.fieldErrors.password)}
                aria-describedby={
                  newPassword
                    ? state.fieldErrors.password
                      ? 'password-help password-error'
                      : 'password-help'
                    : state.fieldErrors.password
                      ? 'password-error'
                      : undefined
                }
                variant={signingIn ? 'flat' : 'glass'}
                size={signingIn ? 'lg' : undefined}
              />
              <Button
                type="button"
                variant="clear"
                color="default"
                size={signingIn ? 'icon-lg' : 'icon'}
                className={
                  signingIn
                    ? 'absolute end-0 top-1/2 z-10 -translate-y-1/2'
                    : 'absolute right-0 top-0'
                }
                aria-label={showPassword ? '隐藏密码' : '显示密码'}
                aria-controls={newPassword ? 'password password_confirmation' : 'password'}
                aria-pressed={showPassword}
                onClick={() => setShowPassword((visible) => !visible)}
              >
                {showPassword ? (
                  <EyeOff className="size-5" aria-hidden="true" />
                ) : (
                  <Eye className="size-5" aria-hidden="true" />
                )}
              </Button>
            </div>
            {newPassword ? (
              <p id="password-help" className="text-sm leading-[22px] text-muted-foreground">
                至少 8 位。
              </p>
            ) : null}
            {state.fieldErrors.password ? (
              <p id="password-error" className="text-sm leading-[22px] text-destructive">
                {state.fieldErrors.password}
              </p>
            ) : null}
          </div>
          {signingIn ? (
            <Button
              variant="clear"
              color="primary"
              className="min-h-11 px-2"
              role="link"
              nativeButton={false}
              render={<WorkspaceLink href="/forgot-password" />}
            >
              忘记密码？
            </Button>
          ) : null}
          {newPassword ? (
            <div className="space-y-2">
              <Label htmlFor="password_confirmation">再次输入密码（必填）</Label>
              <Input
                id="password_confirmation"
                name="password_confirmation"
                type={showPassword ? 'text' : 'password'}
                autoComplete="new-password"
                required
                minLength={8}
                maxLength={128}
                readOnly={state.busy || state.rereadRequired}
                aria-invalid={Boolean(state.fieldErrors.password_confirmation)}
                aria-describedby="password_confirmation-error"
                variant="glass"
              />
              <p
                id="password_confirmation-error"
                className="text-sm leading-[22px] text-destructive"
              >
                {state.fieldErrors.password_confirmation}
              </p>
            </div>
          ) : null}
          {operation === 'claim' ? (
            <div className="space-y-2">
              <Label
                htmlFor="confirmed"
                className="flex min-h-8 max-lg:min-h-11 cursor-pointer items-start gap-3 p-3 text-sm leading-6"
              >
                <Checkbox
                  id="confirmed"
                  name="confirmed"
                  value="on"
                  checked={confirmed}
                  onCheckedChange={setConfirmed}
                  required
                  disabled={state.busy || state.rereadRequired}
                  aria-invalid={Boolean(state.fieldErrors.confirmed)}
                  aria-describedby="confirmed-error"
                  className="mt-1.5 shrink-0"
                />
                <span>
                  我确认只为当前已登录的原账户设置正式登录，保留原身份和历史，不认领或合并其他用户。
                </span>
              </Label>
              <p id="confirmed-error" className="text-sm leading-[22px] text-destructive">
                {state.fieldErrors.confirmed}
              </p>
            </div>
          ) : null}
        </fieldset>
      ) : (
        <p className="text-sm leading-6">
          只撤销当前签名会话，不删除账户、原历史或其他会话。只有收到服务端可核验的撤销回执后才离开此页。
        </p>
      )}
      <div className="space-y-4">
        <Button
          type="submit"
          className="w-full"
          size={signingIn ? 'lg' : undefined}
          color={signingOut ? 'danger' : 'primary'}
          disabled={Boolean(disabledReason)}
          aria-describedby={submitHelp ? 'account-submit-help' : undefined}
        >
          {state.busy ? <LoaderCircle className="along-spinner size-4" aria-hidden="true" /> : null}
          {state.busy ? `正在${label}…` : label}
          {signingIn && !state.busy ? <ArrowRight className="size-4" aria-hidden="true" /> : null}
        </Button>
        {submitHelp ? (
          <p
            id="account-submit-help"
            className="text-sm leading-[22px] text-muted-foreground"
            role="status"
          >
            {submitHelp}
          </p>
        ) : null}
        {!signingIn ? (
          <Button
            variant="clear"
            color="default"
            className="w-full"
            role="link"
            nativeButton={false}
            render={<WorkspaceLink href="/account" />}
          >
            返回账户
          </Button>
        ) : null}
      </div>
    </form>
  );
}
