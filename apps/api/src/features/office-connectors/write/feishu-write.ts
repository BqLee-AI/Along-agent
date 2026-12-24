import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { OfficeWritePurpose } from '@along/contracts';
import { outboundFetch } from '../../../platform/net/outbound-fetch.js';
import { UpstreamHttpError } from '../../../platform/errors.js';
import {
  loadCredentialKey,
  loadOrigin,
  type FeishuConfig,
  type TokenGrant,
} from '../learning/feishu.js';

export const officeWritePath = '/api/v1/office/write';
const accounts = 'https://accounts.feishu.cn';
const open = 'https://open.feishu.cn';

// Minimal isolated write scopes per purpose. Never mixed with learning read scopes.
export const writeScopes: Readonly<Record<OfficeWritePurpose, readonly string[]>> = {
  calendar_write: ['offline_access', 'calendar:calendar.event:create'],
  document_write: ['offline_access', 'docx:document:write_only'],
};

export type WriteFailure =
  | 'reconnect'
  | 'missing_scope'
  | 'permission_denied'
  | 'not_found'
  | 'conflict'
  | 'rejected'
  | 'temporary_failure'
  | 'too_large';

export class FeishuWriteError extends Error {
  constructor(
    readonly reason: WriteFailure,
    status?: number,
    readonly code?: number,
  ) {
    super(`Feishu write: ${reason}`, {
      cause: status === undefined ? undefined : new UpstreamHttpError(status),
    });
  }
}

export function loadWriteConfig(): FeishuConfig | null {
  const { FEISHU_APP_ID: appId, FEISHU_LEARNING_APP_SECRET: secret } = process.env;
  const origin = loadOrigin();
  const key = loadCredentialKey();
  if (!appId || !secret || !key || !origin) return null;
  return { appId, secret, key, origin };
}

export const writeDigest = (value: string) =>
  createHash('sha256').update(value).digest('base64url');

const callbackUrl = (config: FeishuConfig) => `${config.origin}${officeWritePath}/callback`;

export function writeAuthorizationUrl(
  config: FeishuConfig,
  purpose: OfficeWritePurpose,
  state: string,
  verifier: string,
): string {
  const url = new URL('/open-apis/authen/v1/authorize', accounts);
  url.search = new URLSearchParams({
    client_id: config.appId,
    response_type: 'code',
    redirect_uri: callbackUrl(config),
    scope: writeScopes[purpose].join(' '),
    state,
    prompt: 'consent',
    code_challenge: writeDigest(verifier),
    code_challenge_method: 'S256',
  }).toString();
  return url.href;
}

