import type { PoolClient } from 'pg';
import { stateConflict } from '../platform/errors.js';

// The upgrade writes the marker while API and workers are stopped. Runtime
// transactions only read it; a conversation cannot change its Bot ownership.
export function assertWritableHistory(readOnly: boolean): void {
  if (readOnly) throw stateConflict('Legacy history is read-only');
}

export async function assertWritableConversation(
  client: Pick<PoolClient, 'query'>,
  ownerId: string,
  conversationId: string | null,
): Promise<void> {
  if (!conversationId) return;
  const historical = await client.query(
    `SELECT 1 FROM conversations c
     JOIN legacy_history_bots h ON h.owner_id=c.owner_id AND h.bot_id=c.bot_id
     WHERE c.owner_id=$1 AND c.id=$2`,
    [ownerId, conversationId],
  );
  assertWritableHistory(!!historical.rowCount);
}
