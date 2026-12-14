import type { Pool } from 'pg';
import type { ThreadEvent } from '@along/stream-protocol';
import { withTransaction } from '../../../db/transaction.js';
import { forbidden } from '../../../platform/errors.js';
import { isActiveOwner, lockViewerAccess, type ViewerAuthKind } from '../../identity/public.js';
import {
  privateDisclosureAccess,
  releasePrivateDisclosure,
  verifyAccountMemoryDisclosure,
} from './private-disclosure.js';

// The sender holds the same user lock that serializes account deactivation
// until the writer has handed off the event. Already handed-off bytes cannot
// be recalled; a deactivation that commits first prevents new disclosure.
export async function writeAuthorizedEvent(
  pool: Pool,
  ownerId: string,
  write: (event: ThreadEvent) => Promise<boolean>,
  event: ThreadEvent,
  sessionId?: string | null,
  extensionTokenId?: string | null,
  authKind?: ViewerAuthKind,
): Promise<boolean> {
  // A reconnect can deliver an answer long after generation. Check its actual
  // source outside the handoff transaction. A concurrent handoff may remove
  // the ledger row, so the transaction also decides whether this was public.
  let memoryVerified = false;
  if (
    sessionId &&
    (
      await pool.query(
        `SELECT 1 FROM feishu_pending_disclosures p
         JOIN agent_runs r ON r.id=p.run_id
         WHERE p.run_id=$1 AND p.event_seq=$2 AND r.owner_id=$3 AND p.source_kind='account_memory'`,
        [event.payload.run_id, event.seq, ownerId],
      )
    ).rowCount
  ) {
    memoryVerified = await verifyAccountMemoryDisclosure(pool, ownerId, event.payload.run_id);
  }
  return withTransaction(pool, async (client) => {
    if (sessionId === undefined && extensionTokenId === undefined && authKind === undefined) {
      if (!(await isActiveOwner(client, ownerId, { lock: 'share' })))
        throw forbidden('owner authorization revoked');
    } else if (
      !(await lockViewerAccess(client, ownerId, sessionId ?? null, extensionTokenId, authKind))
    ) {
      throw forbidden('session authorization revoked');
    }
    const access = await privateDisclosureAccess(client, ownerId, sessionId, event, memoryVerified);
    if (access === 'withhold') return true;
    const open = await write(event);
    if (open && access === 'allowed') await releasePrivateDisclosure(client, event);
    return open;
  });
}
