import { isIP } from 'node:net';
import type { McpServerAuthKind } from '@along/contracts';
import { ApplicationError } from '../../platform/errors.js';
import { isPublicAddress } from '../../platform/public-address.js';
import type { OutboundAddressPolicy } from '../../platform/net/outbound-fetch.js';

const RAW_USERINFO_PATTERN = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i;

const FORBIDDEN_AUTH_HEADERS = new Set([
  'host',
  'cookie',
  'set-cookie',
  'forwarded',
  'x-real-ip',
  'via',
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'content-type',
  'content-encoding',
  'accept',
  'accept-encoding',
  'origin',
  'referer',
  'user-agent',
  'cache-control',
  'pragma',
  'expect',
  'range',
  'mcp-session-id',
  'mcp-protocol-version',
  'last-event-id',
]);

const FORBIDDEN_AUTH_HEADER_PREFIXES = ['x-forwarded-', 'proxy-', 'sec-', 'if-'];

function unprocessable(message: string, reason: string): ApplicationError {
  return new ApplicationError(422, 'VALIDATION_ERROR', message, { reason });
}

function isDisallowedHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.+$/, '');
  if (!lower) return true;
  if (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower.endsWith('.home.arpa') ||
    lower.endsWith('.arpa')
  ) {
    return true;
  }
  // Public DNS names have at least two labels; single-label names resolve locally/intranet.
  if (isIP(lower) === 0 && !lower.includes('.')) {
    return true;
  }
  return false;
}

/**
 * Validates and canonicalizes a managed MCP endpoint URL at registration or update time.
 * Rejects plaintext HTTP (unless explicitly permitted by an isolated test policy),
 * URL userinfo, fragments, query parameters (no URL-embedded secrets), local/intranet
 * names, and non-public IP literals. Never inherits model-provider env exceptions.
 */
export function normalizeMcpEndpointUrl(raw: string, testPolicy?: OutboundAddressPolicy): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\s\\\r\n\0]/.test(trimmed)) {
    throw unprocessable('invalid mcp endpoint url', 'INVALID_ENDPOINT');
  }
  if (RAW_USERINFO_PATTERN.test(trimmed)) {
    throw unprocessable('mcp endpoint url must not contain userinfo', 'INVALID_ENDPOINT');
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw unprocessable('invalid mcp endpoint url', 'INVALID_ENDPOINT');
  }
  if (url.username || url.password || url.hash || url.search) {
    throw unprocessable(
      'mcp endpoint url must not contain userinfo, query parameters, or fragments',
      'INVALID_ENDPOINT',
    );
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol === 'http:') {
    if (!testPolicy?.allowHttpOrigin?.(url, hostname)) {
      throw unprocessable('mcp endpoint must use https', 'BLOCKED_ENDPOINT');
    }
  } else if (url.protocol !== 'https:') {
    throw unprocessable('mcp endpoint must use https', 'INVALID_ENDPOINT');
  }

  const ipFamily = isIP(hostname);
  if (ipFamily !== 0) {
    if (!isPublicAddress(hostname) && !testPolicy?.allowNonPublicAddress?.(url, hostname)) {
      throw unprocessable('mcp endpoint address is not publicly routable', 'BLOCKED_ENDPOINT');
    }
  } else if (isDisallowedHostname(hostname)) {
    throw unprocessable('mcp endpoint hostname is not publicly routable', 'BLOCKED_ENDPOINT');
  }

  const canonical = url.toString();
  // Re-check length after URL normalization/percent-encoding so stored URLs never violate DB bounds.
  if (canonical.length > 2048) {
    throw unprocessable('mcp endpoint url exceeds maximum length', 'INVALID_ENDPOINT');
  }
  return canonical;
}

/**
 * Normalizes and validates the auth header name for an MCP server auth configuration.
 * Prevents overriding Host, forwarding, Cookie, or HTTP/MCP protocol control headers.
 */
export function normalizeMcpAuthHeaderName(
  authKind: McpServerAuthKind,
  rawHeaderName: string | null | undefined,
): string | null {
  if (authKind === 'none') {
    if (rawHeaderName !== undefined && rawHeaderName !== null) {
      throw unprocessable('anonymous mcp server must not specify auth_header_name', 'INVALID_AUTH');
    }
    return null;
  }
  if (authKind === 'bearer') {
    if (rawHeaderName === undefined || rawHeaderName === null) {
      return 'authorization';
    }
    const normalized = rawHeaderName.trim().toLowerCase();
    if (normalized !== 'authorization') {
      throw unprocessable('bearer auth must use the authorization header', 'INVALID_AUTH_HEADER');
    }
    return 'authorization';
  }
  // authKind === 'header'
  if (typeof rawHeaderName !== 'string' || !rawHeaderName.trim()) {
    throw unprocessable('header auth requires auth_header_name', 'INVALID_AUTH_HEADER');
  }
  const normalized = rawHeaderName.trim().toLowerCase();
  if (normalized.length > 64 || !/^[a-z0-9-]+$/.test(normalized)) {
    throw unprocessable('invalid auth header name', 'INVALID_AUTH_HEADER');
  }
  if (
    FORBIDDEN_AUTH_HEADERS.has(normalized) ||
    FORBIDDEN_AUTH_HEADER_PREFIXES.some((prefix) => normalized.startsWith(prefix))
  ) {
    throw unprocessable('auth header name is forbidden', 'FORBIDDEN_AUTH_HEADER');
  }
  return normalized;
}
