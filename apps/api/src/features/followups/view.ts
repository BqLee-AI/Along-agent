import type { FollowupListedPayload } from '@along/contracts';
import type { PoolClient } from 'pg';
import { utcSecondIso } from '../time/public.js';
import { listFollowups, type FollowupRegistration, type FollowupView } from './plans.js';

export function followupReceipt(row: FollowupRegistration) {
  return {
    followup_id: row.id,
    due_at: utcSecondIso(row.dueAt),
    expires_at: utcSecondIso(row.expiresAt),
  };
}

export function followupView(row: FollowupView): FollowupListedPayload['followups'][number] {
  return {
    ...followupReceipt(row),
    status: row.status,
    reason: row.reason,
    run_id: row.runId,
    path: row.path,
    condition: row.condition,
    outcome: row.outcome,
    delivery_status: row.deliveryStatus,
    receipt_id: row.receiptId,
  };
}

export async function readFollowupPage(
  client: PoolClient,
  ownerId: string,
  conversationId: string,
  afterId?: string,
): Promise<FollowupListedPayload> {
  const rows = await listFollowups(client, ownerId, conversationId, { afterId });
  const hasMore = rows.length > 20;
  if (hasMore) rows.pop();
  return {
    kind: 'followups_listed',
    followups: rows.map(followupView),
    next_cursor: hasMore ? rows.at(-1)!.id : null,
  };
}
