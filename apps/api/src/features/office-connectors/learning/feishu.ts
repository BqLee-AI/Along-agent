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
  refresh(purpose: Purpose, token: string): Promise<TokenGrant>;
  identity(token: string): Promise<{ open_id: string; name: string }>;
  revoke(token: string): Promise<void>;
}

export function feishuClient(config: FeishuConfig, request: Transport = fetch): FeishuClient {
  async function send(url: URL, init: RequestInit, empty = false) {
    try {
      const response = await request(url.href, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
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
    const parsed = tokenSchema.safeParse(body);
    if (!parsed.success) throw new FeishuError('permission_denied');
    const grant = parsed.data;
    if (!scopes[purpose].every((scope) => grant.scope.split(/\s+/).includes(scope)))
      throw new FeishuError('permission_denied');
    return grant;
  }
  return {
    api,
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
