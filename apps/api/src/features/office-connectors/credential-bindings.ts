import { decryptCredential } from '../model-providers/public.js';
import type { Purpose } from './learning/feishu.js';

export const tencentCredentialPurpose = (revision: string) => `tencent-docs/1:${revision}`;
export const botSecretPurpose = (appId: string) => `feishu-bot/${appId}/secret/1`;
export const officeGrantPurpose = (appId: string, purpose: Purpose, name: string) =>
  `office-learning/${appId}/${purpose}/${name}/1`;
export const deviceCredentialPurpose = (appId: string, purpose: Purpose, attemptId: string) =>
  officeGrantPurpose(appId, purpose, `device/${attemptId}`);
export const officeRefreshLockKey = (ownerId: string, purpose: Purpose) => [
  'office-learning/refresh',
  `${ownerId}/${purpose}`,
];

// state_hash is immutable for a reservation, unlike grant_revision which can
// be updated when replacing/disconnecting a different Feishu app.
export const oauthVerifierPurpose = (purpose: Purpose, stateHash: string) =>
  `office-learning/${purpose}/oauth-verifier/${stateHash}/1`;

export function openOAuthVerifier(
  key: Buffer,
  ownerId: string,
  purpose: Purpose,
  stateHash: string,
  stored: string,
): string {
  // Before credential encryption, begin() generated exactly 32 random bytes
  // in unpadded base64url. Accept only that legacy shape, never a damaged
  // encrypted envelope or arbitrary plaintext.
  if (/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(stored)) return stored;
  return decryptCredential(key, ownerId, oauthVerifierPurpose(purpose, stateHash), stored);
}
