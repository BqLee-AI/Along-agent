import {
  authSignUpRequestedSchema,
  authSignUpSchema,
  authStatusSchema,
  EnvelopeSchema,
  type AuthStatus,
} from '@along/contracts';
import type { z } from 'zod';
import { readEnvelope } from '@/shared/http/client';
import { api } from '@/shared/http/eden';

export async function readClientRegistrationStatus(signal: AbortSignal) {
  const result = await api.api.v1.auth.status.get({ fetch: { signal } });
  // Public discovery must not trigger readEnvelope's protected-page login redirect.
  if (result.response.status === 401) throw new Error('暂时无法获取注册状态。');
  return authStatusSchema.parse(await readEnvelope(result));
}

export function registrationOpen(status: AuthStatus | null) {
  return status?.state === 'ready' && status.registration_mode === 'open';
}

export function validateSignUp(data: FormData, captchaToken: string) {
  const displayName = String(data.get('display_name') ?? '').trim();
  return authSignUpSchema.safeParse({
    email: String(data.get('email') ?? ''),
    password: String(data.get('password') ?? ''),
    ...(displayName ? { display_name: displayName } : {}),
    ...(captchaToken ? { captcha_token: captchaToken } : {}),
  });
}

function retryAfterSeconds(headers: Headers) {
  const value = headers.get('retry-after');
  if (!value) return null;
  if (/^\d+$/.test(value)) return Number(value);
  const delay = Date.parse(value) - Date.parse(headers.get('date') ?? '');
  return Number.isFinite(delay) ? Math.max(0, Math.ceil(delay / 1000)) : null;
}

type SignUpResult =
  | { kind: 'accepted' }
  | { kind: 'closed'; status: AuthStatus }
  | { kind: 'failed'; message: string; retryAfter?: number | null };

export async function submitSignUp(body: z.infer<typeof authSignUpSchema>): Promise<SignUpResult> {
  try {
    const result = await api.api.v1.auth['sign-up'].post(body);
    const { status, headers } = result.response;
    if (status === 429) {
      return {
        kind: 'failed',
        message: '请求过于频繁，请稍后再试。',
        retryAfter: retryAfterSeconds(headers),
      };
    }
    if (status === 202) {
      authSignUpRequestedSchema.parse(await readEnvelope(result));
      return { kind: 'accepted' };
    }
    const envelope = EnvelopeSchema.safeParse(result.error ? result.error.value : result.data);
    const details = envelope.success ? envelope.data.error?.details : null;
    const reason =
      details && typeof details === 'object' && 'reason' in details ? details.reason : null;
    if (reason === 'REGISTRATION_CLOSED') {
      return { kind: 'closed', status: { state: 'ready', registration_mode: 'invite_only' } };
    }
    if (reason === 'INITIALIZATION_REQUIRED') {
      return { kind: 'closed', status: { state: 'setup_required' } };
    }
    if (reason === 'CAPTCHA_FAILED') {
      return { kind: 'failed', message: '人机验证未通过，请重新验证后提交。' };
    }
    if (status === 400 || status === 422) {
      return { kind: 'failed', message: '请核对邮箱、显示名称和密码后再试。' };
    }
    if (status >= 500) {
      return { kind: 'failed', message: '暂时无法核验注册结果，请先查看邮箱，稍后再试。' };
    }
    if (result.response.ok) throw new Error('Unexpected signup receipt');
    return { kind: 'failed', message: '本次注册未完成，请稍后再试。' };
  } catch {
    // A lost or invalid receipt cannot prove that the mail was not queued.
    return {
      kind: 'failed',
      message: '未能核验注册结果，请先查看邮箱。重新提交可能使上一封验证邮件的链接失效。',
    };
  }
}
