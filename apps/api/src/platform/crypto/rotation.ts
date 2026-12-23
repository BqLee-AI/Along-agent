import type { Pool, PoolClient } from 'pg';
import { withSystemClient, withSystemTransaction } from '../../db/transaction.js';
import { recordSecurityAuditEvent } from '../audit/security-audit.js';
import { needsReencryption } from './envelope.js';
import { decryptCredential, encryptCredential } from './credentials.js';

export interface RotationOptions {
  apply: boolean;
  batchSize: number;
  activeKeyId: string;
}

// Counts are rows, not ciphertext columns; related fields are rewritten atomically.
export interface RotationCounts {
  scanned: number;
  wouldRotate: number;
  rotated: number;
}

export function sumRotationCounts(counts: readonly RotationCounts[]): RotationCounts {
  const total = { scanned: 0, wouldRotate: 0, rotated: 0 };
  for (const count of counts) {
    total.scanned += count.scanned;
    total.wouldRotate += count.wouldRotate;
    total.rotated += count.rotated;
  }
  return total;
}

export interface CredentialCodec {
  open(ciphertext: string): string;
  seal(plaintext: string): string;
}

export function credentialRotationCodec(
  key: () => Buffer,
  ownerId: string,
  purpose: string,
): CredentialCodec {
  return {
    open: (ciphertext) => decryptCredential(key(), ownerId, purpose, ciphertext),
    seal: (plaintext) => encryptCredential(key(), ownerId, purpose, plaintext),
  };
}

type Column<Row> = Extract<keyof Row, string>;
type Rewrite<Row> = (column: Column<Row>, codec: CredentialCodec) => void;
interface RotationTable<Row extends { owner_id: string }> {
  // These identifiers/projections are static, feature-owned SQL, never CLI input.
  table: string;
  keyColumns: readonly Column<Row>[];
  projection: string;
  resourceType: string;
  resourceId(row: Row): string;
  beforeLock?(client: PoolClient, key: Row): Promise<void | boolean>;
  rewrite(row: Row, field: Rewrite<Row>): void;
}

export async function rotateCredentialTable<Row extends { owner_id: string }>(
  pool: Pool,
  options: RotationOptions,
  table: RotationTable<Row>,
): Promise<RotationCounts> {
  const counts = { scanned: 0, wouldRotate: 0, rotated: 0 };
  const keys = table.keyColumns.join(',');
  const placeholders = table.keyColumns.map((_, i) => `$${i + 1}`).join(',');
  const equality = table.keyColumns.map((column, i) => `${column}=$${i + 1}`).join(' AND ');
  let cursor: unknown[] | null = null;
  for (;;) {
    const after: unknown[] | null = cursor;
    const page: { rows: Row[] } = await withSystemClient(pool, (client) =>
      client.query<Row>(
        `SELECT ${keys} FROM ${table.table}
       ${after ? `WHERE (${keys}) > (${placeholders})` : ''}
       ORDER BY ${keys} LIMIT $${after ? after.length + 1 : 1}`,
        [...(after ?? []), options.batchSize],
      ),
    );
    for (const candidate of page.rows) {
      const values: unknown[] = table.keyColumns.map((column) => candidate[column]);
      cursor = values;
      const rotate = async (client: PoolClient) => {
        // Never rewrite a stale scan result: only the key is paginated, and the
        // complete current binding is read under the mutation lock on apply.
        const {
          rows: [row],
        } = await client.query<Row>(
          `SELECT ${table.projection} FROM ${table.table} WHERE ${equality}${options.apply ? ' FOR UPDATE' : ''}`,
          values,
        );
        if (!row) return null;
        const assignments: string[] = [];
        const payloads: string[] = [];
        table.rewrite(row, (column, codec) => {
          const payload = row[column];
          if (payload === null) return;
          if (typeof payload !== 'string') throw new Error('invalid stored credential');
          if (!needsReencryption(payload, options.activeKeyId)) return;
          const plaintext = codec.open(payload);
          if (options.apply) {
            const replacement = codec.seal(plaintext);
            // A mounted keyring can change during a long scan. Never commit a
            // legacy write or count a different active key as the planned one.
            if (needsReencryption(replacement, options.activeKeyId))
              throw new Error('credential keyring changed during rotation');
            payloads.push(replacement);
          }
          assignments.push(`${column}=$${table.keyColumns.length + assignments.length + 1}`);
        });
        if (!assignments.length) return false;
        if (options.apply) {
          await client.query(
            `UPDATE ${table.table} SET ${assignments.join(',')} WHERE ${equality}`,
            [...values, ...payloads],
          );
          await recordSecurityAuditEvent(client, {
            eventType: 'credential.key_rotation',
            outcome: 'succeeded',
            ownerId: row.owner_id,
            resourceType: table.resourceType,
            resourceId: table.resourceId(row),
            metadata: { action: 'rotate' },
          });
        }
        return true;
      };
      // One short transaction per row avoids holding locks across the entire
      // page, or acquiring multiple owners' locks in a conflicting order.
      const changed = options.apply
        ? await withSystemTransaction(pool, async (client) => {
            if ((await table.beforeLock?.(client, candidate)) === false) return null;
            return rotate(client);
          })
        : await withSystemClient(pool, rotate);
      if (changed === null) continue;
      counts.scanned++;
      if (changed) {
        counts.wouldRotate++;
        if (options.apply) counts.rotated++;
      }
    }
    if (page.rows.length < options.batchSize) break;
  }
  return counts;
}
