import type { ConversationDeps } from '../agent/execution/contracts.js';
import { admitDueFollowup } from '../agent/run/event-followup.js';
import {
  enqueueDueFollowups,
  listDueFollowupEvents,
  processFollowupResults,
  readNextFollowupDelayMs,
} from '../features/followups/public.js';
import type { WakeableTickResult } from './wakeable-poller.js';

// Idle fallback interval (10–15s); live work wakes via PG NOTIFY, slot release, and due timers.
export const FOLLOWUP_POLL_INTERVAL_MS = 15_000;
const FOLLOWUP_BATCH_LIMIT = 16;

export async function runFollowupTick(
  deps: ConversationDeps,
  reportError = (error: unknown) => console.error('[worker] phase failed: followups', error),
): Promise<WakeableTickResult> {
  if (!deps.pool) return { hasMore: false, nextDelayMs: null };
  const processedResults = await processFollowupResults(deps.pool);
  const enqueued = await enqueueDueFollowups(deps.pool);
  // Take a bounded snapshot and let the driver enforce execution capacity.
  const events = await listDueFollowupEvents(deps.pool, FOLLOWUP_BATCH_LIMIT);
  let progressed = 0;
  let hadAdmissionError = false;
  for (const eventId of events) {
    try {
      const outcome = await admitDueFollowup(deps, eventId);
      if (outcome.kind !== 'pending') progressed++;
    } catch (error) {
      hadAdmissionError = true;
      reportError(new Error(`follow-up event ${eventId} admission failed`, { cause: error }));
    }
  }
  // Continue draining immediately when a batch cap was hit AND work made progress.
  // If every item returned `pending` (e.g. full driver capacity or blocking Run), sleep
  // until a slot release, Run termination wakeup, or upcoming deadline instead of spinning.
  const hasMore =
    processedResults >= FOLLOWUP_BATCH_LIMIT ||
    enqueued >= 100 ||
    (events.length >= FOLLOWUP_BATCH_LIMIT && progressed > 0);
  const hadErrors = hadAdmissionError && progressed === 0;
  return {
    hasMore: hadErrors ? false : hasMore,
    hadErrors,
    nextDelayMs: hasMore && !hadErrors ? 0 : await readNextFollowupDelayMs(deps.pool),
  };
}
