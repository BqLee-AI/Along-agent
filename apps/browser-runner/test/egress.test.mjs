import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import test from 'node:test';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { MAX_DOWNLOAD_BYTES, MAX_PAGE_BYTES } from '../src/shared/http.mjs';
import {
  deploymentBlockList,
  fetchPublicDownload,
  fetchPublicPage,
  openPinnedHttps,
} from '../src/egress/public-page.mjs';
import { fetchInteractive, formPreview, MAX_NETWORK_BYTES } from '../src/egress/interactive.mjs';

const signal = AbortSignal.timeout(5_000);
const source = 'https://source.example/';
const forbidden = (error) => error.status === 403 && error.message === 'destination_not_public';
const fakeResponse = (statusCode, headers, chunks = []) =>
  Object.assign(Readable.from(chunks), { statusCode, headers });

test('a write queues no bytes before TLS and an abort during the handshake prevents dispatch', async () => {
  for (const outcome of ['sent', 'aborted', 'expired']) {
    const controller = new AbortController();
    const socket = new EventEmitter();
    const req = new EventEmitter();
    const sent = [];
    const body = Buffer.from('original');
    const response = openPinnedHttps(
      new URL(source),
      { address: '8.8.8.8', family: 4 },
      controller.signal,
      {
        method: 'POST',
        headers: {},
        body,
        dispatchDeadline: Date.now() + (outcome === 'expired' ? -1 : 2_000),
      },
      (_options, resolve) => {
        req.end = (bytes) => {
          sent.push(bytes);
          resolve({ statusCode: 200 });
        };
        req.destroy = (error) => req.emit('error', error);
        return req;
      },
    );
    req.emit('socket', socket);
    assert.deepEqual(sent, []);
    if (outcome === 'aborted') controller.abort(new Error('authority lost'));
    socket.emit('secureConnect');
    if (outcome !== 'sent') {
      await assert.rejects(
        response,
        outcome === 'expired' ? /dispatch_window_expired/ : /authority lost/,
      );
      assert.deepEqual(sent, []);
    } else {
      assert.equal((await response).statusCode, 200);
      assert.deepEqual(sent, [body]);
    }
  }
});

test('approval distinguishes duplicate fields from embedded delimiters and rejects ambiguous encoding', () => {
  const preview = formPreview('note=A%0Aquantity%3A+2&note=B%E2%80%AE&pin=123', /^pin$/u);
  assert.equal(preview.sensitive, true);
  assert.equal(preview.text.includes('\n'), false);
  assert.equal(preview.text.includes('\u202e'), false);
  assert.deepEqual(JSON.parse(preview.text), [
    ['note', 'A\nquantity: 2'],
    ['note', 'B\u202e'],
    ['pin', '123'],
  ]);
  assert.equal(formPreview('note=%ff', /^pin$/u), undefined);
  assert.deepEqual(JSON.parse(formPreview('?key=value', /^pin$/u).text), [['?key', 'value']]);
});

test('an approved write cannot dispatch an unpresented application header or media parameter', async () => {
  for (const headers of [
    { 'X-Operation': 'archive' },
    { 'Content-Type': 'application/json; action=archive' },
  ]) {
    let opened = false;
    await assert.rejects(
      fetchInteractive(
        {
          url: source,
          origin: new URL(source).origin,
          scope: 'site',
          method: 'POST',
          type: 'Fetch',
          authorized: true,
          dispatchDeadline: Date.now() + 2_000,
          body: '',
          headers,
        },
        signal,
        {
          resolve: async () => ['1.1.1.1'],
          open: () => {
            opened = true;
          },
        },
      ),
      { status: 403, message: 'request_blocked' },
    );
    assert.equal(opened, false);
  }
});

test('rejects deployment-owned addresses before opening TLS on a redirect', async () => {
  const deploymentBlocked = deploymentBlockList('8.8.4.0/24,2606:4700::/32');
  const opened = [];
  await assert.rejects(
    fetchPublicPage(source, signal, {
      deploymentBlocked,
      resolve: async (name) => (name === 'source.example' ? ['1.1.1.1'] : ['8.8.4.4']),
      open: async (url) => {
        opened.push(url.hostname);
        return fakeResponse(302, { location: 'https://deployment.example/' });
      },
    }),
    forbidden,
  );
  assert.deepEqual(opened, ['source.example']);
});

