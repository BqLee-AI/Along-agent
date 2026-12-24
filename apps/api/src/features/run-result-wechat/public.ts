import type { RunView } from '@along/contracts';
import type { Pool, PoolClient } from 'pg';
import { withOwnerRead } from '../../db/transaction.js';
import { notFound, validationError } from '../../platform/errors.js';
import {
  buildDeliveryIdempotencyKey,
  enqueueChannelDelivery,
  listChannelDeliveryStatuses,
  readActiveChannelBindingId,
  readChannelDeliveryStatus,
  type ChannelDeliveryCandidate,
  type SourceFenceResult,
} from '../channels/public.js';
import { lockOwner } from '../model-providers/public.js';
import { isBackgroundOpportunitySkipped } from '../oversight/public.js';

type RunKey = { ownerId: string; runId: string };
type DeliveryStatus = NonNullable<RunView['wechat_delivery']>;
type PrepareResult = (
  client: PoolClient,
  binding: RunKey & { conversationId: string },
  botName: string,
) => Promise<string | null>;

const RUN_DELIVERY_SOURCE_KINDS = ['im_run_reply', 'bot_run'] as const;

export async function freezeRunWechat(
  client: PoolClient,
  {
    ownerId,
    runId,
    botName,
    channelOrigin,
  }: RunKey & {
    botName: string;
    channelOrigin?: {
      authKind: string;
      channelKind?: string;
      bindingId?: string;
      authEnabledAt?: string;
      inboundMessageId?: string;
    };
  },
): Promise<{ deliveryId: string | null }> {
  const isWechatImOrigin =
    channelOrigin?.authKind === 'channel_im' && channelOrigin.channelKind === 'wechat_ilink';

  // Enforce Run ownership at enqueue time because channel_deliveries does not carry a FK
  // to agent_runs(id, owner_id). Unlocked read avoids reversing Runtime's Run -> owner lock order.
  const verifyRunOwnership = async () => {
    const { rowCount: ownsRun } = await client.query(
      'SELECT 1 FROM agent_runs WHERE id=$1 AND owner_id=$2',
      [runId, ownerId],
    );
    if (!ownsRun) throw notFound('未找到可登记微信投递的运行。');
  };

  if (isWechatImOrigin) {
    const bindingId = channelOrigin.bindingId;
    if (!bindingId) {
      throw validationError('微信 IM 入站合并投递缺少 bindingId。');
    }
    const {
      rows: [existingIm],
    } = await client.query<{
      id: string;
      owner_id: string;
      binding_id: string;
      source_kind: string;
      source_id: string;
      metadata_json: Record<string, unknown>;
    }>(
      `SELECT id, owner_id, binding_id, source_kind, source_id, metadata_json
         FROM channel_deliveries
        WHERE idempotency_key = $1`,
      [
        buildDeliveryIdempotencyKey({
          sourceKind: 'im_run_reply',
          runId,
          channelKind: 'wechat_ilink',
        }),
      ],
    );
    if (existingIm) {
      if (
        existingIm.owner_id !== ownerId ||
        existingIm.binding_id !== bindingId ||
        existingIm.source_kind !== 'im_run_reply' ||
        existingIm.source_id !== runId ||
        (channelOrigin.authEnabledAt !== undefined &&
          existingIm.metadata_json?.auth_enabled_at !== undefined &&
          existingIm.metadata_json.auth_enabled_at !== channelOrigin.authEnabledAt)
      ) {
        throw validationError('微信 IM 入站合并投递与既有记录冲突。');
      }
      return { deliveryId: existingIm.id };
    }
    await verifyRunOwnership();
    const {
      rows: [clockRow],
    } = await client.query<{ now: string }>('SELECT clock_timestamp()::text AS now');
    const enqueued = await enqueueChannelDelivery(client, {
      ownerId,
      channelKind: 'wechat_ilink',
      bindingId,
      sourceKind: 'im_run_reply',
      sourceId: runId,
      idempotencyKey: buildDeliveryIdempotencyKey({
        sourceKind: 'im_run_reply',
        runId,
        channelKind: 'wechat_ilink',
      }),
      payloadText: '',
      metadata: {
        bot_name: botName,
        requested_at: clockRow!.now,
        ...(channelOrigin.authEnabledAt ? { auth_enabled_at: channelOrigin.authEnabledAt } : {}),
        ...(channelOrigin.inboundMessageId
          ? { inbound_message_id: channelOrigin.inboundMessageId }
          : {}),
      },
    });
    return { deliveryId: enqueued.id };
  }

  const existingChannel = await readChannelDeliveryStatus(
    client,
    ownerId,
    RUN_DELIVERY_SOURCE_KINDS,
    runId,
  );
  if (existingChannel !== null) return { deliveryId: null };
  const {
    rows: [existingLegacy],
  } = await client.query<{ status: DeliveryStatus }>(
    'SELECT status FROM bot_run_wechat_deliveries WHERE owner_id=$1 AND run_id=$2',
    [ownerId, runId],
  );
  if (existingLegacy) return { deliveryId: null };

  await verifyRunOwnership();

  const bindingId = await readActiveChannelBindingId(client, ownerId, 'wechat_ilink');
  if (!bindingId) {
    // bot_run_wechat_deliveries now serves strictly as read-only history and unbound facts.
    await client.query(
      `INSERT INTO bot_run_wechat_deliveries (run_id,owner_id,binding_id,bot_name,status)
       VALUES ($1,$2,NULL,$3,'unbound') ON CONFLICT (run_id) DO NOTHING`,
      [runId, ownerId, botName],
    );
    return { deliveryId: null };
  }
  const {
    rows: [clockRow],
  } = await client.query<{ now: string }>('SELECT clock_timestamp()::text AS now');
  const enqueued = await enqueueChannelDelivery(client, {
    ownerId,
    channelKind: 'wechat_ilink',
    bindingId,
    sourceKind: 'bot_run',
    sourceId: runId,
    idempotencyKey: buildDeliveryIdempotencyKey({
      sourceKind: 'bot_run',
      runId,
      channelKind: 'wechat_ilink',
    }),
    payloadText: '',
    metadata: { bot_name: botName, requested_at: clockRow!.now },
  });
  return { deliveryId: enqueued.id };
}

