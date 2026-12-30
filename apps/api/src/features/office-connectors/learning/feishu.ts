import { createHash } from 'node:crypto';
import { z } from 'zod';
import { UpstreamHttpError } from '../../../platform/errors.js';
import { activeCredentialKey, parseBase64Key32 } from '../../../platform/crypto/index.js';
import {
  createFeishuOAuth,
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

export const officeLearningPath = '/api/v1/office/learning';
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

function responseFailure(response: FeishuResponse): Exclude<Failure, 'too_large'> {
  const { status } = response;
  if (upstreamStatus(response) === 429 || status >= 500) return 'temporary_failure';
  const reason = providerFailure(response);
  if (reason) return reason;
  if (status === 403) return 'permission_denied';
  if (status === 404) return 'not_found';
  if (status === 401) return 'reconnect';
  return 'temporary_failure';
}

export type Transport = (url: string, init?: RequestInit) => Promise<Response>;
export interface FeishuClient extends FeishuOAuth<Purpose> {
  api<T>(
    token: string,
    path: string,
    schema: z.ZodType<T>,
    params?: Record<string, string>,
    data?: unknown,
    signal?: AbortSignal,
    beforeAttempt?: () => Promise<void>,
  ): Promise<T>;
  identity(token: string, signal?: AbortSignal): Promise<{ open_id: string; name: string }>;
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
      const body = await readBoundedJson(response, 4_000_000, FeishuError).catch(
        (error: unknown) => {
          if (response.status === 429 || response.status >= 500) return null;
          if (error instanceof FeishuError) throw error;
          return null;
        },
      );
      signal.throwIfAborted();
      return parseFeishuResponse(response, body);
    } catch (error) {
      if (error instanceof FeishuError) throw error;
      throw new FeishuError('temporary_failure');
    }
  }
  async function api<T>(
    token: string,
    path: string,
    schema: z.ZodType<T>,
    params?: Record<string, string>,
    data?: unknown,
    signal?: AbortSignal,
    beforeAttempt?: () => Promise<void>,
  ) {
    const url = openApiUrl(path);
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
      if (upstreamStatus(response) !== 429 || attempt === maxAttempts - 1) break;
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
    if (!response || !openApiSucceeded(response))
      throw new FeishuError(
        response ? responseFailure(response) : 'temporary_failure',
        response && upstreamStatus(response),
      );
    const parsed = schema.safeParse(response.data);
    if (!parsed.success) throw new FeishuError('temporary_failure');
    return parsed.data;
  }

  return {
    ...createFeishuOAuth(config, officeLearningPath, scopes, send, {
      classify: responseFailure,
      requireEnvelope: true,
      error: (reason, context) =>
        new FeishuError(
          reason,
          context?.operation === 'token' ? upstreamStatus(context.response) : undefined,
        ),
    }),
    api,
    identity: (token, signal) =>
      api(token, userInfoPath, userInfoSchema, undefined, undefined, signal),
  };
}
