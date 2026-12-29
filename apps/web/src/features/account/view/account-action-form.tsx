'use client';

import { useEffect, useId, useRef, useState } from 'react';
import type { z } from 'zod';
import { Eye, EyeOff, LoaderCircle } from 'lucide-react';
import { Alert } from '@lorelum/lumen-ui/components/alert';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Checkbox } from '@lorelum/lumen-ui/components/checkbox';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Label } from '@lorelum/lumen-ui/components/label';
import WorkspaceLink from '@/shell/view/workspace-link';
import { useAccountAction, type AccountActionField } from '../viewmodel/use-account-action';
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
    (f) => f.name === 'new_password' || f.autoComplete === 'new-password',
  );
  const signInNext =
    state.kind === 'success' &&
    ((typeof path === 'string' && SIGN_IN_AFTER.test(path)) ||
      (typeof state.data === 'object' &&
        state.data !== null &&
        'signed_out' in state.data &&
        state.data.signed_out === true));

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
          className="along-feedback rounded-2xl"
        >
          <Alert.Content className="space-y-2">
            <Alert.Description className="space-y-2 text-sm leading-6">
              <p>{state.kind === 'success' ? success : state.message}</p>
              {state.kind === 'failure' && Object.keys(errors).length ? (
                <ul className="space-y-1">
                  {Object.entries(errors).map(([name, msg]) => (
                    <li key={name}>
                      <a
                        className="text-xs font-medium text-primary underline underline-offset-4"
                        href={`#${id}-${name}`}
                      >
                        {msg}
                      </a>
                    </li>
                  ))}
                </ul>
              ) : null}
              {signInNext ? (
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
              ) : null}
            </Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}

      <fieldset disabled={blocked} className="min-w-0 space-y-3.5">
        {fields.map((field) => {
          const isPassword = field.type === 'password';
          const fid = `${id}-${field.name}`;
          const err = errors[field.name];
          return (
            <div key={field.name} className="space-y-1.5">
              {field.type === 'checkbox' ? (
                <Label
                  htmlFor={fid}
                  className={`flex min-h-10 cursor-pointer items-start gap-3 rounded-xl border p-3 text-sm leading-5 ${
                    danger
                      ? 'border-destructive/25 bg-destructive/4'
                      : 'border-separator/80 bg-muted/35'
                  }`}
                >
                  <Checkbox
                    id={fid}
                    name={field.name}
                    value="on"
                    required
                    aria-invalid={Boolean(err)}
                    aria-describedby={err ? `${fid}-error` : undefined}
                    className="mt-0.5 shrink-0"
                  />
                  <span>{field.label}</span>
                </Label>
              ) : (
                <>
                  <Label htmlFor={fid} className="type-label-md text-foreground">
                    {field.label}
                  </Label>
                  <div className="relative">
                    <Input
                      id={fid}
                      name={field.name}
                      type={isPassword && showPasswords ? 'text' : (field.type ?? 'text')}
                      autoComplete={field.autoComplete}
                      required
                      autoCapitalize="none"
                      spellCheck={false}
                      maxLength={field.type === 'email' ? 254 : 128}
                      aria-invalid={Boolean(err)}
                      aria-describedby={err ? `${fid}-error` : undefined}
                      variant="flat"
                      className={isPassword ? 'pe-11' : undefined}
                    />
                    {isPassword ? (
                      <button
                        type="button"
                        aria-label={showPasswords ? '隐藏密码' : '显示密码'}
                        aria-pressed={showPasswords}
                        onClick={() => setShowPasswords((v) => !v)}
                        className="absolute end-1.5 top-1/2 inline-flex size-8 -translate-y-1/2 cursor-pointer items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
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
              {err ? (
                <p id={`${fid}-error`} className="text-xs font-medium text-destructive">
                  {err}
                </p>
              ) : null}
            </div>
          );
        })}

        {needsConfirmation ? (
          <div className="space-y-1.5">
            <Label
              htmlFor={`${id}-password_confirmation`}
              className="type-label-md text-foreground"
            >
              再次输入新密码
            </Label>
            <Input
              id={`${id}-password_confirmation`}
              name="password_confirmation"
              type={showPasswords ? 'text' : 'password'}
              placeholder="至少 8 位，再次输入以确认"
              autoComplete="new-password"
              required
              maxLength={128}
              aria-invalid={Boolean(errors.password_confirmation)}
              aria-describedby={
                errors.password_confirmation ? `${id}-password_confirmation-error` : undefined
              }
              variant="flat"
            />
            {errors.password_confirmation ? (
              <p
                id={`${id}-password_confirmation-error`}
                className="text-xs font-medium text-destructive"
              >
                {errors.password_confirmation}
              </p>
            ) : null}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-separator/75 pt-3.5">
          <div className="min-w-0 flex-1">
            {footerNote ? <p className="text-xs text-muted-foreground">{footerNote}</p> : null}
          </div>
          <div className="flex items-center gap-2">
            {onCancel ? (
              <button
                type="button"
                onClick={onCancel}
                disabled={submitting}
                className="inline-flex h-9 cursor-pointer items-center rounded-full px-4 text-sm font-medium text-secondary-foreground hover:bg-muted disabled:opacity-50"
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
