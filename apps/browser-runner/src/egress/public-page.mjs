import { Resolver } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { MIMEType } from 'node:util';
import {
  HttpError,
  MAX_DOWNLOAD_BYTES,
  MAX_PAGE_BYTES,
  MAX_URL_BYTES,
  readBytes,
} from '../shared/http.mjs';

const blocked = new BlockList();
// IANA special-purpose, loopback, LAN, link-local, multicast and reserved ranges;
// include Azure's platform virtual address, which is not in a private range.
for (const [network, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['168.63.129.16', 32],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
])
  blocked.addSubnet(network, bits, 'ipv4');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const [network, bits] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
]) {
  blocked.addSubnet(network, bits, 'ipv6');
}

export function deploymentBlockList(value) {
  const list = new BlockList();
  for (const prefix of value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)) {
    const [address, length, extra] = prefix.split('/');
    const family = isIP(address);
    if (!family || !/^\d{1,3}$/.test(length ?? '') || extra !== undefined) {
      throw new Error('BROWSER_EGRESS_BLOCK_CIDRS must contain comma-separated CIDR prefixes');
    }
    list.addSubnet(address, Number(length), family === 4 ? 'ipv4' : 'ipv6');
  }
  return list;
}

const forbidden = () => new HttpError(403, 'destination_not_public');
const invalidUrl = () => new HttpError(400, 'invalid_url');
const unsupported = (download) =>
  new HttpError(415, download ? 'unsupported_download' : 'unsupported_page');
const redirects = new Set([301, 302, 303, 307, 308]);
const pageTypes = ['text/html', 'text/plain', 'application/xhtml+xml'];
const downloadTypes = ['text/csv', 'application/csv'];

