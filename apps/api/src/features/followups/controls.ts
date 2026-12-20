import type { FollowupNotices } from '@along/contracts';
import type { Pool } from 'pg';
import { withOwnerTransaction } from '../../db/transaction.js';
import { forbidden, isUuid, notReady, validationError } from '../../platform/errors.js';
import { lockViewerAccess, type Actor } from '../identity/public.js';
import { cancelFollowup } from './plans.js';
import { followupView, readFollowupPage } from './view.js';

export async function getRecentFollowupNotices(
  pool: Pool | null,
  actor: Actor,
): Promise<FollowupNotices> {
  if (!pool) throw notReady();
  return withOwnerTransaction(pool, actor.ownerId, async (client) => {
    if (!(await lockViewerAccess(client, actor.ownerId, actor.sessionId))) throw forbidden();
    // The plan's composite source-run FK binds its owner and conversation.
    // Closed conversations remain owner-readable; the linked run prevents orphan receipts.
    const { rows } = await client.query<
      Omit<FollowupNotices['notices'][number], 'accepted_at'> & { accepted_at: Date }
    >(
      `SELECT n.id AS notice_id, f.conversation_id, f.condition, n.accepted_at
         FROM agent_followups f
         JOIN agent_followup_results x ON x.followup_id=f.id
         JOIN agent_followup_notices n ON n.followup_id=x.followup_id
        WHERE f.owner_id=$1 AND x.outcome='condition_met'
        ORDER BY n.accepted_at DESC,n.id DESC LIMIT 20`,
      [actor.ownerId],
    );
    return { notices: rows.map((row) => ({ ...row, accepted_at: row.accepted_at.toISOString() })) };
  });
}

export async function getConversationFollowups(
  deps: { pool: Pool | null },
  actor: Actor,
  conversationId: string,
  after: string | null,
) {
  if (!deps.pool) throw notReady();
  if (after !== null && !isUuid(after)) throw validationError('invalid followup cursor');
  return withOwnerTransaction(deps.pool, actor.ownerId, async (client) => {
    if (!(await lockViewerAccess(client, actor.ownerId, actor.sessionId))) throw forbidden();
    return readFollowupPage(client, actor.ownerId, conversationId, after ?? undefined);
  });
}

export async function revokeConversationFollowup(
  deps: { pool: Pool | null },
  actor: Actor,
  conversationId: string,
  followupId: string,
) {
  if (!deps.pool) throw notReady();
  return withOwnerTransaction(deps.pool, actor.ownerId, async (client) => {
    if (!(await lockViewerAccess(client, actor.ownerId, actor.sessionId))) throw forbidden();
    return followupView(await cancelFollowup(client, actor.ownerId, conversationId, followupId));
  });
}
