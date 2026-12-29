import type { z } from 'zod';
import * as auth from '@along/contracts';
import { EnvelopeSchema } from '@along/contracts';
import { createBrowserApi, writeOptions, type ApiClient } from '@/shared/http/eden';
import { clearAppRetryState, protectedLoginHref } from '@/shared/session/navigation';

export type AccountRequest = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
export type AccountCollection = 'invitations' | 'sessions' | 'users';

export type ActionState<T = unknown> =
  | { kind: 'idle' }
  | { kind: 'submitting' }
  | { kind: 'success'; data: T }
  | {
      kind: 'failure';
      status: number | null;
      message: string;
      uncertain: boolean;
      currentPassword: boolean;
    };

/** Tokens never enter search params, storage, server props, or a GET request. */
export function takeFragmentToken(
  location: Pick<Location, 'hash' | 'pathname'>,
  history: Pick<History, 'replaceState'>,
): string | null {
  const fragment = location.hash;
  history.replaceState(null, '', location.pathname);
  const token = new URLSearchParams(fragment.slice(1)).get('token');
  return token && /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
}

export type AccountAction<Body, Receipt = unknown> = {
  input: z.ZodType<Body, z.ZodTypeDef, unknown>;
  submit: (
    body: NoInfer<Body>,
    csrfToken: string | null,
    request?: AccountRequest,
  ) => Promise<ActionState<Receipt>>;
};

function defineAction<Body extends object, Receipt>(
  input: AccountAction<Body>['input'],
  receipt: z.ZodType<Receipt>,
  post: (
    api: ApiClient['api']['v1']['auth'],
    body: NoInfer<Body>,
    options: ReturnType<typeof writeOptions>,
  ) => Promise<{ response: Response; data: unknown; error: { value: unknown } | null }>,
  messageForReason?: (reason: unknown) => string | null,
): AccountAction<Body, Receipt> {
  return {
    input,
    async submit(body, csrfToken, request = fetch) {
      let result;
      try {
        result = await post(createBrowserApi(request).api.v1.auth, body, writeOptions(csrfToken));
      } catch {
        return {
          kind: 'failure',
          status: null,
          message: '连接中断，结果未知。请先只读核对账户状态，不会自动重发。',
          uncertain: true,
          currentPassword: false,
        };
      }
      const { response } = result;
      const envelope = EnvelopeSchema.safeParse(result.error ? result.error.value : result.data);
      const data =
        envelope.success && envelope.data.code === 0 ? receipt.safeParse(envelope.data.data) : null;
      if (response.ok && data?.success) return { kind: 'success', data: data.data };
      const currentPassword = response.status === 401 && 'current_password' in body;
      const details = envelope.success ? envelope.data.error?.details : null;
      const reason =
        typeof details === 'object' && details !== null && 'reason' in details
          ? details.reason
          : null;
      return {
        kind: 'failure',
        status: response.status,
        currentPassword,
        uncertain: response.ok || response.status >= 500,
        message: currentPassword
          ? '当前密码验证失败，请检查密码。会话未被自动退出。'
          : response.status === 429
            ? `请求过于频繁，请稍后手动重试${response.headers.get('retry-after') ? `（至少 ${response.headers.get('retry-after')} 秒）` : ''}。`
            : (messageForReason?.(reason) ??
              (envelope.success && envelope.data.error
                ? envelope.data.error.message
                : '未收到可核验回执，请先只读核对账户状态；不会自动重发。')),
      };
    },
  };
}