export function publicUrl(input, base) {
  // eslint-disable-next-line no-control-regex -- Delimiters and C0 controls must not be silently normalized as URL input.
  if (!input || Buffer.byteLength(input) > MAX_URL_BYTES || /[\u0000-\u0020\u007f\\]/u.test(input))
    throw invalidUrl();
  // URL parsing elides empty userinfo, so check the supplied authority as well.
  const authority = /^(?:https:)?\/{2,}([^/?#]*)/iu.exec(input)?.[1];
  let url;
  try {
    url = new URL(input, base);
  } catch {
    throw invalidUrl();
  }
  if (
    (!base && !/^https:\/\/[^/]/iu.test(input)) ||
    url.protocol !== 'https:' ||
    !url.hostname ||
    url.username ||
    url.password ||
    authority?.includes('@') ||
    url.port
  )
    throw invalidUrl();
  url.hash = '';
  if (Buffer.byteLength(url.href) > MAX_URL_BYTES) throw invalidUrl();
  return url;
}

function hostnameOf(url) {
  return url.hostname.replace(/^\[|\]$/g, '');
}

function isPublic(address, family, deploymentBlocked) {
  const kind = family === 4 ? 'ipv4' : 'ipv6';
  return (
    (family === 4 || (family === 6 && !address.includes('%') && globalV6.check(address, 'ipv6'))) &&
    !blocked.check(address, kind) &&
    !deploymentBlocked?.check(address, kind)
  );
}

// Cloud deployments must set explicit public resolvers, because the host list
// may contain cluster-internal DNS. Unconfigured local Compose keeps system DNS.
// Bare public IPs only: no server names, scope IDs or nonstandard ports.
export function publicDnsResolver(value, deploymentBlocked) {
  if (!value) return resolveName;
  const servers = value.split(',').map((part) => part.trim());
  if (servers.some((address) => !isPublic(address, isIP(address), deploymentBlocked))) {
    throw new Error('BROWSER_EGRESS_DNS_SERVERS must contain comma-separated public IP addresses');
  }
  return (hostname, signal) => resolveName(hostname, signal, servers);
}

function onlyAddresses(result) {
  return result.catch((error) => {
    if (error.code === 'ENODATA' || error.code === 'ENOTFOUND') return [];
    throw error;
  });
}

async function resolveName(hostname, signal, servers) {
  signal.throwIfAborted();
  const resolver = new Resolver({ timeout: 1500, tries: 2 });
  if (servers) resolver.setServers(servers);
  const abort = () => resolver.cancel();
  signal.addEventListener('abort', abort, { once: true });
  try {
    const [v4, v6] = await Promise.all([
      onlyAddresses(resolver.resolve4(hostname)),
      onlyAddresses(resolver.resolve6(hostname)),
    ]);
    return [...v4, ...v6];
  } finally {
    signal.removeEventListener('abort', abort);
    resolver.cancel();
    signal.throwIfAborted();
  }
}

export async function resolvePublicAddress(url, signal, resolve = resolveName, deploymentBlocked) {
  const hostname = hostnameOf(url);
  const addresses = isIP(hostname) ? [hostname] : await resolve(hostname, signal);
  // Reject mixed public/private DNS answers too. Prefer A when both are available.
  const validated = addresses.map((address) => ({ address, family: isIP(address) }));
  if (
    !validated.length ||
    validated.some(({ address, family }) => !isPublic(address, family, deploymentBlocked))
  )
    throw forbidden();
  return validated.find(({ family }) => family === 4) ?? validated[0];
}

function get(url, pin, signal, accept) {
  return openPinnedHttps(url, pin, signal, {
    method: 'GET',
    headers: { accept, 'accept-encoding': 'identity' },
  });
}

export function openPinnedHttps(
  url,
  { address, family },
  signal,
  { method, headers, body, effect = method !== 'GET' && method !== 'HEAD', dispatchDeadline },
  open = request,
) {
  return new Promise((resolve, reject) => {
    const req = open(
      {
        hostname: hostnameOf(url),
        port: 443,
        path: url.href.slice(url.origin.length), // Preserve an explicitly empty query.
        method,
        agent: false,
        autoSelectFamily: false,
        family,
        signal,
        rejectUnauthorized: true,
        maxHeaderSize: 8192,
        // Keep the original hostname for Host, SNI and certificate verification;
        // the connection itself cannot resolve the name again.
        lookup: (_host, _options, callback) => callback(null, address, family),
        headers,
      },
      resolve,
    );
    req.once('error', reject);
    if (!effect) {
      req.end();
    } else {
      // agent:false guarantees a fresh handshake. Do not queue request bytes
      // while connecting: a cancellation received during TLS must win.
      req.once('socket', (socket) => {
        socket.once('secureConnect', () => {
          if (signal.aborted) req.destroy(signal.reason);
          else if (!Number.isSafeInteger(dispatchDeadline) || Date.now() >= dispatchDeadline)
            req.destroy(new HttpError(409, 'dispatch_window_expired'));
          else req.end(body);
        });
      });
    }
  });
}

function contentType(header, download) {
  let mime;
  try {
    mime = new MIMEType(header ?? '');
  } catch {
    throw unsupported(download);
  }
  if (!(download ? downloadTypes : pageTypes).includes(mime.essence)) throw unsupported(download);
  if (download) return 'text/csv';
  const charset = mime.params.get('charset');
  return charset && /^[a-z0-9_:.-]{1,64}$/iu.test(charset)
    ? `${mime.essence}; charset=${charset}`
    : mime.essence;
}

export function fetchPublicPage(input, signal, dependencies) {
  return fetchPublic(input, signal, dependencies);
}

export function fetchPublicDownload(input, pageUrl, signal, dependencies) {
  return fetchPublic(input, signal, dependencies, publicUrl(pageUrl).origin);
}

async function fetchPublic(
  input,
  signal,
  { resolve, open = get, deploymentBlocked } = {},
  downloadOrigin,
) {
  const limit = downloadOrigin ? MAX_DOWNLOAD_BYTES : MAX_PAGE_BYTES;
  const accept = (downloadOrigin ? downloadTypes : pageTypes).join(', ');
  let url = publicUrl(input);
  for (let hop = 0; ; hop++) {
    signal.throwIfAborted();
    if (downloadOrigin && url.origin !== downloadOrigin)
      throw new HttpError(403, 'download_cross_origin');
    const pin = await resolvePublicAddress(url, signal, resolve, deploymentBlocked);
    const response = await open(url, pin, signal, accept);
    try {
      if (redirects.has(response.statusCode)) {
        if (hop >= 4 || typeof response.headers.location !== 'string')
          throw new HttpError(502, 'redirect_failed');
        url = publicUrl(response.headers.location, url);
        continue;
      }
      if (response.statusCode !== 200) throw new HttpError(502, 'upstream_failed');
      const encoding = response.headers['content-encoding'];
      if (encoding && encoding.toLowerCase() !== 'identity') throw unsupported(downloadOrigin);
      const type = contentType(response.headers['content-type'], downloadOrigin);
      const tooLarge = new HttpError(413, downloadOrigin ? 'download_too_large' : 'page_too_large');
      if (Number(response.headers['content-length']) > limit) throw tooLarge;
      const payload = await readBytes(response, limit, signal, tooLarge);
      return {
        headers: {
          'content-type': type,
          [downloadOrigin ? 'x-download-url' : 'x-page-url']: url.href,
        },
        payload,
      };
    } finally {
      // Never follow Node's redirects or download bodies for rejected hops.
      response.on('error', () => {});
      response.destroy();
    }
  }
}
