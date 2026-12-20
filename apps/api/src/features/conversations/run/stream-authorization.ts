import type { Pool } from 'pg';
import type { ThreadEvent } from '@along/stream-protocol';
import { withOwnerTransaction } from '../../../db/transaction.js';
import { forbidden } from '../../../platform/errors.js';
import {
  isActiveOwner,
  lockViewerAccess,
  readViewerAccess,
  type ViewerAuthKind,
} from '../../identity/public.js';
import {
  evaluateLockedPrivateDisclosure,
  hasPendingAccountMemoryDisclosures,
  lockPendingPrivateDisclosures,
  releasePrivateDisclosures,
  verifyAccountMemoryDisclosure,
} from './private-disclosure.js';

/**
 * Authorize and hand off a bounded batch of persisted events for a single Run
 * within one database transaction. The user/session locks serialize delivery
 * with revocation, natural expiry (`expires_at`), and deactivation; private
 * disclosure markers are released ONLY for events actually handed off.
 */
export async function writeAuthorizedBatch(
  pool: Pool,
  ownerId: string,
  writeBatch: (events: readonly ThreadEvent[]) => Promise<boolean>,
  events: readonly ThreadEvent[],
  sessionId?: string | null,
  extensionTokenId?: string | null,
  authKind?: ViewerAuthKind,
): Promise<boolean> {
  if (events.length === 0) return true;
  const runId = events[0]!.payload.run_id;
  const seqs = events.map((event) => event.seq);

  // Live source verification runs outside the local handoff transaction.
  let memoryVerified = false;
  if (sessionId && (await hasPendingAccountMemoryDisclosures(pool, ownerId, runId, seqs))) {
    memoryVerified = await verifyAccountMemoryDisclosure(pool, ownerId, runId);
  }

  return withOwnerTransaction(pool, ownerId, async (client) => {
    if (sessionId === undefined && extensionTokenId === undefined && authKind === undefined) {
      if (!(await isActiveOwner(client, ownerId, { lock: 'share' })))
        throw forbidden('owner authorization revoked');
    } else if (
      !(await lockViewerAccess(client, ownerId, sessionId ?? null, extensionTokenId, authKind))
    ) {
      throw forbidden('session authorization revoked');
    }

    const pendingMap = await lockPendingPrivateDisclosures(client, ownerId, runId, seqs);
    const memo: { accountMemory?: boolean; feishuDocx?: boolean } = {};
    const deliverable: ThreadEvent[] = [];
    const toRelease: number[] = [];

    for (const event of events) {
      const access = await evaluateLockedPrivateDisclosure(
        client,
        ownerId,
        sessionId,
        runId,
        pendingMap.get(event.seq),
        memoryVerified,
        memo,
      );
      if (access === 'withhold') continue;
      deliverable.push(event);
      if (access === 'allowed') toRelease.push(event.seq);
    }

    if (deliverable.length === 0) return true;
    // Re-check session natural expiry against PG clock_timestamp() right before synchronous
    // handoff; waiting on FOR UPDATE OF p or source checks does not freeze wall clock time.
    if (
      sessionId &&
      !extensionTokenId &&
      !(await readViewerAccess(client, ownerId, sessionId, extensionTokenId, authKind))
    ) {
      throw forbidden('session authorization expired');
    }
    const open = await writeBatch(deliverable);
    // Release private disclosure markers strictly for events whose synchronous handoff succeeded.
    if (open && toRelease.length > 0) {
      await releasePrivateDisclosures(client, runId, toRelease);
    }
    return open;
  });
}

// Single-event convenience wrapper preserving the existing signature for callers and tests.
export async function writeAuthorizedEvent(
  pool: Pool,
  ownerId: string,
  write: (event: ThreadEvent) => Promise<boolean>,
  event: ThreadEvent,
  sessionId?: string | null,
  extensionTokenId?: string | null,
  authKind?: ViewerAuthKind,
): Promise<boolean> {
  return writeAuthorizedBatch(
    pool,
    ownerId,
    (batch) => write(batch[0]!),
    [event],
    sessionId,
    extensionTokenId,
    authKind,
  );
}
