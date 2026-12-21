import { createHmac } from 'node:crypto';
import type { Pool } from 'pg';
import { withSystemClient } from '../../db/transaction.js';
import { ApplicationError, notReady } from '../errors.js';
import { chargeFixedWindow } from './fixed-window.js';

export interface ApiRateLimitPolicy {
  scope: string;
  dimension: 'ip' | 'owner' | 'address' | 'token';
  limit: number;
  windowSeconds: number;
}

export async function consumeApiRateLimit(
  pool: Pool | null,
  { scope, dimension, subject, limit, windowSeconds }: ApiRateLimitPolicy & { subject: string },
  key: string | Buffer | undefined = process.env.BETTER_AUTH_SECRET,
): Promise<void> {
  if (!pool || !key?.length) throw notReady('API rate limit unavailable');
  const digest = createHmac('sha256', key)
    .update('api-rate-limit:v1:')
    .update(scope)
    .update('\0')
    .update(subject)
    .digest();
  const retryAfter = await withSystemClient(pool, (client) =>
    chargeFixedWindow(
      client,
      {
        action: scope,
        dimension: dimension === 'owner' ? 'actor' : dimension,
        digest,
        seconds: windowSeconds,
        limit,
      },
      'api-rate-limit:v1',
    ),
  ).catch(() => {
    throw notReady('API rate limit unavailable');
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
  if (within(pathname, '/api/v1/auth/extension-tokens'))
    return { scope: 'auth:extension-tokens', dimension: 'owner', limit: 10, windowSeconds: 900 };
  return { scope: 'owner:write', dimension: 'owner', limit: 120, windowSeconds: 60 };
}
