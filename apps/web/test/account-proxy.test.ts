import { describe, expect, it } from 'bun:test';
import type { NextRequest } from 'next/server';
import { GET, POST, PUT } from '../src/app/api/[...path]/route';

async function withFetch<T>(
  impl: (input: RequestInfo | URL, init?: RequestInit) => Response | Promise<Response>,
  run: () => Promise<T>,
): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(impl, { preconnect: original.preconnect }) as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

describe('account proxy security and response boundaries', () => {
  it('preserves Cookie, actual Origin, proxy IP headers, retry-after and multi Set-Cookie with no-store', async () => {
    let seen: Record<string, string | null> | undefined;
    const body = '{"current_password":" password ","new_password":" new password "}';
    await withFetch(
      async (_url, init) => {
        const h = new Headers(init?.headers);
        seen = {
          origin: h.get('origin'),
          forwardedFor: h.get('x-forwarded-for'),
          forwarded: h.get('forwarded'),
          connectingIp: h.get('cf-connecting-ip'),
          cookie: h.get('cookie'),
          body: await new Response(init?.body).text(),
        };
        const out = new Headers({ 'cache-control': 'public', 'retry-after': '12' });
        out.append('set-cookie', 'session=first; Path=/; HttpOnly');
        out.append('set-cookie', 'csrf=second; Path=/; SameSite=Lax');
        return new Response('result', { status: 429, headers: out });
      },
      async () => {
        const res = await POST(
          new Request('http://web.test/api/v1/auth/password/change', {
            method: 'POST',
            headers: {
              origin: 'http://actual-origin.test',
              cookie: 'session=old; csrf=old',
              'x-forwarded-for': '198.51.100.8, 192.0.2.4',
              forwarded: 'for=198.51.100.8;proto=https',
              'cf-connecting-ip': '198.51.100.8',
              'content-type': 'application/json',
            },
            body,
          }) as NextRequest,
          { params: Promise.resolve({ path: ['v1', 'auth', 'password', 'change'] }) },
        );
        expect([
          res.status,
          await res.text(),
          res.headers.get('cache-control'),
          res.headers.get('retry-after'),
        ]).toEqual([429, 'result', 'no-store', '12']);
        expect(res.headers.getSetCookie()).toEqual([
          'session=first; Path=/; HttpOnly',
          'csrf=second; Path=/; SameSite=Lax',
        ]);
        expect(seen).toEqual({
          origin: 'http://actual-origin.test',
          forwardedFor: '198.51.100.8, 192.0.2.4',
          forwarded: 'for=198.51.100.8;proto=https',
          connectingIp: '198.51.100.8',
          cookie: 'session=old; csrf=old',
          body,
        });
      },
    );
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
    'scopes signature and cookie forwarding to billing path (%s)',
    async (path, webhook) => {
      const body = '{\n  "label": "测试", "n": 1.0 \n}\n';
      const request = new Request(`http://web.test/api/${path}`, {
        method: 'POST',
        headers: {
          'stripe-signature': 't=123,v1=synthetic',
          'content-type': 'application/json',
          cookie: 'session=current',
          'x-csrf-token': 'csrf',
          'x-forwarded-for': '198.51.100.8, 192.0.2.4',
          'x-unrecognized': 'not-allowed',
        },
        body,
      });
      const rawBody = request.body;
      await withFetch(
        async (url, init) => {
          const h = new Headers(init?.headers);
          expect(new URL(String(url)).pathname).toBe(`/api/${path}`);
          expect(h.get('stripe-signature')).toBe(webhook ? 't=123,v1=synthetic' : null);
          expect(h.get('cookie')).toBe(webhook ? null : 'session=current');
          expect(h.get('x-unrecognized')).toBeNull();
          expect(init?.body === rawBody).toBe(true);
          expect(await new Response(init?.body).text()).toBe(body);
          return new Response(null, { status: 204 });
        },
        async () => {
          const res = await POST(request as NextRequest, {
            params: Promise.resolve({ path: path.split('/') }),
          });
          expect(res.status).toBe(204);
        },
      );
    },
  );

  it('never synthesizes missing Origin and keeps GET bodyless and no-store', async () => {
    await withFetch(
      async (_url, init) => {
        expect([new Headers(init?.headers).get('origin'), init?.method, init?.body]).toEqual([
          null,
          'GET',
          undefined,
        ]);
        return new Response(null, { status: 204 });
      },
      async () => {
        const res = await GET(new Request('http://web.test/api/v1/auth/account') as NextRequest, {
          params: Promise.resolve({ path: ['v1', 'auth', 'account'] }),
        });
        expect([res.status, res.headers.get('cache-control')]).toEqual([204, 'no-store']);
      },
    );
  });

  it.each([
    ['GET', GET, ['v1', 'oversight'], 200, undefined],
    ['POST', POST, ['v1', 'oversight', 'background-pause'], 422, '{"action":"until-tomorrow"}'],
    ['GET', GET, ['v1', 'standing-tasks', 'task', 'runs'], 200, undefined],
    ['POST', POST, ['v1', 'standing-tasks', 'task', 'edit'], 422, '{"revision":1}'],
    [
      'PUT',
      PUT,
      ['v1', 'admin', 'search-budget'],
      200,
      '{"personalDailyLimit":12,"freeDailyCalls":50,"paidDailyBudgetFen":123}',
    ],
  ] as const)(
    'forwards session/CSRF and forces no-store for %s (%#)',
    async (method, handler, path, status, body) => {
      const payload = JSON.stringify({ request_id: 'proxy-test', data: null });
      await withFetch(
        async (url, init) => {
          const h = new Headers(init?.headers);
          expect(new URL(String(url)).pathname).toBe(`/api/${path.join('/')}`);
          expect([init?.method, init?.cache, h.get('cookie')]).toEqual([
            method,
            'no-store',
            'session=current',
          ]);
          if (body !== undefined) {
            expect(h.get('x-csrf-token')).toBe('csrf');
            expect(await new Response(init?.body).text()).toBe(body);
          } else {
            expect(init?.body).toBeUndefined();
          }
          return new Response(payload, {
            status,
            headers: { 'cache-control': 'public, max-age=60', 'x-request-id': 'proxy-test' },
          });
        },
        async () => {
          const res = await handler(
            new Request(`http://web.test/api/${path.join('/')}`, {
              method,
              headers: {
                cookie: 'session=current',
                'x-csrf-token': 'csrf',
                origin: 'http://web.test',
                ...(body ? { 'content-type': 'application/json' } : {}),
              },
              body,
            }) as NextRequest,
            { params: Promise.resolve({ path: [...path] }) },
          );
          expect([
            res.status,
            res.headers.get('cache-control'),
            res.headers.get('x-request-id'),
            await res.text(),
          ]).toEqual([status, 'no-store', 'proxy-test', payload]);
        },
      );
    },
  );

  it('injects ALONG_LOCAL_MODEL_PROXY_TOKEN only on scoped POST routes and never trusts client header', async () => {
    const originalToken = process.env.ALONG_LOCAL_MODEL_PROXY_TOKEN;
    const token = 'a'.repeat(64);
    process.env.ALONG_LOCAL_MODEL_PROXY_TOKEN = token;
    const seen: Array<[string, string | null]> = [];
    const cases: Array<[string[], boolean, 'GET' | 'POST']> = [
      [['v1', 'model-selection', 'actions', 'set-default'], true, 'POST'],
      [['v1', 'model-providers', 'provider-id'], true, 'POST'],
      [['v1', 'model-selection', 'actions', 'set-default', 'other'], false, 'POST'],
      [['v1', 'auth', 'account'], false, 'POST'],
      [['v1', 'office', 'tencent-docs'], false, 'GET'],
      [['v1', 'office', 'tencent-docs', 'connect'], true, 'POST'],
      [['v1', 'office', 'tencent-docs', 'connect'], false, 'GET'],
      [['v1', 'office', 'tencent-docs', 'spaces'], true, 'POST'],
      [['v1', 'office', 'tencent-docs', 'spaces'], false, 'GET'],
      [['v1', 'office', 'tencent-docs', 'spaces', 'extra'], false, 'POST'],
      [['v1', 'office', 'tencent-docs', 'create'], false, 'POST'],
      [['v1', 'connectors', 'email'], true, 'POST'],
      [['v1', 'connectors', 'email'], false, 'GET'],
      [['v1', 'connectors', 'email', 'probe'], true, 'POST'],
      [['v1', 'connectors', 'email', 'conn-1', 'update'], true, 'POST'],
      [['v1', 'connectors', 'email', 'conn-1', 'disconnect'], false, 'POST'],
    ];
    try {
      await withFetch(
        async (url, init) => {
          seen.push([
            new URL(String(url)).pathname,
            new Headers(init?.headers).get('x-along-local-model-proxy'),
          ]);
          return new Response('saved', {
            status: 200,
            headers: { 'cache-control': 'public', 'x-along-local-model-proxy': token },
          });
        },
        async () => {
          for (const [path, , method] of cases) {
            const res = await (method === 'GET' ? GET : POST)(
              new Request(`http://web.test/api/${path.join('/')}`, {
                method,
                headers: {
                  'content-type': 'application/json',
                  'x-csrf-token': 'csrf',
                  'x-along-local-model-proxy': 'spoofed',
                },
                body: method === 'GET' ? undefined : '{"selection":null}',
              }) as NextRequest,
              { params: Promise.resolve({ path }) },
            );
            expect(res.headers.get('x-along-local-model-proxy')).toBeNull();
            if (path[2] === 'tencent-docs' || path[2] === 'email')
              expect(res.headers.get('cache-control')).toBe('no-store');
          }
          expect(seen).toEqual(
            cases.map(([p, expectToken]) => [`/api/${p.join('/')}`, expectToken ? token : null]),
          );

          delete process.env.ALONG_LOCAL_MODEL_PROXY_TOKEN;
          await POST(
            new Request('http://web.test/api/v1/model-selection/actions/set-default', {
              method: 'POST',
              headers: { 'x-along-local-model-proxy': 'spoofed' },
              body: '{}',
            }) as NextRequest,
            {
              params: Promise.resolve({
                path: ['v1', 'model-selection', 'actions', 'set-default'],
              }),
            },
          );
          expect(seen.at(-1)?.[1]).toBeNull();
        },
      );
    } finally {
      if (originalToken === undefined) delete process.env.ALONG_LOCAL_MODEL_PROXY_TOKEN;
      else process.env.ALONG_LOCAL_MODEL_PROXY_TOKEN = originalToken;
    }
  });

  it('passes upstream SSE streams through without re-wrapping and propagates cancel and mid-handshake abort', async () => {
    const path = ['v1', 'conversations', 'c1', 'runs', 'r1', 'events'];
    let cancelReason: unknown;
    const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(c) {
        c.enqueue(new TextEncoder().encode('data: frame-1\n\n'));
      },
      cancel(r) {
        cancelReason = r;
      },
    });
    await withFetch(
      async () =>
        new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      async () => {
        const res = await GET(new Request(`http://web.test/api/${path.join('/')}`) as NextRequest, {
          params: Promise.resolve({ path }),
        });
        expect(res.body).toBe(stream);
        const reader = res.body!.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: frame-1\n\n');
        await reader.cancel('downstream closed');
        expect(cancelReason).toBe('downstream closed');
      },
    );

    let abortReason: unknown;
    const controller = new AbortController();
    const abortedStream = new ReadableStream<Uint8Array<ArrayBuffer>>({
      cancel(r) {
        abortReason = r;
      },
    });
    await withFetch(
      async () => {
        controller.abort('mid-handshake abort');
        return new Response(abortedStream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
      async () => {
        await expect(
          GET(
            new Request(`http://web.test/api/${path.join('/')}`, {
              signal: controller.signal,
            }) as NextRequest,
            {
              params: Promise.resolve({ path }),
            },
          ),
        ).rejects.toBe('mid-handshake abort');
        expect(abortReason).toBe('mid-handshake abort');
      },
    );
  });
});
