import { createHmac } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withSystemClient } from '../../db/transaction.js';
import { ApplicationError, notReady } from '../errors.js';
import { chargeFixedWindow } from './fixed-window.js';

export interface ApiRateLimitPolicy {
  scope: string;
  dimension: 'ip' | 'owner' | 'address' | 'token';
  limit: number;
  windowSeconds: number;
}

export interface EffectiveApiRateLimitPolicy extends ApiRateLimitPolicy {
  enabled: boolean;
}

/**
 * Resolve API rate-limit env flags and multiplier using the exact validation
 * and floor semantics shared by HTTP routes and worker IM inbound admission.
 */
export function resolveEffectiveApiRateLimitPolicy<T extends ApiRateLimitPolicy>(
  policy: T,
  env: NodeJS.ProcessEnv = process.env,
  enabledOverride?: boolean,
): T & { enabled: boolean } {
  const enabled = enabledOverride ?? !['false', '0'].includes(env.API_RATE_LIMIT_ENABLED ?? 'true');
  const multiplier = Number(env.API_RATE_LIMIT_MULTIPLIER ?? 1);
  if (
    enabled &&
    (!Number.isFinite(multiplier) || multiplier <= 0 || multiplier * 120 >= 2147483647)
  )
    throw new Error('Invalid API_RATE_LIMIT_MULTIPLIER');
  const limit = enabled ? Math.max(1, Math.floor(policy.limit * multiplier)) : policy.limit;
  return { ...policy, enabled, limit };
}

/**
 * Charge an API rate-limit bucket inside the caller's existing PoolClient transaction.
 * Follows chargeFixedWindow's contract: returns 0 when admitted, or positive seconds
 * until window reset when rejected, letting callers commit rejected counts atomically.
 * Database errors propagate directly so callers roll back rather than masking failures.
 */
export async function consumeApiRateLimitWithClient(
  client: PoolClient,
  { scope, dimension, subject, limit, windowSeconds }: ApiRateLimitPolicy & { subject: string },
  key: string | Buffer | undefined = process.env.BETTER_AUTH_SECRET,
): Promise<number> {
  if (!key?.length) throw notReady('API rate limit unavailable');
  const digest = createHmac('sha256', key)
    .update('api-rate-limit:v1:')
    .update(scope)
    .update('\0')
    .update(subject)
    .digest();
  return chargeFixedWindow(
    client,
    {
      action: scope,
      dimension: dimension === 'owner' ? 'actor' : dimension,
      digest,
      seconds: windowSeconds,
      limit,
    },
    'api-rate-limit:v1',
  );
}

export async function consumeApiRateLimit(
  pool: Pool | null,
  policy: ApiRateLimitPolicy & { subject: string },
  key: string | Buffer | undefined = process.env.BETTER_AUTH_SECRET,
): Promise<void> {
  if (!pool || !key?.length) throw notReady('API rate limit unavailable');
  const retryAfter = await withSystemClient(pool, (client) =>
    consumeApiRateLimitWithClient(client, policy, key),
  ).catch((error) => {
    throw error instanceof ApplicationError ? error : notReady('API rate limit unavailable');
  });
  if (retryAfter)
    throw new ApplicationError(429, 'RATE_LIMITED', 'API rate limit exceeded', {
      retry_after_seconds: retryAfter,
    });
}

function within(pathname: string, root: string): boolean {
  return pathname === root || pathname.startsWith(root + '/');
}

export function resolveApiRateLimitPolicy(
  method: string,
  pathname: string,
): (ApiRateLimitPolicy & { dimension: 'ip' | 'owner' }) | null {
  if (
    !pathname.startsWith('/api/v1/') ||
    (method !== 'POST' && method !== 'PUT' && method !== 'PATCH' && method !== 'DELETE')
  )
    return null;

  if (method === 'POST') {
    switch (pathname) {
      case '/api/v1/auth/sign-up':
        return { scope: 'auth:sign-up', dimension: 'ip', limit: 10, windowSeconds: 3600 };
      case '/api/v1/auth/sign-up/verify':
        return { scope: 'auth:sign-up/verify', dimension: 'ip', limit: 20, windowSeconds: 900 };
      case '/api/v1/auth/initialize':
        return { scope: 'auth:initialize', dimension: 'ip', limit: 10, windowSeconds: 900 };
      case '/api/v1/auth/claim':
        return { scope: 'auth:claim', dimension: 'ip', limit: 10, windowSeconds: 900 };
      // These anonymous routes already have identity-specific quotas.
      case '/api/v1/auth/sign-in':
      case '/api/v1/auth/invitations/accept':
      case '/api/v1/auth/password/forgot':
      case '/api/v1/auth/password/reset':
        return null;
    }
  }

  if (
    pathname === '/api/v1/conversations/messages' ||
    /^\/api\/v1\/conversations\/[^/]+\/messages$/.test(pathname)
  )
    return { scope: 'conversations:messages', dimension: 'owner', limit: 30, windowSeconds: 60 };
  if (within(pathname, '/api/v1/model-providers'))
    return { scope: 'model-providers', dimension: 'owner', limit: 30, windowSeconds: 60 };
  if (within(pathname, '/api/v1/office'))
    return { scope: 'office', dimension: 'owner', limit: 30, windowSeconds: 60 };
  if (within(pathname, '/api/v1/connectors'))
    return { scope: 'connectors', dimension: 'owner', limit: 30, windowSeconds: 60 };
  if (within(pathname, '/api/v1/mcp-servers'))
    return { scope: 'mcp-servers', dimension: 'owner', limit: 30, windowSeconds: 60 };
  if (within(pathname, '/api/v1/desktop/devices'))
    return { scope: 'desktop:devices', dimension: 'owner', limit: 10, windowSeconds: 900 };
  if (within(pathname, '/api/v1/desktop/skydive'))
    return { scope: 'desktop:skydive', dimension: 'owner', limit: 20, windowSeconds: 900 };
  return { scope: 'owner:write', dimension: 'owner', limit: 120, windowSeconds: 60 };
}
