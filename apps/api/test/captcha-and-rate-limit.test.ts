import { describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import {
  createNoopCaptchaVerifier,
  createTurnstileCaptchaVerifier,
} from '../src/features/identity/security/captcha.js';
import { createApp } from '../src/http/app.js';
import { resolveApiRateLimitPolicy } from '../src/platform/rate-limit/api-rate-limit.js';

describe('human verification', () => {
  test('only an explicit provider success passes, using the client IP and form token', async () => {
    expect(await createNoopCaptchaVerifier().verify(null, null)).toEqual({ ok: true });
    let submitted: RequestInit | undefined;
    let endpoint = '';
    const verifier = createTurnstileCaptchaVerifier({
      secretKey: 'fixture',
      fetchImpl: async (url, init) => {
        submitted = init;
        endpoint = url;
        return Response.json({ success: true });
      },
    });
    expect((await verifier.verify(null, null)).ok).toBe(false);
    expect(submitted).toBeUndefined();
    expect((await verifier.verify('testing', '192.0.2.1')).ok).toBe(true);
    expect(endpoint).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify');
    expect(submitted?.method).toBe('POST');
    expect(Object.fromEntries(new URLSearchParams(String(submitted?.body)))).toEqual({
      secret: 'fixture',
      response: 'testing',
      remoteip: '192.0.2.1',
    });
    for (const fetchImpl of [
      async () => Response.json({ success: false }),
      async () => Response.json({ success: 'true' }),
      async () => Response.json({ success: true }, { status: 503 }),
      async () => {
        throw new Error('offline');
      },
    ]) {
      const failed = createTurnstileCaptchaVerifier({ secretKey: 'fixture', fetchImpl });
      expect((await failed.verify('testing', null)).ok).toBe(false);
    }
  });
  test('aborts the provider request and fails closed on timeout', async () => {
    let aborted = false;
    const verifier = createTurnstileCaptchaVerifier({
      secretKey: 'fixture',
      fetchImpl: (_, init) => {
        const { promise, reject } = Promise.withResolvers<Response>();
        init.signal?.addEventListener(
          'abort',
          () => {
            aborted = true;
            reject(init.signal?.reason);
          },
          { once: true },
        );
        return promise;
      },
    });
    expect((await verifier.verify('testing', null)).ok).toBe(false);
    expect(aborted).toBe(true);
  }, 8000);
});

test('fixed-window policies match exact anonymous paths and share owner buckets across resource ids', () => {
  for (const [suffix, dimension, limit, windowSeconds] of [
    ['auth/sign-up', 'ip', 10, 3600],
    ['auth/sign-up/verify', 'ip', 20, 900],
    ['auth/initialize', 'ip', 10, 900],
    ['auth/claim', 'ip', 10, 900],
    ['auth/extension-tokens', 'owner', 10, 900],
    ['conversations/messages', 'owner', 30, 60],
    ['conversations/id/messages', 'owner', 30, 60],
    ['model-providers/id/actions/probe', 'owner', 30, 60],
    ['office/feishu/bot/scan', 'owner', 30, 60],
    ['connectors/email/probe', 'owner', 30, 60],
    ['bots', 'owner', 120, 60],
    ['office-other', 'owner', 120, 60],
  ] as const) {
    expect(resolveApiRateLimitPolicy('POST', `/api/v1/${suffix}`)).toMatchObject({
      dimension,
      limit,
      windowSeconds,
    });
    expect(resolveApiRateLimitPolicy('GET', `/api/v1/${suffix}`)).toBeNull();
  }
  expect(resolveApiRateLimitPolicy('POST', '/api/v1/auth/sign-in')).toBeNull();
  expect(resolveApiRateLimitPolicy('POST', '/api/v1/conversations/a/messages')?.scope).toBe(
    resolveApiRateLimitPolicy('POST', '/api/v1/conversations/b/messages')?.scope,
  );
  for (const method of ['PATCH', 'PUT', 'DELETE'])
    expect(resolveApiRateLimitPolicy(method, '/api/v1/skills/x')?.limit).toBe(120);
});

test('owner quota follows auth and CSRF, maps 429 to Retry-After before JSON parsing', async () => {
  const charges: Buffer[] = [];
  const pool = {
    connect: async () => ({
      query: async (_sql: string, [, digest]: [string, Buffer]) => {
        charges.push(digest);
        return { rows: [{ count: 31, retry_after_seconds: 17 }] };
      },
      release: () => undefined,
    }),
  } as unknown as Pool;
  let sessionId: string | null = 'session';
  const app = createApp({
    pool,
    apiRateLimitEnabled: true,
    apiRateLimitKey: randomBytes(32),
    resolveActor: async () => ({ ownerId: 'owner', sessionId, displayName: 'A', timezoneId: null }),
  });
  const send = () =>
    app.handle(
      new Request('http://localhost/api/v1/conversations/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: 'invalid',
      }),
    );
  expect((await send()).status).toBe(403);
  expect(charges).toEqual([]);
  sessionId = null;
  const response = await send();
  expect(response.status).toBe(429);
  expect(response.headers.get('retry-after')).toBe('17');
  expect(await response.json()).toMatchObject({
    error: { code: 'RATE_LIMITED', details: { retry_after_seconds: 17 } },
  });
  expect(charges).toHaveLength(1);
  expect(charges[0]).toHaveLength(32);
});
