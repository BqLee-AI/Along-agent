import { describe, expect, it } from 'bun:test';
import type { NextRequest } from 'next/server';
import { GET, POST, PUT } from '../src/app/api/[...path]/route';

describe('account proxy security and response boundaries', () => {
  it('preserves every Cookie, actual Origin, proxy IP headers and retry metadata', async () => {
    const original = globalThis.fetch;
    const observations: Array<{
      origin: string | null;
      forwardedFor: string | null;
      forwarded: string | null;
      connectingIp: string | null;
      cookie: string | null;
      body: string;
    }> = [];
    globalThis.fetch = (async (_url, init) => {
      const headers = new Headers(init?.headers);
      const body = await new Response(init?.body).text();
      observations.push({
        origin: headers.get('origin'),
        forwardedFor: headers.get('x-forwarded-for'),
        forwarded: headers.get('forwarded'),
        connectingIp: headers.get('cf-connecting-ip'),
        cookie: headers.get('cookie'),
        body,
      });
      const result = new Headers({ 'cache-control': 'public', 'retry-after': '12' });
      result.append('set-cookie', 'session=first; Path=/; HttpOnly');
      result.append('set-cookie', 'csrf=second; Path=/; SameSite=Lax');
      return new Response('result', { status: 429, headers: result });
    }) as typeof fetch;
    try {
      const request = new Request('http://web.test/api/v1/auth/password/change', {
        method: 'POST',
        headers: {
          origin: 'http://actual-origin.test',
          cookie: 'session=old; csrf=old',
          'x-forwarded-for': '198.51.100.8, 192.0.2.4',
          forwarded: 'for=198.51.100.8;proto=https',
          'cf-connecting-ip': '198.51.100.8',
          'content-type': 'application/json',
        },
        body: '{"current_password":" password ","new_password":" new password "}',
      });
      const result = await POST(request as NextRequest, {
        params: Promise.resolve({ path: ['v1', 'auth', 'password', 'change'] }),
      });
      expect(await result.text()).toBe('result');
      expect(observations).toEqual([
        {
          origin: 'http://actual-origin.test',
          forwardedFor: '198.51.100.8, 192.0.2.4',
          forwarded: 'for=198.51.100.8;proto=https',
          connectingIp: '198.51.100.8',
          cookie: 'session=old; csrf=old',
          body: '{"current_password":" password ","new_password":" new password "}',
        },
      ]);
      expect(result.status).toBe(429);
      expect(result.headers.get('cache-control')).toBe('no-store');
      expect(result.headers.get('retry-after')).toBe('12');
      expect(result.headers.getSetCookie()).toEqual([
        'session=first; Path=/; HttpOnly',
        'csrf=second; Path=/; SameSite=Lax',
      ]);
    } finally {
      globalThis.fetch = original;
    }
  });
  it.each([
    ['v1/webhooks/billing/stripe', true],
    ['v1/webhooks/billing/other', true],
    ['v1/webhooks/billing', false],
    ['v1/webhooks/billing-extra/stripe', false],
    ['v1/webhooks/stripe', false],
    ['v2/webhooks/billing/stripe', false],
    ['v1/billing/checkout', false],
  ] as const)(
    'scopes signature and cookie forwarding to the exact billing path (%s)',
    async (path, webhook) => {
      const original = globalThis.fetch;
      const body = '{\n  "label": "测试", "n": 1.0 \n}\n';
      const request = new Request(`http://web.test/api/${path}`, {
        method: 'POST',
        headers: {
          'stripe-signature': 't=123,v1=synthetic',
          'content-type': 'application/json',
          cookie: 'session=current',
          'x-csrf-token': 'csrf',
          'x-forwarded-for': '198.51.100.8, 192.0.2.4',
          forwarded: 'for=198.51.100.8;proto=https',
          'cf-connecting-ip': '198.51.100.8',
          'x-unrecognized': 'not-allowed',
        },
        body,
      });
      const requestBody = request.body;
      const observations: Array<{ path: string; headers: Headers; body: string; raw: boolean }> =
        [];
      globalThis.fetch = (async (url, init) => {
        observations.push({
          path: new URL(String(url)).pathname,
          headers: new Headers(init?.headers),
          body: await new Response(init?.body).text(),
          raw: init?.body === requestBody,
        });
        return new Response(null, { status: 204 });
      }) as typeof fetch;
      try {
        const response = await POST(request as NextRequest, {
          params: Promise.resolve({ path: path.split('/') }),
        });
        expect(response.status).toBe(204);
        expect(observations).toHaveLength(1);
        const seen = observations[0]!;
        expect(seen.path).toBe(`/api/${path}`);
        expect(seen.headers.get('stripe-signature')).toBe(webhook ? 't=123,v1=synthetic' : null);
        expect(seen.headers.get('cookie')).toBe(webhook ? null : 'session=current');
        expect(seen.headers.get('content-type')).toBe('application/json');
        expect(seen.headers.get('x-csrf-token')).toBe('csrf');
        expect(seen.headers.get('x-forwarded-for')).toBe('198.51.100.8, 192.0.2.4');
        expect(seen.headers.get('forwarded')).toBe('for=198.51.100.8;proto=https');
        expect(seen.headers.get('cf-connecting-ip')).toBe('198.51.100.8');
        expect(seen.headers.get('x-unrecognized')).toBeNull();
        expect(seen.raw).toBe(true);
        expect(seen.body).toBe(body);
      } finally {
        globalThis.fetch = original;
      }
    },
  );

  it('never synthesizes missing Origin and keeps GET bodyless and no-store', async () => {
    const original = globalThis.fetch;
    const observations: Array<{
      origin: string | null;
      method: string | undefined;
      body: BodyInit | null | undefined;
    }> = [];
    globalThis.fetch = (async (_url, init) => {
      observations.push({
        origin: new Headers(init?.headers).get('origin'),
        method: init?.method,
        body: init?.body,
      });
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    try {
      const result = await GET(new Request('http://web.test/api/v1/auth/account') as NextRequest, {
        params: Promise.resolve({ path: ['v1', 'auth', 'account'] }),
      });
      expect(observations).toEqual([{ origin: null, method: 'GET', body: undefined }]);
      expect(result.headers.get('cache-control')).toBe('no-store');
      expect(result.status).toBe(204);
    } finally {
      globalThis.fetch = original;
    }
  });
  it.each([
    ['GET', GET, ['v1', 'oversight'], 200, undefined],
    ['POST', POST, ['v1', 'oversight', 'background-pause'], 422, '{"action":"until-tomorrow"}'],
    ['GET', GET, ['v1', 'standing-tasks', 'task', 'runs'], 200, undefined],
    ['GET', GET, ['v1', 'standing-tasks', 'task', 'runs', 'run', 'draft'], 200, undefined],
    ['POST', POST, ['v1', 'standing-tasks', 'task', 'edit'], 422, '{"revision":1}'],
  ] as const)('forces no-store for %s (%#)', async (method, handler, path, status, body) => {
    const original = globalThis.fetch;
    const publicResponse = JSON.stringify({ request_id: 'oversight-test', data: null });
    globalThis.fetch = (async (url, init) => {
      expect(new URL(String(url)).pathname).toBe(`/api/${path.join('/')}`);
      expect(init?.method).toBe(method);
      expect(init?.cache).toBe('no-store');
      const headers = new Headers(init?.headers);
      expect(headers.get('cookie')).toBe('session=current');
      if (body !== undefined) {
        expect(headers.get('x-csrf-token')).toBe('csrf');
        expect(await new Response(init?.body).text()).toBe(body);
      } else {
        expect(init?.body).toBeUndefined();
      }
      return new Response(publicResponse, {
        status,
        headers: { 'cache-control': 'public, max-age=60', 'x-request-id': 'oversight-test' },
      });
    }) as typeof fetch;
    try {
      const response = await handler(
        new Request(`http://web.test/api/${path.join('/')}`, {
          method,
          headers: { cookie: 'session=current', 'x-csrf-token': 'csrf' },
          body,
        }) as NextRequest,
        { params: Promise.resolve({ path: [...path] }) },
      );
      expect(response.status).toBe(status);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('x-request-id')).toBe('oversight-test');
      expect(await response.text()).toBe(publicResponse);
    } finally {
      globalThis.fetch = original;
    }
  });

  it('forwards search budget updates with the session and CSRF token and forces no-store', async () => {
    const original = globalThis.fetch;
    const body = '{"personalDailyLimit":12,"freeDailyCalls":50,"paidDailyBudgetFen":123}';
    globalThis.fetch = (async (url, init) => {
      expect(new URL(String(url)).pathname).toBe('/api/v1/admin/search-budget');
      expect(init?.method).toBe('PUT');
      const headers = new Headers(init?.headers);
      expect(headers.get('cookie')).toBe('session=current');
      expect(headers.get('x-csrf-token')).toBe('csrf');
      expect(headers.get('origin')).toBe('http://web.test');
      expect(await new Response(init?.body).text()).toBe(body);
      return Response.json({ saved: true }, { headers: { 'cache-control': 'public' } });
    }) as typeof fetch;
    try {
      const result = await PUT(
        new Request('http://web.test/api/v1/admin/search-budget', {
          method: 'PUT',
          headers: {
            cookie: 'session=current',
            'x-csrf-token': 'csrf',
            origin: 'http://web.test',
            'content-type': 'application/json',
          },
          body,
        }) as NextRequest,
        { params: Promise.resolve({ path: ['v1', 'admin', 'search-budget'] }) },
      );
      expect(result.status).toBe(200);
      expect(result.headers.get('cache-control')).toBe('no-store');
      expect(await result.json()).toEqual({ saved: true });
    } finally {
      globalThis.fetch = original;
    }
  });
  it('injects only the server capability for the scoped routes and never trusts the client header', async () => {
    const originalFetch = globalThis.fetch;
    const originalToken = process.env.ALONG_LOCAL_MODEL_PROXY_TOKEN;
    const token = 'a'.repeat(64);
    const observations: Array<{
      path: string;
      token: string | null;
      csrf: string | null;
      body: string;
    }> = [];
    process.env.ALONG_LOCAL_MODEL_PROXY_TOKEN = token;
    globalThis.fetch = (async (url, init) => {
      const headers = new Headers(init?.headers);
      observations.push({
        path: new URL(url.toString()).pathname,
        token: headers.get('x-along-local-model-proxy'),
        csrf: headers.get('x-csrf-token'),
        body: await new Response(init?.body).text(),
      });
      return new Response('saved', {
        status: 200,
        headers: { 'cache-control': 'public', 'x-along-local-model-proxy': token },
      });
    }) as typeof fetch;
    try {
      const cases = [
        { path: ['v1', 'model-selection', 'actions', 'set-default'], token },
        { path: ['v1', 'model-providers', 'provider-id'], token },
        { path: ['v1', 'model-selection', 'actions', 'set-default', 'other'], token: null },
        { path: ['v1', 'auth', 'account'], token: null },
        { path: ['v1', 'office', 'tencent-docs'], token: null, method: 'GET' },
        { path: ['v1', 'office', 'tencent-docs', 'connect'], token },
        { path: ['v1', 'office', 'tencent-docs', 'connect'], token: null, method: 'GET' },
        {
          path: ['v1', 'office', 'tencent-docs', 'spaces'],
          token,
          body: '{"token":"test-personal-token","page":0}',
        },
        { path: ['v1', 'office', 'tencent-docs', 'spaces'], token: null, method: 'GET' },
        { path: ['v1', 'office', 'tencent-docs', 'spaces', 'extra'], token: null },
        { path: ['v1', 'office', 'tencent-docs', 'create'], token: null },
        { path: ['v1', 'office', 'tencent-docs', 'connect', 'extra'], token: null },
        { path: ['v1', 'connectors', 'email'], token },
        { path: ['v1', 'connectors', 'email'], token: null, method: 'GET' },
        { path: ['v1', 'connectors', 'email', 'probe'], token },
        { path: ['v1', 'connectors', 'email', 'probe'], token: null, method: 'GET' },
        { path: ['v1', 'connectors', 'email', 'conn-1', 'update'], token },
        { path: ['v1', 'connectors', 'email', 'conn-1', 'update'], token: null, method: 'GET' },
        { path: ['v1', 'connectors', 'email', 'conn-1', 'disconnect'], token: null },
      ];
      for (const entry of cases) {
        const path = `/api/${entry.path.join('/')}`;
        const method = entry.method ?? 'POST';
        const response = await (method === 'GET' ? GET : POST)(
          new Request(`http://web.test${path}`, {
            method,
            headers: {
              'content-type': 'application/json',
              'x-csrf-token': 'csrf-value',
              'x-along-local-model-proxy': 'spoofed',
            },
            body: method === 'GET' ? undefined : (entry.body ?? '{"selection":null}'),
          }) as NextRequest,
          { params: Promise.resolve({ path: entry.path }) },
        );
        expect(response.status).toBe(200);
        expect(await response.text()).toBe('saved');
        expect(response.headers.get('x-along-local-model-proxy')).toBeNull();
        if (entry.path[2] === 'tencent-docs' || entry.path[2] === 'email') {
          expect(response.headers.get('cache-control')).toBe('no-store');
        }
      }
      expect(observations).toEqual(
        cases.map((entry) => ({
          path: `/api/${entry.path.join('/')}`,
          token: entry.token,
          csrf: 'csrf-value',
          body: entry.method === 'GET' ? '' : (entry.body ?? '{"selection":null}'),
        })),
      );

      delete process.env.ALONG_LOCAL_MODEL_PROXY_TOKEN;
      const response = await POST(
        new Request('http://web.test/api/v1/model-selection/actions/set-default', {
          method: 'POST',
          headers: { 'x-along-local-model-proxy': 'spoofed' },
          body: '{}',
        }) as NextRequest,
        {
          params: Promise.resolve({ path: ['v1', 'model-selection', 'actions', 'set-default'] }),
        },
      );
      expect(await response.text()).toBe('saved');
      expect(observations[observations.length - 1]?.token).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
      if (originalToken === undefined) delete process.env.ALONG_LOCAL_MODEL_PROXY_TOKEN;
      else process.env.ALONG_LOCAL_MODEL_PROXY_TOKEN = originalToken;
    }
  });

  it('passes upstream SSE streams straight through without re-wrapping and propagates cancel', async () => {
    const originalFetch = globalThis.fetch;
    let cancelReason: unknown;
    const upstreamStream = new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: frame-1\n\n'));
      },
      cancel(reason) {
        cancelReason = reason;
      },
    });
    globalThis.fetch = Object.assign(
      async () =>
        new Response(upstreamStream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
        }),
      { preconnect: originalFetch.preconnect },
    );
    try {
      const response = await GET(
        new Request('http://web.test/api/v1/conversations/c1/runs/r1/events') as NextRequest,
        {
          params: Promise.resolve({ path: ['v1', 'conversations', 'c1', 'runs', 'r1', 'events'] }),
        },
      );
      expect(response.body).toBe(upstreamStream);
      const reader = response.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: frame-1\n\n');
      await reader.cancel('downstream closed');
      expect(cancelReason).toBe('downstream closed');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('cancels the upstream stream when the request aborts as headers resolve', async () => {
    const originalFetch = globalThis.fetch;
    let cancelReason: unknown;
    const controller = new AbortController();
    const upstreamStream = new ReadableStream<Uint8Array<ArrayBuffer>>({
      cancel(reason) {
        cancelReason = reason;
      },
    });
    globalThis.fetch = Object.assign(
      async () => {
        controller.abort('mid-handshake abort');
        return new Response(upstreamStream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
      { preconnect: originalFetch.preconnect },
    );
    try {
      await expect(
        GET(
          new Request('http://web.test/api/v1/conversations/c1/runs/r1/events', {
            signal: controller.signal,
          }) as NextRequest,
          {
            params: Promise.resolve({
              path: ['v1', 'conversations', 'c1', 'runs', 'r1', 'events'],
            }),
          },
        ),
      ).rejects.toBe('mid-handshake abort');
      expect(cancelReason).toBe('mid-handshake abort');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
