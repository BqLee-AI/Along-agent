import { BlockList, isIP } from 'node:net';

function canonicalIpv6(value: string): string {
  return new URL(`http://[${value}]/`).hostname.slice(1, -1);
}

function normalizeIp(value: string): string | null {
  // Scoped addresses aren't valid forwarded client identities.
  if (value.includes('%')) return null;
  const family = isIP(value);
  if (family === 4) return value;
  if (family !== 6) return null;
  const canonical = canonicalIpv6(value);
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(canonical);
  if (!mapped) return canonical;
  // IPv4-mapped IPv6 and IPv4 must share both the CIDR match and rate-limit key.
  const high = parseInt(mapped[1], 16);
  const low = parseInt(mapped[2], 16);
  return `${high >>> 8}.${high & 255}.${low >>> 8}.${low & 255}`;
}

function forwardedIp(value: string): string | null {
  const address = normalizeIp(value);
  if (address !== null) return address;
  const bracketed = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(value);
  if (bracketed && isIP(bracketed[1]) === 6 && Number(bracketed[2] ?? 0) <= 65535)
    return normalizeIp(bracketed[1]);
  const withPort = /^([^:]+):(\d{1,5})$/.exec(value);
  if (withPort && isIP(withPort[1]) === 4 && Number(withPort[2]) <= 65535) return withPort[1];
  return null;
}

function addTrustedNetwork(value: string, ipv4: BlockList, ipv6: BlockList): boolean {
  const match = /^([^/]+)\/(\d+)$/.exec(value.trim());
  if (!match) return false;
  const originalFamily = isIP(match[1]);
  let address = normalizeIp(match[1]);
  let bits = Number(match[2]);
  if (address === null || bits > (originalFamily === 4 ? 32 : 128)) return false;
  let family = isIP(address);
  if (originalFamily === 6 && family === 4) {
    // A CIDR contained in the mapped range is equivalent to an IPv4 CIDR.
    if (bits >= 96) bits -= 96;
    else {
      address = canonicalIpv6(match[1]);
      family = 6;
    }
  }
  if (family === 4) ipv4.addSubnet(address, bits, 'ipv4');
  else ipv6.addSubnet(address, bits, 'ipv6');
  return true;
}

// RFC 7239 permits quoted parameters containing list/parameter separators.
function splitForwarded(value: string, separator: ',' | ';'): string[] | null {
  const parts: string[] = [];
  let quoted = false;
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (char === '"') quoted = !quoted;
    else if (quoted && char === '\\') i++;
    else if (!quoted && char === separator) {
      parts.push(value.slice(start, i));
      start = i + 1;
    }
  }
  if (quoted) return null;
  parts.push(value.slice(start));
  return parts;
}

const token = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const quotedString = /^"(?:[^"\\]|\\.)*"$/;

function forwardedAddress(element: string): string | null {
  const pairs = splitForwarded(element, ';');
  if (!pairs) return null;
  let address: string | null = null;
  for (const pair of pairs) {
    const equals = pair.indexOf('=');
    if (equals < 0) return null;
    const name = pair.slice(0, equals).trim().toLowerCase();
    const value = pair.slice(equals + 1).trim();
    if (!token.test(name) || (!token.test(value) && !quotedString.test(value))) return null;
    if (name !== 'for') continue;
    if (address !== null) return null;
    address = forwardedIp(
      value.startsWith('"') ? value.slice(1, -1).replace(/\\(.)/g, '$1') : value,
    );
    if (address === null) return null;
  }
  return address;
}

/** Compile proxy trust once at listener creation. Invalid configuration trusts no headers. */
export function createClientIpResolver(env: NodeJS.ProcessEnv = process.env) {
  // BlockList matches IPv4 addresses against IPv6 rules as mapped addresses.
  // Separate lists preserve the normalized address family's trust boundary.
  const ipv4 = new BlockList();
  const ipv6 = new BlockList();
  let hasNetworks = false;
  let valid = true;
  if (env.TRUST_PROXY_CIDRS?.trim()) {
    for (const entry of env.TRUST_PROXY_CIDRS.split(',')) {
      if (!addTrustedNetwork(entry, ipv4, ipv6)) valid = false;
      else hasNetworks = true;
    }
  }
  // An explicit zero disables proxy trust; CIDRs alone allow a CIDR-bounded chain.
  let hops = hasNetworks ? Infinity : 0;
  if (env.TRUST_PROXY_HOPS !== undefined) {
    const value = env.TRUST_PROXY_HOPS.trim();
    hops = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(hops)) valid = false;
  }
  if (!valid) hops = 0;

  function inTrustedNetwork(address: string): boolean {
    return isIP(address) === 4 ? ipv4.check(address, 'ipv4') : ipv6.check(address, 'ipv6');
  }

  return (remoteAddress: string | null | undefined, headers: Headers): string | null => {
    const peer = remoteAddress ? normalizeIp(remoteAddress) : null;
    if (peer === null || hops === 0) return peer;
    const trustedPeer = hasNetworks && inTrustedNetwork(peer);
    if (hasNetworks && !trustedPeer) return peer;

    let chain: string[] | null;
    let parse: (element: string) => string | null;
    const xff = headers.get('x-forwarded-for');
    if (xff !== null) {
      chain = xff.split(',');
      parse = (element) => forwardedIp(element.trim());
    } else {
      // A hop count cannot authenticate alternative forwarding headers by itself.
      if (!trustedPeer) return peer;
      const forwarded = headers.get('forwarded');
      if (forwarded === null) {
        const cloudflare = headers.get('cf-connecting-ip');
        return (cloudflare !== null && normalizeIp(cloudflare.trim())) || peer;
      }
      chain = splitForwarded(forwarded, ',');
      parse = forwardedAddress;
    }
    if (chain === null) return peer;

    // Walk outward from the socket, and stop at the first untrusted or invalid hop.
    // Values further left of that boundary are not evidence about the client.
    let current = peer;
    let peeled = 0;
    for (let i = chain.length - 1; i >= 0 && peeled < hops; i--, peeled++) {
      if (peeled > 0 && hasNetworks && !inTrustedNetwork(current)) break;
      const next = parse(chain[i]);
      if (next === null) break;
      current = next;
    }
    return current;
  };
}
