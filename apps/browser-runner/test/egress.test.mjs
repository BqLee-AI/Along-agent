import assert from 'node:assert/strict';
import { PassThrough, Readable } from 'node:stream';
import test from 'node:test';
import { MAX_PAGE_BYTES } from '../http.mjs';
import { deploymentBlockList, fetchPublicPage } from '../public-page.mjs';

const signal = AbortSignal.timeout(5_000);
const source = 'https://source.example/';
const forbidden = (error) => error.status === 403 && error.message === 'destination_not_public';
const fakeResponse = (statusCode, headers, chunks = []) =>
  Object.assign(Readable.from(chunks), { statusCode, headers });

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
