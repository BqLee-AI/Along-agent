'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { AuthStatus } from '@along/contracts';
import {
  readClientRegistrationStatus,
  registrationOpen,
  submitSignUp,
  validateSignUp,
} from '../model/registration';

export function useSignUp(captchaRequired: boolean) {
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [statusError, setStatusError] = useState(false);
  const [statusAttempt, setStatusAttempt] = useState(0);
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [captchaToken, setCaptchaToken] = useState('');
  const [captchaAttempt, setCaptchaAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [retryUntil, setRetryUntil] = useState(0);
  const [remaining, setRemaining] = useState(0);
  const submitting = useRef(false);
  const successRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    void readClientRegistrationStatus(controller.signal).then(
      (result) => {
        if (!controller.signal.aborted) setStatus(result);
      },
      () => {
        if (!controller.signal.aborted) setStatusError(true);
      },
    );
    return () => controller.abort();
  }, [statusAttempt]);

  function retryStatus() {
    setStatusError(false);
    setStatusAttempt((attempt) => attempt + 1);
  }

  useEffect(() => {
    if (!retryUntil) return;
    const timer = window.setInterval(() => {
      const seconds = Math.max(0, Math.ceil((retryUntil - performance.now()) / 1000));
      setRemaining(seconds);
      if (!seconds) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [retryUntil]);

  useEffect(() => {
    if (accepted) successRef.current?.focus();
  }, [accepted]);

  const open = registrationOpen(status);
  const locked = busy || remaining > 0 || (captchaRequired && !captchaToken);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!open || accepted || locked || submitting.current) return;
    const form = event.currentTarget;
    const parsed = validateSignUp(new FormData(form), captchaToken);
    setError('');
    if (!parsed.success) {
      const issues: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const name = String(issue.path[0]);
        issues[name] = name === 'email' ? '请输入有效的邮箱地址。' : '请检查字段的长度。';
      }
      setFieldErrors(issues);
      const firstField = Object.keys(issues)[0];
      if (firstField) (form.elements.namedItem(firstField) as HTMLElement | null)?.focus();
      return;
    }
    setFieldErrors({});
    // Multiple submit events can arrive before React commits the disabled button.
    submitting.current = true;
    setBusy(true);
    const result = await submitSignUp(parsed.data);
    submitting.current = false;
    setBusy(false);
    // Even a failed request (including 429) may have consumed the one-use token.
    setCaptchaToken('');
    if (result.kind === 'accepted') {
      setPassword('');
      setAccepted(true);
    } else if (result.kind === 'closed') {
      setStatus(result.status);
    } else {
      if (captchaRequired) setCaptchaAttempt((attempt) => attempt + 1);
      if (result.retryAfter) {
        setRemaining(result.retryAfter);
        setRetryUntil(performance.now() + result.retryAfter * 1000);
      }
      setError(result.message);
    }
  }

  return {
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
  };
}
