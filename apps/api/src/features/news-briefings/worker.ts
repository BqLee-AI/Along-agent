import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withOwnerTransaction, withSystemClient } from '../../db/transaction.js';
import {
  buildDeliveryIdempotencyKey,
  enqueueChannelDelivery,
  type ChannelDeliveryCandidate,
  type SourceFenceResult,
} from '../channels/public.js';
import { isActiveOwner, readUserPreferences } from '../identity/public.js';
import { lockOwner } from '../model-providers/public.js';
import { backgroundRunningSql, isBackgroundOpportunitySkipped } from '../oversight/public.js';
import { resolveWorkerConcurrencyBudget, runBounded } from '../../platform/scheduling/fairness.js';
import type { TimeContext } from '../time/public.js';
import { collectNews } from './content.js';
import { dailySlot } from './schedule.js';

interface Claim {
  id: string;
  claim_id: string;
  binding_id: string;
  local_date: string;
  topics: string[];
  region: string | null;
  cutoff_at: Date;
  coverage: 'complete' | 'partial' | 'failed' | null;
}

type News = Awaited<ReturnType<typeof collectNews>>;
type SlotResolver = typeof dailySlot;

export async function claimNewsSubscriptions(pool: Pool) {
  const { rows } = await withSystemClient(pool, (client) =>
    client.query<{ owner_id: string; lease: string }>(
      `WITH due AS (
       SELECT s.owner_id FROM news_subscriptions s
       WHERE s.enabled AND (s.lease_until IS NULL OR s.lease_until<=statement_timestamp())
         AND ${backgroundRunningSql('s.owner_id')}
       ORDER BY s.last_checked_at NULLS FIRST,s.owner_id LIMIT 8 FOR UPDATE OF s SKIP LOCKED
     )
     UPDATE news_subscriptions s SET last_checked_at=statement_timestamp(),
       lease_until=statement_timestamp()+interval '5 minutes'
       FROM due WHERE s.owner_id=due.owner_id
       RETURNING s.owner_id,s.lease_until::text AS lease`,
    ),
  );
  return rows;
}

async function claimDay(
  client: PoolClient,
  ownerId: string,
  lease: string,
  time: TimeContext,
  resolveSlot: SlotResolver,
) {
  if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) return null;
  await lockOwner(client, ownerId);
  const { timezone_id: timezone } = await readUserPreferences(client, ownerId);
  if (!timezone) return null;
  const {
    rows: [sub],
  } = await client.query<{
    binding_id: string;
    topics: string[];
    region: string | null;
    enabled_at: Date;
    clock: Date;
  }>(
    `SELECT binding_id,topics,region,enabled_at,clock_timestamp() AS clock
      FROM news_subscriptions WHERE owner_id=$1 AND enabled AND lease_until=$2
        AND lease_until>clock_timestamp() FOR UPDATE`,
    [ownerId, lease],
  );
  if (!sub) return null;
  const slot = resolveSlot(sub.clock, timezone, time);
  if (!slot || slot.cutoff > sub.clock || slot.cutoff < sub.enabled_at) return null;
  if (await isBackgroundOpportunitySkipped(client, ownerId, slot.cutoff)) return null;
  const token = randomUUID();
  const {
    rows: [edition],
  } = await client.query<Claim>(
    `INSERT INTO news_editions (owner_id,binding_id,local_date,timezone_id,cutoff_at,topics,
        region,claim_id,lease_until)
     SELECT $1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp()+interval '5 minutes'
     WHERE EXISTS (SELECT FROM channel_bindings
       WHERE owner_id=$1 AND channel_kind='wechat_ilink' AND id=$2 AND revoked_at IS NULL)
     ON CONFLICT (owner_id,local_date) DO UPDATE SET claim_id=$8,
       lease_until=clock_timestamp()+interval '5 minutes'
     WHERE news_editions.lease_until<=clock_timestamp()
       AND NOT EXISTS (SELECT FROM news_deliveries WHERE edition_id=news_editions.id)
       AND NOT EXISTS (
         SELECT FROM channel_deliveries
          WHERE owner_id=$1 AND channel_kind='wechat_ilink'
            AND source_kind='news' AND source_id=news_editions.id::text
       )
     RETURNING id,claim_id,binding_id,local_date::text,topics,region,cutoff_at,coverage`,
    [ownerId, sub.binding_id, slot.date, timezone, slot.cutoff, sub.topics, sub.region, token],
  );
  return edition ?? null;
}

async function enqueueNewsEdition(
  client: PoolClient,
  ownerId: string,
  editionId: string,
  bindingId: string,
  localDate: string,
): Promise<void> {
  await enqueueChannelDelivery(client, {
    ownerId,
    channelKind: 'wechat_ilink',
    bindingId,
    sourceKind: 'news',
    sourceId: editionId,
    idempotencyKey: buildDeliveryIdempotencyKey({
      sourceKind: 'news',
      editionId,
      channelKind: 'wechat_ilink',
    }),
    payloadText: '',
    metadata: { local_date: localDate },
  });
}

