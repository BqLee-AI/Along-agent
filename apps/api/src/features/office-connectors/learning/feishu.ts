import { createHash } from 'node:crypto';
import { z } from 'zod';
import { UpstreamHttpError } from '../../../platform/errors.js';
import { activeCredentialKey, parseBase64Key32 } from '../../../platform/crypto/index.js';

export const officeLearningPath = '/api/v1/office/learning';
const accounts = 'https://accounts.feishu.cn';
const open = 'https://open.feishu.cn';
export const purposes = z.enum(['documents', 'calendar']);
export type Purpose = z.infer<typeof purposes>;
export const scopes = {
  documents: [
    'offline_access',
    'wiki:space:retrieve',
    'wiki:node:retrieve',
    'space:document:retrieve',
    'docx:document:readonly',
    'drive:drive.metadata:readonly',
  ],
  calendar: ['offline_access', 'calendar:calendar:readonly'],
} satisfies Record<Purpose, string[]>;
export type FeishuConfig = { appId: string; secret: string; key: Buffer; origin: string };

type Failure =
  | 'reconnect'
  | 'missing_scope'
  | 'permission_denied'
  | 'not_found'
  | 'temporary_failure'
  | 'too_large';
export class FeishuError extends Error {
  constructor(
    readonly reason: Failure,
    status?: number,
  ) {
    super(`Feishu learning: ${reason}`, {
      cause: status === undefined ? undefined : new UpstreamHttpError(status),
    });
  }
}

// Unversioned Feishu credentials used an explicit key or a derived model key.
// Preserve that order while a mixed deployment is migrating its existing rows.
export function loadCredentialKey(): Buffer | null {
  const explicit = parseBase64Key32(process.env.FEISHU_CREDENTIAL_KEY);
  if (explicit) return explicit;
  const baseKey = parseBase64Key32(process.env.MODEL_PROVIDER_ENCRYPTION_KEY);
  if (!baseKey) return activeCredentialKey();
  return createHash('sha256').update('along:feishu-credential-key:v1:').update(baseKey).digest();
}

export function loadOrigin(): string | null {
  const origin = URL.parse(process.env.APP_ORIGIN ?? 'http://localhost:3000');
  if (
    !origin ||
    origin.href !== `${origin.origin}/` ||
    (origin.protocol !== 'https:' &&
      !(
        origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)
      ))
  )
    return null;
  return origin.origin;
}

export function loadConfig(): FeishuConfig | null {
  const { FEISHU_APP_ID: appId, FEISHU_LEARNING_APP_SECRET: secret } = process.env;
  const origin = loadOrigin();
  const key = loadCredentialKey();
  if (!appId || !secret || !key || !origin) return null;
  return { appId, secret, key, origin };
}

export const digest = (value: string) => createHash('sha256').update(value).digest('base64url');
const callback = (config: FeishuConfig) => `${config.origin}${officeLearningPath}/callback`;
export function authorizationUrl(
  config: FeishuConfig,
  purpose: Purpose,
  state: string,
  verifier: string,
) {
  const url = new URL('/open-apis/authen/v1/authorize', accounts);
  url.search = new URLSearchParams({
    client_id: config.appId,
    response_type: 'code',
    redirect_uri: callback(config),
    scope: scopes[purpose].join(' '),
    state,
    prompt: 'consent',
    code_challenge: digest(verifier),
    code_challenge_method: 'S256',
  }).toString();
  return url.href;
}

const envelope = z.object({
  code: z.number().optional(),
  error: z.string().optional(),
  data: z.unknown().optional(),
});
const tokenSchema = z.object({
  access_token: z.string().min(1).max(4096),
  expires_in: z.number().int().positive().max(2_147_483_647),
  refresh_token: z.string().min(1).max(4096),
  refresh_token_expires_in: z.number().int().positive().max(2_147_483_647),
  scope: z.string(),
});
const deviceSchema = z.object({
  device_code: z.string().min(1).max(4096),
  user_code: z.string().regex(/^[A-Za-z0-9-]{1,32}$/u),
  verification_uri_complete: z.string().max(2048),
  expires_in: z.number().int().positive().max(86_400),
  interval: z.number().int().positive().max(86_400).default(5),
});

