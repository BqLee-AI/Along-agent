import { createHash } from 'node:crypto';
import { z } from 'zod';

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
  constructor(readonly reason: Failure) {
    super(`Feishu learning: ${reason}`);
  }
}

export function loadConfig(): FeishuConfig | null {
  const {
    FEISHU_APP_ID: appId,
    FEISHU_LEARNING_APP_SECRET: secret,
    FEISHU_CREDENTIAL_KEY,
  } = process.env;
  const origin = URL.parse(process.env.APP_ORIGIN ?? 'http://localhost:3000');
  if (
    !appId ||
    !secret ||
    !FEISHU_CREDENTIAL_KEY ||
    !origin ||
    origin.href !== `${origin.origin}/` ||
    (origin.protocol !== 'https:' &&
      !(
        origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)
      ))
  )
    return null;
  const key = Buffer.from(FEISHU_CREDENTIAL_KEY, 'base64');
  if (key.length !== 32 || key.toString('base64') !== FEISHU_CREDENTIAL_KEY) return null;
  return { appId, secret, key, origin: origin.origin };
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

const envelope = z.object({ code: z.number().optional(), data: z.unknown().optional() });
const tokenSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive(),
  refresh_token: z.string().min(1),
  refresh_token_expires_in: z.number().int().positive(),
  scope: z.string(),
});
const deviceSchema = z.object({
  device_code: z.string().min(1).max(4096),
  user_code: z.string().regex(/^[A-Za-z0-9-]{1,32}$/u),
  verification_uri_complete: z.string().max(2048),
  expires_in: z.number().int().positive().max(86_400),
  interval: z.number().int().positive().max(86_400).default(5),
});
const deviceErrorSchema = envelope.extend({ error: z.string().optional() });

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
type DeviceResponse = z.infer<typeof deviceErrorSchema> & {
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

async function bodyJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new FeishuError('temporary_failure');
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
    return JSON.parse(text + decoder.decode());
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
  ): Promise<T>;
  exchange(purpose: Purpose, code: string, verifier: string): Promise<TokenGrant>;
  startDevice(purpose: Purpose): Promise<DeviceAuthorization>;
  pollDevice(purpose: Purpose, deviceCode: string): Promise<DevicePoll>;
  refresh(purpose: Purpose, token: string): Promise<TokenGrant>;
  identity(token: string): Promise<{ open_id: string; name: string }>;
  revoke(token: string): Promise<void>;
}

