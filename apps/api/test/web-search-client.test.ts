import { expect, spyOn, test } from 'bun:test';
import { searchPublicWeb, webSearchEndpoints } from '../src/agent/tools/web-search-client.js';

const endpoint = new URL('https://search.example.org/search');
const query = '公开模型发布 2026-11';

test('uses only independently configured, valid search origins', () => {
  const originalAll = process.env.WEB_SEARCH_URL;
  const originalFree = process.env.WEB_SEARCH_FREE_URL;
  const originalBaidu = process.env.WEB_SEARCH_BAIDU_URL;
  try {
    delete process.env.WEB_SEARCH_BAIDU_URL;
    delete process.env.WEB_SEARCH_FREE_URL;
    process.env.WEB_SEARCH_URL = endpoint.href;
    expect(webSearchEndpoints()).toEqual({ all: null, free: endpoint });
    process.env.WEB_SEARCH_FREE_URL = '';
    expect(webSearchEndpoints()).toEqual({ all: null, free: endpoint });
    process.env.WEB_SEARCH_FREE_URL = 'https://search.example.org/free';
    expect(webSearchEndpoints()).toEqual({ all: endpoint, free: null });
    process.env.WEB_SEARCH_FREE_URL = 'http://search.example.org/free';
    expect(webSearchEndpoints()).toEqual({ all: endpoint, free: null });
    process.env.WEB_SEARCH_FREE_URL = 'http://search.example.org.:443/free';
    expect(webSearchEndpoints()).toEqual({ all: endpoint, free: null });
    process.env.WEB_SEARCH_FREE_URL = 'http://free.example.org/search?engines=baidu';
    expect(webSearchEndpoints()).toEqual({ all: endpoint, free: null });
    process.env.WEB_SEARCH_FREE_URL = 'http://free.example.org/search';
    const free = new URL(process.env.WEB_SEARCH_FREE_URL);
    expect(webSearchEndpoints()).toEqual({ all: endpoint, free });
    delete process.env.WEB_SEARCH_URL;
    expect(webSearchEndpoints()).toEqual({ all: null, free });
    delete process.env.WEB_SEARCH_FREE_URL;
    process.env.WEB_SEARCH_BAIDU_URL = endpoint.href;
    process.env.WEB_SEARCH_URL = free.href;
    expect(webSearchEndpoints()).toEqual({ all: endpoint, free: null });
    process.env.WEB_SEARCH_FREE_URL = free.href;
    expect(webSearchEndpoints()).toEqual({ all: endpoint, free });
  } finally {
    if (originalAll === undefined) delete process.env.WEB_SEARCH_URL;
    else process.env.WEB_SEARCH_URL = originalAll;
    if (originalFree === undefined) delete process.env.WEB_SEARCH_FREE_URL;
    else process.env.WEB_SEARCH_FREE_URL = originalFree;
    if (originalBaidu === undefined) delete process.env.WEB_SEARCH_BAIDU_URL;
    else process.env.WEB_SEARCH_BAIDU_URL = originalBaidu;
  }
});

async function withSearchResponse(response: Response) {
  const fetch = spyOn(globalThis, 'fetch').mockResolvedValue(response);
  try {
    return await searchPublicWeb(endpoint, query);
  } finally {
    fetch.mockRestore();
  }
}

