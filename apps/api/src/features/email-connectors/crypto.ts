import type { EmailWriteTlsMode } from '@along/contracts';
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

export interface EmailWriteCredentialBinding {
  ownerId: string;
  connectionId: string;
  purpose: 'email_send';
  senderAddress: string;
  smtpHost: string;
  smtpPort: number;
  tlsMode: EmailWriteTlsMode;
}

/**
 * Preserve the local-part case before `@` (RFC 5321 / IMAP LOGIN identity) while
 * canonicalizing only the DNS domain part after the last `@` to lowercase.
 */
export function normalizeEmailAddressIdentity(raw: string): string {
  const trimmed = raw.trim();
  const at = trimmed.lastIndexOf('@');
  if (at <= 0 || at === trimmed.length - 1) return trimmed;
  return `${trimmed.slice(0, at)}@${trimmed.slice(at + 1).toLowerCase()}`;
}

// Bind ciphertext AAD to owner, connection ID, and exact connection target so
// stored credentials cannot be silently decrypted for a different host/account.
function bindingContext(binding: EmailCredentialBinding): string {
  return JSON.stringify([
    'email-imap/1',
    binding.connectionId,
    normalizeEmailAddressIdentity(binding.emailAddress),
    binding.imapHost.trim().toLowerCase(),
    binding.imapPort,
    binding.tlsMode,
  ]);
}

// Separate AAD domain ('email-smtp/1') from IMAP ('email-imap/1') so read and write
// ciphertexts can never be substituted for one another, even under the same keyring.
function writeBindingContext(binding: EmailWriteCredentialBinding): string {
  return JSON.stringify([
    'email-smtp/1',
    binding.connectionId.toLowerCase(),
    binding.purpose,
    normalizeEmailAddressIdentity(binding.senderAddress),
    binding.smtpHost.trim().toLowerCase(),
    binding.smtpPort,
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

export function sealEmailWriteCredential(
  key: Buffer,
  binding: EmailWriteCredentialBinding,
  password: string,
): string {
  return encryptCredential(
    key,
    binding.ownerId.toLowerCase(),
    writeBindingContext(binding),
    password,
  );
}

export function openEmailWriteCredential(
  key: Buffer,
  binding: EmailWriteCredentialBinding,
  ciphertext: string,
): string {
  return decryptCredential(
    key,
    binding.ownerId.toLowerCase(),
    writeBindingContext(binding),
    ciphertext,
  );
}

export function emailCredentialKey(): Buffer {
  return credentialKey();
}
