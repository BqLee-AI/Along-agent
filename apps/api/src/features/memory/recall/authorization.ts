import type { PoolClient } from 'pg';
import { isUuid, stateConflict, validationError } from '../../../platform/errors.js';
import type { MemoryRevisionRow } from '../records/revisions.js';
import type { MemorySources } from '../types.js';

type ReadSource = Pick<
  MemoryRevisionRow,
  'source_kind' | 'conversation_id' | 'message_ids' | 'summary_id'
>;

export async function validateReadSource(
  client: PoolClient,
  sources: MemorySources,
  ownerId: string,
  row: ReadSource,
): Promise<void> {
  if (row.source_kind === 'manual') return;
  if (!row.conversation_id) throw stateConflict('memory source missing');
  await sources.validate(client, {
    ownerId,
    conversationId: row.conversation_id,
    messageIds: row.message_ids,
    purpose: 'read',
    ...(row.summary_id ? { summaryId: row.summary_id } : {}),
  });
}

/** Lock in stable order; caller keeps locks through disclosure/acceptance commit. */
export async function validateMemoryRevisions(
  client: PoolClient,
  sources: MemorySources,
  ownerId: string,
  items: { id: string; revision: number }[],
): Promise<void> {
  if (!isUuid(ownerId)) throw validationError('invalid owner');
  if (items.length === 0) return;
  const normalized = items.map((item) => {
    if (!isUuid(item.id) || !Number.isSafeInteger(item.revision) || item.revision < 1)
      throw validationError('invalid memory revision');
    return { id: item.id.toLowerCase(), revision: item.revision };
  });
  const ordered = [...normalized].sort((a, b) => a.id.localeCompare(b.id));
  const uniqueIds = [...new Set(ordered.map((item) => item.id))];
  // Acquire identity row locks in deterministic ID order BEFORE reading current revision
  // or evaluating `expires_at > clock_timestamp()`, so waiting on a lock across an expiry
  // boundary cannot observe a stale pre-wait expiry predicate.
  const locked = await client.query<{ id: string }>(
    `SELECT id FROM r3_memories WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE`,
    [ownerId, uniqueIds],
  );
  if (locked.rows.length !== uniqueIds.length) throw stateConflict('memory candidate changed');
  const { rows } = await client.query<
    ReadSource & { id: string; status: string; revision: number; unexpired: boolean }
  >(
    `SELECT m.id,m.status,r.revision,r.source_kind,r.conversation_id,r.message_ids,r.summary_id,
            (r.expires_at IS NULL OR r.expires_at > clock_timestamp()) AS unexpired
     FROM r3_memories m
     JOIN r3_memory_revisions r ON r.owner_id=m.owner_id AND r.memory_id=m.id AND r.revision=m.current_revision
     WHERE m.owner_id=$1 AND m.id=ANY($2::uuid[])
     ORDER BY m.id`,
    [ownerId, uniqueIds],
  );
  const byId = new Map(rows.map((row) => [row.id.toLowerCase(), row]));
  const validatedSources = new Set<string>();
  for (const item of ordered) {
    const row = byId.get(item.id);
    if (!row || row.status !== 'active' || !row.unexpired || row.revision !== item.revision)
      throw stateConflict('memory candidate changed');
    if (!validatedSources.has(item.id)) {
      await validateReadSource(client, sources, ownerId, row);
      validatedSources.add(item.id);
    }
  }
}
