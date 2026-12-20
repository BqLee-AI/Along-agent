import type { Pool } from 'pg';
import { rotateCredentialTable, type RotationOptions } from '../../platform/crypto/rotation.js';
import { emailCredentialKey, openEmailCredential, sealEmailCredential } from './crypto.js';
import type { EmailTlsMode } from './provider.js';

export function rotateEmailCredentials(pool: Pool, options: RotationOptions) {
  return rotateCredentialTable<{
    owner_id: string;
    id: string;
    email_address: string;
    imap_host: string;
    imap_port: number;
    tls_mode: EmailTlsMode;
    credential_ciphertext: string | null;
  }>(pool, options, {
    table: 'email_connections',
    keyColumns: ['owner_id', 'id'],
    projection: 'owner_id,id,email_address,imap_host,imap_port,tls_mode,credential_ciphertext',
    resourceType: 'email_connection',
    resourceId: (row) => row.id,
    rewrite(row, field) {
      const binding = {
        ownerId: row.owner_id,
        connectionId: row.id,
        emailAddress: row.email_address,
        imapHost: row.imap_host,
        imapPort: row.imap_port,
        tlsMode: row.tls_mode,
      };
      field('credential_ciphertext', {
        open: (ciphertext) => openEmailCredential(emailCredentialKey(), binding, ciphertext),
        seal: (plaintext) => sealEmailCredential(emailCredentialKey(), binding, plaintext),
      });
    },
  });
}
