import type { z } from 'zod';
import type { OfficeWritePurpose } from '@along/contracts';
import { outboundFetch } from '../../../platform/net/outbound-fetch.js';
import { UpstreamHttpError } from '../../../platform/errors.js';
import {
  createFeishuOAuth,
  feishuOpenOrigin,
  openApiSucceeded,
  openApiUrl,
  parseFeishuResponse,
  providerFailure,
  readBoundedJson,
  upstreamStatus,
  userInfoPath,
  userInfoSchema,
  type FeishuOAuth,
  type FeishuResponse,
} from '../feishu/user-oauth.js';
import { loadCredentialKey, loadOrigin, type FeishuConfig } from '../learning/feishu.js';

export const officeWritePath = '/api/v1/office/write';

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

export type WriteTransport = (url: string, init?: RequestInit) => Promise<Response>;

const conflictCodes = new Set([1770006, 1770021, 1770022, 1770039, 1770040]);

function classifyFailure(response: FeishuResponse): Exclude<WriteFailure, 'too_large'> {
  const { code = -1, status } = response;
  if (status === 409 || conflictCodes.has(code)) return 'conflict';
  const reason = providerFailure(response);
  if (reason) return reason;
  if (status === 401) return 'reconnect';
  if (status === 403) return 'permission_denied';
  if (status === 404) return 'not_found';
  if (status === 400 && code > 0 && upstreamStatus(response) !== 429) return 'rejected';
  return 'temporary_failure';
}

export interface FeishuWriteClient extends FeishuOAuth<OfficeWritePurpose> {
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
  identity(accessToken: string, signal?: AbortSignal): Promise<{ open_id: string; name: string }>;
}

/**
 * Production Feishu write client built directly on platform `outboundFetch`:
 * full DNS validation, pinned public IP, TLS SNI, zero redirects, zero retries.
 */
export function createFeishuWriteClient(
  config: FeishuConfig,
  transport: WriteTransport = (url, init) => outboundFetch(url, { ...init, redirect: 'error' }),
): FeishuWriteClient {
  async function send(url: URL, init: RequestInit): Promise<FeishuResponse> {
    const response = await transport(url.href, {
      ...init,
      redirect: 'error',
      signal: init.signal ?? AbortSignal.timeout(12_000),
    });
    let body: unknown;
    try {
      body = await readBoundedJson(response, 2_000_000, FeishuWriteError);
    } catch (error) {
      if (error instanceof FeishuWriteError) throw error;
      throw new FeishuWriteError('temporary_failure', response.status);
    }
    return parseFeishuResponse(response, body);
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
    const url = openApiUrl(normalizedPath);
    if (url.origin !== feishuOpenOrigin || url.username || url.password) {
      throw new FeishuWriteError('rejected');
    }
    if (options.params) {
      url.search = new URLSearchParams(options.params).toString();
    }
    // Single HTTP dispatch: ZERO pacing retries, ZERO token refresh, ZERO redirect following.
    const response = await send(url, {
      method,
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify(options.body),
      signal: options.signal ?? AbortSignal.timeout(12_000),
    });
    if (!openApiSucceeded(response)) {
      throw new FeishuWriteError(classifyFailure(response), response.status, response.code);
    }
    const parsed = schema.safeParse(response.data);
    if (!parsed.success) {
      throw new FeishuWriteError('temporary_failure', response.status, response.code);
    }
    return parsed.data;
  }

  return {
    ...createFeishuOAuth(
      config,
      officeWritePath,
      writeScopes,
      (url, { method, body, headers }) =>
        send(url, {
          method,
          headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
          body: body.toString(),
        }),
      {
        classify: classifyFailure,
        // For a successful HTTP response, write historically lets payload validation reject an
        // unparseable envelope (as opposed to treating it as an OAuth response failure).
        requireEnvelope: false,
        error: (reason, context) =>
          new FeishuWriteError(
            reason,
            context?.response.status,
            context?.operation === 'device_payload' ? undefined : context?.response.code,
          ),
      },
    ),
    writeOnce,
    async identity(accessToken, signal) {
      const response = await send(openApiUrl(userInfoPath), {
        method: 'GET',
        headers: { authorization: `Bearer ${accessToken}` },
        signal: signal ?? AbortSignal.timeout(12_000),
      });
      if (!openApiSucceeded(response)) {
        throw new FeishuWriteError(classifyFailure(response), response.status, response.code);
      }
      const parsed = userInfoSchema.safeParse(response.data);
      if (!parsed.success) throw new FeishuWriteError('temporary_failure', response.status);
      return parsed.data;
    },
  };
}
