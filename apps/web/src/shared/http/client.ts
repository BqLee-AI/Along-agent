import { EnvelopeSchema } from '@along/contracts';
import { MeSchema } from '../session/identity';
import { requireClientSession } from '../session/navigation';
import { api, writeOptions, type ApiClient, type JsonResult } from './eden';

export class ApiReadError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    readonly requestId: string | null,
    readonly publicMessage: string,
    readonly details?: unknown,
  ) {
    super(
      `HTTP ${status}${code ? ` · ${code}` : ''}: ${publicMessage}${requestId ? `（request_id: ${requestId}）` : ''}`,
    );
    this.name = 'ApiReadError';
  }
}

export function apiErrorReason(error: unknown): string | null {
  if (!(error instanceof ApiReadError)) return null;
  const details = error.details;
  return details &&
    typeof details === 'object' &&
    'reason' in details &&
    typeof details.reason === 'string'
    ? details.reason
    : null;
}

export function isCsrfMismatch(error: unknown): boolean {
  return (
    error instanceof ApiReadError &&
    error.status === 403 &&
    apiErrorReason(error) === 'CSRF_MISMATCH'
  );
}

export function isConflictError(error: unknown): boolean {
  return error instanceof ApiReadError && (error.status === 409 || error.code === 'STATE_CONFLICT');
}

export function readEnvelope<T>(result: JsonResult<T>): Promise<T>;
/** SSE admission failures still arrive as a raw Response, not a JSON route call. */
export function readEnvelope(result: Response): Promise<unknown>;
export async function readEnvelope<T>(result: JsonResult<T> | Response): Promise<unknown> {
  const response = result instanceof Response ? result : result.response;
  requireClientSession(response);
  let payload;
  try {
    payload = EnvelopeSchema.parse(
      result instanceof Response
        ? await result.json()
        : result.error
          ? result.error.value
          : result.data,
    );
  } catch {
    throw new ApiReadError(
      response.status,
      null,
      response.headers.get('x-request-id'),
      '响应不符合公开读取合同。',
    );
  }
  if (!response.ok || payload.code !== 0) {
    const detail = payload.error;
    throw new ApiReadError(
      response.status,
      detail?.code ?? null,
      payload.request_id,
      detail?.message ??
        (payload.code !== 0 && payload.msg ? payload.msg : `请求失败（${response.status}）`),
      detail?.details,
    );
  }
  if (result instanceof Response) return payload.data;
  if (!result.data)
    throw new ApiReadError(response.status, null, payload.request_id, '响应不符合公开读取合同。');
  return result.data.data;
}

/** Feature inputs share an envelope; each gateway still validates its own data. */
export async function parseApiData<T>(
  result: Promise<unknown>,
  schema: { parse(input: unknown): T },
): Promise<T> {
  try {
    return schema.parse(await result);
  } catch (problem) {
    if (problem instanceof ApiReadError) {
      // Keep diagnostics in the cause, not in the user's error message.
      throw new Error(problem.publicMessage, { cause: problem });
    }
    throw problem;
  }
}

export async function unwrapApiData<T>(result: Promise<T>): Promise<T> {
  try {
    return await result;
  } catch (problem) {
    if (problem instanceof ApiReadError) {
      throw new Error(problem.publicMessage, { cause: problem });
    }
    throw problem;
  }
}

export async function getEnvelope<T>(
  path: string,
  signal?: AbortSignal,
  options?: { onUnauthorized?: () => never },
): Promise<T> {
  const response = await fetch(path, { cache: 'no-store', signal });
  if (response.status === 401 && options?.onUnauthorized) options.onUnauthorized();
  return (await readEnvelope(response)) as T;
}

export async function sendEnvelope<T>(
  path: string,
  options: {
    method: 'POST' | 'PUT' | 'DELETE' | 'PATCH';
    csrf: string;
    body?: object;
    signal?: AbortSignal;
    redirect?: RequestRedirect;
    onUnauthorized?: () => never;
  },
): Promise<T> {
  const response = await fetch(path, {
    method: options.method,
    signal: options.signal,
    cache: 'no-store',
    ...(options.redirect ? { redirect: options.redirect } : {}),
    headers: {
      'x-csrf-token': options.csrf,
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  if (response.status === 401 && options.onUnauthorized) options.onUnauthorized();
  return (await readEnvelope(response)) as T;
}

export async function readCsrfToken(
  signal?: AbortSignal,
  missingMessage = '请先登录 Along。',
): Promise<string> {
  const me = MeSchema.parse(
    await readEnvelope(await fetch('/api/v1/me', { signal, cache: 'no-store' })),
  );
  signal?.throwIfAborted();
  if (!me.csrf_token) throw new Error(missingMessage);
  return me.csrf_token;
}

/**
 * Bind a mutating action to the exact owner displayed in the panel.
 * Rejects if another tab signed out or switched Along accounts.
 */
export async function requireOwnerCsrf(
  expectedOwnerId: string,
  signal: AbortSignal | undefined,
  onSessionChanged: (message: string) => Error,
  mismatchMessage = 'Along 登录账号已切换，请刷新页面后重新操作。',
): Promise<string> {
  const result = await api.api.v1.me.get({ fetch: { signal } });
  if (result.response.status === 401) throw onSessionChanged('请先登录 Along。');
  const { user, csrf_token } = MeSchema.parse(await readEnvelope(result));
  if (!csrf_token) throw onSessionChanged('请先登录 Along。');
  if (user.id !== expectedOwnerId) throw onSessionChanged(mismatchMessage);
  return csrf_token;
}

export async function readWriteOptions(
  signal?: AbortSignal,
  options?: { client?: ApiClient; key?: string; requireToken?: boolean },
) {
  const client = options?.client ?? api;
  const me = MeSchema.parse(await readEnvelope(await client.api.v1.me.get({ fetch: { signal } })));
  signal?.throwIfAborted();
  if (options?.requireToken && !me.csrf_token) {
    throw new Error('当前会话没有 CSRF 凭据，请重新登录。');
  }
  return writeOptions(me.csrf_token, signal, options?.key);
}

export async function postWithCsrf<T = unknown>(
  path: string,
  body: object,
  signal?: AbortSignal,
): Promise<T> {
  const csrf = await readCsrfToken(signal);
  return sendEnvelope<T>(path, { method: 'POST', csrf, body, signal });
}
