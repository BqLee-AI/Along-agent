import { expect, mock, spyOn, test } from 'bun:test';
import { fetchDeepSeekPage, searchDeepSeek } from '../src/agent/tools/deepseek-search.js';

const key = 'test-deployment-search-key';
const query = '公开模型发布 site:example.com';
const pageUrl = 'https://example.com/article';
const searchUrl = 'https://api.deepseek.com/v1/tools/search';
const fetchUrl = 'https://api.deepseek.com/v1/tools/fetch';
const maxResponseBytes = 512 * 1024;

const officialRow = {
  rerank_score: 2.4,
  title: 'DeepSeek V4 model released',
  url: 'https://EXAMPLE.com.:443/section/../article#part',
  snippet: 'The short snippet',
  summary: 'The longer summary that the model should see.',
  content: '',
  site_name: 'Example News',
  site_icon: 'https://example.com/favicon.ico',
  date: '2026-06-01T00:00:00+00:00',
  authority: 3,
};

const unsafeUrls = [
  'http://example.com/article',
  'https:///example.com/article',
  'https://example.com:8443/article',
  'https://user:pass@example.com/',
  'https://@example.com/',
  'https://example.com\\article',
  'https://exam\tple.com/',
  'https://localhost./',
  'https://metadata.google.internal/',
  'https://host.local/',
  'https://host.home.arpa/',
  'https://127.1/',
  'https://0x7f000001/',
  'https://10.1.2.3/',
  'https://100.64.1.2/',
  'https://168.63.129.16/',
  'https://169.254.169.254/',
  'https://192.0.2.1/',
  'https://[::1]/',
  'https://[::ffff:127.0.0.1]/',
  'https://[fe80::1]/',
  'https://[fd00::1]/',
  'https://[2001:db8::1]/',
  `https://example.com/${'界'.repeat(230)}`,
];

test('sends one search and one page request to the fixed official endpoints', async () => {
  const fetch = spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ results: [officialRow] }))
    .mockResolvedValueOnce(
      Response.json({
        title: 'Example article',
        content: '    an indented Markdown code block\n',
        url: 'https://unverified.example.org/claimed-final-url',
      }),
    );
  try {
    expect(await searchDeepSeek(key, query)).toEqual({
      status: 'ok',
      results: [{ url: pageUrl, title: officialRow.title, snippet: officialRow.summary }],
    });
    expect(await fetchDeepSeekPage(key, officialRow.url, new AbortController().signal)).toEqual({
      url: pageUrl,
      title: 'Example article',
      text: '    an indented Markdown code block\n',
      truncated: false,
    });
    const options = {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      redirect: 'error',
      signal: expect.any(AbortSignal),
    } satisfies RequestInit;
    expect(fetch.mock.calls).toEqual([
      [searchUrl, { ...options, body: JSON.stringify({ query, count: 10, need_content: false }) }],
      [fetchUrl, { ...options, body: JSON.stringify({ url: pageUrl }) }],
    ]);
  } finally {
    fetch.mockRestore();
  }
});

