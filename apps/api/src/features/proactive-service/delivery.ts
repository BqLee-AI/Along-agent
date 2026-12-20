import type { Pool, PoolClient } from 'pg';
import { withOwnerTransaction, withSystemClient } from '../../db/transaction.js';
import { ApplicationError } from '../../platform/errors.js';
import { assertFeatureEnabled } from '../entitlements/public.js';
import {
  ownerRankSql,
  resolveWorkerConcurrencyBudget,
  runBounded,
} from '../../platform/scheduling/fairness.js';
import { lockActiveWechatBinding, sendWechat } from '../news-briefings/public.js';
import { isActiveOwner } from '../identity/public.js';
import { lockOwner } from '../model-providers/public.js';
import { BackgroundPausedError, isBackgroundOpportunitySkipped } from '../oversight/public.js';
import type { DeliveryStatus, Matter } from './model.js';
import type { Authorization } from './store.js';

type Pending = Matter & {
  delivery_revision: number;
  binding_id: string;
  settings_revision: number;
  eligible_at: string;
};
const denied = (error: unknown) =>
  error instanceof ApplicationError &&
  ['FORBIDDEN', 'NOT_FOUND', 'STATE_CONFLICT'].includes(error.errorCode);

async function deliver(pool: Pool, auth: Authorization, item: Pending, send: typeof sendWechat) {
  const { id, owner_id: owner, binding_id: bindingId, delivery_revision: revision } = item;
  async function gate(client: PoolClient) {
    await assertFeatureEnabled(client, owner, 'proactiveServiceEnabled');
    if (await isBackgroundOpportunitySkipped(client, owner, item.eligible_at))
      throw new BackgroundPausedError();
  }
  let permit:
    | {
        credential_ciphertext: string;
        platform_user_id: string;
        link: string;
      }
    | 'busy'
    | null;
  try {
    if (item.revision !== revision || ['resolved', 'stopped', 'watching'].includes(item.status))
      throw new ApplicationError(403, 'FORBIDDEN', 'matter no longer eligible');
    await withOwnerTransaction(pool, owner, async (client) => {
      const settings = await auth.local(
        client,
        owner,
        item.consent_id,
        item.result.snapshot,
        undefined,
        () => gate(client),
      );
      if (settings.revision !== item.settings_revision || settings.wechat_binding_id !== bindingId)
        throw new ApplicationError(403, 'FORBIDDEN', 'delivery preference changed');
      await auth.localSources(client, owner, item.result.snapshot);
    });
    await auth.live(owner, item.result.snapshot, () =>
      withOwnerTransaction(pool, owner, async (client) => {
        if (!(await isActiveOwner(client, owner, { lock: 'share' })))
          throw new ApplicationError(403, 'FORBIDDEN', 'owner authorization revoked');
        await lockOwner(client, owner);
        await gate(client);
      }),
    );
    permit = await withOwnerTransaction(pool, owner, async (client) => {
      const settings = await auth.local(
        client,
        owner,
        item.consent_id,
        item.result.snapshot,
        undefined,
        () => gate(client),
      );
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
        `SELECT m.conversation_id FROM proactive_matters m
         WHERE m.owner_id=$1 AND m.id=$2 AND m.revision=$3
           AND m.status IN ('open','waiting','todo') AND m.visibility='timely' AND m.conversation_id IS NOT NULL
           AND (m.deadline_at IS NULL OR m.deadline_at>clock_timestamp())
           AND NOT EXISTS(SELECT 1 FROM proactive_feedback f WHERE f.owner_id=m.owner_id AND f.matter_id=m.id AND f.processed_at IS NULL AND f.cancelled_at IS NULL)
         FOR SHARE OF m`,
        [owner, id, revision],
      );
      // Take the matter lock first, matching feedback and publication. A busy
      // delivery row stays pending if the other transaction rolls back.
      const pending = await client.query(
        `SELECT 1 FROM proactive_deliveries
         WHERE owner_id=$1 AND matter_id=$2 AND revision=$3 AND status='pending'
         FOR UPDATE SKIP LOCKED`,
        [owner, id, revision],
      );
      if (!pending.rowCount) return 'busy';
      if (!row) return null;
      const binding = await lockActiveWechatBinding(client, owner, bindingId);
      if (!binding) return null;
      const origin = process.env.APP_ORIGIN ?? 'http://localhost:3000';
      const path = `/conversations?${new URLSearchParams({
        bot_id: item.bot_id,
        conversation_id: row.conversation_id,
      })}`;
      // Invalid local configuration must not consume a send permit. This commit
      // is admission to the one-shot send; pause/stop after it allow only the receipt.
      const link = new URL(path, origin).href;
      await client.query(
        `UPDATE proactive_deliveries SET status='sending',permitted_at=clock_timestamp(),recorded_at=clock_timestamp()
         WHERE owner_id=$1 AND matter_id=$2 AND revision=$3`,
        [owner, id, revision],
      );
      return { ...binding, link };
    });
  } catch (error) {
    // An unavailable lookup is not a revoked permission, and did not send anything.
    if (!denied(error)) {
      await withOwnerTransaction(pool, owner, (client) =>
        client.query(
          `UPDATE proactive_deliveries SET retry_at=clock_timestamp()+interval '90 seconds'
          WHERE owner_id=$1 AND matter_id=$2 AND revision=$3 AND status='pending'`,
          [owner, id, revision],
        ),
      );
      return;
    }
    permit = null;
  }
  if (permit === 'busy') return;
  if (!permit) {
    await withOwnerTransaction(pool, owner, (client) =>
      client.query(
        `WITH pending AS (
           SELECT owner_id,matter_id,revision FROM proactive_deliveries
           WHERE owner_id=$1 AND matter_id=$2 AND revision=$3 AND status='pending'
           FOR UPDATE SKIP LOCKED
         )
         UPDATE proactive_deliveries d SET status='skipped',recorded_at=clock_timestamp()
         FROM pending p WHERE (d.owner_id,d.matter_id,d.revision)=(p.owner_id,p.matter_id,p.revision)`,
        [owner, id, revision],
      ),
    );
    return;
  }
  let status: DeliveryStatus;
  try {
    ({ status } = await send(
      permit.credential_ciphertext,
      owner,
      bindingId,
      permit.platform_user_id,
      `Along 有一件待查看的主动事项。请进入原会话核对：${permit.link}`,
    ));
  } catch (error) {
    console.warn('proactive WeChat receipt unavailable', {
      code: error instanceof ApplicationError ? error.errorCode : 'UNKNOWN',
    });
    status = 'unknown';
  }
  await withOwnerTransaction(pool, owner, (client) =>
    client.query(
      `UPDATE proactive_deliveries SET status=$4,recorded_at=clock_timestamp()
       WHERE owner_id=$1 AND matter_id=$2 AND revision=$3 AND status='sending'`,
      [owner, id, revision, status],
    ),
  );
}

export async function runDeliveryTick(pool: Pool, auth: Authorization, send = sendWechat) {
  // A crashed sender may have reached the provider; consume the permit without replay.
  await withSystemClient(pool, (client) =>
    client.query(
      `UPDATE proactive_deliveries SET status='unknown',recorded_at=clock_timestamp()
       WHERE status='sending' AND permitted_at<clock_timestamp()-interval '5 minutes'`,
    ),
  );
  const { rows } = await withSystemClient(pool, (client) =>
    client.query<Pending>(
      `SELECT m.*,d.binding_id,d.revision AS delivery_revision,d.settings_revision,d.eligible_at::text FROM proactive_deliveries d
       JOIN proactive_matters m ON (m.owner_id,m.id)=(d.owner_id,d.matter_id) WHERE d.status='pending' AND d.retry_at<=clock_timestamp()
       ORDER BY ${ownerRankSql('d.owner_id', 'm.changed_at,d.matter_id,d.revision')},
                m.changed_at,d.owner_id,d.matter_id,d.revision LIMIT 4`,
    ),
  );
  const results = await runBounded(
    rows,
    Math.min(4, resolveWorkerConcurrencyBudget(pool.options.max)),
    (row) => deliver(pool, auth, row, send),
  );
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
}