async function publishAndEnqueue(pool: Pool, ownerId: string, claim: Claim, news: News) {
  await withOwnerTransaction(pool, ownerId, async (client) => {
    const {
      rows: [updated],
    } = await client.query<{ id: string; binding_id: string; local_date: string }>(
      `UPDATE news_editions SET coverage=$3,items=$4
       WHERE id=$1 AND claim_id=$2 AND lease_until>clock_timestamp() AND coverage IS NULL
       RETURNING id,binding_id,local_date::text`,
      [claim.id, claim.claim_id, news.coverage, JSON.stringify(news.items)],
    );
    if (updated && news.coverage !== 'failed') {
      await enqueueNewsEdition(client, ownerId, updated.id, updated.binding_id, updated.local_date);
    }
  });
}

function formatEdition(edition: {
  date: string;
  coverage: News['coverage'];
  items: News['items'];
}) {
  const lines = [`Along 新闻简报 · ${edition.date}`];
  if (edition.coverage === 'partial') lines.push('部分新闻来源覆盖不完整');
  for (const section of ['topic', 'local'] as const) {
    const items = edition.items.filter((item) => item.section === section);
    if (!items.length) continue;
    lines.push('', section === 'topic' ? '关注主题' : '本地新闻');
    for (const item of items) {
      lines.push(item.summary);
      for (const source of item.sources) lines.push(`${source.name} ${source.url}`);
    }
  }
  if (!edition.items.length) lines.push('', '本期暂无符合订阅偏好的新闻。');
  return lines.join('\n');
}

/**
 * Layer-1 fence for unified channel_deliveries(source_kind='news').
 * Lock order: users(FOR SHARE) -> lockOwner -> news_subscriptions(FOR UPDATE) ->
 * news_editions(FOR UPDATE) -> (caller locks channel_deliveries -> channel_bindings FOR SHARE).
 */
export async function verifyNewsDeliverySource(
  client: PoolClient,
  candidate: ChannelDeliveryCandidate,
): Promise<SourceFenceResult> {
  await lockOwner(client, candidate.owner_id);
  const {
    rows: [subscription],
  } = await client.query<{ binding_id: string; enabled: boolean }>(
    'SELECT binding_id,enabled FROM news_subscriptions WHERE owner_id=$1 FOR UPDATE',
    [candidate.owner_id],
  );
  const {
    rows: [edition],
  } = await client.query<{
    binding_id: string;
    date: string;
    cutoff_at: Date;
    coverage: News['coverage'] | null;
    items: News['items'] | null;
  }>(
    `SELECT binding_id,local_date::text AS date,cutoff_at,coverage,items
       FROM news_editions
      WHERE id=$1 AND owner_id=$2
      FOR UPDATE`,
    [candidate.source_id, candidate.owner_id],
  );
  if (!edition || edition.coverage === null || edition.items === null) {
    return { ok: false, failureCode: 'edition_unavailable' };
  }
  if (edition.coverage === 'failed') {
    return { ok: false, failureCode: 'edition_failed' };
  }
  if (!subscription?.enabled || subscription.binding_id !== edition.binding_id) {
    return { ok: false, failureCode: 'subscription_changed' };
  }
  if (edition.binding_id !== candidate.binding_id) {
    return { ok: false, failureCode: 'binding_mismatch' };
  }
  if (await isBackgroundOpportunitySkipped(client, candidate.owner_id, edition.cutoff_at)) {
    return { ok: false, failureCode: 'background_paused' };
  }
  return {
    ok: true,
    payloadText: formatEdition({
      date: edition.date,
      coverage: edition.coverage,
      items: edition.items,
    }),
  };
}

/** Collect and enqueue daily news editions; outbound delivery runs via features/channels. */
export async function runNewsTick(
  pool: Pool,
  time: TimeContext,
  { resolveSlot = dailySlot, collect = collectNews } = {},
) {
  const rows = await claimNewsSubscriptions(pool);
  const results = await runBounded(
    rows,
    Math.min(4, resolveWorkerConcurrencyBudget(pool.options.max)),
    async ({ owner_id: ownerId, lease }) => {
      // Release only our lease. A newer claimant may own this subscription after slow I/O.
      try {
        const claim = await withOwnerTransaction(pool, ownerId, (client) =>
          claimDay(client, ownerId, lease, time, resolveSlot),
        );
        if (!claim) return;
        if (claim.coverage === null) {
          const news = await collect({
            topics: claim.topics,
            region: claim.region,
            cutoff: claim.cutoff_at,
          });
          await publishAndEnqueue(pool, ownerId, claim, news);
        } else if (claim.coverage !== 'failed') {
          // Recover an already-published edition whose enqueue did not commit before crash.
          await withOwnerTransaction(pool, ownerId, async (client) => {
            await lockOwner(client, ownerId);
            const {
              rows: [edition],
            } = await client.query<{ binding_id: string; local_date: string }>(
              `SELECT binding_id,local_date::text
                 FROM news_editions
                WHERE id=$1 AND owner_id=$2 AND claim_id=$3 AND lease_until>clock_timestamp()
                  AND coverage IN ('complete','partial')
                FOR UPDATE`,
              [claim.id, ownerId, claim.claim_id],
            );
            if (!edition) return;
            await enqueueNewsEdition(
              client,
              ownerId,
              claim.id,
              edition.binding_id,
              edition.local_date,
            );
          });
        }
      } finally {
        await withOwnerTransaction(pool, ownerId, (client) =>
          client.query(
            'UPDATE news_subscriptions SET lease_until=NULL WHERE owner_id=$1 AND lease_until=$2',
            [ownerId, lease],
          ),
        );
      }
    },
  );
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
  }
}