export async function readRunWechatStatus(
  db: Pool | PoolClient,
  { ownerId, runId }: RunKey,
): Promise<DeliveryStatus | null> {
  const query = async (client: PoolClient): Promise<DeliveryStatus | null> => {
    const unified = await readChannelDeliveryStatus(
      client,
      ownerId,
      RUN_DELIVERY_SOURCE_KINDS,
      runId,
    );
    if (unified !== null) return unified;
    const { rows } = await client.query<{ status: DeliveryStatus }>(
      'SELECT status FROM bot_run_wechat_deliveries WHERE owner_id=$1 AND run_id=$2',
      [ownerId, runId],
    );
    return rows[0]?.status ?? null;
  };
  return 'release' in db ? query(db) : withOwnerRead(db, ownerId, query);
}

export async function listRunWechatStatuses(db: Pool, ownerId: string, runIds: string[]) {
  const statuses = new Map<string, DeliveryStatus>();
  if (!runIds.length) return statuses;
  return withOwnerRead(db, ownerId, async (client) => {
    const unified = await listChannelDeliveryStatuses(
      client,
      ownerId,
      RUN_DELIVERY_SOURCE_KINDS,
      runIds,
    );
    for (const [id, status] of unified) statuses.set(id, status);
    const missing = runIds.filter((id) => !statuses.has(id));
    if (missing.length) {
      const { rows } = await client.query<{ run_id: string; status: DeliveryStatus }>(
        'SELECT run_id,status FROM bot_run_wechat_deliveries WHERE owner_id=$1 AND run_id=ANY($2::uuid[])',
        [ownerId, missing],
      );
      for (const row of rows) statuses.set(row.run_id, row.status);
    }
    return statuses;
  });
}

/**
 * Layer-1 fence for channel_deliveries(source_kind IN ('bot_run', 'im_run_reply')).
 * A7 lock-order invariant: NEVER acquire FOR SHARE/FOR UPDATE on agent_runs or
 * conversations after lockOwner (Runtime locks attempt -> agent_runs -> lockOwner).
 * Terminal agent_runs state and evidence are immutable once committed, so unlocked
 * reads here are both race-free and strictly acyclic.
 */
export async function verifyBotRunDeliverySource(
  client: PoolClient,
  candidate: ChannelDeliveryCandidate,
  prepare: PrepareResult,
): Promise<SourceFenceResult> {
  await lockOwner(client, candidate.owner_id);
  const {
    rows: [run],
  } = await client.query<{
    conversation_id: string;
    status: string;
    legacy_bot: boolean;
  }>(
    `SELECT r.conversation_id,
            r.status,
            (h.bot_id IS NOT NULL) AS legacy_bot
       FROM agent_runs r
       JOIN conversations c ON c.id = r.conversation_id AND c.owner_id = r.owner_id
       LEFT JOIN legacy_history_bots h ON h.owner_id = c.owner_id AND h.bot_id = c.bot_id
      WHERE r.id = $1 AND r.owner_id = $2`,
    [candidate.source_id, candidate.owner_id],
  );
  if (!run) return { ok: false, failureCode: 'run_not_found' };
  if (run.legacy_bot) return { ok: false, failureCode: 'legacy_history_bot' };
  if (run.status !== 'done' && run.status !== 'failed' && run.status !== 'cancelled') {
    return { ok: 'defer', retryAfterSeconds: 15, failureCode: 'run_not_terminal' };
  }
  const meta = candidate.metadata_json ?? {};
  const requestedAt = typeof meta.requested_at === 'string' ? meta.requested_at : null;
  if (!requestedAt || Number.isNaN(Date.parse(requestedAt))) {
    return { ok: false, failureCode: 'missing_requested_at' };
  }
  if (await isBackgroundOpportunitySkipped(client, candidate.owner_id, requestedAt)) {
    return { ok: false, failureCode: 'background_paused' };
  }
  const botName = typeof meta.bot_name === 'string' ? meta.bot_name : '';
  const text = await prepare(
    client,
    {
      ownerId: candidate.owner_id,
      runId: candidate.source_id,
      conversationId: run.conversation_id,
    },
    botName,
  );
  if (text === null) return { ok: false, failureCode: 'reply_not_disclosable' };
  return { ok: true, payloadText: text };
}