type DeviceAuthorization = {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  expiresIn: number;
  intervalSeconds: number;
};
type DevicePoll =
  | { status: 'granted'; grant: TokenGrant }
  | {
      status:
        | 'pending'
        | 'slow_down'
        | 'denied'
        | 'expired'
        | 'permission_denied'
        | 'temporary_failure';
    };
type FeishuResponse = {
  code?: number;
  error?: string;
  data?: unknown;
  parsed: boolean;
  ok: boolean;
  status: number;
  body: unknown;
};
const reconnect = new Set([
  20003, 20004, 20005, 20008, 20024, 20026, 20037, 20064, 20065, 20066, 20073, 99991663, 99991668,
  99991677,
]);
const denied = new Set([
  20009, 20010, 20022, 20023, 20068, 20074, 1770032, 131006, 131008, 1061004, 191002, 191003,
]);
const absent = new Set([1770002, 1770003, 131005, 1061045, 191001]);

function responseFailure({ code = -1, error, status }: FeishuResponse): Failure {
  if (status === 429 || status >= 500 || code === 99991400) return 'temporary_failure';
  // Provider codes are meaningful on either HTTP 200 or an OAuth error status.
  if (
    code === 99991672 ||
    code === 99991679 ||
    error === 'invalid_scope' ||
    error === 'insufficient_scope'
  )
    return 'missing_scope';
  if (denied.has(code) || error === 'access_denied') return 'permission_denied';
  if (absent.has(code)) return 'not_found';
  if (
    reconnect.has(code) ||
    error === 'invalid_grant' ||
    error === 'expired_token' ||
    error === 'invalid_token'
  )
    return 'reconnect';
  if (status === 403) return 'permission_denied';
  if (status === 404) return 'not_found';
  if (status === 401) return 'reconnect';
  return 'temporary_failure';
}

// Feishu also reports rate limiting as an application code inside HTTP 400/200.
function upstreamStatus(response: FeishuResponse) {
  return response.code === 99991400 ? 429 : response.status;
}

function validateToken(purpose: Purpose, body: unknown) {
  const parsed = tokenSchema.safeParse(body);
  if (!parsed.success) throw new FeishuError('permission_denied');
  const issued = new Set(parsed.data.scope.trim().split(/\s+/u));
  const requested = scopes[purpose];
  // Feishu accumulates consent. This credential must not inherit another
  // purpose's scopes, even if both are already authorized for the same app.
  if (issued.size !== requested.length || requested.some((scope) => !issued.has(scope)))
    throw new FeishuError('permission_denied');
  return parsed.data;
}

async function bodyJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 4_000_000) {
        await reader.cancel();
        throw new FeishuError('too_large');
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text ? JSON.parse(text) : undefined;
  } finally {
    reader.releaseLock();
  }
}

export type Transport = (url: string, init?: RequestInit) => Promise<Response>;
export interface FeishuClient {
  api<T>(
    token: string,
    path: string,
    schema: z.ZodType<T>,
    params?: Record<string, string>,
    data?: unknown,
    signal?: AbortSignal,
    beforeAttempt?: () => Promise<void>,
  ): Promise<T>;
  exchange(purpose: Purpose, code: string, verifier: string): Promise<TokenGrant>;
  startDevice(purpose: Purpose): Promise<DeviceAuthorization>;
  pollDevice(purpose: Purpose, deviceCode: string): Promise<DevicePoll>;
  refresh(purpose: Purpose, token: string): Promise<TokenGrant>;
  identity(token: string, signal?: AbortSignal): Promise<{ open_id: string; name: string }>;
  revoke(token: string): Promise<void>;
}

// Live Feishu OpenAPI enforces strict per-app QPS caps (e.g. 5 req/s on docx/v1/documents,
// returning HTTP 400 with code 99991400 "request trigger frequency limit"). Pace real live
// calls across concurrent readers/workers so bursts stay comfortably inside Feishu's window.
const LIVE_FEISHU_MIN_INTERVAL_MS = 230;
let liveFeishuQueue: Promise<void> = Promise.resolve();
let nextLiveFeishuSlot = 0;

