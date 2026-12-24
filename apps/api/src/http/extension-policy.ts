const UUID_SEGMENT = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const EXTENSION_ORIGIN_PATTERN = /^chrome-extension:\/\/[a-p]{32}$/;

const ALLOWED_GET_PATTERNS: readonly RegExp[] = [
  /^\/api\/v1\/me$/,
  /^\/api\/v1\/bots$/,
  new RegExp(`^/api/v1/bots/${UUID_SEGMENT}$`, 'i'),
  new RegExp(`^/api/v1/bots/${UUID_SEGMENT}/conversations$`, 'i'),
  /^\/api\/v1\/conversations$/,
  new RegExp(`^/api/v1/conversations/${UUID_SEGMENT}$`, 'i'),
  new RegExp(`^/api/v1/conversations/${UUID_SEGMENT}/bot$`, 'i'),
  new RegExp(`^/api/v1/conversations/${UUID_SEGMENT}/messages$`, 'i'),
  new RegExp(`^/api/v1/conversations/${UUID_SEGMENT}/runs$`, 'i'),
  new RegExp(`^/api/v1/conversations/${UUID_SEGMENT}/runs/${UUID_SEGMENT}$`, 'i'),
  new RegExp(`^/api/v1/conversations/${UUID_SEGMENT}/runs/${UUID_SEGMENT}/events$`, 'i'),
  /^\/api\/v1\/memories\/account\/settings$/,
  /^\/api\/v1\/local-browser\/leases$/,
  new RegExp(`^/api/v1/local-browser/leases/${UUID_SEGMENT}$`, 'i'),
  new RegExp(`^/api/v1/local-browser/leases/${UUID_SEGMENT}/next-command$`, 'i'),
];

const ALLOWED_POST_PATTERNS: readonly RegExp[] = [
  /^\/api\/v1\/bots$/,
  new RegExp(`^/api/v1/bots/${UUID_SEGMENT}/conversations$`, 'i'),
  /^\/api\/v1\/conversations\/messages$/,
  new RegExp(`^/api/v1/conversations/${UUID_SEGMENT}/runs/${UUID_SEGMENT}/actions/cancel$`, 'i'),
  new RegExp(`^/api/v1/conversations/${UUID_SEGMENT}/runs/${UUID_SEGMENT}/actions/resume$`, 'i'),
  /^\/api\/v1\/memories\/account$/,
  /^\/api\/v1\/standing-tasks\/extension-prefill$/,
  /^\/api\/v1\/local-browser\/leases$/,
  new RegExp(`^/api/v1/local-browser/leases/${UUID_SEGMENT}/(heartbeat|grant-origin|revoke)$`, 'i'),
  new RegExp(`^/api/v1/local-browser/leases/${UUID_SEGMENT}/commands/${UUID_SEGMENT}/result$`, 'i'),
  new RegExp(
    `^/api/v1/local-browser/leases/${UUID_SEGMENT}/approvals/${UUID_SEGMENT}/decide$`,
    'i',
  ),
];

/**
 * Default-deny route whitelist for paired browser extension tokens.
 * Admin, account/credential/token management, approvals confirm/reject, standing-tasks
 * creation/control, connectors, workspaces, and model provider credentials are always denied.
 */
export function isExtensionRouteAllowed(method: string, pathname: string): boolean {
  const upper = method.toUpperCase();
  if (upper === 'GET') return ALLOWED_GET_PATTERNS.some((pattern) => pattern.test(pathname));
  if (upper === 'POST') return ALLOWED_POST_PATTERNS.some((pattern) => pattern.test(pathname));
  return false;
}

/** True if either GET or POST is permitted for this pathname (used for OPTIONS preflight). */
export function isExtensionPreflightPathAllowed(pathname: string): boolean {
  return (
    ALLOWED_GET_PATTERNS.some((pattern) => pattern.test(pathname)) ||
    ALLOWED_POST_PATTERNS.some((pattern) => pattern.test(pathname))
  );
}

/**
 * Controlled cross-origin policy for Chrome / Edge MV3 extensions.
 * Never accepts wildcard `*`, `null`, or ordinary third-party http(s) origins.
 * Operators may optionally pin explicit origins via `ALONG_EXTENSION_ALLOWED_ORIGINS`
 * (comma-separated) or `ALONG_EXTENSION_ID`.
 */
export function isAllowedExtensionOrigin(origin: string | null | undefined): origin is string {
  if (!origin || !EXTENSION_ORIGIN_PATTERN.test(origin)) return false;
  const pinnedList = process.env.ALONG_EXTENSION_ALLOWED_ORIGINS?.trim();
  if (pinnedList) {
    const allowed = pinnedList
      .split(',')
      .map((item) => item.trim())
      .filter((item) => EXTENSION_ORIGIN_PATTERN.test(item));
    return allowed.includes(origin);
  }
  const pinnedId = process.env.ALONG_EXTENSION_ID?.trim();
  if (pinnedId) {
    return origin === `chrome-extension://${pinnedId}`;
  }
  return true;
}

export function isSameAppOrigin(origin: string, requestUrl: string): boolean {
  const configured = URL.parse(process.env.APP_ORIGIN ?? 'http://localhost:3000')?.origin;
  if (configured && origin === configured) return true;
  const target = URL.parse(requestUrl)?.origin;
  return Boolean(target && origin === target);
}

export function extensionCorsHeaders(origin: string, preflight = false): Record<string, string> {
  const base: Record<string, string> = {
    'access-control-allow-origin': origin,
    'access-control-expose-headers': 'x-request-id, x-conversation-id, x-run-id',
    vary: 'Origin',
  };
  if (preflight) {
    base['access-control-allow-methods'] = 'GET, POST, OPTIONS';
    base['access-control-allow-headers'] =
      'Authorization, Content-Type, Idempotency-Key, X-Request-Id';
    base['access-control-max-age'] = '600';
  }
  return base;
}
