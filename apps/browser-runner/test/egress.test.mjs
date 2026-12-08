import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import test from 'node:test';
import { MAX_DOWNLOAD_BYTES, MAX_PAGE_BYTES } from '../http.mjs';
import {
  deploymentBlockList,
  fetchPublicDownload,
  fetchPublicPage,
  openPinnedHttps,
} from '../public-page.mjs';
import { fetchInteractive, formPreview } from '../interactive-egress.mjs';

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
        assert.deepEqual({ ...request.headers }, { accept: '*/*', 'accept-encoding': 'identity' });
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
