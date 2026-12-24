import type { Pool, PoolClient } from 'pg';
import { withOwnerTransaction } from '../../../db/transaction.js';
import type { ChannelDeliveryCandidate, SourceFenceResult } from '../../channels/public.js';
import { FIRE_WINDOW_MS } from './policy.js';
import { lockTaskRow, recordCancelBreach } from './scheduler-repository.js';

/**
 * Layer-1 business aggregate fence for outbound reminder deliveries.
 * Acquires tasks FOR NO KEY UPDATE only; Layer-3 channel_bindings and
 * channel_notification_preferences locks are taken afterward inside channels/deliveries.ts.
 * Uses the conservative channel deadline (expires_at <= now) without altering local policy.
 */
export async function verifyReminderDeliverySource(
  client: PoolClient,
  candidate: ChannelDeliveryCandidate,
): Promise<SourceFenceResult> {
  const metadata = candidate.metadata_json;
  const expectedVersion = metadata?.expected_state_version;
  const fireAtUtc = metadata?.fire_at_utc;
  if (
    typeof expectedVersion !== 'number' ||
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 1 ||
    typeof fireAtUtc !== 'string' ||
    fireAtUtc.length === 0
  ) {
    return { ok: false, failureCode: 'invalid_metadata' };
  }

  const task = await lockTaskRow(client, candidate.source_id, 'no_key_update');
  if (!task || task.owner_id !== candidate.owner_id) {
    return { ok: false, failureCode: 'task_not_found' };
  }
  if (task.state === 'cancel_pending' || task.state === 'cancelled') {
    // Blocked before sending: zero external transport invocation, no cancel_breach.
    return { ok: false, failureCode: 'task_cancelled' };
  }
  if (task.state !== 'fired') {
    return { ok: false, failureCode: 'task_not_fired' };
  }
  if (task.state_version !== expectedVersion || task.fire_at_utc.toISOString() !== fireAtUtc) {
    return { ok: false, failureCode: 'task_version_mismatch' };
  }

  const {
    rows: [clock],
  } = await client.query<{ now: Date }>('SELECT clock_timestamp() AS now');
  if (task.fire_at_utc.getTime() + FIRE_WINDOW_MS <= clock!.now.getTime()) {
    return { ok: false, failureCode: 'past_fire_window' };
  }
  return { ok: true };
}

/**
 * Defensive post-send audit invoked ONLY after an actual outbound HTTP transport call.
 * Runs in its own short transaction taking only Layer-1 tasks FOR NO KEY UPDATE so no
 * channel locks are held. A crash between HTTP dispatch and this callback converges the
 * delivery to unknown via the 5-minute sweeper and cannot guarantee breach capture.
 */
export async function recordReminderCancelBreachIfCancelled(
  pool: Pool,
  ownerId: string,
  taskId: string,
  evidenceRef: string,
): Promise<boolean> {
  return withOwnerTransaction(pool, ownerId, async (client) => {
    const task = await lockTaskRow(client, taskId, 'no_key_update');
    if (
      !task ||
      task.owner_id !== ownerId ||
      (task.state !== 'cancel_pending' && task.state !== 'cancelled')
    ) {
      return false;
    }
    await recordCancelBreach(client, { ownerId, taskId, evidenceRef });
    return true;
  });
}
