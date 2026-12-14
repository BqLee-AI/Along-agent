import { credentialKey, decryptCredential, encryptCredential } from '../model-providers/public.js';
import type { EmailTlsMode } from './provider.js';

export interface EmailCredentialBinding {
  ownerId: string;
  connectionId: string;
  emailAddress: string;
  imapHost: string;
  imapPort: number;
  tlsMode: EmailTlsMode;
}

// Bind ciphertext AAD to owner, connection ID, and exact connection target so
// stored credentials cannot be silently decrypted for a different host/account.
function bindingContext(binding: EmailCredentialBinding): string {
  return JSON.stringify([
    'email-imap/1',
    binding.connectionId,
    binding.emailAddress.trim().toLowerCase(),
    binding.imapHost.trim().toLowerCase(),
    binding.imapPort,
    binding.tlsMode,
  ]);
}

export function sealEmailCredential(
  key: Buffer,
  binding: EmailCredentialBinding,
  password: string,
): string {
  return encryptCredential(key, binding.ownerId, bindingContext(binding), password);
}

export function openEmailCredential(
  key: Buffer,
  binding: EmailCredentialBinding,
  ciphertext: string,
): string {
  return decryptCredential(key, binding.ownerId, bindingContext(binding), ciphertext);
}

export function emailCredentialKey(): Buffer {
  return credentialKey();
}
