import { expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { createApp } from '../src/http/app.js';
import { attachConnection } from '../src/http/transport/metadata.js';

const origin = process.env.APP_ORIGIN ?? 'http://localhost:3000';
const input = { email: 'Test@example.test', password: 'original password', captcha_token: 'pass' };
const token = 'A'.repeat(43);
function post(body: unknown, path = 'sign-up', from = origin) {
  const request = new Request(`${origin}/api/v1/auth/${path}`, {
    method: 'POST',
    headers: { origin: from, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  attachConnection(request, {
    remoteAddress: '198.51.100.1',
    localAddress: '127.0.0.1',
    encrypted: true,
  });
  return request;
}

test('invite-only denies signup and verification without parsing credentials or reaching storage', async () => {
  const app = createApp({ pool: null, registrationMode: 'invite_only' });
  for (const path of ['sign-up', 'sign-up/verify']) {
    const response = await app.handle(post({}, path));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: 'FORBIDDEN', details: { reason: 'REGISTRATION_CLOSED' } },
    });
  }
});

test('open Turnstile registration cannot start without its secret', () => {
  const previous = { provider: process.env.CAPTCHA_PROVIDER, key: process.env.CAPTCHA_SECRET_KEY };
  try {
    process.env.CAPTCHA_PROVIDER = 'turnstile';
    delete process.env.CAPTCHA_SECRET_KEY;
    expect(() => createApp({ pool: null, registrationMode: 'open' })).toThrow('CAPTCHA_SECRET_KEY');
  } finally {
    if (previous.provider === undefined) delete process.env.CAPTCHA_PROVIDER;
    else process.env.CAPTCHA_PROVIDER = previous.provider;
    if (previous.key === undefined) delete process.env.CAPTCHA_SECRET_KEY;
    else process.env.CAPTCHA_SECRET_KEY = previous.key;
  }
});

test('open signup checks origin, IP, captcha and normalized email before creating; verify charges IP and token', async () => {
  const events: string[] = [];
  const digests: Buffer[] = [];
  const pool = {
    connect: async () => ({
      query: async (_sql: string, [scope, digest]: [string, Buffer]) => {
        events.push(scope);
        digests.push(digest);
        return { rows: [{ count: 1, retry_after_seconds: 1 }] };
      },
      release: () => undefined,
    }),
  } as unknown as Pool;
  const app = createApp({
    pool,
    registrationMode: 'open',
    apiRateLimitEnabled: true,
    apiRateLimitKey: randomBytes(32),
    captchaVerifier: {
      verify: async (value, ip) => {
        events.push(`captcha:${ip}`);
        return { ok: value === 'pass' };
      },
    },
    signupService: {
      register: async (data) => {
        events.push(`register:${data.email}`);
      },
      verify: async (value) => {
        if (value === token) events.push('verified');
      },
    },
  });
  expect((await app.handle(post(input, 'sign-up', 'https://other.test'))).status).toBe(403);
  expect((await app.handle(post({ token }, 'sign-up/verify', 'https://other.test'))).status).toBe(
    403,
  );
  expect(events).toEqual([]);
  for (const invalid of [
    { password: 'x'.repeat(7) },
    { password: 'x'.repeat(129) },
    { email: 'invalid' },
    { display_name: ' ' },
    { owner_id: 'invalid' },
  ])
    expect((await app.handle(post({ ...input, ...invalid }))).status).toBe(400);
  expect(events).toEqual(Array(5).fill('auth:sign-up'));
  events.length = 0;
  expect((await app.handle(post({ ...input, captcha_token: 'reject' }))).status).toBe(403);
  expect(events).toEqual(['auth:sign-up', 'captcha:198.51.100.1']);
  events.length = 0;
  const accepted = await app.handle(post(input));
  expect(accepted.status).toBe(202);
  expect(await accepted.json()).toMatchObject({ data: { accepted: true } });
  expect(events).toEqual([
    'auth:sign-up',
    'captcha:198.51.100.1',
    'signup:email',
    'register:Test@example.test',
  ]);
  const digest = digests.at(-1);
  expect(
    (await app.handle(post({ ...input, email: ' test@example.test ', password: 'x'.repeat(128) })))
      .status,
  ).toBe(202);
  expect(digests.at(-1)).toEqual(digest);
  events.length = 0;
  const verified = await app.handle(post({ token }, 'sign-up/verify'));
  expect(verified.status).toBe(200);
  expect(await verified.json()).toMatchObject({ data: { verified: true } });
  expect(events).toEqual(['auth:sign-up/verify', 'signup:token', 'verified']);
});