async function waitLiveFeishuSlot(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  let release!: () => void;
  const prev = liveFeishuQueue;
  liveFeishuQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  let acquired = false;
  try {
    // Allow queued callers to abort immediately while chaining release after `prev`
    // so downstream callers still observe strict FIFO pacing order.
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      const onAbort = () => reject(signal?.reason);
      signal?.addEventListener('abort', onAbort, { once: true });
      void prev.then(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      });
    });
    acquired = true;
    signal?.throwIfAborted();
    const waitMs = nextLiveFeishuSlot - Date.now();
    if (waitMs > 0) {
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason);
          return;
        }
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, waitMs);
        function onAbort() {
          clearTimeout(timer);
          reject(signal?.reason);
        }
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    nextLiveFeishuSlot = Date.now() + LIVE_FEISHU_MIN_INTERVAL_MS;
  } finally {
    if (acquired) release();
    else void prev.finally(() => release());
  }
}

export function feishuClient(config: FeishuConfig, request: Transport = fetch): FeishuClient {
  async function send(url: URL, init: RequestInit): Promise<FeishuResponse> {
    const timeout = AbortSignal.timeout(10_000);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    try {
      signal.throwIfAborted();
      const response = await request(url.href, {
        ...init,
        redirect: 'error',
        signal,
      });
      // Gateways may return non-JSON failures. Keep the status for classification.
      const body = await bodyJson(response).catch((error: unknown) => {
        if (response.status === 429 || response.status >= 500) return null;
        if (error instanceof FeishuError) throw error;
        return null;
      });
      signal.throwIfAborted();
      const frame = envelope.safeParse(body);
      return {
        ok: response.ok,
        status: response.status,
        body,
        parsed: frame.success,
        ...(frame.success ? frame.data : {}),
      };
    } catch (error) {
      if (error instanceof FeishuError) throw error;
      throw new FeishuError('temporary_failure');
    }
  }
  const form = (path: string, fields: Record<string, string>, headers?: Record<string, string>) =>
    send(new URL(path, accounts), {
      method: 'POST',
      headers,
      body: new URLSearchParams({ client_id: config.appId, ...fields }),
    });
  const oauthForm = (path: string, fields: Record<string, string>) =>
    form(path, { client_secret: config.secret, ...fields });
  const oauthSuccess = (response: FeishuResponse) =>
    response.ok && response.parsed && !response.error && (response.code ?? 0) === 0;
  async function api<T>(
    token: string,
    path: string,
    schema: z.ZodType<T>,
    params?: Record<string, string>,
    data?: unknown,
    signal?: AbortSignal,
    beforeAttempt?: () => Promise<void>,
  ) {
    const url = new URL(`/open-apis/${path}`, open);
    if (params) url.search = new URLSearchParams(params).toString();
    const headers = new Headers({ authorization: `Bearer ${token}` });
    if (data) headers.set('content-type', 'application/json');
    const body = data ? JSON.stringify(data) : undefined;
    const method = data ? 'POST' : 'GET';
    // Real Feishu OpenAPI enforces strict per-app QPS caps (HTTP 429 / code 99991400).
    // Retry briefly only on the live fetch transport so transient QPS bursts do not fail
    // background proactive scans or mask valid items in Activity as unverifiable.
    // Re-run beforeAttempt immediately before each actual HTTP attempt (after pacing and
    // backoff) so revocation or pause during backoff aborts before any retry goes out.
    const liveTransport = request === fetch;
    const maxAttempts = liveTransport ? 4 : 1;
    let response: FeishuResponse | undefined;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (liveTransport) {
        try {
          await waitLiveFeishuSlot(signal);
        } catch {
          throw new FeishuError('temporary_failure');
        }
      }
      if (beforeAttempt) await beforeAttempt();
      response = await send(url, { method, headers, body, signal });
      const rateLimited = response.status === 429 || response.code === 99991400;
      if (!rateLimited || attempt === maxAttempts - 1) break;
      const delayMs = 450 * (attempt + 1);
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason);
          return;
        }
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, delayMs);
        function onAbort() {
          clearTimeout(timer);
          reject(signal?.reason);
        }
        signal?.addEventListener('abort', onAbort, { once: true });
      }).catch(() => {
        throw new FeishuError('temporary_failure');
      });
    }
    if (!response || !response.ok || response.error || response.code !== 0)
      throw new FeishuError(
        response ? responseFailure(response) : 'temporary_failure',
        response && upstreamStatus(response),
      );
    const parsed = schema.safeParse(response.data);
    if (!parsed.success) throw new FeishuError('temporary_failure');
    return parsed.data;
  }
  async function tokens(purpose: Purpose, fields: Record<string, string>) {
    // Feishu accumulates consent for the app. Downscope each credential so the
    // calendar and document token remain separate even after both consents.
    const response = await oauthForm('/oauth/v3/token', {
      ...fields,
      scope: scopes[purpose].join(' '),
    });
    if (!oauthSuccess(response)) {
      const reason = responseFailure(response);
      // A token endpoint failure is not the loss of a selected Drive/Wiki/Calendar object.
      throw new FeishuError(
        reason === 'not_found' ? 'temporary_failure' : reason,
        upstreamStatus(response),
      );
    }
    return validateToken(purpose, response.body);
  }

  async function startDevice(purpose: Purpose) {
    const response = await form(
      '/oauth/v1/device_authorization',
      { scope: scopes[purpose].join(' ') },
      {
        authorization: `Basic ${Buffer.from(`${config.appId}:${config.secret}`).toString('base64')}`,
      },
    );
    if (!oauthSuccess(response)) throw new FeishuError(responseFailure(response));
    const parsed = deviceSchema.safeParse(response.body);
    if (!parsed.success) throw new FeishuError('temporary_failure');
    const { device_code, user_code, verification_uri_complete, expires_in, interval } = parsed.data;
    const url = URL.parse(verification_uri_complete);
    if (
      !url ||
      url.origin !== accounts ||
      url.username ||
      url.password ||
      url.hash ||
      url.pathname !== '/oauth/v1/device/verify' ||
      url.searchParams.getAll('flow_id').length > 1 ||
      url.searchParams.getAll('user_code').length !== 1 ||
      url.searchParams.get('user_code') !== user_code ||
      [...url.searchParams].some(
        ([key, value]) => !['flow_id', 'user_code'].includes(key) || value.includes(device_code),
      )
    )
      throw new FeishuError('temporary_failure');
    return {
      deviceCode: device_code,
      userCode: user_code,
      verificationUrl: url.href,
      expiresIn: expires_in,
      intervalSeconds: interval,
    };
  }

  async function pollDevice(purpose: Purpose, deviceCode: string): Promise<DevicePoll> {
    let response: FeishuResponse;
    try {
      response = await oauthForm('/oauth/v3/token', {
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: deviceCode,
        scope: scopes[purpose].join(' '),
      });
    } catch {
      return { status: 'temporary_failure' };
    }
    switch (response.error) {
      case 'authorization_pending':
        return { status: 'pending' };
      case 'slow_down':
        return { status: 'slow_down' };
      case 'access_denied':
        return { status: 'denied' };
    }
    if (!oauthSuccess(response)) {
      switch (responseFailure(response)) {
        case 'missing_scope':
        case 'permission_denied':
          return { status: 'permission_denied' };
        case 'reconnect':
          return { status: 'expired' };
        default:
          return { status: 'temporary_failure' };
      }
    }
    try {
      return { status: 'granted', grant: validateToken(purpose, response.body) };
    } catch {
      return { status: 'permission_denied' };
    }
  }

  return {
    api,
    startDevice,
    pollDevice,
    exchange: (purpose: Purpose, code: string, verifier: string) =>
      tokens(purpose, {
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: callback(config),
      }),
    refresh: (purpose: Purpose, token: string) =>
      tokens(purpose, { grant_type: 'refresh_token', refresh_token: token }),
    identity: (token: string, signal?: AbortSignal) =>
      api(
        token,
        'authen/v1/user_info',
        z.object({ open_id: z.string().min(1), name: z.string() }),
        undefined,
        undefined,
        signal,
      ),
    async revoke(token: string) {
      const response = await oauthForm('/oauth/v1/revoke', { token });
      if (response.ok && response.body === undefined) return;
      if (!oauthSuccess(response)) throw new FeishuError(responseFailure(response));
    },
  };
}

export type TokenGrant = z.infer<typeof tokenSchema>;
