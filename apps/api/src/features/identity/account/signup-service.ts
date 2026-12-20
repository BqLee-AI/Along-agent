import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { z } from 'zod';
import type { authSignUpSchema } from '@along/contracts';
import { withSystemTransaction } from '../../../db/transaction.js';
import { recordSecurityAuditEvent } from '../../../platform/audit/security-audit.js';
import { notReady } from '../../../platform/errors.js';
import { requireIdentityMailReady, type IdentityMailConfig } from '../delivery/transport.js';
import { revokeChallenges } from '../security/credential-invalidation.js';
import {
  loadIdentityKeyring,
  lookupDigest,
  normalizeContactEmail,
  type IdentityKeyring,
} from '../security/email-security.js';
import { requireLookupKey } from '../security/lookup-key.js';
import { createAuth } from '../session/better-auth.js';
import { deriveAuthEmail } from '../session/crypto.js';
import {
  addressLock,
  conflict,
  consumeContactChallenge,
  findChallenge,
  issueChallenge,
  lockedChallenge,
  lockPendingInvitation,
  now,
  revokeInvitationRow,
} from './contact-challenges.js';

export interface SignupService {
  register(input: Omit<z.output<typeof authSignUpSchema>, 'captcha_token'>): Promise<void>;
  verify(token: string): Promise<void>;
}

export function createSignupService(
  pool: Pool,
  options: {
    secret?: string;
    origin?: string;
    keys?: IdentityKeyring;
    mail?: IdentityMailConfig;
  } = {},
): SignupService {
  const secret = options.secret ?? process.env.BETTER_AUTH_SECRET;
  return {
    async register(input) {
      const address = normalizeContactEmail(input.email);
      const keys = options.keys ?? loadIdentityKeyring();
      const digest = lookupDigest(keys, address.normalized);
      requireIdentityMailReady({ mail: options.mail });
      const auth = createAuth(pool, { secret, origin: options.origin });
      if (!auth) throw notReady('authentication unavailable');
      // Do the same expensive work for known addresses, outside the global lookup-key lock.
      const password = await (await auth.$context).password.hash(input.password);
      await withSystemTransaction(pool, async (client) => {
        await requireLookupKey(client, keys);
        await addressLock(client, digest);
        // Creating even an unadmitted user on an empty installation would close administrator setup.
        if (!(await client.query('SELECT 1 FROM installation_admin WHERE singleton')).rowCount)
          conflict('INITIALIZATION_REQUIRED');
        if (
          (await client.query('SELECT 1 FROM identity_contacts WHERE lookup_digest=$1', [digest]))
            .rowCount
        )
          return;
        const pending = (
          await client.query<{ user_id: string; generation: string }>(
            `SELECT c.user_id,c.generation FROM identity_challenges c JOIN users u ON u.id=c.user_id
           WHERE c.purpose='signup_verify' AND c.lookup_digest=$1 AND c.consumed_at IS NULL
             AND u.status='active' AND NOT EXISTS (SELECT FROM identity_account_admissions a WHERE a.user_id=u.id)
           ORDER BY c.created_at DESC,c.generation DESC LIMIT 1 FOR UPDATE OF u`,
            [digest],
          )
        ).rows[0];
        const at = await now(client);
        const name = input.display_name ?? 'Along';
        let userId: string;
        if (pending) {
          // Never activate a replacement password with a previous request's email link.
          userId = pending.user_id;
          await revokeChallenges(client, "user_id=$1 AND purpose='signup_verify'", [userId]);
          await client.query('UPDATE users SET display_name=$2,updated_at=$3 WHERE id=$1', [
            userId,
            name,
            at,
          ]);
          await client.query(
            'UPDATE auth_accounts SET password_hash=$2,updated_at=$3 WHERE user_id=$1',
            [userId, password, at],
          );
        } else {
          const bound = createAuth(pool, { secret, origin: options.origin, client });
          if (!bound) throw notReady('authentication unavailable');
          const { adapter } = await bound.$context;
          // Email login follows the verified contact, not the separate login-name namespace.
          const user = await adapter.create<{ id: string }>({
            model: 'user',
            data: {
              name,
              email: deriveAuthEmail(randomUUID(), process.env.AUTH_EMAIL_LOOKUP_SECRET || secret),
              emailVerified: false,
              createdAt: at,
              updatedAt: at,
            },
          });
          userId = user.id;
          await adapter.create({
            model: 'account',
            data: {
              userId,
              providerId: 'credential',
              accountId: userId,
              password,
              createdAt: at,
              updatedAt: at,
            },
          });
        }
        await issueChallenge(client, keys, {
          purpose: 'signup_verify',
          userId,
          digest,
          generation: Number(pending?.generation ?? 0) + 1,
          address: address.address,
          masked: address.masked,
          at,
        });
      });
    },
    async verify(token) {
      const keys = options.keys ?? loadIdentityKeyring();
      await withSystemTransaction(pool, async (client) => {
        await requireLookupKey(client, keys);
        const candidate = await findChallenge(client, keys, 'signup_verify', token);
        await addressLock(client, candidate.lookup_digest);
        const userId = candidate.user_id;
        const user = await client.query(
          "SELECT id FROM users WHERE id=$1 AND status='active' FOR UPDATE",
          [userId],
        );
        if (!user.rowCount) conflict('TOKEN_INVALID');
        const pending = await lockPendingInvitation(client, candidate.lookup_digest);
        const challenge = await lockedChallenge(client, candidate);
        if (
          (
            await client.query(
              `SELECT FROM identity_contacts WHERE lookup_digest=$1 OR user_id=$2
          UNION ALL SELECT FROM identity_account_admissions WHERE user_id=$2`,
              [challenge.lookup_digest, userId],
            )
          ).rowCount
        )
          conflict('TOKEN_INVALID');
        await client.query(
          "INSERT INTO identity_account_admissions(user_id,source,admitted_at) VALUES($1,'self_signup',clock_timestamp())",
          [userId],
        );
        await consumeContactChallenge(client, keys, challenge);
        if (pending) await revokeInvitationRow(client, pending);
        // Only verification admits the user. Retries and discarded candidates are not sign-ups.
        await recordSecurityAuditEvent(client, {
          ownerId: userId,
          actorId: userId,
          eventType: 'auth.sign_up',
          outcome: 'succeeded',
          metadata: { action: 'self_signup' },
        });
      });
    },
  };
}
