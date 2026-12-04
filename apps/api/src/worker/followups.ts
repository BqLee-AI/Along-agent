import type { ConversationDeps } from '../agent/execution/contracts.js';
import { admitDueFollowup } from '../agent/run/event-followup.js';
import {
  enqueueDueFollowups,
  listDueFollowupEvents,
  processFollowupResults,
} from '../features/followups/public.js';

// Explicit validity windows can be as short as one second.
export const FOLLOWUP_POLL_INTERVAL_MS = 500;

export async function runFollowupTick(
  deps: ConversationDeps,
  reportError = (error: unknown) => console.error('[worker] phase failed: followups', error),
): Promise<void> {
  if (!deps.pool) return;
  await processFollowupResults(deps.pool);
  await enqueueDueFollowups(deps.pool);
  // Take a bounded snapshot and let the driver enforce execution capacity.
  for (const eventId of await listDueFollowupEvents(deps.pool, 16)) {
    try {
      await admitDueFollowup(deps, eventId);
    } catch (error) {
      reportError(new Error(`follow-up event ${eventId} admission failed`, { cause: error }));
    }
  }
}
