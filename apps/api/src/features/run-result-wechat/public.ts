import type { RunView } from '@along/contracts';
import type { Pool, PoolClient } from 'pg';
import { withOwnerRead, withOwnerTransaction, withSystemClient } from '../../db/transaction.js';
import {
  ownerRankSql,
  resolveWorkerConcurrencyBudget,
  runBounded,
} from '../../platform/scheduling/fairness.js';
import { isActiveOwner } from '../identity/public.js';
import { lockOwner } from '../model-providers/public.js';
import { backgroundRunningSql, isBackgroundOpportunitySkipped } from '../oversight/public.js';
import {
  lockActiveWechatBinding,
  readActiveWechatBindingId,
  sendWechat,
  type WechatSendResult,
} from '../news-briefings/public.js';

type RunKey = { ownerId: string; runId: string };
type ProviderStatus = WechatSendResult['status'];
type DeliveryStatus = NonNullable<RunView['wechat_delivery']>;
type PrepareResult = (
  client: PoolClient,
  binding: RunKey & { conversationId: string },
  botName: string,
) => Promise<string | null>;

export async function freezeRunWechat(
  client: PoolClient,
  { ownerId, runId, botName }: RunKey & { botName: string },
): Promise<void> {
  const bindingId = await readActiveWechatBindingId(client, ownerId);
  await client.query(
    `INSERT INTO bot_run_wechat_deliveries (run_id,owner_id,binding_id,bot_name,status)
     VALUES ($1,$2,$3,$4,$5) ON CONFLICT (run_id) DO NOTHING`,
    [runId, ownerId, bindingId, botName, bindingId ? 'pending' : 'unbound'],
  );
}

export async function readRunWechatStatus(
  db: Pool | PoolClient,
  { ownerId, runId }: RunKey,
): Promise<DeliveryStatus | null> {
  const query = (client: PoolClient) =>
    client.query<{ status: DeliveryStatus }>(
      'SELECT status FROM bot_run_wechat_deliveries WHERE owner_id=$1 AND run_id=$2',
      [ownerId, runId],
    );
  const { rows } = await ('release' in db ? query(db) : withOwnerRead(db, ownerId, query));
  return rows[0]?.status ?? null;
}

export async function listRunWechatStatuses(db: Pool, ownerId: string, runIds: string[]) {
  const statuses = new Map<string, DeliveryStatus>();
  if (!runIds.length) return statuses;
  const { rows } = await withOwnerRead(db, ownerId, (client) =>
    client.query<{ run_id: string; status: DeliveryStatus }>(
      'SELECT run_id,status FROM bot_run_wechat_deliveries WHERE owner_id=$1 AND run_id=ANY($2::uuid[])',
      [ownerId, runIds],
    ),
  );
  for (const row of rows) statuses.set(row.run_id, row.status);
  return statuses;
}

const terminalRun = `r.status IN ('done','failed','cancelled')`;

async function deliver(
  pool: Pool,
  { runId, ownerId }: RunKey,
  prepare: PrepareResult,
  send: typeof sendWechat,
) {
  const permit = await withOwnerTransaction(pool, ownerId, async (client) => {
    const active = await isActiveOwner(client, ownerId, { lock: 'share' });
    if (active) await lockOwner(client, ownerId);
    const {
      rows: [row],
    } = await client.query<{
      binding_id: string;
      bot_name: string;
      conversation_id: string;
      requested_at: string;
    }>(
      `SELECT d.binding_id,d.bot_name,r.conversation_id,d.requested_at::text
       FROM bot_run_wechat_deliveries d JOIN agent_runs r ON (r.id,r.owner_id)=(d.run_id,d.owner_id)
       JOIN conversations c ON c.id=r.conversation_id AND c.owner_id=r.owner_id
       LEFT JOIN legacy_history_bots h ON h.owner_id=c.owner_id AND h.bot_id=c.bot_id
       WHERE d.run_id=$1 AND d.owner_id=$2 AND d.status='pending' AND ${terminalRun}
         AND h.bot_id IS NULL
       FOR UPDATE OF d SKIP LOCKED`,
      [runId, ownerId],
    );
    if (!row) return null;
    const text =
      active && !(await isBackgroundOpportunitySkipped(client, ownerId, row.requested_at))
        ? await prepare(
            client,
            { ownerId, runId, conversationId: row.conversation_id },
            row.bot_name,
          )
        : null;
    // This binding lock serializes the permit with unbind/rebind until COMMIT.
    const binding =
      text === null ? null : await lockActiveWechatBinding(client, ownerId, row.binding_id);
    if (!binding || text === null) {
      await client.query(
        `UPDATE bot_run_wechat_deliveries SET status='skipped' WHERE run_id=$1 AND owner_id=$2`,
        [runId, ownerId],
      );
      return null;
    }
    await client.query(
      `UPDATE bot_run_wechat_deliveries SET status='sending',permitted_at=clock_timestamp()
       WHERE run_id=$1 AND owner_id=$2`,
      [runId, ownerId],
    );
    return { binding, bindingId: row.binding_id, text };
  });
  if (!permit) return;

  // The durable permit is consumed even if the process loses the response or dies here.
  let status: ProviderStatus;
  try {
    status = (
      await send(
        permit.binding.credential_ciphertext,
        ownerId,
        permit.bindingId,
        permit.binding.platform_user_id,
        permit.text,
      )
    ).status;
  } catch {
    status = 'unknown';
  }
  await withOwnerTransaction(pool, ownerId, (client) =>
    client.query(
      `UPDATE bot_run_wechat_deliveries SET status=$3
       WHERE run_id=$1 AND owner_id=$2 AND status='sending'`,
      [runId, ownerId, status],
    ),
  );
}

export async function runBotResultWechatTick(
  pool: Pool,
  prepare: PrepareResult,
  send = sendWechat,
): Promise<void> {
  await withSystemClient(pool, (client) =>
    client.query(
      `UPDATE bot_run_wechat_deliveries d SET status='unknown'
       FROM agent_runs r
       JOIN conversations c ON c.id=r.conversation_id AND c.owner_id=r.owner_id
       LEFT JOIN legacy_history_bots h ON h.owner_id=c.owner_id AND h.bot_id=c.bot_id
       WHERE r.id=d.run_id AND r.owner_id=d.owner_id AND h.bot_id IS NULL
         AND d.status='sending' AND d.permitted_at < clock_timestamp()-interval '5 minutes'`,
    ),
  );
  const { rows } = await withSystemClient(pool, (client) =>
    client.query<RunKey>(
      `SELECT d.owner_id AS "ownerId",d.run_id AS "runId"
       FROM bot_run_wechat_deliveries d JOIN agent_runs r ON (r.id,r.owner_id)=(d.run_id,d.owner_id)
       JOIN conversations c ON c.id=r.conversation_id AND c.owner_id=r.owner_id
       LEFT JOIN legacy_history_bots h ON h.owner_id=c.owner_id AND h.bot_id=c.bot_id
       WHERE d.status='pending' AND ${terminalRun} AND h.bot_id IS NULL
         AND ${backgroundRunningSql('d.owner_id')}
       ORDER BY ${ownerRankSql('d.owner_id', 'd.requested_at,d.run_id')},
                d.requested_at,d.run_id LIMIT 4`,
    ),
  );
  // Bound concurrent sends so one tick fits the host's request window.
  const results = await runBounded(
    rows,
    Math.min(4, resolveWorkerConcurrencyBudget(pool.options.max)),
    (row) => deliver(pool, row, prepare, send),
  );
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
  }
}
