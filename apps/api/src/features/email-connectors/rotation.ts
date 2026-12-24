import type { Pool } from 'pg';
import type { EmailWriteTlsMode } from '@along/contracts';
import {
  rotateCredentialTable,
  sumRotationCounts,
  type RotationOptions,
} from '../../platform/crypto/rotation.js';
import { emailCredentialKey, openEmailCredential, sealEmailCredential } from './crypto.js';
import type { EmailTlsMode } from './provider.js';
import { openEmailWriteCredential, sealEmailWriteCredential } from './smtp/crypto.js';

export function rotateEmailReadCredentials(pool: Pool, options: RotationOptions) {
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

/**
 * Pure key re-seal for SMTP write grants under domain 'email-smtp/1'.
 * Never alters `write_grant_revision` and skips revoked rows (null ciphertext).
 */
export function rotateEmailWriteCredentials(pool: Pool, options: RotationOptions) {
  return rotateCredentialTable<{
    owner_id: string;
    connection_id: string;
    purpose: 'email_send';
    sender_address: string;
    smtp_host: string;
    smtp_port: number;
    tls_mode: EmailWriteTlsMode;
    credential_ciphertext: string | null;
  }>(pool, options, {
    table: 'email_write_grants',
    keyColumns: ['owner_id', 'connection_id', 'purpose'],
    projection:
      'owner_id,connection_id,purpose,sender_address,smtp_host,smtp_port,tls_mode,credential_ciphertext',
    resourceType: 'email_write_grant',
    resourceId: (row) => row.connection_id,
    rewrite(row, field) {
      const binding = {
        ownerId: row.owner_id,
        connectionId: row.connection_id,
        purpose: row.purpose,
        senderAddress: row.sender_address,
        smtpHost: row.smtp_host,
        smtpPort: row.smtp_port,
        tlsMode: row.tls_mode,
      };
      field('credential_ciphertext', {
        open: (ciphertext) => openEmailWriteCredential(emailCredentialKey(), binding, ciphertext),
        seal: (plaintext) => sealEmailWriteCredential(emailCredentialKey(), binding, plaintext),
      });
    },
  });
}

export async function rotateEmailCredentials(pool: Pool, options: RotationOptions) {
  const read = await rotateEmailReadCredentials(pool, options);
  const write = await rotateEmailWriteCredentials(pool, options);
  return sumRotationCounts([read, write]);
}