test('returns usable HTTPS results despite failed engines and unusable rows', async () => {
  const response = Response.json({
    query,
    results: [
      { url: 'http://example.org/cleartext', title: 'Excluded' },
      { url: 'https://user:password@example.org/private', title: 'Excluded' },
      { url: 'https://example.org:8443/nondefault-port', title: 'Excluded' },
      { url: 'https://example.org/missing-title' },
      {
        url: 'https://example.org/release#details',
        title: 'Release',
        engine: 'brave',
        content: null,
      },
      { url: 'https://example.org/release#duplicate', title: 'Duplicate' },
      { url: 'https://example.org/notes', title: 'Notes', content: 'Official release notes' },
    ],
    unresponsive_engines: [
      ['duckduckgo', 'Suspended: CAPTCHA'],
      ['bing', 'timeout'],
    ],
  });
  const fetch = spyOn(globalThis, 'fetch').mockResolvedValue(response);
  try {
    expect(await searchPublicWeb(endpoint, query)).toEqual({
      status: 'ok',
      results: [
        { url: 'https://example.org/release', title: 'Release', snippet: '' },
        { url: 'https://example.org/notes', title: 'Notes', snippet: 'Official release notes' },
      ],
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, options] = fetch.mock.calls[0]!;
    expect(url).toBe(endpoint);
    expect(options).toMatchObject({ method: 'POST', redirect: 'error' });
    expect([...new Headers(options?.headers)]).toEqual([['accept', 'application/json']]);
    const body = options?.body;
    if (!(body instanceof URLSearchParams)) throw new Error('expected a form-encoded request');
    expect([...body]).toEqual([
      ['q', query],
      ['format', 'json'],
      ['locale', 'en'],
    ]);
  } finally {
    fetch.mockRestore();
  }
});

test.each([
  ['CAPTCHA'],
  ['Suspended: CAPTCHA'],
  ['too many requests'],
  ['Suspended: too many requests'],
])(
  'reports an engine challenge or rate limit (%s) when there are no usable results',
  async (reason) => {
    expect(
      await withSearchResponse(
        Response.json({
          results: [{ url: 'http://example.org/cleartext', title: 'Excluded' }],
          unresponsive_engines: [
            ['private-engine-a', reason],
            ['private-engine-b', 'timeout'],
          ],
        }),
      ),
    ).toEqual({ status: 'blocked' });
  },
);

test('reports ordinary engine failures without echoing diagnostics', async () => {
  expect(
    await withSearchResponse(
      Response.json({
        results: [],
        unresponsive_engines: [
          ['private-engine-a', 'timeout'],
          ['private-engine-b', 'server API error'],
        ],
      }),
    ),
  ).toEqual({ status: 'unavailable' });
});

test('reports a clean empty response as success', async () => {
  expect(
    await withSearchResponse(Response.json({ results: [], unresponsive_engines: [] })),
  ).toEqual({ status: 'ok', results: [] });
  expect(await withSearchResponse(Response.json({ results: [] }))).toEqual({
    status: 'ok',
    results: [],
  });
});

test('reports unusable rows and malformed diagnostics as unavailable', async () => {
  expect(
    await withSearchResponse(
      Response.json({
        results: [{ url: 'http://example.org/cleartext', title: 'Excluded' }],
        unresponsive_engines: [],
      }),
    ),
  ).toEqual({ status: 'unavailable' });
  expect(
    await withSearchResponse(Response.json({ results: [], unresponsive_engines: ['CAPTCHA'] })),
  ).toEqual({ status: 'unavailable' });
  expect(await withSearchResponse(new Response('private malformed JSON'))).toEqual({
    status: 'unavailable',
  });
});

test.each([
  [429, 'blocked'],
  [403, 'unavailable'],
  [503, 'unavailable'],
] as const)('reports HTTP %d as %s', async (status, expected) => {
  expect(await withSearchResponse(new Response('private HTTP error', { status }))).toEqual({
    status: expected,
  });
});

test('reports a rejected outbound request as unavailable without retrying', async () => {
  const fetch = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('private transport error'));
  try {
    expect(await searchPublicWeb(endpoint, query)).toEqual({ status: 'unavailable' });
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    fetch.mockRestore();
  }
});

test('caps the search request at six seconds and forwards caller cancellation', async () => {
  const deadline = new AbortController();
  const caller = new AbortController();
  const timeout = spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  const respond = async (...[, options]: Parameters<typeof globalThis.fetch>) => {
    const signal = options?.signal;
    if (!signal) throw new Error('missing signal');
    const { promise, reject } = Promise.withResolvers<Response>();
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    return promise;
  };
  const fetch = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(respond, { preconnect: globalThis.fetch.preconnect }),
  );
  try {
    const timed = searchPublicWeb(endpoint, query, caller.signal);
    deadline.abort(new DOMException('private timeout detail', 'TimeoutError'));
    expect(await timed).toEqual({ status: 'unavailable' });
    expect(timeout).toHaveBeenCalledWith(6000);

    timeout.mockReturnValue(new AbortController().signal);
    const aborted = searchPublicWeb(endpoint, query, caller.signal);
    caller.abort();
    expect(await aborted).toEqual({ status: 'unavailable' });
    expect(await searchPublicWeb(endpoint, query, caller.signal)).toEqual({
      status: 'unavailable',
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    fetch.mockRestore();
    timeout.mockRestore();
  }
});

test('cancels a response body exceeding 512 KiB', async () => {
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(512 * 1024 + 1));
    },
    cancel() {
      cancelled = true;
    },
  });
  expect(await withSearchResponse(new Response(body))).toEqual({ status: 'unavailable' });
  expect(cancelled).toBe(true);
});
