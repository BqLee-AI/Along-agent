import { createHmac } from 'node:crypto';
import type { Pool } from 'pg';
import { withSystemTransaction } from '../../../db/transaction.js';
import { ApplicationError, notReady } from '../../../platform/errors.js';
import { chargeFixedWindow, type FixedWindow } from '../../../platform/rate-limit/fixed-window.js';
import type { IdentityKeyring } from './email-security.js';

export type IdentityQuotaAction =
  | 'sign_in'
  | 'forgot'
  | 'accept'
  | 'reset'
  | 'contact_request'
  | 'contact_verify'
  | 'invite_create'
  | 'invite_resend'
  | 'password_write';
export interface IdentityQuotaSubjects {
  ip: string;
  identifier?: string;
  address?: string;
  actor?: string;
  token?: string;
}
export async function consumeIdentityQuota(
  pool: Pool,
  keys: IdentityKeyring,
  action: IdentityQuotaAction,
  subjects: IdentityQuotaSubjects,
): Promise<void> {
  const quotas: FixedWindow[] = [];
  function add(
    dimension: keyof IdentityQuotaSubjects,
    limit: number,
    seconds: number,
    scope = action,
  ): void {
    const input = subjects[dimension];
    if (
      typeof input !== 'string' ||
      ((dimension === 'ip' || dimension === 'actor') && input.length === 0)
    )
      throw notReady('identity quota context unavailable');
    // Invalid tokens still consume quota, without allocating unbounded input copies.
    const value =
      dimension === 'identifier' || dimension === 'address'
        ? input.slice(0, 4096).trim().toLowerCase()
        : input.slice(0, 4096);
    quotas.push({
      action: scope,
      dimension,
      limit,
      seconds,
      digest: createHmac('sha256', keys.rateLimit.key)
        .update(`identity:quota:v1:${dimension}:`)
        .update(value)
        .digest(),
    });
  }
  switch (action) {
    case 'sign_in':
      add('identifier', 10, 900);
      add('ip', 60, 900);
      break;
    case 'forgot':
      add('address', 3, 3600);
      add('ip', 20, 3600);
      break;
    case 'accept':
    case 'reset':
      add('token', 10, 900);
      add('ip', 60, 900);
      break;
    case 'contact_request':
      add('actor', 5, 3600);
      add('ip', 30, 3600);
      add('address', 3, 3600);
      break;
    case 'contact_verify':
      add('actor', 5, 3600, 'contact_request');
      add('ip', 30, 3600, 'contact_request');
      add('token', 10, 900);
      break;
    case 'invite_create':
    case 'invite_resend':
      add('actor', 20, 3600, 'invite_create');
      add('ip', 60, 3600, 'invite_create');
      // A missing/closed resend target still charges actor/IP, but has no
      // recipient to charge. Creation always requires its address dimension.
      if (action === 'invite_create' || subjects.address !== undefined)
        add('address', 3, 3600, 'invite_create');
      break;
    case 'password_write':
      add('actor', 10, 900);
      add('ip', 60, 900);
      break;
    default:
      throw notReady('identity quota action unavailable');
  }
  // Every action locks its IP first; the remaining shared dimensions retain a
  // consistent order across actions (notably contact and invite operations).
  quotas.sort(
    (a, b) =>
      Number(b.dimension === 'ip') - Number(a.dimension === 'ip') ||
      `${a.action}:${a.dimension}`.localeCompare(`${b.action}:${b.dimension}`),
  );
  let retryAfter = 0;
  try {
    await withSystemTransaction(pool, async (client) => {
      for (const quota of quotas) {
        const retry = await chargeFixedWindow(client, quota, keys.rateLimit.id, 86400);
        retryAfter = Math.max(retryAfter, retry);
        // Commit the rejected IP charge without creating attacker-chosen subject rows.
        if (retry && quota.dimension === 'ip') break;
      }
    });
  } catch {
    throw notReady('identity quota unavailable');
  }
  if (retryAfter)
    throw new ApplicationError(429, 'RATE_LIMITED', 'identity rate limit exceeded', {
      retry_after_seconds: retryAfter,
    });
}
