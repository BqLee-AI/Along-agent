import { isIP } from 'node:net';
import {
  OutboundError,
  outboundFetchWithOptions,
  type AuthorizeDispatch,
  type OutboundAddressPolicy,
  type OutboundFailure,
  type OutboundTransport,
} from '../../../platform/net/outbound-fetch.js';
import {
  connectOutboundWsWithOptions,
  type OutboundWsClient,
  type OutboundWsConnectOptions,
} from '../../../platform/net/outbound-ws.js';

export { OutboundError, type AuthorizeDispatch, type OutboundFailure, type OutboundWsClient };

function normalizedHttpOrigin(url: URL): string | null {
  if (url.protocol === 'https:' || url.protocol === 'http:') return url.origin;
  if (url.protocol === 'wss:') return `https://${url.host}`;
  if (url.protocol === 'ws:') return `http://${url.host}`;
  return null;
}

// Only literal private or loopback targets may be explicitly permitted for model
// providers; DNS names, link-local addresses and metadata endpoints cannot enter
// this exception, and other features (such as remote MCP) must not inherit it.
function isApprovedLocalOrigin(url: URL, address: string): boolean {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host !== address) return false;
  const family = isIP(address);
  let local = false;
  if (family === 4) {
    const [a, b] = address.split('.').map(Number) as [number, number];
    local = a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  } else if (family === 6) {
    const first = parseInt(address.split(':')[0] || '0', 16);
    local = address === '::1' || (first >= 0xfc00 && first <= 0xfdff);
  }
  if (!local) return false;
  const httpOrigin = normalizedHttpOrigin(url);
  return (process.env.MODEL_PROVIDER_ALLOWED_LOCAL_ORIGINS ?? '').split(',').some((entry) => {
    try {
      const allowed = new URL(entry.trim());
      return (
        (allowed.origin === url.origin || (httpOrigin !== null && allowed.origin === httpOrigin)) &&
        allowed.pathname === '/' &&
        !allowed.search &&
        !allowed.hash &&
        !allowed.username &&
        !allowed.password
      );
    } catch {
      return false;
    }
  });
}

// A deployment may explicitly trust fake-IP DNS for exact model-provider HTTPS/WSS origins.
// TLS still authenticates the original hostname; DNS answers are pinned in platform/net.
function isApprovedFakeDnsOrigin(url: URL, address: string): boolean {
  if (
    (url.protocol !== 'https:' && url.protocol !== 'wss:') ||
    isIP(url.hostname) !== 0 ||
    isIP(address) !== 4
  ) {
    return false;
  }
  const [a, b] = address.split('.').map(Number);
  if (a !== 198 || (b !== 18 && b !== 19)) return false;
  const httpsEquivalent = url.protocol === 'wss:' ? `https://${url.host}` : url.origin;
  return (process.env.MODEL_PROVIDER_ALLOWED_FAKE_DNS_ORIGINS ?? '').split(',').some((entry) => {
    const trimmed = entry.trim();
    return trimmed === url.origin || trimmed === httpsEquivalent;
  });
}

const modelProviderOutboundPolicy: OutboundAddressPolicy = {
  allowHttpOrigin: isApprovedLocalOrigin,
  allowNonPublicAddress: (url, address) =>
    isApprovedLocalOrigin(url, address) || isApprovedFakeDnsOrigin(url, address),
};

/**
 * Fetch adapter for model provider SDKs, delegating pinned transport and redirect
 * rejection to platform/net/outbound-fetch while keeping model-provider exceptions local.
 */
export async function outboundFetch(
  input: string | URL | Request,
  init?: RequestInit,
  authorizeDispatch?: AuthorizeDispatch,
): Promise<Response> {
  return outboundFetchWithOptions(input, init, {
    policy: modelProviderOutboundPolicy,
    ...(authorizeDispatch ? { authorizeDispatch } : {}),
  });
}

/**
 * SSRF-safe outbound WebSocket connector for model providers, sharing the exact same
 * local-origin and fake-DNS policy exceptions as `outboundFetch`.
 */
export async function outboundWsConnect(
  url: string,
  options: Omit<OutboundWsConnectOptions, 'policy'> = {},
): Promise<OutboundWsClient> {
  return connectOutboundWsWithOptions(url, {
    ...options,
    policy: modelProviderOutboundPolicy,
  });
}

/** Test-only dependency seam; never select dependencies from external input. */
export async function outboundFetchForTest(
  input: string | URL | Request,
  init: RequestInit | undefined,
  transport: OutboundTransport,
  authorizeDispatch?: AuthorizeDispatch,
): Promise<Response> {
  return outboundFetchWithOptions(input, init, {
    transport,
    policy: modelProviderOutboundPolicy,
    ...(authorizeDispatch ? { authorizeDispatch } : {}),
  });
}

/** JSON calls use the same pinned transport as SDK calls. */
export async function outboundJson(
  baseUrl: string,
  path: string,
  apiKey: string | null,
  body?: unknown,
): Promise<unknown> {
  let url: URL;
  try {
    const base = new URL(baseUrl);
    if (
      !['http:', 'https:'].includes(base.protocol) ||
      base.username ||
      base.password ||
      base.search ||
      base.hash
    )
      throw new Error();
    base.pathname = `${base.pathname.replace(/\/+$/, '')}/${path}`;
    url = base;
  } catch {
    throw new OutboundError('invalid_endpoint');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const response = await outboundFetch(url, {
      signal: controller.signal,
      method: payload === undefined ? 'GET' : 'POST',
      headers: {
        accept: 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: payload,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new OutboundError(
        response.status === 401 || response.status === 403
          ? 'authentication'
          : response.status === 404 || response.status === 405 || response.status === 501
            ? 'unsupported'
            : 'connection',
      );
    }
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 1048576) {
          await reader.cancel();
          throw new OutboundError('incompatible');
        }
        chunks.push(value);
      }
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new OutboundError('incompatible');
    }
  } catch (error) {
    if (controller.signal.aborted) throw new OutboundError('timeout');
    if (error instanceof OutboundError) throw error;
    throw new OutboundError('connection');
  } finally {
    clearTimeout(timer);
  }
}
