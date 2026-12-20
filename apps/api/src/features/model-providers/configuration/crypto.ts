import {
  activeCredentialKey,
  openEnvelope,
  parseBase64Key32,
  sealEnvelope,
} from '../../../platform/crypto/index.js';

// The second binding is a provider UUID or the connector's namespaced purpose.
const domain = 'credential/1';

export function encryptCredential(
  key: Buffer,
  ownerId: string,
  providerId: string,
  secret: string,
): string {
  return sealEnvelope(domain, [ownerId, providerId], secret, { key, layout: 'credential' });
}

export function decryptCredential(
  key: Buffer,
  ownerId: string,
  providerId: string,
  encoded: string,
): string {
  return openEnvelope(domain, [ownerId, providerId], encoded, { key, layout: 'credential' });
}

export function credentialKey(): Buffer {
  // Keep the pre-keyring key available for unversioned rows during rollout.
  const key = parseBase64Key32(process.env.MODEL_PROVIDER_ENCRYPTION_KEY) ?? activeCredentialKey();
  if (!key) throw new Error('model provider encryption key unavailable');
  return key;
}