export const accountActions = {
  profile: defineAction(
    auth.authAccountProfileUpdateSchema,
    auth.authAccountProfileSchema,
    (api, body, options) => api.account.profile.post(body, options),
  ),
  requestContact: defineAction(
    auth.authContactRequestSchema,
    auth.authContactRequestedSchema,
    (api, body, options) => api.contact.request.post(body, options),
  ),
  verifyContact: defineAction(
    auth.authContactVerifySchema,
    auth.authContactVerifiedSchema,
    (api, body, options) => api.contact.verify.post(body, options),
  ),
  changePassword: defineAction(
    auth.authPasswordChangeSchema,
    auth.authPasswordChangedSchema,
    (api, body, options) => api.password.change.post(body, options),
  ),
  forgotPassword: defineAction(
    auth.authPasswordForgotSchema,
    auth.authPasswordForgottenSchema,
    (api, body, options) => api.password.forgot.post(body, options),
  ),
  resetPassword: defineAction(
    auth.authPasswordResetSchema,
    auth.authPasswordResetResultSchema,
    (api, body, options) => api.password.reset.post(body, options),
  ),
  verifySignUp: defineAction(
    auth.authSignUpVerifySchema,
    auth.authSignUpVerifiedSchema,
    (api, body, options) => api['sign-up'].verify.post(body, options),
    (reason) =>
      reason === 'TOKEN_INVALID'
        ? '注册链接无效、已使用或已过期。请重新申请注册或尝试使用邮箱登录。'
        : reason === 'REGISTRATION_CLOSED'
          ? '当前未开放注册，请联系管理员。'
          : null,
  ),
  createInvitation: defineAction(
    auth.authInvitationCreateSchema,
    auth.authInvitationCreatedSchema,
    (api, body, options) => api.invitations.post(body, options),
  ),
  acceptInvitation: defineAction(
    auth.authInvitationAcceptSchema,
    auth.authInvitationAcceptedSchema,
    (api, body, options) => api.invitations.accept.post(body, options),
  ),
  revokeSessions: defineAction(
    auth.authSessionsRevokeSchema,
    auth.authSessionRevokedSchema,
    (api, body, options) => api.sessions.revoke.post(body, options),
  ),
  requestDeletion: defineAction(
    auth.authDeletionRequestSchema,
    auth.authDeletionRequestedSchema,
    (api, body, options) => api['deletion-request'].post(body, options),
  ),
  resendInvitation: (id: string) =>
    defineAction(
      auth.authInvitationResendSchema,
      auth.authInvitationCreatedSchema,
      (api, body, options) =>
        api.invitations({ id: encodeURIComponent(id) }).resend.post(body, options),
    ),
  revokeInvitation: (id: string) =>
    defineAction(
      auth.authInvitationRevokeSchema,
      auth.authInvitationRevokedSchema,
      (api, body, options) =>
        api.invitations({ id: encodeURIComponent(id) }).revoke.post(body, options),
    ),
  disableUser: (id: string) =>
    defineAction(auth.authDisableUserSchema, auth.authUserDisabledSchema, (api, body, options) =>
      api.users({ id: encodeURIComponent(id) }).disable.post(body, options),
    ),
};

/** Read-only protected pagination; only a real GET 401 is a re-login boundary. */
export async function readAccountCollection<T>(
  path: AccountCollection,
  schema: z.ZodType<T>,
  request: AccountRequest = fetch,
  cursor: string | null = null,
): Promise<T> {
  const api = createBrowserApi(request).api.v1.auth;
  const options = { query: { ...(cursor !== null ? { cursor } : {}) } };
  const result =
    path === 'invitations'
      ? await api.invitations.get(options)
      : path === 'sessions'
        ? await api.sessions.get(options)
        : await api.users.get(options);
  const { response } = result;
  const login = protectedLoginHref(response.status, '/account');
  if (login && typeof window !== 'undefined') {
    clearAppRetryState();
    window.location.replace(login);
  }
  const envelope = EnvelopeSchema.safeParse(result.error ? result.error.value : result.data);
  if (!response.ok || !envelope.success || envelope.data.code !== 0) {
    throw new Error(
      envelope.success
        ? (envelope.data.error?.message ?? '读取失败，请手动重试。')
        : '读取失败，请手动重试。',
    );
  }
  return schema.parse(envelope.data.data);
}
