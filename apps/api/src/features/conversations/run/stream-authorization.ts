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
import { lockOwner } from '../../model-providers/public.js';
import {
  evaluateLockedPrivateDisclosure,
  hasPendingAccountMemoryDisclosures,
  hasPendingEmailDisclosures,
  lockPendingPrivateDisclosures,
  readRunDurableDisclosureSources,
  releasePrivateDisclosures,
  runRequiresEmailDisclosure,
  verifyAccountMemoryDisclosure,
  verifyEmailReadDisclosure,
  type RunDurableDisclosureSources,
} from './private-disclosure.js';

function isContentBearingEvent(event: ThreadEvent): boolean {
  return (
    event.type === 'message.delta' ||
    event.type === 'thread.completed' ||
    event.type === 'card.proposed'
  );
}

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

  const hasContentEvent = events.some(isContentBearingEvent);
  // Live source verification runs outside the local handoff transaction.
  // `account_memory` is gated on first delivery (while `pending` exists) so an
  // already-handed-off answer remains owner-visible; revocable external sources
  // (`email_read`, `feishu_docx`) remain continuously re-verified on every
  // content-bearing replay even after the pending marker is released (P0-04).
  let memoryVerified = false;
  if (sessionId && (await hasPendingAccountMemoryDisclosures(pool, ownerId, runId, seqs))) {
    memoryVerified = await verifyAccountMemoryDisclosure(pool, ownerId, runId);
  }
  let emailVerified = false;
  if (
    sessionId &&
    ((await hasPendingEmailDisclosures(pool, ownerId, runId, seqs)) ||
      (hasContentEvent && (await runRequiresEmailDisclosure(pool, ownerId, runId))))
  ) {
    emailVerified = await verifyEmailReadDisclosure(pool, ownerId, runId);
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
    // Acquire `lockOwner` right after `users FOR SHARE` and BEFORE locking any email/feishu/
    // memory source rows so mixed-source subscription disclosures never form a
    // `email_connections <-> lockOwner` deadlock against concurrent revoke (P0-1).
    if (sessionId) {
      const durablePreview = await readRunDurableDisclosureSources(client, ownerId, runId);
      if (
        pendingMap.size > 0 ||
        durablePreview.emailRead ||
        durablePreview.feishuDocx ||
        durablePreview.accountMemory
      ) {
        await lockOwner(client, ownerId);
      }
    }
    const memo: {
      accountMemory?: boolean;
      feishuDocx?: boolean;
      emailRead?: boolean;
      durable?: RunDurableDisclosureSources;
    } = {};
    const deliverable: ThreadEvent[] = [];
    const toRelease: number[] = [];

    for (const event of events) {
      const pending = pendingMap.get(event.seq);
      const access = await evaluateLockedPrivateDisclosure(
        client,
        ownerId,
        sessionId,
        runId,
        pending,
        memoryVerified,
        memo,
        emailVerified,
        isContentBearingEvent(event),
      );
      if (access === 'withhold') continue;
      deliverable.push(event);
      if (access === 'allowed' && pending) toRelease.push(event.seq);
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
