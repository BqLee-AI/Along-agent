import { decryptCredential } from '../model-providers/public.js';
import type { OfficeWritePurpose } from '@along/contracts';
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

// Write-grant AAD domains and advisory locks are strictly separated from learning grants.
// Binding connection_id, grant_revision, and open_id prevents ciphertext replay across
// revocations, re-authorizations, or Feishu identity changes.
export const officeWriteGrantPurpose = (
  appId: string,
  purpose: OfficeWritePurpose,
  connectionId: string,
  grantRevision: string,
  openId: string,
  name: 'access' | 'refresh',
) =>
  `office-write/${appId}/${purpose}/${connectionId.toLowerCase()}/${grantRevision.toLowerCase()}/${openId}/${name}/1`;
export const officeWriteDevicePurpose = (
  appId: string,
  purpose: OfficeWritePurpose,
  attemptId: string,
) => `office-write/${appId}/${purpose}/device/${attemptId}/1`;
export const officeWriteOAuthVerifierPurpose = (purpose: OfficeWritePurpose, stateHash: string) =>
  `office-write/${purpose}/oauth-verifier/${stateHash}/1`;
export const officeWriteRefreshLockKey = (ownerId: string, purpose: OfficeWritePurpose) => [
  'office-write/refresh',
  `${ownerId}/${purpose}`,
];
export const officeWriteIdentityLockKey = (ownerId: string) => ['office-write/identity', ownerId];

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