const nonPublic = [
  'https://127.1/',
  'https://0x7f000001/',
  'https://2130706433/',
  'https://0.0.0.0/',
  'https://169.254.169.254/',
  'https://168.63.129.16/',
  'https://100.100.100.200/',
  'https://10.0.0.1/',
  'https://172.17.0.1/',
  'https://192.168.0.1/',
  'https://198.18.0.1/',
  'https://[::1]/',
  'https://[::ffff:8.8.8.8]/',
  'https://[64:ff9b::a9fe:a9fe]/',
  'https://[fe80::1234]/',
  'https://[fd00:ec2::254]/',
  'https://[2002:a9fe:a9fe::]/',
];

test('normalizes numeric addresses and rejects non-public destinations before opening TLS', async () => {
  for (const input of nonPublic) {
    await assert.rejects(
      fetchPublicPage(input, signal, { open: () => assert.fail('opened TLS') }),
      forbidden,
      input,
    );
  }
  for (const input of [
    'http://source.example/',
    'https://source.example:8443/',
    'https://@source.example/',
    'https://user:secret@source.example/',
  ]) {
    await assert.rejects(
      fetchPublicPage(input, signal, { open: () => assert.fail('opened TLS') }),
      { status: 400 },
      input,
    );
  }
});

test('validates and pins DNS on every redirect, even same-host redirects', async () => {
  let calls = 0;
  await assert.rejects(
    fetchPublicPage(source, signal, {
      resolve: async (hostname) => {
        assert.equal(hostname, 'source.example');
        return ++calls === 1 ? ['8.8.8.8'] : ['8.8.4.4', '127.0.0.1'];
      },
      open: async (url, pin) => {
        assert.equal(url.href, source);
        assert.deepEqual(pin, { address: '8.8.8.8', family: 4 });
        return fakeResponse(302, { location: '/same-host' });
      },
    }),
    forbidden,
  );
  assert.equal(calls, 2);
});

test('follows bounded public redirects without exposing rejected bodies', async () => {
  const location = 'https://destination.example/page';
  const payload = Buffer.from('<p>Text</p>');
  let calls = 0;
  const result = await fetchPublicPage(source, signal, {
    resolve: async (host) => (host === 'source.example' ? ['8.8.8.8'] : ['2001:4860:4860::8888']),
    open: async (url, pin) => {
      if (++calls === 1) return fakeResponse(301, { location });
      assert.equal(url.href, location);
      assert.deepEqual(pin, { address: '2001:4860:4860::8888', family: 6 });
      return fakeResponse(200, { 'content-type': 'text/html; charset=UTF-8' }, [payload]);
    },
  });
  assert.equal(result.headers['x-page-url'], location);
  assert.equal(result.headers['content-type'], 'text/html; charset=UTF-8');
  assert.deepEqual(result.payload, payload);

  let requests = 0;
  await assert.rejects(
    fetchPublicPage(source, signal, {
      resolve: async () => ['8.8.8.8'],
      open: async () => {
        requests++;
        return fakeResponse(302, { location: '/' });
      },
    }),
    { status: 502, message: 'redirect_failed' },
  );
  assert.equal(requests, 5);
});