export function feishuClient(config: FeishuConfig, request: Transport = fetch): FeishuClient {
  const sendRequest = (url: URL, init: RequestInit) =>
    request(url.href, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });

  async function send(url: URL, init: RequestInit, empty = false) {
    try {
      const response = await sendRequest(url, init);
      if (empty && response.ok) return null;
      // Some gateways return HTML for HTTP failures, but Feishu normally returns a
      // typed code even on HTTP 200. Prefer meaningful Feishu codes over HTTP status.
      const body = await bodyJson(response).catch((error: unknown) => {
        if (error instanceof FeishuError && error.reason === 'too_large') throw error;
        return null;
      });
      const frame = envelope.safeParse(body);
      const code = frame.success ? (frame.data.code ?? -1) : -1;
      if (code === 99991672 || code === 99991679) throw new FeishuError('missing_scope');
      if (denied.has(code) || response.status === 403) throw new FeishuError('permission_denied');
      if (absent.has(code) || response.status === 404) throw new FeishuError('not_found');
      if (reconnect.has(code) || response.status === 401) throw new FeishuError('reconnect');
      if (!response.ok || code !== 0) throw new FeishuError('temporary_failure');
      return body;
    } catch (error) {
      if (error instanceof FeishuError) throw error;
      throw new FeishuError('temporary_failure');
    }
  }
  const form = (path: string, fields: Record<string, string>, empty = false) =>
    send(
      new URL(path, accounts),
      {
        method: 'POST',
        body: new URLSearchParams({
          client_id: config.appId,
          client_secret: config.secret,
          ...fields,
        }),
      },
      empty,
    );
  async function api<T>(
    token: string,
    path: string,
    schema: z.ZodType<T>,
    params?: Record<string, string>,
    data?: unknown,
  ) {
    const url = new URL(`/open-apis/${path}`, open);
    if (params) url.search = new URLSearchParams(params).toString();
    const headers = new Headers({ authorization: `Bearer ${token}` });
    if (data) headers.set('content-type', 'application/json');
    const body = await send(url, {
      method: data ? 'POST' : 'GET',
      headers,
      body: data ? JSON.stringify(data) : undefined,
    });
    const parsed = schema.safeParse(envelope.parse(body).data);
    if (!parsed.success) throw new FeishuError('temporary_failure');
    return parsed.data;
  }
  async function tokens(purpose: Purpose, fields: Record<string, string>) {
    // Feishu accumulates consent for the app. Downscope each credential so the
    // calendar and document token remain separate even after both consents.
    const body = await form('/oauth/v3/token', { ...fields, scope: scopes[purpose].join(' ') });
    return validateToken(purpose, body);
  }
  function validateToken(purpose: Purpose, body: unknown, exact = false) {
    const parsed = tokenSchema.safeParse(body);
    if (!parsed.success) throw new FeishuError('permission_denied');
    const grant = parsed.data;
    const issued = grant.scope.trim().split(/\s+/u);
    const requested = scopes[purpose];
    if (
      !requested.every((scope) => issued.includes(scope)) ||
      (exact && !issued.every((scope) => requested.includes(scope)))
    )
      throw new FeishuError('permission_denied');
    return grant;
  }
  async function deviceRequest(
    path: string,
    fields: Record<string, string>,
    headers?: Record<string, string>,
  ): Promise<DeviceResponse> {
    try {
      const response = await sendRequest(new URL(path, accounts), {
        method: 'POST',
        headers,
        body: new URLSearchParams({ client_id: config.appId, ...fields }),
      });
      const body = await bodyJson(response);
      const frame = deviceErrorSchema.parse(body);
      return { ok: response.ok, status: response.status, body, ...frame };
    } catch {
      throw new FeishuError('temporary_failure');
    }
  }

  async function startDevice(purpose: Purpose) {
    const response = await deviceRequest(
      '/oauth/v1/device_authorization',
      { scope: scopes[purpose].join(' ') },
      {
        authorization: `Basic ${Buffer.from(`${config.appId}:${config.secret}`).toString('base64')}`,
      },
    );
    if (
      response.error === 'invalid_scope' ||
      response.status === 403 ||
      denied.has(response.code ?? -1)
    )
      throw new FeishuError('permission_denied');
    const parsed = deviceSchema.safeParse(response.body);
    if (!response.ok || response.error || (response.code ?? 0) !== 0 || !parsed.success)
      throw new FeishuError('temporary_failure');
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
    let response: DeviceResponse;
    try {
      response = await deviceRequest('/oauth/v3/token', {
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        client_secret: config.secret,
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
      case 'expired_token':
      case 'invalid_grant':
        return { status: 'expired' };
      case 'invalid_scope':
        return { status: 'permission_denied' };
    }
    const code = response.code ?? 0;
    if (response.status === 403 || denied.has(code)) return { status: 'permission_denied' };
    if (reconnect.has(code)) return { status: 'expired' };
    if (!response.ok || code !== 0 || response.error) return { status: 'temporary_failure' };
    try {
      return { status: 'granted', grant: validateToken(purpose, response.body, true) };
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
    identity: (token: string) =>
      api(token, 'authen/v1/user_info', z.object({ open_id: z.string().min(1), name: z.string() })),
    async revoke(token: string) {
      await form('/oauth/v1/revoke', { token }, true);
    },
  };
}

export type TokenGrant = z.infer<typeof tokenSchema>;
