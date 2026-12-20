import { randomUUID } from 'node:crypto';
import { withOwnerRead, withOwnerTransaction } from '../../../db/transaction.js';
import type { Pool } from 'pg';
import { recordSecurityAuditEvent } from '../../../platform/audit/security-audit.js';
import { notReady, stateConflict } from '../../../platform/errors.js';
import {
  credentialKey,
  decryptCredential,
  encryptCredential,
} from '../../model-providers/public.js';
import { tencentCredentialPurpose } from '../credential-bindings.js';

type Space = { id: string; title: string };
type Status =
  | { connected: false; revision: string | null }
  | { connected: true; revision: string; space: Space };

const disconnected = { connected: false, revision: null } as const;
// Encrypted credentials are always nonempty. Keep only the revision on disconnect
// so an older connect that observed an absent row cannot re-establish the binding.
const disconnectedCiphertext = '';

function changed() {
  return stateConflict(
    'The Tencent Docs connection changed. Refresh and reselect the source document.',
    { reason: 'TENCENT_DOCS_CONNECTION_CHANGED' },
  );
}

export function createTencentDocsConnections(pool: Pool) {
  return {
    async status(ownerId: string): Promise<Status> {
      const {
        rows: [row],
      } = await withOwnerRead(pool, ownerId, (client) =>
        client.query<{
          revision: string;
          space_id: string | null;
          space_title: string | null;
        }>(
          `SELECT revision, space_id, space_title FROM tencent_docs_connections WHERE owner_id = $1`,
          [ownerId],
        ),
      );
      if (!row) return disconnected;
      const { revision, space_id: id, space_title: title } = row;
      return id === null || title === null
        ? { connected: false, revision }
        : { connected: true, revision, space: { id, title } };
    },

    async save(
      ownerId: string,
      token: string,
      expectedRevision: string | null,
      space: Space,
    ): Promise<Status> {
      const revision = randomUUID();
      let ciphertext: string;
      try {
        ciphertext = encryptCredential(
          credentialKey(),
          ownerId,
          tencentCredentialPurpose(revision),
          token,
        );
      } catch {
        throw notReady('Tencent Docs credential storage is unavailable.');
      }
      return withOwnerTransaction<Status>(pool, ownerId, async (client) => {
        const { rowCount } =
          expectedRevision === null
            ? await client.query(
                `INSERT INTO tencent_docs_connections
                   (owner_id, revision, token_ciphertext, space_id, space_title)
                 VALUES ($1, $2, $3, $4, $5) ON CONFLICT (owner_id) DO NOTHING`,
                [ownerId, revision, ciphertext, space.id, space.title],
              )
            : await client.query(
                `UPDATE tencent_docs_connections
                 SET revision = $2, token_ciphertext = $3, space_id = $4, space_title = $5
                 WHERE owner_id = $1 AND revision = $6`,
                [ownerId, revision, ciphertext, space.id, space.title, expectedRevision],
              );
        if (!rowCount) throw changed();
        await recordSecurityAuditEvent(client, {
          eventType: 'credential.tencent_docs',
          outcome: 'succeeded',
          ownerId,
          actorId: ownerId,
          resourceType: 'tencent_docs_connection',
          resourceId: ownerId,
          metadata: { action: 'connect' },
        });
        return { connected: true, revision, space };
      });
    },

    async remove(ownerId: string, expectedRevision: string): Promise<Status> {
      const revision = randomUUID();
      return withOwnerTransaction<Status>(pool, ownerId, async (client) => {
        const { rowCount } = await client.query(
          `UPDATE tencent_docs_connections
           SET revision = $3, token_ciphertext = $4, space_id = NULL, space_title = NULL
           WHERE owner_id = $1 AND revision = $2 AND space_id IS NOT NULL`,
          [ownerId, expectedRevision, revision, disconnectedCiphertext],
        );
        if (!rowCount) throw changed();
        await recordSecurityAuditEvent(client, {
          eventType: 'credential.tencent_docs',
          outcome: 'succeeded',
          ownerId,
          actorId: ownerId,
          resourceType: 'tencent_docs_connection',
          resourceId: ownerId,
          metadata: { action: 'disconnect' },
        });
        return { connected: false, revision };
      });
    },

    async binding(ownerId: string, revision: string): Promise<{ token: string; spaceId: string }> {
      const {
        rows: [row],
      } = await withOwnerRead(pool, ownerId, (client) =>
        client.query<{ token_ciphertext: string; space_id: string }>(
          `SELECT token_ciphertext, space_id FROM tencent_docs_connections
           WHERE owner_id = $1 AND revision = $2 AND space_id IS NOT NULL`,
          [ownerId, revision],
        ),
      );
      if (!row) throw changed();
      // Read the target and credential together. A concurrent replacement
      // cannot substitute either half of the binding into an admitted operation.
      try {
        const token = decryptCredential(
          credentialKey(),
          ownerId,
          tencentCredentialPurpose(revision),
          row.token_ciphertext,
        );
        return { token, spaceId: row.space_id };
      } catch {
        throw notReady(
          'The saved Tencent Docs credential could not be opened. Reconnect the space.',
        );
      }
    },
  };
}