test('bounds streaming body size and a stalled read, and rejects compressed payloads', async () => {
  const resolve = async () => ['8.8.8.8'];
  await assert.rejects(
    fetchPublicPage(source, signal, {
      resolve,
      open: async () =>
        fakeResponse(200, { 'content-type': 'text/html' }, [
          Buffer.alloc(MAX_PAGE_BYTES),
          Buffer.from('!'),
        ]),
    }),
    { status: 413 },
  );
  await assert.rejects(
    fetchPublicPage(source, signal, {
      resolve,
      open: async () =>
        fakeResponse(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' }),
    }),
    { status: 415 },
  );
  const stalled = Object.assign(new PassThrough(), {
    statusCode: 200,
    headers: { 'content-type': 'text/html' },
  });
  const deadline = new AbortController();
  const reading = fetchPublicPage(source, deadline.signal, {
    resolve,
    open: async () => {
      setImmediate(() => deadline.abort());
      return stalled;
    },
  });
  await assert.rejects(reading, { name: 'AbortError' });
  assert.ok(stalled.destroyed);
});

const file = `${source}download`;
const csvType = { 'content-type': 'text/csv; charset=utf-8' };

test('download pins same-origin redirects and preserves the final URL and CSV bytes', async () => {
  const requests = [];
  const payload = Buffer.from('\uFEFFcolumn\r\nvalue\r\n');
  const result = await fetchPublicDownload(file, source, signal, {
    resolve: async () => [requests.length ? '8.8.4.4' : '8.8.8.8'],
    open: async (url, pin) => {
      requests.push([url.href, pin.address]);
      return requests.length === 1
        ? fakeResponse(302, { location: '/tasks.csv?week=49' })
        : fakeResponse(200, csvType, [payload]);
    },
  });
  const final = `${source}tasks.csv?week=49`;
  assert.deepEqual(requests, [
    [file, '8.8.8.8'],
    [final, '8.8.4.4'],
  ]);
  assert.deepEqual(result, {
    headers: { 'content-type': 'text/csv', 'x-download-url': final },
    payload,
  });
});

test('download blocks cross-origin and non-public redirect destinations before TLS', async () => {
  for (const location of ['https://outside.example/file.csv', 'https://127.0.0.1/file.csv']) {
    const resolved = [];
    const opened = [];
    const deps = {
      resolve: async (host) => {
        resolved.push(host);
        return ['8.8.8.8'];
      },
      open: async (url) => {
        opened.push(url.href);
        return fakeResponse(302, { location });
      },
    };
    const crossOrigin = { status: 403, message: 'download_cross_origin' };
    await assert.rejects(fetchPublicDownload(location, source, signal, deps), crossOrigin);
    assert.deepEqual(resolved, []);
    assert.deepEqual(opened, []);
    await assert.rejects(fetchPublicDownload(file, source, signal, deps), crossOrigin);
    assert.deepEqual(resolved, ['source.example']);
    assert.deepEqual(opened, [file]);
  }
  let resolutions = 0;
  const opened = [];
  await assert.rejects(
    fetchPublicDownload(file, source, signal, {
      resolve: async () => (++resolutions === 1 ? ['8.8.8.8'] : ['8.8.4.4', '127.0.0.1']),
      open: async (url) => {
        opened.push(url.href);
        return fakeResponse(302, { location: '/tasks.csv' });
      },
    }),
    forbidden,
  );
  assert.equal(resolutions, 2);
  assert.deepEqual(opened, [file]);
});

test('download retains the document origin after an allowed redirect', async () => {
  const resolved = [];
  const opened = [];
  const intermediate = `${source}intermediate`;
  await assert.rejects(
    fetchPublicDownload(file, `${source}reports/week`, signal, {
      resolve: async (host) => {
        resolved.push(host);
        return ['8.8.8.8'];
      },
      open: async (url) => {
        opened.push(url.href);
        return fakeResponse(302, {
          location: url.href === file ? '/intermediate' : 'https://outside.example/tasks.csv',
        });
      },
    }),
    { status: 403, message: 'download_cross_origin' },
  );
  assert.deepEqual(resolved, ['source.example', 'source.example']);
  assert.deepEqual(opened, [file, intermediate]);
});

test('download rejects unsupported and oversized content and destroys stalled bodies', async () => {
  const resolve = async () => ['8.8.8.8'];
  for (const [headers, chunks, error] of [
    [{ 'content-type': 'text/html' }, [], 'unsupported_download'],
    [{ ...csvType, 'content-encoding': 'gzip' }, [], 'unsupported_download'],
    [{ ...csvType, 'content-length': MAX_DOWNLOAD_BYTES + 1 }, [], 'download_too_large'],
    [csvType, [Buffer.alloc(MAX_DOWNLOAD_BYTES), Buffer.from('!')], 'download_too_large'],
  ]) {
    const response = fakeResponse(200, headers, chunks);
    await assert.rejects(
      fetchPublicDownload(file, source, signal, { resolve, open: async () => response }),
      { message: error },
    );
    assert.ok(response.destroyed);
  }
  const deadline = new AbortController();
  const stalled = Object.assign(new PassThrough(), { statusCode: 200, headers: csvType });
  const reading = fetchPublicDownload(file, source, deadline.signal, {
    resolve,
    open: async () => {
      setImmediate(() => deadline.abort());
      return stalled;
    },
  });
  await assert.rejects(reading, { name: 'AbortError' });
  assert.ok(stalled.destroyed);
});

test('interactive egress rejects wrong origins, active resource operations, unapproved effects and mixed DNS', async () => {
  const base = {
    url: source,
    origin: new URL(source).origin,
    method: 'GET',
    type: 'Document',
    headers: {},
  };
  const deadline = AbortSignal.timeout(5_000);
  const resolve = async () => ['8.8.8.8', '127.0.0.1'];
  const open = () => assert.fail('reached outbound TLS');
  for (const input of [
    { ...base, origin: 'https://different.example', scope: 'site' },
    { ...base, scope: 'resource' },
    { ...base, scope: 'site', method: 'POST', body: 'YQ==' },
    { ...base, scope: 'resource', type: 'Image', method: 'POST', body: 'YQ==', authorized: true },
    { ...base, scope: 'site', method: 'CONNECT', body: '', authorized: true },
    { ...base, scope: 'site', method: 'GET', body: '', authorized: true },
    { ...base, scope: 'site', method: 'POST', body: '?', authorized: true },
  ]) {
    await assert.rejects(fetchInteractive(input, deadline, { resolve, open }), {
      message: 'request_blocked',
    });
  }
  await assert.rejects(
    fetchInteractive({ ...base, scope: 'site' }, deadline, { resolve, open }),
    forbidden,
  );
});

test('interactive CDN egress is anonymous and returns a single hop without storing cookies', async () => {
  const rawHeaders = [
    'Location',
    'https://outside.example/asset',
    'Set-Cookie',
    'secret=a',
    'Alt-Svc',
    'h3=":443"',
  ];
  const response = Object.assign(fakeResponse(302, { location: rawHeaders[1] }), { rawHeaders });
  const deadline = AbortSignal.timeout(5_000);
  const answer = await fetchInteractive(
    {
      url: source,
      origin: new URL(source).origin,
      method: 'GET',
      scope: 'resource',
      type: 'Script',
      headers: {
        Accept: 'text/plain; note=private',
        Range: 'bytes=123-456',
        Cookie: 'secret=a',
        Authorization: 'Bearer xyz',
        Referer: 'https://private.example/',
        Origin: 'https://private.example',
        'Sec-Fetch-Site': 'cross-site',
        'Proxy-Authorization': 'secret',
      },
    },
    deadline,
    {
      resolve: async (name) => {
        assert.equal(name, 'source.example');
        return ['8.8.8.8'];
      },
      open: async (url, pin, _signal, request) => {
        assert.equal(url.href, source);
        assert.deepEqual(pin, { address: '8.8.8.8', family: 4 });
        assert.deepEqual(
          { ...request.headers },
          { accept: '*/*', 'accept-encoding': 'gzip, deflate, br' },
        );
        return response;
      },
    },
  );
  assert.deepEqual(answer, {
    status: 302,
    headers: [{ name: 'location', value: rawHeaders[1] }],
    body: '',
  });
  assert.ok(response.destroyed);
});

test('interactive egress decodes gzip, deflate, and brotli streams and strips content-encoding and content-length', async () => {
  const plain = Buffer.from('console.log("hello compressed world");'.repeat(200));
  for (const [encoding, compress] of [
    ['gzip', gzipSync],
    ['deflate', deflateSync],
    ['br', brotliCompressSync],
  ]) {
    const compressed = compress(plain);
    const rawHeaders = [
      'Content-Type',
      'application/javascript; charset=utf-8',
      'Content-Encoding',
      encoding,
      'Content-Length',
      String(compressed.length),
    ];
    const response = Object.assign(
      fakeResponse(
        200,
        {
          'content-type': rawHeaders[1],
          'content-encoding': encoding,
          'content-length': String(compressed.length),
        },
        [compressed.subarray(0, 12), compressed.subarray(12)],
      ),
      { rawHeaders },
    );
    const answer = await fetchInteractive(
      {
        url: `${source}app.js`,
        origin: new URL(source).origin,
        method: 'GET',
        scope: 'site',
        type: 'Script',
        headers: {},
      },
      signal,
      {
        resolve: async () => ['8.8.8.8'],
        open: async (_url, _pin, _sig, req) => {
          assert.equal(req.headers['accept-encoding'], 'gzip, deflate, br');
          return response;
        },
      },
    );
    assert.equal(answer.status, 200);
    assert.deepEqual(Buffer.from(answer.body, 'base64'), plain);
    assert.deepEqual(answer.headers, [
      { name: 'content-type', value: 'application/javascript; charset=utf-8' },
    ]);
    assert.ok(response.destroyed);
  }
  // HEAD and 204/304 with content-encoding and empty body succeed without zlib error.
  for (const [method, status] of [
    ['HEAD', 200],
    ['GET', 204],
    ['GET', 304],
  ]) {
    const response = Object.assign(
      fakeResponse(status, { 'content-encoding': 'gzip', 'content-length': '128' }, []),
      { rawHeaders: ['Content-Encoding', 'gzip', 'Content-Length', '128'] },
    );
    const answer = await fetchInteractive(
      {
        url: `${source}app.js`,
        origin: new URL(source).origin,
        method,
        scope: 'site',
        type: 'Script',
        headers: {},
      },
      signal,
      { resolve: async () => ['8.8.8.8'], open: async () => response },
    );
    assert.equal(answer.status, status);
    assert.equal(answer.body, '');
  }
});

test('interactive egress stops compression bombs in-flight with 413 and maps corrupt or unsupported encodings to 502', async () => {
  const resolve = async () => ['8.8.8.8'];
  // 50 MiB of zeros compresses tiny, but must trip 413 page_too_large during streaming decompression.
  const fiftyMiB = Buffer.alloc(50 * 1024 * 1024);
  for (const [encoding, compress] of [
    ['gzip', gzipSync],
    ['deflate', deflateSync],
    ['br', brotliCompressSync],
  ]) {
    const bomb = compress(fiftyMiB);
    const response = Object.assign(
      fakeResponse(200, { 'content-encoding': encoding, 'content-length': String(bomb.length) }, [
        bomb,
      ]),
      { rawHeaders: ['Content-Encoding', encoding, 'Content-Length', String(bomb.length)] },
    );
    await assert.rejects(
      fetchInteractive(
        {
          url: `${source}bomb.js`,
          origin: new URL(source).origin,
          method: 'GET',
          scope: 'site',
          type: 'Script',
          headers: {},
        },
        signal,
        { resolve, open: async () => response },
      ),
      { status: 413, message: 'page_too_large' },
      encoding,
    );
    assert.ok(response.destroyed);
  }
  // Corrupt compressed bodies and unsupported/stacked encodings return 502 upstream_failed.
  for (const [encoding, payload] of [
    ['gzip', Buffer.from('not valid gzip data')],
    ['deflate', Buffer.from('not valid deflate data')],
    ['br', Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff])],
    ['zstd', Buffer.from('unsupported')],
    ['gzip, br', Buffer.from('stacked')],
  ]) {
    const response = Object.assign(fakeResponse(200, { 'content-encoding': encoding }, [payload]), {
      rawHeaders: ['Content-Encoding', encoding],
    });
    await assert.rejects(
      fetchInteractive(
        {
          url: `${source}corrupt`,
          origin: new URL(source).origin,
          method: 'GET',
          scope: 'site',
          type: 'Document',
          headers: {},
        },
        signal,
        { resolve, open: async () => response },
      ),
      { status: 502, message: 'upstream_failed' },
      encoding,
    );
    assert.ok(response.destroyed);
  }
  // Aborting a stalled compressed stream destroys the upstream response and rejects with AbortError.
  const stalled = Object.assign(new PassThrough(), {
    statusCode: 200,
    headers: { 'content-encoding': 'gzip' },
    rawHeaders: ['Content-Encoding', 'gzip'],
  });
  const abortController = new AbortController();
  const stalledRead = fetchInteractive(
    {
      url: `${source}stalled.js`,
      origin: new URL(source).origin,
      method: 'GET',
      scope: 'site',
      type: 'Script',
      headers: {},
    },
    abortController.signal,
    {
      resolve,
      open: async () => {
        setImmediate(() => abortController.abort());
        return stalled;
      },
    },
  );
  await assert.rejects(stalledRead, { name: 'AbortError' });
  assert.ok(stalled.destroyed);
});

