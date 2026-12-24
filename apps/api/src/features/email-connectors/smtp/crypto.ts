import { decryptCredential, encryptCredential } from '../../model-providers/public.js';
import { emailCredentialKey, normalizeEmailAddressIdentity } from '../crypto.js';
import type { EmailWriteTlsMode } from '@along/contracts';

export interface EmailWriteCredentialBinding {
  ownerId: string;
  connectionId: string;
  purpose: 'email_send';
  senderAddress: string;
  smtpHost: string;
  smtpPort: number;
  tlsMode: EmailWriteTlsMode;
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

export { emailCredentialKey };
