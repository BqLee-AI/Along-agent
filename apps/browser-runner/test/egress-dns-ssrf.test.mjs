import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fetchInteractive, interactiveAuthority } from '../src/egress/interactive.mjs';
import {
  deploymentBlockList,
  fetchPublicDownload,
  fetchPublicPage,
  publicDnsResolver,
} from '../src/egress/public-page.mjs';

const source = 'https://source.example/';
const response = (statusCode, headers, chunks = []) =>
  Object.assign(Readable.from(chunks), {
    statusCode,
    headers,
    rawHeaders: Object.entries(headers).flat(),
  });
const interactiveInput = (url) => ({
  url,
  origin: new URL(url).origin,
  method: 'GET',
  type: 'Document',
  scope: 'site',
  headers: {},
});
const blocked = { status: 403, message: 'destination_not_public' };

test('explicit DNS configuration refuses anything except public literal addresses', () => {
  for (const value of [
    ' ',
    '1.1.1.1,',
    '1.1.1.1,169.254.169.254',
    'fd00:ec2::254',
    '100.100.100.200',
    '10.0.0.2',
    '127.0.0.1',
    '8.8.8.8:53',
    '[2606:4700:4700::1111]:53',
    '::ffff:8.8.8.8',
    '2606:4700:4700::1111%eth0',
    'dns.google',
  ]) {
    assert.throws(() => publicDnsResolver(value), /BROWSER_EGRESS_DNS_SERVERS/u, value);
  }
  assert.throws(
    () => publicDnsResolver('8.8.8.8', deploymentBlockList('8.8.8.0/24')),
    /BROWSER_EGRESS_DNS_SERVERS/u,
  );
});

test('unconfigured local DNS retains the system resolver', async (t) => {
  t.mock.method(Resolver.prototype, 'setServers', () => assert.fail('overrode system DNS'));
  t.mock.method(Resolver.prototype, 'resolve4', async () => ['8.8.4.4']);
  t.mock.method(Resolver.prototype, 'resolve6', async () => []);
  for (const value of [undefined, '']) {
    await fetchPublicPage(source, AbortSignal.timeout(5_000), {
      resolve: publicDnsResolver(value),
      open: async (_url, pin) => {
        assert.deepEqual(pin, { address: '8.8.4.4', family: 4 });
        return response(200, { 'content-type': 'text/html' });
      },
    });
  }
});

test('page, download and interactive DNS queries use only explicit public servers on each hop', async (t) => {
  const queries = [];
  for (const [method, addresses] of [
    ['resolve4', ['8.8.4.4']],
    ['resolve6', []],
  ]) {
    t.mock.method(Resolver.prototype, method, async function (host) {
      queries.push([method, host, this.getServers()]);
      return addresses;
    });
  }
  const servers = ['9.9.9.9', '2606:4700:4700::1111'];
  const resolve = publicDnsResolver(servers.join(','));
  const signal = AbortSignal.timeout(5_000);
  const pins = [];
  const open = async (url, pin) => {
    pins.push([url.href, pin]);
    return url.pathname === '/' || url.pathname === '/download'
      ? response(302, { location: '/final' })
      : response(200, { 'content-type': 'text/html' });
  };
  await fetchPublicPage(source, signal, { resolve, open });
  await fetchPublicDownload(`${source}download`, source, signal, {
    resolve,
    open: async (url, pin) => {
      pins.push([url.href, pin]);
      return url.pathname === '/download'
        ? response(302, { location: '/csv' })
        : response(200, { 'content-type': 'text/csv' });
    },
  });
  await fetchInteractive(interactiveInput(`${source}interactive`), signal, { resolve, open });
  assert.deepEqual(
    pins.map(([url]) => url),
    [source, `${source}final`, `${source}download`, `${source}csv`, `${source}interactive`],
  );
  assert.ok(pins.every(([, pin]) => pin.address === '8.8.4.4' && pin.family === 4));
  assert.deepEqual(
    queries,
    Array.from({ length: 5 }, () => [
      ['resolve4', 'source.example', servers],
      ['resolve6', 'source.example', servers],
    ]).flat(),
  );
});

test('all flows reject metadata and private DNS answers even alongside public answers', async () => {
  const signal = AbortSignal.timeout(5_000);
  for (const address of ['169.254.169.254', 'fd00:ec2::254', '100.100.100.200', '10.0.0.2']) {
    const dependencies = {
      resolve: async () => ['8.8.8.8', address],
      open: () => assert.fail(`opened TLS with blocked answer ${address}`),
    };
    await assert.rejects(fetchPublicPage(source, signal, dependencies), blocked);
    await assert.rejects(fetchPublicDownload(source, source, signal, dependencies), blocked);
    await assert.rejects(fetchInteractive(interactiveInput(source), signal, dependencies), blocked);
  }
});

test('retirement fences a delayed open even if the session has never been seen', async () => {
  const authority = interactiveAuthority(() => assert.fail('reached outbound transport'));
  const sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const signal = AbortSignal.timeout(5_000);
  const refused = { status: 403, message: 'request_blocked' };
  assert.deepEqual(await authority({ control: 'retire', sessionId }, signal), {
    retired: sessionId,
  });
  await assert.rejects(authority({ control: 'open', sessionId }, signal), refused);
  await assert.rejects(
    authority({ control: 'open', sessionId: sessionId.toUpperCase() }, signal),
    refused,
  );
  await assert.rejects(
    authority({ authorized: true, sessionId, generation: randomUUID() }, signal),
    refused,
  );
  const unrelated = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const { generation } = await authority({ control: 'open', sessionId: unrelated }, signal);
  assert.match(generation, /^[a-f0-9-]{36}$/u);
  await authority({ control: 'retire', sessionId: unrelated }, signal);
  await assert.rejects(authority({ control: 'open', sessionId: unrelated }, signal), refused);
  await assert.rejects(
    authority({ authorized: true, sessionId: unrelated, generation }, signal),
    refused,
  );
});