test('interactive egress enforces 4 MiB document/script cap and 8 MiB image/font/media cap while keeping public-page 1 MiB cap', async () => {
  assert.equal(MAX_PAGE_BYTES, 1024 * 1024);
  assert.equal(MAX_DOWNLOAD_BYTES, 1024 * 1024);
  assert.ok(MAX_NETWORK_BYTES >= 4 * Math.ceil((8 * 1024 * 1024) / 3) + 16_384);
  const resolve = async () => ['8.8.8.8'];
  const fourMiB = 4 * 1024 * 1024;
  const eightMiB = 8 * 1024 * 1024;
  const send = (type, bytes, compressed = false) => {
    const body = compressed ? gzipSync(bytes) : bytes;
    const headers = compressed
      ? { 'content-encoding': 'gzip', 'content-length': String(body.length) }
      : { 'content-length': String(body.length) };
    const response = Object.assign(fakeResponse(200, headers, [body]), {
      rawHeaders: Object.entries(headers).flat(),
    });
    return fetchInteractive(
      {
        url: `${source}asset`,
        origin: new URL(source).origin,
        method: 'GET',
        scope: 'site',
        type,
        headers: {},
      },
      signal,
      { resolve, open: async () => response },
    );
  };
  // Document/Script/Fetch: 4 MiB succeeds (compressed), 4 MiB + 1 rejects with 413.
  const okScript = await send('Script', Buffer.alloc(fourMiB), true);
  assert.equal(Buffer.byteLength(okScript.body, 'base64'), fourMiB);
  await assert.rejects(send('Document', Buffer.alloc(fourMiB + 1), true), {
    status: 413,
    message: 'page_too_large',
  });
  await assert.rejects(send('Fetch', Buffer.alloc(fourMiB + 1), false), {
    status: 413,
    message: 'page_too_large',
  });
  // Image/Font/Media: 8 MiB succeeds, 8 MiB + 1 rejects with 413.
  const okImage = await send('Image', Buffer.alloc(eightMiB), true);
  assert.equal(Buffer.byteLength(okImage.body, 'base64'), eightMiB);
  for (const type of ['Image', 'Font', 'Media']) {
    await assert.rejects(send(type, Buffer.alloc(eightMiB + 1), true), {
      status: 413,
      message: 'page_too_large',
    });
  }
});

