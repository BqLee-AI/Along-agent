'use client';

import { useEffect, useId, useRef, useState } from 'react';
import type { z } from 'zod';
import {
  Check,
  CheckCheck,
  Eye,
  EyeOff,
  KeyRound,
  LoaderCircle,
  LockKeyhole,
  Mail,
} from 'lucide-react';
import { Alert } from '@lorelum/lumen-ui/components/alert';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Checkbox } from '@lorelum/lumen-ui/components/checkbox';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Label } from '@lorelum/lumen-ui/components/label';
import WorkspaceLink from '@/shell/view/workspace-link';
import { useAccountAction } from '../viewmodel/use-account-action';
import type { AccountActionField } from '../viewmodel/use-account-action';
import type { AccountActionPath } from '../model/account-actions';

export type AccountActionFormProps = {
  path: AccountActionPath;
  title: string;
  description?: string;
  danger?: boolean;
  fields: AccountActionField[];
  inputSchema: z.ZodType;
  resultSchema: z.ZodType;
  csrfToken?: string | null;
  values?: Record<string, unknown>;
  success: string;
  footerNote?: string;
  onCancel?: () => void;
  onBusyChange?: (busy: boolean) => void;
};

const SIGN_IN_AFTER =
  /(?:password\/(?:reset|change)|deletion-request|invitations\/accept|sign-up\/verify)/;

function fieldDecoration(field: AccountActionField): {
  Icon: typeof Mail | typeof LockKeyhole | typeof KeyRound | null;
  placeholder?: string;
} {
  if (field.type === 'email') {
    return { Icon: Mail, placeholder: 'name@example.com' };
  }
  if (field.name === 'current_password') {
    return { Icon: LockKeyhole, placeholder: '输入当前密码以验证身份' };
  }
  if (field.name === 'new_password' || field.autoComplete === 'new-password') {
    return { Icon: KeyRound, placeholder: '设置 8–128 位新密码' };
  }
  if (field.type === 'password') {
    return { Icon: LockKeyhole, placeholder: '输入密码' };
  }
  return { Icon: null };
}