test('filters malformed and duplicate rows without dropping other ranked candidates', async () => {
  const fetch = spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({
      results: [
        null,
        { url: pageUrl },
        { ...officialRow, url: 'https://[::ffff:127.0.0.1]/' },
        officialRow,
        { ...officialRow, title: 'Duplicate', url: `${pageUrl}#another` },
        { ...officialRow, url: 'https://8.8.8.8/page', summary: '   ' },
        { ...officialRow, url: 'https://[2606:4700:4700::1111]/', summary: null },
        { ...officialRow, url: 'https://example.org/fourth' },
      ],
    }),
  );
  try {
    expect(await searchDeepSeek(key, query)).toEqual({
      status: 'ok',
      results: [
        { url: pageUrl, title: officialRow.title, snippet: officialRow.summary },
        { url: 'https://8.8.8.8/page', title: officialRow.title, snippet: officialRow.snippet },
        {
          url: 'https://[2606:4700:4700::1111]/',
          title: officialRow.title,
          snippet: officialRow.snippet,
        },
      ],
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    fetch.mockRestore();
  }
});

test('research returns ten ranked candidates and discards an echoed deployment credential', async () => {
  const fetch = spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({
      results: [
        { ...officialRow, title: key },
        ...Array.from({ length: 11 }, (_, index) => ({
          ...officialRow,
          url: `https://example.com/result/${index + 1}`,
        })),
      ],
    }),
  );
  try {
    const response = await searchDeepSeek(key, query, undefined, 10);
    expect(response.status).toBe('ok');
    if (response.status !== 'ok') throw new Error('expected ranked candidates');
    expect(response.results.map(({ url }) => url)).toEqual(
      Array.from({ length: 10 }, (_, index) => `https://example.com/result/${index + 1}`),
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    fetch.mockRestore();
  }
});

test('rejects unsafe candidate URLs before issuing any page requests', async () => {
  const fetch = spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({ results: unsafeUrls.map((url) => ({ ...officialRow, url })) }),
  );
  try {
    expect(await searchDeepSeek(key, query)).toEqual({ status: 'unavailable' });
    const { signal } = new AbortController();
    for (const url of unsafeUrls) {
      expect(await fetchDeepSeekPage(key, url, signal)).toBeNull();
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    fetch.mockRestore();
  }
});

test('distinguishes a valid empty result from malformed search responses', async () => {
  const fetch = spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ results: [] }))
    .mockResolvedValueOnce(Response.json({ results: {} }))
    .mockResolvedValueOnce(new Response('{"results":[', { status: 200 }));
  try {
    expect(await searchDeepSeek(key, query)).toEqual({ status: 'ok', results: [] });
    expect(await searchDeepSeek(key, query)).toEqual({ status: 'unavailable' });
    expect(await searchDeepSeek(key, query)).toEqual({ status: 'unavailable' });
  } finally {
    fetch.mockRestore();
  }
});

test.each([
  [302, 'unavailable'],
  [401, 'unavailable'],
  [402, 'unavailable'],
  [403, 'unavailable'],
  [404, 'unavailable'],
  [429, 'blocked'],
  [504, 'unavailable'],
] as const)('handles HTTP %d without retrying search or fetch', async (status, expected) => {
  const reply = () =>
    Response.json(
      { error: { message: 'provider detail', type: 'api_error', param: null, code: 'api_error' } },
      { status, headers: { location: 'https://example.org/untrusted-redirect' } },
    );
  const fetch = spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(reply())
    .mockResolvedValueOnce(reply());
  try {
    expect(await searchDeepSeek(key, query)).toEqual({ status: expected });
    expect(await fetchDeepSeekPage(key, pageUrl, new AbortController().signal)).toBeNull();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([searchUrl, fetchUrl]);
  } finally {
    fetch.mockRestore();
  }
});

test('rejects Fetch responses with empty, malformed, or unusable content', async () => {
  const fetch = spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ title: '', content: '\n  ' }))
    .mockResolvedValueOnce(Response.json({ title: '', content: null }))
    .mockResolvedValueOnce(Response.json({ content: 'Markdown with a missing title field' }))
    .mockResolvedValueOnce(new Response('{"title":', { status: 200 }))
    .mockResolvedValueOnce(Response.json({ title: '', content: '# Valid without a title' }));
  try {
    const { signal } = new AbortController();
    for (let i = 0; i < 4; i++) {
      expect(await fetchDeepSeekPage(key, pageUrl, signal)).toBeNull();
    }
    expect(await fetchDeepSeekPage(key, pageUrl, signal)).toEqual({
      url: pageUrl,
      title: '',
      text: '# Valid without a title',
      truncated: false,
    });
  } finally {
    fetch.mockRestore();
  }
});

