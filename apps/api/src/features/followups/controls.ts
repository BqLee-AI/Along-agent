import type { Pool } from 'pg';
import { withTransaction } from '../../db/transaction.js';
import { forbidden, isUuid, notReady, validationError } from '../../platform/errors.js';
import { lockViewerAccess, type Actor } from '../identity/public.js';
import { cancelFollowup } from './plans.js';
import { followupView, readFollowupPage } from './view.js';

export async function getConversationFollowups(
  deps: { pool: Pool | null },
  actor: Actor,
  conversationId: string,
  after: string | null,
) {
  if (!deps.pool) throw notReady();
  if (after !== null && !isUuid(after)) throw validationError('invalid followup cursor');
  return withTransaction(deps.pool, async (client) => {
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
  return withTransaction(deps.pool, async (client) => {
    if (!(await lockViewerAccess(client, actor.ownerId, actor.sessionId))) throw forbidden();
    return followupView(await cancelFollowup(client, actor.ownerId, conversationId, followupId));
  });
}