test('interactive egress allows safe site-scoped CORS OPTIONS preflights and blocks unsafe OPTIONS', async () => {
  const resolve = async () => ['8.8.8.8'];
  const validResponse = Object.assign(
    fakeResponse(204, { 'access-control-allow-methods': 'POST, DELETE' }, []),
    { rawHeaders: ['Access-Control-Allow-Methods', 'POST, DELETE'] },
  );
  const answer = await fetchInteractive(
    {
      url: `${source}api/delete`,
      origin: new URL(source).origin,
      method: 'OPTIONS',
      scope: 'site',
      type: 'Preflight',
      headers: {
        Origin: new URL(source).origin,
        'Access-Control-Request-Method': 'DELETE',
        'Access-Control-Request-Headers': 'content-type',
      },
    },
    signal,
    { resolve, open: async () => validResponse },
  );
  assert.equal(answer.status, 204);
  assert.deepEqual(answer.headers, [
    { name: 'access-control-allow-methods', value: 'POST, DELETE' },
  ]);

  const open = () => assert.fail('reached outbound TLS');
  for (const bad of [
    {
      scope: 'resource',
      type: 'Script',
      headers: { Origin: new URL(source).origin, 'Access-Control-Request-Method': 'GET' },
    },
    {
      scope: 'site',
      type: 'Preflight',
      body: 'YQ==',
      headers: { Origin: new URL(source).origin, 'Access-Control-Request-Method': 'POST' },
    },
    {
      scope: 'site',
      type: 'Preflight',
      headers: {
        Origin: new URL(source).origin,
        'Access-Control-Request-Method': 'POST',
        Cookie: 'session=secret',
      },
    },
    {
      scope: 'site',
      type: 'Preflight',
      headers: {
        Origin: new URL(source).origin,
        'Access-Control-Request-Method': 'POST',
        'X-Custom': '1',
      },
    },
    {
      scope: 'site',
      type: 'Preflight',
      headers: { Origin: new URL(source).origin },
    },
    {
      scope: 'site',
      type: 'Preflight',
      authorized: true,
      dispatchDeadline: Date.now() + 2_000,
      headers: { Origin: new URL(source).origin, 'Access-Control-Request-Method': 'POST' },
    },
  ]) {
    await assert.rejects(
      fetchInteractive(
        {
          url: `${source}api/item`,
          origin: new URL(source).origin,
          method: 'OPTIONS',
          ...bad,
        },
        signal,
        { resolve, open },
      ),
      { status: 403, message: 'request_blocked' },
    );
  }
});