test('bounds title, summary, and page text by UTF-8 bytes without splitting code points', async () => {
  const title = 'a'.repeat(511);
  const summary = 'b'.repeat(1023);
  const text = 'c'.repeat(11_999);
  const fetch = spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(
      Response.json({
        results: [{ ...officialRow, title: `${title}界`, summary: `${summary}😀` }],
      }),
    )
    .mockResolvedValueOnce(Response.json({ title: `${title}界`, content: `${text}😀` }));
  try {
    expect(await searchDeepSeek(key, query)).toEqual({
      status: 'ok',
      results: [{ url: pageUrl, title, snippet: summary }],
    });
    expect(await fetchDeepSeekPage(key, pageUrl, new AbortController().signal)).toEqual({
      url: pageUrl,
      title,
      text,
      truncated: true,
    });
  } finally {
    fetch.mockRestore();
  }
});

test('decodes UTF-8 across stream chunks and cancels overflowing bodies', async () => {
  const encoder = new TextEncoder();
  const [prefix, suffix] = JSON.stringify({ title: '中文', content: '😀' }).split('😀');
  const emoji = encoder.encode('😀');
  const splitPage = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(prefix));
        controller.enqueue(emoji.slice(0, 1));
        controller.enqueue(emoji.slice(1));
        controller.enqueue(encoder.encode(suffix));
        controller.close();
      },
    }),
  );
  const cancel = mock(() => {});
  const overflow = (json: string) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(json));
          controller.enqueue(new Uint8Array(maxResponseBytes).fill(32));
        },
        cancel,
      }),
      { headers: { 'content-length': '12' } },
    );
  const fetch = spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(splitPage)
    .mockResolvedValueOnce(overflow('{"results":[]}'))
    .mockResolvedValueOnce(overflow('{"title":"","content":"Page"}'));
  try {
    const { signal } = new AbortController();
    expect(await fetchDeepSeekPage(key, pageUrl, signal)).toEqual({
      url: pageUrl,
      title: '中文',
      text: '😀',
      truncated: false,
    });
    expect(await searchDeepSeek(key, query)).toEqual({ status: 'unavailable' });
    expect(await fetchDeepSeekPage(key, pageUrl, signal)).toBeNull();
    expect(cancel).toHaveBeenCalledTimes(2);
  } finally {
    fetch.mockRestore();
  }
});

test('propagates caller abort and stops reading a body at its deadline', async () => {
  const deadline = new AbortController();
  const timeout = spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  const cancel = mock(() => {});
  const { promise: bodyRead, resolve: onRead } = Promise.withResolvers<void>();
  const respond = async (...[, options]: Parameters<typeof globalThis.fetch>) => {
    const signal = options?.signal;
    if (!signal) throw new Error('missing signal');
    const { promise, reject } = Promise.withResolvers<Response>();
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    return promise;
  };
  const fetch = spyOn(globalThis, 'fetch').mockImplementationOnce(
    Object.assign(respond, { preconnect: globalThis.fetch.preconnect }),
  );
  try {
    const caller = new AbortController();
    const search = searchDeepSeek(key, query, caller.signal);
    caller.abort();
    expect(await search).toEqual({ status: 'unavailable' });
    expect(await searchDeepSeek(key, query, caller.signal)).toEqual({ status: 'unavailable' });
    expect(await fetchDeepSeekPage(key, pageUrl, caller.signal)).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(timeout).toHaveBeenCalledWith(6_000);

    fetch.mockResolvedValueOnce(
      new Response(
        new ReadableStream<Uint8Array>({ pull: () => onRead(), cancel }, { highWaterMark: 0 }),
      ),
    );
    const page = fetchDeepSeekPage(key, pageUrl, new AbortController().signal);
    await bodyRead;
    deadline.abort(new DOMException('deadline', 'TimeoutError'));
    expect(await page).toBeNull();
    expect(timeout).toHaveBeenCalledWith(18_000);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    timeout.mockRestore();
    fetch.mockRestore();
  }
});
