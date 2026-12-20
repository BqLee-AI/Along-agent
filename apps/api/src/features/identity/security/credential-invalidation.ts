import type { PoolClient } from 'pg';
import { notifyAuthRevoked } from '../../../db/signal-hub.js';
import { setTransactionOwner } from '../../../db/transaction.js';

/** `condition` is a trusted SQL fragment built by identity code, never from input. */
export async function revokeChallenges(client: PoolClient, condition: string, args: unknown[]) {
  await client.query(
    `UPDATE identity_challenges SET revoked_at=COALESCE(revoked_at,clock_timestamp()) WHERE ${condition} AND consumed_at IS NULL`,
    args,
  );
  await client.query(
    `UPDATE identity_mail_deliveries d SET status='suppressed',updated_at=clock_timestamp(),finished_at=clock_timestamp(),payload_ciphertext=NULL,payload_nonce=NULL,payload_tag=NULL,encryption_key_id=NULL,payload_erased_at=clock_timestamp() WHERE d.status='queued' AND d.challenge_id IN (SELECT id FROM identity_challenges WHERE ${condition} AND revoked_at IS NOT NULL)`,
    args,
  );
}

/** Revoke all paired browser extension tokens for this user. */
export async function revokeUserExtensionTokens(client: PoolClient, userId: string) {
  // Password resets and admin revocations run without an actor; scope this write to the target.
  await setTransactionOwner(client, userId);
  await client.query(
    'UPDATE browser_extension_tokens SET revoked_at=COALESCE(revoked_at,clock_timestamp()) WHERE owner_id=$1 AND revoked_at IS NULL',
    [userId],
  );
  await notifyAuthRevoked(client, { ownerId: userId, allExtensionTokens: true });
}

/** Revoke this user's sessions, optionally keeping the current session. Global revocation also voids extension tokens. */
export async function revokeUserSessions(
  client: PoolClient,
  userId: string,
  keepSessionId?: string,
) {
  await client.query(
    'UPDATE sessions SET revoked_at=COALESCE(revoked_at,clock_timestamp()) WHERE user_id=$1 AND id IS DISTINCT FROM $2::uuid',
    [userId, keepSessionId ?? null],
  );
  if (!keepSessionId) {
    await revokeUserExtensionTokens(client, userId);
  }
  await notifyAuthRevoked(client, {
    ownerId: userId,
    ...(keepSessionId ? { keepSessionId } : {}),
  });
}

/** Credential change: bump revision, void pending challenges, revoke every session. */
export async function invalidateUser(client: PoolClient, userId: string) {
  await client.query(
    'UPDATE identity_account_admissions SET credential_revision=credential_revision+1 WHERE user_id=$1',
    [userId],
  );
  await revokeChallenges(client, 'user_id=$1', [userId]);
  await revokeUserSessions(client, userId);
}
