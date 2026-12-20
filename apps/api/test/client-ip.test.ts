import { describe, expect, it } from 'bun:test';
import { createClientIpResolver } from '../src/http/transport/client-ip.js';

const peer = '10.0.0.1';
const client = '198.51.100.7';
const xff = (value: string) => new Headers({ 'x-forwarded-for': value });

describe('client IP extraction', () => {
  it('uses the direct peer by default, regardless of forwarding headers', () => {
    const resolve = createClientIpResolver({});
    const headers = new Headers({
      'x-forwarded-for': client,
      forwarded: `for=${client}`,
      'cf-connecting-ip': client,
    });
    expect(resolve(peer, headers)).toBe(peer);
    expect(resolve(undefined, headers)).toBeNull();
    expect(resolve('not-an-ip', headers)).toBeNull();
    expect(resolve('::ffff:10.0.0.1', headers)).toBe(peer);
    expect(resolve('::FFFF:A00:1', headers)).toBe(peer);
    expect(resolve('2001:0DB8:0:0:0:0:0:1', headers)).toBe('2001:db8::1');
    expect(resolve('::ffff:ffff:0:1', headers)).toBe('::ffff:ffff:0:1');
  });

  it('peels only the configured number of hops starting from the socket', () => {
    const chain = xff(`${client}, 10.0.0.2, 10.0.0.3`);
    expect(createClientIpResolver({ TRUST_PROXY_HOPS: '1' })(peer, chain)).toBe('10.0.0.3');
    expect(createClientIpResolver({ TRUST_PROXY_HOPS: '2' })(peer, chain)).toBe('10.0.0.2');
    expect(createClientIpResolver({ TRUST_PROXY_HOPS: '3' })(peer, chain)).toBe(client);
    expect(createClientIpResolver({ TRUST_PROXY_HOPS: '2' })(peer, new Headers())).toBe(peer);
  });

  it('ignores values further left than the trust boundary', () => {
    const resolve = createClientIpResolver({ TRUST_PROXY_HOPS: '2' });
    const headers = xff(`203.0.113.8, ${client}`);
    headers.append('x-forwarded-for', '10.0.0.2');
    expect(resolve(peer, headers)).toBe(client);
    expect(resolve(peer, xff(`unknown, ${client}, 10.0.0.2`))).toBe(client);
  });

  it('supports mixed IPv4 and IPv6 CIDR-only trust, including mapped IPv4 peers', () => {
    const resolve = createClientIpResolver({
      TRUST_PROXY_CIDRS: '10.0.0.0/8, 2001:db8:a::/48, ::1/128',
    });
    const chain = xff(`203.0.113.8, ${client}, 2001:0DB8:A::2, ::ffff:10.0.0.2`);
    expect(resolve('::ffff:10.0.0.1', chain)).toBe(client);
    expect(resolve('::1', chain)).toBe(client);
    expect(resolve('192.0.2.1', chain)).toBe('192.0.2.1');
    expect(resolve('2001:db8:b::1', chain)).toBe('2001:db8:b::1');
  });

  it('requires both the hop and CIDR boundaries when both are configured', () => {
    const resolve = createClientIpResolver({
      TRUST_PROXY_HOPS: '2',
      TRUST_PROXY_CIDRS: '10.0.0.0/24',
    });
    expect(resolve(peer, xff(`${client}, 10.0.0.2, 10.0.0.3`))).toBe('10.0.0.2');
    expect(resolve(peer, xff(`203.0.113.8, ${client}`))).toBe(client);
    expect(resolve('10.0.1.1', xff(client))).toBe('10.0.1.1');
    const disabled = createClientIpResolver({
      TRUST_PROXY_HOPS: '0',
      TRUST_PROXY_CIDRS: '10.0.0.0/8',
    });
    expect(disabled(peer, xff(client))).toBe(peer);
  });

  it('matches partial IPv6 prefixes and mapped IPv6 CIDRs', () => {
    const resolve = createClientIpResolver({
      TRUST_PROXY_CIDRS: '2001:db8::8000/113,::ffff:10.0.0.0/104',
    });
    expect(resolve('2001:db8::fffe', xff(client))).toBe(client);
    expect(resolve('2001:db8::7fff', xff(client))).toBe('2001:db8::7fff');
    expect(resolve(peer, xff(client))).toBe(client);
    expect(resolve('11.0.0.1', xff(client))).toBe('11.0.0.1');
  });

  it('isolates IPv4 and IPv6 trust even with an unrestricted IPv6 prefix', () => {
    const resolve = createClientIpResolver({ TRUST_PROXY_CIDRS: '::/0' });
    expect(resolve('2001:db8::1', xff(client))).toBe(client);
    expect(resolve(peer, xff(client))).toBe(peer);
    expect(resolve('::ffff:10.0.0.1', xff(client))).toBe(peer);
    expect(resolve('2001:db8::1', xff(`${client}, ::ffff:10.0.0.1`))).toBe(peer);

    const mixed = createClientIpResolver({ TRUST_PROXY_CIDRS: '::/0, 10.0.0.0/8' });
    expect(mixed('2001:db8::1', xff(`${client}, ${peer}`))).toBe(client);
    expect(mixed('192.0.2.1', xff(client))).toBe('192.0.2.1');
  });

  it('converts mapped CIDRs to IPv4 only when contained in the mapped range', () => {
    const broad = createClientIpResolver({ TRUST_PROXY_CIDRS: '::ffff:10.0.0.0/95' });
    expect(broad('::fffe:a00:1', xff(client))).toBe(client);
    expect(broad('::fffd:a00:1', xff(client))).toBe('::fffd:a00:1');
    expect(broad(peer, xff(client))).toBe(peer);
    expect(broad('::ffff:10.0.0.1', xff(client))).toBe(peer);

    const mapped = createClientIpResolver({ TRUST_PROXY_CIDRS: '::ffff:10.0.0.0/96' });
    expect(mapped(peer, xff(client))).toBe(client);
    expect(mapped('::ffff:10.0.0.1', xff(client))).toBe(client);
    expect(mapped('::fffe:a00:1', xff(client))).toBe('::fffe:a00:1');
  });

  it('honors host bits and exact-address CIDRs', () => {
    const resolve = createClientIpResolver({
      TRUST_PROXY_CIDRS: '10.1.2.3/8, 192.0.2.1/32, 2001:db8::1/128',
    });
    expect(resolve(peer, xff(client))).toBe(client);
    expect(resolve('192.0.2.1', xff(client))).toBe(client);
    expect(resolve('192.0.2.2', xff(client))).toBe('192.0.2.2');
    expect(resolve('2001:db8::1', xff(client))).toBe(client);
    expect(resolve('2001:db8::2', xff(client))).toBe('2001:db8::2');
  });

  it('accepts Forwarded and CF-Connecting-IP only from a CIDR-trusted socket peer', () => {
    const forwarded = new Headers({
      forwarded: 'for=203.0.113.8, For="[2001:0DB8::7]:443";proto=https, for=10.0.0.2',
    });
    const cloudflare = new Headers({ 'cf-connecting-ip': client });
    const hopsOnly = createClientIpResolver({ TRUST_PROXY_HOPS: '3' });
    expect(hopsOnly(peer, forwarded)).toBe(peer);
    expect(hopsOnly(peer, cloudflare)).toBe(peer);
    const resolve = createClientIpResolver({ TRUST_PROXY_CIDRS: '10.0.0.0/8' });
    expect(resolve(peer, forwarded)).toBe('2001:db8::7');
    expect(resolve(peer, cloudflare)).toBe(client);
    expect(resolve('192.0.2.1', forwarded)).toBe('192.0.2.1');
    expect(resolve('192.0.2.1', cloudflare)).toBe('192.0.2.1');
    const limited = createClientIpResolver({
      TRUST_PROXY_HOPS: '1',
      TRUST_PROXY_CIDRS: '10.0.0.0/8',
    });
    expect(limited(peer, forwarded)).toBe('10.0.0.2');
  });

  it('honors header priority and does not fall back from a malformed higher-priority header', () => {
    const resolve = createClientIpResolver({ TRUST_PROXY_CIDRS: '10.0.0.0/8' });
    const headers = new Headers({
      'x-forwarded-for': client,
      forwarded: 'for=203.0.113.8',
      'cf-connecting-ip': '203.0.113.9',
    });
    expect(resolve(peer, headers)).toBe(client);
    headers.set('x-forwarded-for', 'unknown');
    expect(resolve(peer, headers)).toBe(peer);
    headers.delete('x-forwarded-for');
    expect(resolve(peer, headers)).toBe('203.0.113.8');
    headers.set('forwarded', 'for=unknown');
    expect(resolve(peer, headers)).toBe(peer);
  });

  it('parses Forwarded quoted parameters without mistaking internal separators for hops', () => {
    const resolve = createClientIpResolver({ TRUST_PROXY_CIDRS: '10.0.0.0/8' });
    const headers = new Headers({
      forwarded: `for=${client};host="proxy;edge,one", for=10.0.0.2`,
    });
    expect(resolve(peer, headers)).toBe(client);
    headers.set('forwarded', 'for=198.51.100.7;for=203.0.113.8');
    expect(resolve(peer, headers)).toBe(peer);
    headers.set('forwarded', 'for="198.51.100.7');
    expect(resolve(peer, headers)).toBe(peer);
    headers.set('forwarded', 'for=198.51.100.7, proto=https');
    expect(resolve(peer, headers)).toBe(peer);
  });

  it('normalizes endpoints and does not traverse malformed hop addresses', () => {
    const resolve = createClientIpResolver({ TRUST_PROXY_HOPS: '2' });
    expect(resolve(peer, xff('[::ffff:c633:6407]:1234'))).toBe(client);
    expect(resolve(peer, xff(`${client}:443`))).toBe(client);
    for (const invalid of [
      'unknown',
      '',
      '_hidden',
      'host.example',
      '198.051.100.7',
      '198.51.100.7:65536',
      'fe80::1%eth0',
      '[2001:db8::7',
      '999.0.0.1',
    ]) {
      expect(resolve(peer, xff(`${client}, ${invalid}`))).toBe(peer);
      expect(resolve(peer, xff(`${invalid}, 10.0.0.2`))).toBe('10.0.0.2');
    }
    const cf = createClientIpResolver({ TRUST_PROXY_CIDRS: '10.0.0.0/8' });
    expect(cf(peer, new Headers({ 'cf-connecting-ip': `${client}, 203.0.113.8` }))).toBe(peer);
  });

  it('fails closed for any invalid trust configuration', () => {
    for (const hops of ['', '-1', '1.5', '1e3', 'Infinity', '9007199254740992']) {
      const resolve = createClientIpResolver({
        TRUST_PROXY_HOPS: hops,
        TRUST_PROXY_CIDRS: '10.0.0.0/8',
      });
      expect(resolve(peer, xff(client))).toBe(peer);
    }
    for (const cidrs of [
      '10.0.0.1',
      '10.0.0.0/33',
      '::1/129',
      '::ffff:10.0.0.0/129',
      'fe80::1%eth0/64',
      '10.0.0.0/-1',
      'not-an-ip/8',
      '10.0.0.0/8,',
      '10.0.0.0/8, invalid',
    ]) {
      const resolve = createClientIpResolver({ TRUST_PROXY_HOPS: '1', TRUST_PROXY_CIDRS: cidrs });
      expect(resolve(peer, xff(client))).toBe(peer);
    }
  });
});
