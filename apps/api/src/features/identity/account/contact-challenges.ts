import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { InvitationView } from '@along/contracts';
import { notReady, stateConflict } from '../../../platform/errors.js';
import {
  challengeDigests,
  issueToken,
  openIdentity,
  sealIdentity,
  tokenDigest,
  type IdentityKeyring,
  type Purpose,
} from '../security/email-security.js';
import { enqueueIdentityMail } from '../delivery/mail.js';
import { revokeChallenges } from '../security/credential-invalidation.js';

export const INVITATION_TTL_MS = 48 * 60 * 60 * 1000;
type InvitationState = Pick<InvitationView, 'id' | 'state'>;
export function conflict(reason: string): never {
  throw stateConflict('account state conflict', { reason });
}
interface Challenge {
  id: string;
  purpose: Purpose;
  user_id: string | null;
  invitation_id: string | null;
  lookup_digest: Buffer;
  lookup_key_id: string;
  token_key_id: string;
  generation: string | number;
  contact_revision: string | number | null;
  consumed_at: Date | null;
  revoked_at: Date | null;
  expires_at: Date;
  candidate_ciphertext: Buffer | null;
  candidate_nonce: Buffer | null;
  candidate_tag: Buffer | null;
  encryption_key_id: string | null;
  masked_email: string | null;
}
export interface Contact {
  id: string;
  user_id: string;
  lookup_digest: Buffer;
  revision: string | number;
  masked_email: string;
  verified_at: Date;
  address_ciphertext: Buffer;
  address_nonce: Buffer;
  address_tag: Buffer;
  encryption_key_id: string;
}
export async function now(client: PoolClient): Promise<Date> {
  return (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now;
}
export async function addressLock(client: PoolClient, digest: Buffer) {
  await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [
    digest.readBigInt64BE().toString(),
  ]);
}
export async function contact(client: PoolClient, userId: string): Promise<Contact | undefined> {
  return (await client.query<Contact>('SELECT * FROM identity_contacts WHERE user_id=$1', [userId]))
    .rows[0];
}
export async function putContact(
  client: PoolClient,
  k: IdentityKeyring,
  userId: string,
  address: string,
  digest: Buffer,
  masked: string,
) {
  const previous = await contact(client, userId);
  const contactId = previous?.id ?? randomUUID(),
    revision = Number(previous?.revision ?? 0) + 1;
  const sealed = sealIdentity(k, address, `identity:contact:${contactId}:${userId}:${revision}`);
  await client.query(
    `INSERT INTO identity_contacts(id,user_id,lookup_digest,lookup_key_id,address_ciphertext,address_nonce,address_tag,encryption_key_id,masked_email,revision,verified_at,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,clock_timestamp(),clock_timestamp(),clock_timestamp()) ON CONFLICT(user_id) DO UPDATE SET lookup_digest=EXCLUDED.lookup_digest,lookup_key_id=EXCLUDED.lookup_key_id,address_ciphertext=EXCLUDED.address_ciphertext,address_nonce=EXCLUDED.address_nonce,address_tag=EXCLUDED.address_tag,encryption_key_id=EXCLUDED.encryption_key_id,masked_email=EXCLUDED.masked_email,revision=EXCLUDED.revision,verified_at=EXCLUDED.verified_at,updated_at=EXCLUDED.updated_at`,
    [
      contactId,
      userId,
      digest,
      k.lookup.id,
      sealed.ciphertext,
      sealed.nonce,
      sealed.tag,
      sealed.encryption_key_id,
      masked,
      revision,
    ],
  );
}
export async function issueChallenge(
  client: PoolClient,
  k: IdentityKeyring,
  input: {
    purpose: Purpose;
    userId?: string;
    invitationId?: string;
    digest: Buffer;
    generation: number;
    address: string;
    masked?: string;
    contactRevision?: number;
    at: Date;
  },
) {
  const challengeId = randomUUID(),
    raw = issueToken();
  const expiresAt = new Date(
    input.at.getTime() + (input.purpose === 'invitation' ? INVITATION_TTL_MS : 30 * 60000),
  );
  const sealed =
    input.purpose === 'verify_contact' || input.purpose === 'signup_verify'
      ? sealIdentity(
          k,
          input.address,
          `identity:challenge:${challengeId}:${input.userId}:${input.purpose}:${input.generation}`,
        )
      : null;
  await client.query(
    `INSERT INTO identity_challenges(id,purpose,token_digest,token_key_id,user_id,invitation_id,lookup_digest,lookup_key_id,generation,contact_revision,candidate_ciphertext,candidate_nonce,candidate_tag,encryption_key_id,masked_email,created_at,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
    [
      challengeId,
      input.purpose,
      tokenDigest(k, input.purpose, raw),
      k.challenge.active,
      input.userId ?? null,
      input.invitationId ?? null,
      input.digest,
      k.lookup.id,
      input.generation,
      input.contactRevision ?? null,
      sealed?.ciphertext ?? null,
      sealed?.nonce ?? null,
      sealed?.tag ?? null,
      sealed?.encryption_key_id ?? null,
      input.masked ?? null,
      input.at,
      expiresAt,
    ],
  );
  return enqueueIdentityMail(client, k, {
    challengeId,
    purpose: input.purpose,
    generation: input.generation,
    to: input.address,
    token: raw,
    expiresAt,
  });
}
export async function findChallenge(
  client: PoolClient,
  k: IdentityKeyring,
  purpose: Purpose,
  raw: string,
): Promise<Challenge> {
  // A missing retained key is a global dependency fault for this purpose,
  // not evidence that the caller's otherwise valid token never existed.
  if (
    (
      await client.query(
        `SELECT 1 FROM identity_challenges
         WHERE purpose=$1 AND consumed_at IS NULL AND revoked_at IS NULL
           AND expires_at>clock_timestamp() AND NOT (token_key_id=ANY($2::text[]))
         LIMIT 1`,
        [purpose, Object.keys(k.challenge.keys)],
      )
    ).rowCount
  )
    throw notReady('identity challenge key unavailable');
  const digests = challengeDigests(k, purpose, raw);
  const row = (
    await client.query<Challenge>(
      'SELECT * FROM identity_challenges WHERE purpose=$1 AND token_digest=ANY($2::bytea[])',
      [purpose, digests.map((item) => item.digest)],
    )
  ).rows[0];
  if (!row) conflict('TOKEN_INVALID');
  return row;
}
export async function lockedChallenge(
  client: PoolClient,
  candidate: Challenge,
): Promise<Challenge> {
  const row = (
    await client.query<Challenge>('SELECT * FROM identity_challenges WHERE id=$1 FOR UPDATE', [
      candidate.id,
    ])
  ).rows[0];
  if (
    !row ||
    row.consumed_at ||
    row.revoked_at ||
    row.expires_at.getTime() <= (await now(client)).getTime()
  )
    conflict('TOKEN_INVALID');
  return row;
}
export async function lockPendingInvitation(client: PoolClient, digest: Buffer) {
  const { rows } = await client.query<InvitationState>(
    "SELECT id,state FROM identity_invitations WHERE lookup_digest=$1 AND state='pending' FOR UPDATE",
    [digest],
  );
  return rows[0];
}
export async function revokeInvitationRow(client: PoolClient, row: InvitationState) {
  if (row.state !== 'revoked')
    await client.query(
      "UPDATE identity_invitations SET state='revoked',revoked_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1",
      [row.id],
    );
  await revokeChallenges(client, 'invitation_id=$1', [row.id]);
}

export async function consumeContactChallenge(
  client: PoolClient,
  k: IdentityKeyring,
  c: Challenge,
) {
  if (
    !c.user_id ||
    !c.candidate_ciphertext ||
    !c.candidate_nonce ||
    !c.candidate_tag ||
    !c.encryption_key_id ||
    !c.masked_email
  )
    throw notReady('contact encryption unavailable');
  const address = openIdentity(
    k,
    {
      ciphertext: c.candidate_ciphertext,
      nonce: c.candidate_nonce,
      tag: c.candidate_tag,
      encryption_key_id: c.encryption_key_id,
    },
    `identity:challenge:${c.id}:${c.user_id}:${c.purpose}:${c.generation}`,
  );
  await putContact(client, k, c.user_id, address, c.lookup_digest, c.masked_email);
  await client.query(
    'UPDATE identity_challenges SET consumed_at=clock_timestamp(),candidate_ciphertext=NULL,candidate_nonce=NULL,candidate_tag=NULL,encryption_key_id=NULL WHERE id=$1',
    [c.id],
  );
}
