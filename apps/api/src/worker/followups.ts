import type { ConversationDeps } from '../agent/execution/contracts.js';
import { admitDueFollowup } from '../agent/run/event-followup.js';
import {
  enqueueDueFollowups,
  listDueFollowupEvents,
  processFollowupResults,
} from '../features/followups/public.js';

export async function runFollowupTick(deps: ConversationDeps): Promise<void> {
  if (!deps.pool) return;
  await processFollowupResults(deps.pool);
  await enqueueDueFollowups(deps.pool);
  // Each admission can allocate one native session for the host to drive.
  for (const eventId of await listDueFollowupEvents(deps.pool, 16)) {
    const result = await admitDueFollowup(deps, eventId);
    if (result.kind === 'admitted') return;
  }
}
