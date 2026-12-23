import { openEnvelope, sealEnvelope } from './envelope.js';
import { activeCredentialKey, parseBase64Key32 } from './keyring.js';

// Shared credential envelope domain. The second AAD binding is a provider UUID
// or a connector/channel namespaced purpose string (e.g. wechat:binding:<id>).
const CREDENTIAL_DOMAIN = 'credential/1';

export function encryptCredential(
  key: Buffer,
  ownerId: string,
  purpose: string,
  secret: string,
): string {
  return sealEnvelope(CREDENTIAL_DOMAIN, [ownerId, purpose], secret, {
    key,
    layout: 'credential',
  });
}

export function decryptCredential(
  key: Buffer,
  ownerId: string,
  purpose: string,
  encoded: string,
): string {
  return openEnvelope(CREDENTIAL_DOMAIN, [ownerId, purpose], encoded, {
    key,
    layout: 'credential',
  });
}

/**
 * Keep the pre-keyring legacy key ahead of activeCredentialKey() so unversioned
 * historical rows remain readable during rollout. Versioned v1:<kid>: envelopes
 * always seal/open via the keyring active/matching key inside envelope.ts.
 */
export function credentialKey(): Buffer {
  const key = parseBase64Key32(process.env.MODEL_PROVIDER_ENCRYPTION_KEY) ?? activeCredentialKey();
  if (!key) throw new Error('model provider encryption key unavailable');
  return key;
}
