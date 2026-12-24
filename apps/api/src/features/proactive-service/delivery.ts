import type { Pool, PoolClient } from 'pg';
import { withOwnerTransaction } from '../../db/transaction.js';
import { ApplicationError } from '../../platform/errors.js';
import type {
  ChannelDeliveryCandidate,
  PrePermitResult,
  SourceFenceResult,
} from '../channels/public.js';
import { assertFeatureEnabled } from '../entitlements/public.js';
import { isActiveOwner } from '../identity/public.js';
import { lockOwner } from '../model-providers/public.js';
import { BackgroundPausedError, isBackgroundOpportunitySkipped } from '../oversight/public.js';
import type { Matter } from './model.js';
import type { Authorization } from './store.js';

type ProactiveDeliveryMeta = {
  matterId: string;
  revision: number;
  settingsRevision: number;
  eligibleAt: string;
};

function parseMeta(candidate: ChannelDeliveryCandidate): ProactiveDeliveryMeta | null {
  const meta = candidate.metadata_json ?? {};
  const matterId = typeof meta.matter_id === 'string' ? meta.matter_id : null;
  const revision =
    typeof meta.revision === 'number' && Number.isInteger(meta.revision) && meta.revision > 0
      ? meta.revision
      : null;
  const settingsRevision =
    typeof meta.settings_revision === 'number' &&
    Number.isInteger(meta.settings_revision) &&
    meta.settings_revision > 0
      ? meta.settings_revision
      : null;
  const eligibleAt = typeof meta.eligible_at === 'string' ? meta.eligible_at : null;
  if (!matterId || !revision || !settingsRevision || !eligibleAt) return null;
  if (Number.isNaN(Date.parse(eligibleAt))) return null;
  if (candidate.source_id !== `${matterId}:${revision}`) return null;
  return { matterId, revision, settingsRevision, eligibleAt };
}

const denied = (error: unknown) =>
  error instanceof ApplicationError &&
  ['FORBIDDEN', 'NOT_FOUND', 'STATE_CONFLICT'].includes(error.errorCode);

async function checkGate(client: PoolClient, owner: string, eligibleAt: string) {
  await assertFeatureEnabled(client, owner, 'proactiveServiceEnabled');
  if (await isBackgroundOpportunitySkipped(client, owner, eligibleAt)) {
    throw new BackgroundPausedError();
  }
}

async function loadMatterForDelivery(
  client: PoolClient,
  owner: string,
  matterId: string,
  lock: 'none' | 'share',
) {
  const {
    rows: [matter],
  } = await client.query<Matter & { delivery_cancelled_revision: number }>(
    `SELECT * FROM proactive_matters WHERE owner_id = $1 AND id = $2 ${lock === 'share' ? 'FOR SHARE' : ''}`,
    [owner, matterId],
  );
  return matter ?? null;
}

/**
 * Out-of-transaction pre-permit check for proactive WeChat deliveries.
 * Checks local authorization in a short transaction, releases all locks, then runs live remote verification.
 */
export async function prepareProactiveWechatDelivery(
  pool: Pool,
  auth: Authorization,
  candidate: ChannelDeliveryCandidate,
): Promise<PrePermitResult> {
  const meta = parseMeta(candidate);
  if (!meta) return { ok: false, failureCode: 'invalid_metadata' };
  const owner = candidate.owner_id;
  try {
    const item = await withOwnerTransaction(pool, owner, async (client) => {
      if (!(await isActiveOwner(client, owner, { lock: 'share' }))) {
        throw new ApplicationError(403, 'FORBIDDEN', 'owner authorization revoked');
      }
      await lockOwner(client, owner);
      const matter = await loadMatterForDelivery(client, owner, meta.matterId, 'none');
      if (
        !matter ||
        matter.revision !== meta.revision ||
        matter.delivery_cancelled_revision >= meta.revision ||
        ['resolved', 'stopped', 'watching'].includes(matter.status) ||
        matter.visibility !== 'timely' ||
        !matter.conversation_id
      ) {
        throw new ApplicationError(403, 'FORBIDDEN', 'matter no longer eligible');
      }
      const settings = await auth.local(
        client,
        owner,
        matter.consent_id,
        matter.result.snapshot,
        undefined,
        () => checkGate(client, owner, meta.eligibleAt),
      );
      if (
        settings.policy.channel !== 'wechat' ||
        settings.revision !== meta.settingsRevision ||
        settings.wechat_binding_id !== candidate.binding_id
      ) {
        throw new ApplicationError(403, 'FORBIDDEN', 'delivery preference changed');
      }
      await auth.localSources(client, owner, matter.result.snapshot);
      return matter;
    });
    await auth.live(owner, item.result.snapshot, () =>
      withOwnerTransaction(pool, owner, async (client) => {
        if (!(await isActiveOwner(client, owner, { lock: 'share' }))) {
          throw new ApplicationError(403, 'FORBIDDEN', 'owner authorization revoked');
        }
        await lockOwner(client, owner);
        await checkGate(client, owner, meta.eligibleAt);
      }),
    );
    return { ok: true };
  } catch (error) {
    if (error instanceof BackgroundPausedError) {
      return { ok: false, failureCode: 'background_paused' };
    }
    if (denied(error)) {
      return { ok: false, failureCode: 'source_revoked' };
    }
    return { ok: 'defer', retryAfterSeconds: 90, failureCode: 'verify_unavailable' };
  }
}