export default function AccountActionForm({
  path,
  title,
  description,
  danger = false,
  fields,
  inputSchema,
  resultSchema,
  csrfToken = null,
  values = {},
  success,
  footerNote,
  onCancel,
  onBusyChange,
}: AccountActionFormProps) {
  const { state, errors, blocked, submit } = useAccountAction({
    path,
    fields,
    inputSchema,
    resultSchema,
    csrfToken,
    values,
  });
  const [showPasswords, setShowPasswords] = useState(false);
  const [newPasswordDraft, setNewPasswordDraft] = useState('');
  const [confirmPasswordDraft, setConfirmPasswordDraft] = useState('');
  const feedback = useRef<HTMLDivElement>(null);
  const id = useId();
  const submitting = state.kind === 'submitting';
  useEffect(() => {
    onBusyChange?.(submitting);
    return () => onBusyChange?.(false);
  }, [onBusyChange, submitting]);
  useEffect(() => {
    if (state.kind === 'failure' || state.kind === 'success') feedback.current?.focus();
  }, [state]);

  const needsConfirmation = fields.some(
    (field) => field.name === 'new_password' || field.autoComplete === 'new-password',
  );
  const signInNext =
    state.kind === 'success' &&
    ((typeof path === 'string' && SIGN_IN_AFTER.test(path)) ||
      (typeof state.data === 'object' &&
        state.data !== null &&
        'signed_out' in state.data &&
        state.data.signed_out === true));
  const lengthValid = newPasswordDraft.length >= 8 && newPasswordDraft.length <= 128;
  const confirmMatches =
    newPasswordDraft.length > 0 &&
    confirmPasswordDraft.length > 0 &&
    newPasswordDraft === confirmPasswordDraft;

  return (
    <form
      method="post"
      onSubmit={submit}
      noValidate
      aria-busy={submitting}
      aria-label={title}
      className="min-w-0 space-y-4"
    >
      {description ? (
        <p className="text-xs leading-5 text-muted-foreground">{description}</p>
      ) : null}

      {state.kind === 'failure' || state.kind === 'success' ? (
        <Alert
          ref={feedback}
          tabIndex={-1}
          color={state.kind === 'failure' ? 'danger' : undefined}
          role={state.kind === 'failure' ? 'alert' : 'status'}
          variant="glass"
          className="along-feedback rounded-2xl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          <Alert.Content className="space-y-2.5">
            <Alert.Description className="space-y-2.5 text-sm leading-6">
              <p>{state.kind === 'success' ? success : state.message}</p>
              {state.kind === 'failure' && Object.keys(errors).length ? (
                <ul className="space-y-1">
                  {Object.entries(errors).map(([name, message]) => (
                    <li key={name}>
                      <a
                        className="inline-flex min-h-7 items-center text-xs font-medium text-primary underline underline-offset-4"
                        href={`#${id}-${name}`}
                      >
                        {message}
                      </a>
                    </li>
                  ))}
                </ul>
              ) : null}
              {signInNext ? (
                <div className="pt-1">
                  <Button
                    variant="solid"
                    color="primary"
                    className="along-account-cta rounded-full"
                    role="link"
                    nativeButton={false}
                    render={<WorkspaceLink href="/login?returnTo=%2Faccount" />}
                  >
                    {path === 'sign-up/verify' ? '前往登录' : '重新登录'}
                  </Button>
                </div>
              ) : null}
            </Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}

      <fieldset disabled={blocked} className="min-w-0 space-y-4">
        {fields.map((field) => {
          const isPassword = field.type === 'password';
          const isNewPassword =
            field.name === 'new_password' || field.autoComplete === 'new-password';
          const { Icon, placeholder } = fieldDecoration(field);
          return (
            <div key={field.name} className="space-y-1.5">
              {field.type === 'checkbox' ? (
                <Label
                  htmlFor={`${id}-${field.name}`}
                  className={`flex min-h-11 cursor-pointer items-start gap-3 rounded-xl border p-3.5 text-sm leading-5 transition-colors ${
                    danger
                      ? 'border-destructive/25 bg-destructive/4 hover:bg-destructive/8'
                      : 'border-separator/80 bg-muted/35 hover:bg-muted/55'
                  }`}
                >
                  <Checkbox
                    id={`${id}-${field.name}`}
                    name={field.name}
                    value="on"
                    required
                    aria-invalid={Boolean(errors[field.name])}
                    aria-describedby={errors[field.name] ? `${id}-${field.name}-error` : undefined}
                    className="mt-0.5 shrink-0"
                  />
                  <span>{field.label}</span>
                </Label>
              ) : (
                <>
                  <Label htmlFor={`${id}-${field.name}`} className="type-label-md text-foreground">
                    {field.label}
                  </Label>
                  <div className="relative isolate">
                    {Icon ? (
                      <span
                        className="pointer-events-none absolute start-3.5 top-1/2 z-10 -translate-y-1/2 text-muted-foreground"
                        aria-hidden="true"
                      >
                        <Icon className="size-4" />
                      </span>
                    ) : null}
                    <Input
                      id={`${id}-${field.name}`}
                      name={field.name}
                      type={isPassword && showPasswords ? 'text' : (field.type ?? 'text')}
                      placeholder={placeholder}
                      autoComplete={field.autoComplete}
                      required
                      autoCapitalize="none"
                      spellCheck={false}
                      maxLength={field.type === 'email' ? 254 : 128}
                      aria-invalid={Boolean(errors[field.name])}
                      aria-describedby={
                        errors[field.name] ? `${id}-${field.name}-error` : undefined
                      }
                      variant="flat"
                      className={`${Icon ? 'ps-10' : ''} ${isPassword ? 'pe-11' : ''}`}
                      onChange={
                        isNewPassword
                          ? (event) => setNewPasswordDraft(event.target.value)
                          : undefined
                      }
                    />
                    {isPassword ? (
                      <button
                        type="button"
                        aria-label={showPasswords ? '隐藏密码' : '显示密码'}
                        aria-pressed={showPasswords}
                        onClick={() => setShowPasswords((visible) => !visible)}
                        className="along-control absolute end-1.5 top-1/2 z-10 inline-flex size-8 -translate-y-1/2 cursor-pointer items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                      >
                        {showPasswords ? (
                          <EyeOff className="size-4" aria-hidden="true" />
                        ) : (
                          <Eye className="size-4" aria-hidden="true" />
                        )}
                      </button>
                    ) : null}
                  </div>
                </>
              )}
              {errors[field.name] ? (
                <p
                  id={`${id}-${field.name}-error`}
                  className="text-xs leading-5 font-medium text-destructive"
                >
                  {errors[field.name]}
                </p>
              ) : null}
            </div>
          );
        })}

        {needsConfirmation ? (
          <div className="space-y-2.5">
            <div className="space-y-1.5">
              <Label
                htmlFor={`${id}-password_confirmation`}
                className="type-label-md text-foreground"
              >
                再次输入新密码
              </Label>
              <div className="relative isolate">
                <span
                  className="pointer-events-none absolute start-3.5 top-1/2 z-10 -translate-y-1/2 text-muted-foreground"
                  aria-hidden="true"
                >
                  <CheckCheck className="size-4" />
                </span>
                <Input
                  id={`${id}-password_confirmation`}
                  name="password_confirmation"
                  type={showPasswords ? 'text' : 'password'}
                  placeholder="再次输入以确认新密码"
                  autoComplete="new-password"
                  required
                  maxLength={128}
                  aria-invalid={Boolean(errors.password_confirmation)}
                  aria-describedby={
                    errors.password_confirmation ? `${id}-password_confirmation-error` : undefined
                  }
                  variant="flat"
                  className="ps-10"
                  onChange={(event) => setConfirmPasswordDraft(event.target.value)}
                />
              </div>
              {errors.password_confirmation ? (
                <p
                  id={`${id}-password_confirmation-error`}
                  className="text-xs leading-5 font-medium text-destructive"
                >
                  {errors.password_confirmation}
                </p>
              ) : null}
            </div>

            {/* Live password criteria pills for immediate, quiet guidance */}
            <div className="flex flex-wrap items-center gap-2 pt-0.5" aria-live="polite">
              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors ${
                  lengthValid
                    ? 'border-brand/30 bg-(--along-selection) text-brand-ink'
                    : 'border-separator/80 bg-muted/40 text-muted-foreground'
                }`}
              >
                <Check
                  className={`size-3 ${lengthValid ? 'opacity-100' : 'opacity-40'}`}
                  aria-hidden="true"
                />
                至少 8 位字符
              </span>
              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors ${
                  confirmMatches
                    ? 'border-brand/30 bg-(--along-selection) text-brand-ink'
                    : 'border-separator/80 bg-muted/40 text-muted-foreground'
                }`}
              >
                <Check
                  className={`size-3 ${confirmMatches ? 'opacity-100' : 'opacity-40'}`}
                  aria-hidden="true"
                />
                两次输入一致
              </span>
            </div>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-separator/75 pt-4">
          <div className="min-w-0 flex-1">
            {footerNote ? (
              <p className="text-xs leading-5 text-muted-foreground">{footerNote}</p>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            {onCancel ? (
              <button
                type="button"
                onClick={onCancel}
                disabled={submitting}
                className="along-control inline-flex h-9 cursor-pointer items-center rounded-full px-4 text-sm font-medium text-secondary-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
              >
                取消
              </button>
            ) : null}
            <Button
              type="submit"
              color={danger ? 'danger' : 'primary'}
              className="along-account-cta rounded-full px-5"
              disabled={submitting}
            >
              {submitting ? (
                <LoaderCircle className="along-spinner size-4" aria-hidden="true" />
              ) : null}
              {submitting ? '正在提交…' : title}
            </Button>
          </div>
        </div>
      </fieldset>
    </form>
  );
}
