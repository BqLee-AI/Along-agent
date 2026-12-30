import { z } from 'zod';

const accounts = 'https://accounts.feishu.cn';
export const feishuOpenOrigin = 'https://open.feishu.cn';
const authorizationState = /^[A-Za-z0-9_-]{43}$/u;
const rateLimitCode = 99991400;

type OAuthApp = { appId: string; secret: string; origin: string };
const callbackUrl = (config: OAuthApp, path: string) => `${config.origin}${path}/callback`;

export function authorizationUrl(
  config: OAuthApp,
  path: string,
  scopes: readonly string[],
  state: string,
  challenge: string,
) {
  const url = new URL('/open-apis/authen/v1/authorize', accounts);
  url.search = new URLSearchParams({
    client_id: config.appId,
    response_type: 'code',
    redirect_uri: callbackUrl(config, path),
    scope: scopes.join(' '),
    state,
    prompt: 'consent',
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString();
  return url.href;
}

export function parseOAuthCallback(requestUrl: string) {
  const { searchParams } = new URL(requestUrl);
  const state = searchParams.get('state');
  const code = searchParams.get('code');
  if (
    !state ||
    !authorizationState.test(state) ||
    (code && code.length > 1024) ||
    searchParams.getAll('code').length > 1 ||
    searchParams.getAll('state').length !== 1
  )
    return null;
  return { state, code, denied: searchParams.has('error') };
}

export const deviceCheck = z.object({ attemptId: z.string().uuid() }).strict();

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

export const userInfoPath = 'authen/v1/user_info';
export const userInfoSchema = z.object({ open_id: z.string().min(1), name: z.string() });

export function openApiUrl(path: string) {
  return new URL(`/open-apis/${path}`, feishuOpenOrigin);
}

export type TokenGrant = z.infer<typeof tokenSchema>;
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

export interface FeishuOAuth<Purpose> {
  exchange(purpose: Purpose, code: string, verifier: string): Promise<TokenGrant>;
  refresh(purpose: Purpose, token: string): Promise<TokenGrant>;
  startDevice(purpose: Purpose): Promise<DeviceAuthorization>;
  pollDevice(purpose: Purpose, deviceCode: string): Promise<DevicePoll>;
  revoke(token: string): Promise<void>;
}

export interface FeishuResponse {
  ok: boolean;
  status: number;
  body: unknown;
  parsed: boolean;
  code?: number;
  error?: string;
  data?: unknown;
}

export function parseFeishuResponse(response: Response, body: unknown): FeishuResponse {
  const frame = envelope.safeParse(body);
  return {
    ok: response.ok,
    status: response.status,
    body,
    parsed: frame.success,
    ...(frame.success ? frame.data : {}),
  };
}

export function openApiSucceeded(response: FeishuResponse) {
  return response.ok && !response.error && response.code === 0;
}

export async function readBoundedJson(
  response: Response,
  limit: number,
  TooLargeError: new (reason: 'too_large') => Error,
) {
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
      if (bytes > limit) {
        await reader.cancel();
        throw new TooLargeError('too_large');
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text ? (JSON.parse(text) as unknown) : undefined;
  } finally {
    reader.releaseLock();
  }
}

const reconnect = new Set([
  20003, 20004, 20005, 20008, 20024, 20026, 20037, 20064, 20065, 20066, 20073, 99991663, 99991668,
  99991677,
]);
const denied = new Set([
  20009, 20010, 20022, 20023, 20068, 20074, 1770032, 131006, 131008, 1061004, 191002, 191003,
]);
const absent = new Set([1770002, 1770003, 131005, 1061045, 191001]);

// Provider meanings shared by both clients. HTTP fallback and precedence belong to each client.
type ProviderFailure = 'missing_scope' | 'permission_denied' | 'not_found' | 'reconnect';

export function providerFailure({ code = -1, error }: FeishuResponse): ProviderFailure | undefined {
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
}

// Feishu can report an application rate limit inside HTTP 400 or 200.
export function upstreamStatus(response: FeishuResponse) {
  return response.code === rateLimitCode ? 429 : response.status;
}

type OAuthFailure = ProviderFailure | 'temporary_failure' | 'conflict' | 'rejected';
type OAuthErrorContext = {
  operation: 'token' | 'start_device' | 'device_payload' | 'revoke';
  response: FeishuResponse;
};
type OAuthPolicy<Failure extends OAuthFailure> = {
  classify: (response: FeishuResponse) => Failure;
  requireEnvelope: boolean;
  error: (
    reason: Failure | 'permission_denied' | 'temporary_failure',
    context?: OAuthErrorContext,
  ) => Error;
};

export function parseScopes(scope: string) {
  return scope.trim().split(/\s+/u);
}

function parseToken(body: unknown, requested: readonly string[]): TokenGrant | undefined {
  const parsed = tokenSchema.safeParse(body);
  if (!parsed.success) return;
  const issued = new Set(parseScopes(parsed.data.scope));
  // Feishu accumulates consent; no credential may inherit a different purpose's scopes.
  if (issued.size === requested.length && requested.every((scope) => issued.has(scope)))
    return parsed.data;
}

function verificationUrl(value: string, userCode: string, deviceCode: string) {
  const url = URL.parse(value);
  if (
    !url ||
    url.origin !== accounts ||
    url.username ||
    url.password ||
    url.hash ||
    url.pathname !== '/oauth/v1/device/verify' ||
    url.searchParams.getAll('flow_id').length > 1 ||
    url.searchParams.getAll('user_code').length !== 1 ||
    url.searchParams.get('user_code') !== userCode
  )
    return;
  for (const [key, value] of url.searchParams) {
    if ((key !== 'flow_id' && key !== 'user_code') || value.includes(deviceCode)) return;
  }
  return url.href;
}

type FormRequest = { method: 'POST'; body: URLSearchParams; headers?: Record<string, string> };

/** Feishu user OAuth wire protocol only; callers retain transport and grant lifecycle ownership. */
export function createFeishuOAuth<Purpose extends string, Failure extends OAuthFailure>(
  config: OAuthApp,
  path: string,
  scopes: Readonly<Record<Purpose, readonly string[]>>,
  send: (url: URL, init: FormRequest) => Promise<FeishuResponse>,
  policy: OAuthPolicy<Failure>,
): FeishuOAuth<Purpose> {
  const form = (path: string, fields: Record<string, string>, headers?: Record<string, string>) =>
    send(new URL(path, accounts), {
      method: 'POST',
      headers,
      body: new URLSearchParams({ client_id: config.appId, ...fields }),
    });
  const oauthForm = (path: string, fields: Record<string, string>) =>
    form(path, { client_secret: config.secret, ...fields });
  const tokenForm = (purpose: Purpose, fields: Record<string, string>) =>
    oauthForm('/oauth/v3/token', { ...fields, scope: scopes[purpose].join(' ') });
  const succeeds = (response: FeishuResponse) =>
    response.ok &&
    (!policy.requireEnvelope || response.parsed) &&
    !response.error &&
    (response.code ?? 0) === 0;

  async function tokens(purpose: Purpose, fields: Record<string, string>) {
    const response = await tokenForm(purpose, fields);
    if (!succeeds(response)) {
      const reason = policy.classify(response);
      // A missing token endpoint resource is not a missing Drive/Wiki/Calendar object.
      throw policy.error(reason === 'not_found' ? 'temporary_failure' : reason, {
        operation: 'token',
        response,
      });
    }
    const grant = parseToken(response.body, scopes[purpose]);
    if (!grant) throw policy.error('permission_denied');
    return grant;
  }

  return {
    exchange: (purpose, code, verifier) =>
      tokens(purpose, {
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: callbackUrl(config, path),
      }),
    refresh: (purpose, token) =>
      tokens(purpose, { grant_type: 'refresh_token', refresh_token: token }),
    async startDevice(purpose) {
      const response = await form(
        '/oauth/v1/device_authorization',
        { scope: scopes[purpose].join(' ') },
        {
          authorization: `Basic ${Buffer.from(`${config.appId}:${config.secret}`).toString('base64')}`,
        },
      );
      if (!succeeds(response))
        throw policy.error(policy.classify(response), { operation: 'start_device', response });
      const parsed = deviceSchema.safeParse(response.body);
      if (!parsed.success)
        throw policy.error('temporary_failure', { operation: 'device_payload', response });
      const { device_code, user_code, verification_uri_complete, expires_in, interval } =
        parsed.data;
      const url = verificationUrl(verification_uri_complete, user_code, device_code);
      if (!url) throw policy.error('temporary_failure');
      return {
        deviceCode: device_code,
        userCode: user_code,
        verificationUrl: url,
        expiresIn: expires_in,
        intervalSeconds: interval,
      };
    },
    async pollDevice(purpose, deviceCode) {
      let response: FeishuResponse;
      try {
        response = await tokenForm(purpose, {
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: deviceCode,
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
      if (!succeeds(response)) {
        switch (policy.classify(response)) {
          case 'missing_scope':
          case 'permission_denied':
            return { status: 'permission_denied' };
          case 'reconnect':
            return { status: 'expired' };
          default:
            return { status: 'temporary_failure' };
        }
      }
      const grant = parseToken(response.body, scopes[purpose]);
      return grant ? { status: 'granted', grant } : { status: 'permission_denied' };
    },
    async revoke(token) {
      const response = await oauthForm('/oauth/v1/revoke', { token });
      if (response.ok && response.body === undefined) return;
      if (!succeeds(response))
        throw policy.error(policy.classify(response), { operation: 'revoke', response });
    },
  };
}