const envelopeSchema = z.object({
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

export type WriteDeviceAuthorization = {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  expiresIn: number;
  intervalSeconds: number;
};

export type WriteDevicePoll =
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

export type WriteTransport = (url: string, init?: RequestInit) => Promise<Response>;

const reconnectCodes = new Set([
  20003, 20004, 20005, 20008, 20024, 20026, 20037, 20064, 20065, 20066, 20073, 99991663, 99991668,
  99991677,
]);
const deniedCodes = new Set([
  20009, 20010, 20022, 20023, 20068, 20074, 1770032, 131006, 131008, 1061004, 191002, 191003,
]);
const conflictCodes = new Set([1770006, 1770021, 1770022, 1770039, 1770040]);
const absentCodes = new Set([1770002, 1770003, 131005, 1061045, 191001]);

interface ParsedResponse {
  ok: boolean;
  status: number;
  code?: number;
  error?: string;
  data?: unknown;
  body: unknown;
}

function classifyFailure({ code = -1, error, status }: ParsedResponse): WriteFailure {
  if (status === 409 || conflictCodes.has(code)) return 'conflict';
  if (
    code === 99991672 ||
    code === 99991679 ||
    error === 'invalid_scope' ||
    error === 'insufficient_scope'
  )
    return 'missing_scope';
  if (deniedCodes.has(code) || error === 'access_denied') return 'permission_denied';
  if (absentCodes.has(code)) return 'not_found';
  if (
    reconnectCodes.has(code) ||
    error === 'invalid_grant' ||
    error === 'expired_token' ||
    error === 'invalid_token' ||
    status === 401
  )
    return 'reconnect';
  if (status === 403) return 'permission_denied';
  if (status === 404) return 'not_found';
  if (status === 400 && code > 0 && code !== 99991400) return 'rejected';
  return 'temporary_failure';
}

function validateWriteToken(purpose: OfficeWritePurpose, body: unknown): TokenGrant {
  const parsed = tokenSchema.safeParse(body);
  if (!parsed.success) throw new FeishuWriteError('permission_denied');
  const issued = new Set(parsed.data.scope.trim().split(/\s+/u).filter(Boolean));
  const requested = writeScopes[purpose];
  // Strictly reject accumulated cross-purpose scopes so calendar_write and document_write
  // tokens stay isolated from each other and from learning read tokens.
  if (issued.size !== requested.length || requested.some((s) => !issued.has(s))) {
    throw new FeishuWriteError('permission_denied');
  }
  return parsed.data;
}

async function readBoundedJson(response: Response): Promise<unknown> {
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
      if (bytes > 2_000_000) {
        await reader.cancel();
        throw new FeishuWriteError('too_large');
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text ? JSON.parse(text) : undefined;
  } finally {
    reader.releaseLock();
  }
}

export interface FeishuWriteClient {
  /** Single non-retried HTTPS call via SSRF-guarded outboundFetch. Never refreshes tokens. */
  writeOnce<T>(
    accessToken: string,
    method: 'POST' | 'PATCH',
    path: string,
    schema: z.ZodType<T>,
    options: {
      params?: Record<string, string>;
      body: unknown;
      signal?: AbortSignal;
    },
  ): Promise<T>;
  exchange(purpose: OfficeWritePurpose, code: string, verifier: string): Promise<TokenGrant>;
  startDevice(purpose: OfficeWritePurpose): Promise<WriteDeviceAuthorization>;
  pollDevice(purpose: OfficeWritePurpose, deviceCode: string): Promise<WriteDevicePoll>;
  refresh(purpose: OfficeWritePurpose, refreshToken: string): Promise<TokenGrant>;
  identity(accessToken: string, signal?: AbortSignal): Promise<{ open_id: string; name: string }>;
  revoke(token: string): Promise<void>;
}

/**
 * Production Feishu write client built directly on platform `outboundFetch`:
 * full DNS validation, pinned public IP, TLS SNI, zero redirects, zero retries.
 */
export function createFeishuWriteClient(
  config: FeishuConfig,
  transport: WriteTransport = (url, init) => outboundFetch(url, { ...init, redirect: 'error' }),
): FeishuWriteClient {
  async function send(url: string, init: RequestInit): Promise<ParsedResponse> {
    const response = await transport(url, {
      ...init,
      redirect: 'error',
      signal: init.signal ?? AbortSignal.timeout(12_000),
    });
    let body: unknown;
    try {
      body = await readBoundedJson(response);
    } catch (error) {
      if (error instanceof FeishuWriteError) throw error;
      throw new FeishuWriteError('temporary_failure', response.status);
    }
    const env = envelopeSchema.safeParse(body);
    return {
      ok: response.ok,
      status: response.status,
      code: env.success ? env.data.code : undefined,
      error: env.success ? env.data.error : undefined,
      data: env.success ? env.data.data : undefined,
      body,
    };
  }

  async function formAtAccounts(
    path: string,
    fields: Record<string, string>,
    extraHeaders?: Record<string, string>,
  ): Promise<ParsedResponse> {
    // Align with verified learning/feishu.ts v3 protocol: OAuth, device_authorization,
    // and revoke ALL target accounts.feishu.cn with client_id in form body.
    return send(new URL(path, accounts).href, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        ...extraHeaders,
      },
      body: new URLSearchParams({ client_id: config.appId, ...fields }).toString(),
    });
  }

  async function oauthForm(path: string, fields: Record<string, string>): Promise<ParsedResponse> {
    return formAtAccounts(path, { client_secret: config.secret, ...fields });
  }

  async function oauthTokens(
    purpose: OfficeWritePurpose,
    fields: Record<string, string>,
  ): Promise<TokenGrant> {
    const response = await oauthForm('/oauth/v3/token', {
      ...fields,
      scope: writeScopes[purpose].join(' '),
    });
    if (!response.ok || response.error || (response.code !== undefined && response.code !== 0)) {
      const reason = classifyFailure(response);
      throw new FeishuWriteError(
        reason === 'not_found' ? 'temporary_failure' : reason,
        response.status,
        response.code,
      );
    }
    return validateWriteToken(purpose, response.body);
  }

  async function writeOnce<T>(
    accessToken: string,
    method: 'POST' | 'PATCH',
    path: string,
    schema: z.ZodType<T>,
    options: {
      params?: Record<string, string>;
      body: unknown;
      signal?: AbortSignal;
    },
  ): Promise<T> {
    const normalizedPath = path.replace(/^\//, '');
    // P1-06: callers percent-encode dynamic IDs (e.g. calendar_id containing "." and "%40").
    // Validate relative path safety without banning encoded delimiters like "." or "%40".
    if (
      !normalizedPath ||
      /[\s\\?#\0]/.test(normalizedPath) ||
      normalizedPath.split('/').some((seg) => !seg || seg === '.' || seg === '..')
    ) {
      throw new FeishuWriteError('rejected');
    }
    const url = new URL(`/open-apis/${normalizedPath}`, open);
    if (url.origin !== open || url.username || url.password) {
      throw new FeishuWriteError('rejected');
    }
    if (options.params) {
      url.search = new URLSearchParams(options.params).toString();
    }
    // Single HTTP dispatch: ZERO pacing retries, ZERO token refresh, ZERO redirect following.
    const response = await send(url.href, {
      method,
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify(options.body),
      signal: options.signal ?? AbortSignal.timeout(12_000),
    });
    if (!response.ok || response.error || response.code !== 0) {
      throw new FeishuWriteError(classifyFailure(response), response.status, response.code);
    }
    const parsed = schema.safeParse(response.data);
    if (!parsed.success) {
      throw new FeishuWriteError('temporary_failure', response.status, response.code);
    }
    return parsed.data;
  }

  return {
    writeOnce,
    exchange: (purpose, code, verifier) =>
      oauthTokens(purpose, {
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: callbackUrl(config),
      }),
    async startDevice(purpose) {
      const response = await formAtAccounts(
        '/oauth/v1/device_authorization',
        { scope: writeScopes[purpose].join(' ') },
        {
          authorization: `Basic ${Buffer.from(`${config.appId}:${config.secret}`).toString('base64')}`,
        },
      );
      if (!response.ok || response.error || (response.code !== undefined && response.code !== 0)) {
        throw new FeishuWriteError(classifyFailure(response), response.status, response.code);
      }
      const parsed = deviceSchema.safeParse(response.body);
      if (!parsed.success) throw new FeishuWriteError('temporary_failure', response.status);
      const { device_code, user_code, verification_uri_complete, expires_in, interval } =
        parsed.data;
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
      ) {
        throw new FeishuWriteError('temporary_failure');
      }
      return {
        deviceCode: device_code,
        userCode: user_code,
        verificationUrl: url.href,
        expiresIn: expires_in,
        intervalSeconds: interval,
      };
    },
    async pollDevice(purpose, deviceCode) {
      let response: ParsedResponse;
      try {
        response = await oauthForm('/oauth/v3/token', {
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: deviceCode,
          scope: writeScopes[purpose].join(' '),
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
      if (!response.ok || response.error || (response.code !== undefined && response.code !== 0)) {
        switch (classifyFailure(response)) {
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
        return { status: 'granted', grant: validateWriteToken(purpose, response.body) };
      } catch {
        return { status: 'permission_denied' };
      }
    },
    refresh: (purpose, refreshToken) =>
      oauthTokens(purpose, { grant_type: 'refresh_token', refresh_token: refreshToken }),
    async identity(accessToken, signal) {
      const response = await send(new URL('/open-apis/authen/v1/user_info', open).href, {
        method: 'GET',
        headers: { authorization: `Bearer ${accessToken}` },
        signal: signal ?? AbortSignal.timeout(12_000),
      });
      if (!response.ok || response.error || response.code !== 0) {
        throw new FeishuWriteError(classifyFailure(response), response.status, response.code);
      }
      const parsed = z
        .object({ open_id: z.string().min(1), name: z.string() })
        .safeParse(response.data);
      if (!parsed.success) throw new FeishuWriteError('temporary_failure', response.status);
      return parsed.data;
    },
    async revoke(token) {
      const response = await oauthForm('/oauth/v1/revoke', { token });
      if (response.ok && response.body === undefined) return;
      if (!response.ok || response.error || (response.code !== undefined && response.code !== 0)) {
        throw new FeishuWriteError(classifyFailure(response), response.status, response.code);
      }
    },
  };
}
