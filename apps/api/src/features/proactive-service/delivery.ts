import type { Pool } from 'pg';
import { withTransaction } from '../../db/transaction.js';
import { ApplicationError } from '../../platform/errors.js';
import { lockActiveWechatBinding, sendWechat } from '../news-briefings/public.js';
import type { DeliveryStatus, Matter } from './model.js';
import type { Authorization } from './store.js';

type Pending = Matter & {
  delivery_revision: number;
  binding_id: string;
  settings_revision: number;
};
const denied = (error: unknown) =>
  error instanceof ApplicationError &&
  ['FORBIDDEN', 'NOT_FOUND', 'STATE_CONFLICT'].includes(error.errorCode);

async function deliver(pool: Pool, auth: Authorization, item: Pending, send: typeof sendWechat) {
  const { id, owner_id: owner, binding_id: bindingId, delivery_revision: revision } = item;
  let permit: {
    credential_ciphertext: string;
    platform_user_id: string;
    conversationId: string;
  } | null;
  try {
    if (item.revision !== revision || ['resolved', 'stopped', 'watching'].includes(item.status))
      throw new ApplicationError(403, 'FORBIDDEN', 'matter no longer eligible');
    await withTransaction(pool, async (client) => {
      const settings = await auth.local(client, owner, item.consent_id, item.result.snapshot);
      if (settings.revision !== item.settings_revision || settings.wechat_binding_id !== bindingId)
        throw new ApplicationError(403, 'FORBIDDEN', 'delivery preference changed');
      await auth.localSources(client, owner, item.result.snapshot);
    });
    await auth.live(owner, item.result.snapshot);
    permit = await withTransaction(pool, async (client) => {
      const settings = await auth.local(client, owner, item.consent_id, item.result.snapshot);
      if (
        settings.policy.channel !== 'wechat' ||
        settings.wechat_binding_id !== bindingId ||
        settings.revision !== item.settings_revision
      )
        return null;
      await auth.localSources(client, owner, item.result.snapshot, true);
      const {
        rows: [row],
      } = await client.query<{ conversation_id: string }>(
        `SELECT m.conversation_id FROM proactive_matters m JOIN proactive_deliveries d ON (d.owner_id,d.matter_id)=(m.owner_id,m.id)
         WHERE m.owner_id=$1 AND m.id=$2 AND m.revision=$3 AND d.revision=$3 AND d.status='pending'
           AND m.status IN ('open','waiting','todo') AND m.visibility='timely' AND m.conversation_id IS NOT NULL
           AND (m.deadline_at IS NULL OR m.deadline_at>clock_timestamp())
           AND NOT EXISTS(SELECT 1 FROM proactive_feedback f WHERE f.owner_id=m.owner_id AND f.matter_id=m.id AND f.processed_at IS NULL AND f.cancelled_at IS NULL)
         FOR UPDATE OF m,d SKIP LOCKED`,
        [owner, id, revision],
      );
      if (!row) return null;
      const binding = await lockActiveWechatBinding(client, owner, bindingId);
      if (!binding) return null;
      await client.query(
        `UPDATE proactive_deliveries SET status='sending',permitted_at=clock_timestamp()
         WHERE owner_id=$1 AND matter_id=$2 AND revision=$3`,
        [owner, id, revision],
      );
      return { ...binding, conversationId: row.conversation_id };
    });
  } catch (error) {
    // An unavailable lookup is not a revoked permission, and did not send anything.
    if (!denied(error)) {
      await pool.query(
        `UPDATE proactive_deliveries SET retry_at=clock_timestamp()+interval '90 seconds'
        WHERE owner_id=$1 AND matter_id=$2 AND revision=$3 AND status='pending'`,
        [owner, id, revision],
      );
      return;
    }
    permit = null;
  }
  if (!permit) {
    await pool.query(
      `UPDATE proactive_deliveries SET status='skipped' WHERE owner_id=$1 AND matter_id=$2 AND revision=$3 AND status='pending'`,
      [owner, id, revision],
    );
    return;
  }
  const origin = process.env.APP_ORIGIN ?? 'http://localhost:3000';
  const path = `/conversations?${new URLSearchParams({ bot_id: item.bot_id, conversation_id: permit.conversationId })}`;
  let status: DeliveryStatus;
  try {
    const link = new URL(path, origin).href;
    ({ status } = await send(
      permit.credential_ciphertext,
      owner,
      bindingId,
      permit.platform_user_id,
      `Along 有一件待查看的主动事项。请进入原会话核对：${link}`,
    ));
  } catch {
    status = 'unknown';
  }
  await pool.query(
    `UPDATE proactive_deliveries SET status=$4 WHERE owner_id=$1 AND matter_id=$2 AND revision=$3 AND status='sending'`,
    [owner, id, revision, status],
  );
}

export async function runDeliveryTick(pool: Pool, auth: Authorization, send = sendWechat) {
  // A crashed sender may have reached the provider; consume the permit without replay.
  await pool.query(
    `UPDATE proactive_deliveries SET status='unknown' WHERE status='sending' AND permitted_at<clock_timestamp()-interval '5 minutes'`,
  );
  const { rows } = await pool.query<Pending>(
    `SELECT m.*,d.binding_id,d.revision AS delivery_revision,d.settings_revision FROM proactive_deliveries d
     JOIN proactive_matters m ON (m.owner_id,m.id)=(d.owner_id,d.matter_id) WHERE d.status='pending' AND d.retry_at<=clock_timestamp()
     ORDER BY m.changed_at,d.owner_id,d.matter_id,d.revision LIMIT 4`,
  );
  await Promise.all(rows.map((row) => deliver(pool, auth, row, send)));
}