/**
 * Layer-1 fence for unified channel_deliveries(source_kind='proactive').
 * Lock order: users(FOR SHARE) -> lockOwner -> auth.local/localSources ->
 * proactive_matters(FOR SHARE) -> (caller locks channel_deliveries -> channel_bindings FOR SHARE).
 */
export async function verifyProactiveWechatDeliverySource(
  client: PoolClient,
  auth: Authorization,
  candidate: ChannelDeliveryCandidate,
): Promise<SourceFenceResult> {
  const meta = parseMeta(candidate);
  if (!meta) return { ok: false, failureCode: 'invalid_metadata' };
  const owner = candidate.owner_id;
  try {
    await lockOwner(client, owner);
    const snapshotMatter = await loadMatterForDelivery(client, owner, meta.matterId, 'none');
    if (!snapshotMatter) return { ok: false, failureCode: 'matter_missing' };
    const settings = await auth.local(
      client,
      owner,
      snapshotMatter.consent_id,
      snapshotMatter.result.snapshot,
      undefined,
      () => checkGate(client, owner, meta.eligibleAt),
    );
    if (
      settings.policy.channel !== 'wechat' ||
      settings.wechat_binding_id !== candidate.binding_id ||
      settings.revision !== meta.settingsRevision
    ) {
      return { ok: false, failureCode: 'delivery_preference_changed' };
    }
    await auth.localSources(client, owner, snapshotMatter.result.snapshot, true);
    const {
      rows: [row],
    } = await client.query<{ conversation_id: string; bot_id: string }>(
      `SELECT m.conversation_id, m.bot_id
         FROM proactive_matters m
        WHERE m.owner_id = $1
          AND m.id = $2
          AND m.revision = $3
          AND m.delivery_cancelled_revision < $3
          AND m.status IN ('open', 'waiting', 'todo')
          AND m.visibility = 'timely'
          AND m.conversation_id IS NOT NULL
          AND (m.deadline_at IS NULL OR m.deadline_at > clock_timestamp())
          AND NOT EXISTS (
            SELECT 1 FROM proactive_feedback f
             WHERE f.owner_id = m.owner_id
               AND f.matter_id = m.id
               AND f.command <> 'continue'
               AND f.processed_at IS NULL
               AND f.cancelled_at IS NULL
          )
        FOR SHARE OF m`,
      [owner, meta.matterId, meta.revision],
    );
    if (!row) return { ok: false, failureCode: 'matter_cancelled_or_ineligible' };
    const origin = process.env.APP_ORIGIN ?? 'http://localhost:3000';
    const path = `/conversations?${new URLSearchParams({
      bot_id: row.bot_id,
      conversation_id: row.conversation_id,
    })}`;
    const link = new URL(path, origin).href;
    return {
      ok: true,
      payloadText: `Along 有一件待查看的主动事项。请进入原会话核对：${link}`,
    };
  } catch (error) {
    if (error instanceof BackgroundPausedError) {
      return { ok: false, failureCode: 'background_paused' };
    }
    if (denied(error)) {
      return { ok: false, failureCode: 'source_revoked' };
    }
    throw error;
  }
}
