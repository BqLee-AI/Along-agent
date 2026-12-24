import { afterEach, describe, expect, it } from 'bun:test';
import { NextRequest } from 'next/server';
import { GET, POST } from '../src/app/api/[...path]/route';

const prevToken = process.env.ALONG_LOCAL_MODEL_PROXY_TOKEN;
const prevFetch = globalThis.fetch;

afterEach(() => {
  if (prevToken === undefined) delete process.env.ALONG_LOCAL_MODEL_PROXY_TOKEN;
  else process.env.ALONG_LOCAL_MODEL_PROXY_TOKEN = prevToken;
  globalThis.fetch = prevFetch;
});

describe('Next.js same-origin proxy allowlist for connector write routes (P1-05)', () => {
  it('forwards local model proxy token only for exact SMTP credential POST routes', async () => {
    process.env.ALONG_LOCAL_MODEL_PROXY_TOKEN = 'loopback-secret';
    const captured: Array<{ path: string; token: string | null }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);
      captured.push({
        path: new URL(url).pathname,
        token: headers.get('x-along-local-model-proxy'),
      });
      return new Response('{}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const id = '22222222-2222-4222-8222-222222222222';
    const makePost = (path: string[]) =>
      POST(
        new NextRequest(`http://localhost:3100/api/${path.join('/')}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        }),
        { params: Promise.resolve({ path }) },
      );

    await makePost(['v1', 'connectors', 'email', id, 'write']);
    await makePost(['v1', 'connectors', 'email', id, 'write', 'probe']);
    await makePost(['v1', 'connectors', 'email', id, 'write', 'revoke']);
    await makePost(['v1', 'office', 'write', 'authorize']);

    expect(captured).toEqual([
      { path: `/api/v1/connectors/email/${id}/write`, token: 'loopback-secret' },
      { path: `/api/v1/connectors/email/${id}/write/probe`, token: 'loopback-secret' },
      { path: `/api/v1/connectors/email/${id}/write/revoke`, token: null },
      { path: '/api/v1/office/write/authorize', token: null },
    ]);
  });

  it('forwards 303 Location only to /connectors? with no-referrer and no-store for office write callback', async () => {
    process.env.ALONG_LOCAL_MODEL_PROXY_TOKEN = 'loopback-secret';
    let nextLocation = '/connectors?app=feishu&office_write_oauth=connected';
    globalThis.fetch = (async () =>
      new Response(null, {
        status: 303,
        headers: { location: nextLocation },
      })) as unknown as typeof fetch;

    const safeRes = await GET(
      new NextRequest('http://localhost:3100/api/v1/office/write/callback?code=abc&state=xyz'),
      { params: Promise.resolve({ path: ['v1', 'office', 'write', 'callback'] }) },
    );
    expect(safeRes.status).toBe(303);
    expect(safeRes.headers.get('location')).toBe(
      '/connectors?app=feishu&office_write_oauth=connected',
    );
    expect(safeRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(safeRes.headers.get('cache-control')).toBe('no-store');

    nextLocation = 'https://evil.example/steal';
    const blockedRes = await GET(
      new NextRequest('http://localhost:3100/api/v1/office/write/callback?code=abc&state=xyz'),
      { params: Promise.resolve({ path: ['v1', 'office', 'write', 'callback'] }) },
    );
    expect(blockedRes.status).toBe(303);
    expect(blockedRes.headers.get('location')).toBeNull();
    expect(blockedRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(blockedRes.headers.get('cache-control')).toBe('no-store');
  });
});
