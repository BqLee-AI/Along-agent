import type { Pool, PoolClient } from 'pg';
import { isDeepStrictEqual } from 'node:util';
import {
  prepareRunWechatResult,
  type ExternalReplyProjection,
} from '../agent/execution/result/wechat-summary.js';
import { withOwnerTransaction, withSystemClient } from '../db/transaction.js';
import {
  runChannelDeliveryTick,
  type ChannelDeliveryCandidate,
  type DeliverChannelOptions,
  type PrePermitResult,
  type SourceFenceResult,
} from '../features/channels/public.js';
import { isActiveOwner } from '../features/identity/public.js';
import { lockOwner } from '../features/model-providers/public.js';
import { verifyNewsDeliverySource } from '../features/news-briefings/worker.js';
import { backgroundPauseGate, backgroundRunningSql } from '../features/oversight/public.js';
import type { ProactiveService } from '../features/proactive-service/public.js';
import { verifyBotRunDeliverySource } from '../features/run-result-wechat/public.js';
import type { StandingTasksService } from '../features/standing-tasks/public.js';
import { ownerRankSql } from '../platform/scheduling/fairness.js';

const DEFAULT_PAUSED_BATCH_SIZE = 20;

export interface UnifiedChannelDeliveryDeps {
  standingTasks?: Pick<StandingTasksService, 'prepareWechatDelivery' | 'verifyWechatDelivery'>;
  proactiveService?: Pick<ProactiveService, 'prepareWechatDelivery' | 'verifyWechatDelivery'>;
  projectReply?: ExternalReplyProjection;
  send?: DeliverChannelOptions['send'];
  now?: DeliverChannelOptions['now'];
  batchSize?: number;
  maxAttempts?: number;
}

const terminalBotRunFilterSql = `(
  d.source_kind NOT IN ('bot_run', 'im_run_reply')
  OR EXISTS (
    SELECT 1 FROM agent_runs r
     WHERE r.owner_id = d.owner_id
       AND r.id = CASE
         WHEN d.source_kind IN ('bot_run', 'im_run_reply')
          AND d.source_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
         THEN d.source_id::uuid
       END
       AND r.status IN ('done', 'failed', 'cancelled')
  )
)`;

/**
 * Select eligible pending deliveries for active (non-paused) accounts across the
 * four cut-over WeChat outbound streams (plus im_run_reply merged projection).
 * - Filters non-terminal bot_run/im_run_reply rows in SQL so the worker never polls
 *   in-flight Runs every 15s (A4).
 * - Guards UUID casts behind CASE on source_kind + regex so mixed proactive
 *   "<uuid>:<revision>" rows never trigger 22P02 under PG query planning (A7).
 * - Applies ownerRankSql strictly AFTER eligibility filtering.
 */
export async function listCutoverChannelCandidates(
  client: PoolClient,
  limit: number,
): Promise<ChannelDeliveryCandidate[]> {
  const { rows } = await client.query<ChannelDeliveryCandidate>(
    `SELECT d.id,
            d.owner_id,
            d.channel_kind,
            d.binding_id,
            d.source_kind,
            d.source_id,
            d.metadata_json
       FROM channel_deliveries d
      WHERE d.status = 'pending'
        AND d.eligible_at <= clock_timestamp()
        AND d.source_kind IN ('news', 'bot_run', 'im_run_reply', 'standing', 'proactive')
        AND ${backgroundRunningSql('d.owner_id')}
        AND ${terminalBotRunFilterSql}
      ORDER BY ${ownerRankSql('d.owner_id', 'd.eligible_at, d.created_at, d.id')},
               d.eligible_at, d.created_at, d.id
      LIMIT $1`,
    [limit],
  );
  return rows;
}

/**
 * Bounded convergence pass for due pending deliveries owned by currently paused accounts.
 * Runs separately from the active batch so paused owners never starve active owners,
 * preserves the global lock order (users FOR SHARE -> lockOwner -> channel_deliveries
 * FOR UPDATE SKIP LOCKED), makes zero external calls, and never touches sending/terminal rows.
 */
export async function convergePausedChannelDeliveries(
  pool: Pool,
  limit = DEFAULT_PAUSED_BATCH_SIZE,
): Promise<number> {
  const candidates = await withSystemClient(pool, async (client) => {
    const { rows } = await client.query<ChannelDeliveryCandidate>(
      `SELECT d.id,
              d.owner_id,
              d.channel_kind,
              d.binding_id,
              d.source_kind,
              d.source_id,
              d.metadata_json
         FROM channel_deliveries d
        WHERE d.status = 'pending'
          AND d.eligible_at <= clock_timestamp()
          AND d.source_kind IN ('news', 'bot_run', 'im_run_reply', 'standing', 'proactive')
          AND NOT (${backgroundRunningSql('d.owner_id')})
          AND ${terminalBotRunFilterSql}
        ORDER BY d.eligible_at, d.created_at, d.id
        LIMIT $1`,
      [limit],
    );
    return rows;
  });

  let converged = 0;
  for (const candidate of candidates) {
    const skipped = await withOwnerTransaction(pool, candidate.owner_id, async (client) => {
      const activeOwner = await isActiveOwner(client, candidate.owner_id, { lock: 'share' });
      await lockOwner(client, candidate.owner_id);
      const paused = await backgroundPauseGate.isBackgroundPaused(client, candidate.owner_id);
      if (activeOwner && !paused) return false;
      const {
        rows: [row],
      } = await client.query<{
        id: string;
        channel_kind: string;
        binding_id: string;
        source_kind: string;
        source_id: string;
        metadata_json: Record<string, unknown>;
      }>(
        `SELECT id, channel_kind, binding_id, source_kind, source_id, metadata_json
           FROM channel_deliveries
          WHERE id = $1 AND owner_id = $2 AND status = 'pending' AND eligible_at <= clock_timestamp()
          FOR UPDATE SKIP LOCKED`,
        [candidate.id, candidate.owner_id],
      );
      if (!row) return false;
      if (
        row.channel_kind !== candidate.channel_kind ||
        row.binding_id !== candidate.binding_id ||
        row.source_kind !== candidate.source_kind ||
        row.source_id !== candidate.source_id ||
        (candidate.metadata_json !== undefined &&
          !isDeepStrictEqual(row.metadata_json, candidate.metadata_json))
      ) {
        return false;
      }
      const { rowCount } = await client.query(
        `UPDATE channel_deliveries
            SET status = 'skipped',
                failure_code = $2,
                updated_at = clock_timestamp()
          WHERE id = $1 AND status = 'pending'`,
        [row.id, activeOwner ? 'background_paused' : 'owner_inactive'],
      );
      return (rowCount ?? 0) > 0;
    });
    if (skipped) converged++;
  }
  return converged;
}

export async function runUnifiedChannelDeliveryTick(
  pool: Pool,
  deps: UnifiedChannelDeliveryDeps = {},
): Promise<{ recovered: number; processed: number }> {
  const projectReply = deps.projectReply ?? prepareRunWechatResult;
  const prepareCandidate = async (
    _pool: Pool,
    candidate: ChannelDeliveryCandidate,
  ): Promise<PrePermitResult> => {
    if (candidate.source_kind === 'standing') {
      return deps.standingTasks
        ? deps.standingTasks.prepareWechatDelivery(candidate)
        : { ok: 'defer', retryAfterSeconds: 60, failureCode: 'handler_unavailable' };
    }
    if (candidate.source_kind === 'proactive') {
      return deps.proactiveService
        ? deps.proactiveService.prepareWechatDelivery(candidate)
        : { ok: 'defer', retryAfterSeconds: 60, failureCode: 'handler_unavailable' };
    }
    return { ok: true };
  };
  const verifySource = async (
    client: PoolClient,
    candidate: ChannelDeliveryCandidate,
  ): Promise<SourceFenceResult> => {
    switch (candidate.source_kind) {
      case 'news':
        return verifyNewsDeliverySource(client, candidate);
      case 'bot_run':
      case 'im_run_reply':
        return verifyBotRunDeliverySource(client, candidate, projectReply);
      case 'standing':
        return deps.standingTasks
          ? deps.standingTasks.verifyWechatDelivery(client, candidate)
          : { ok: 'defer', retryAfterSeconds: 60, failureCode: 'handler_unavailable' };
      case 'proactive':
        return deps.proactiveService
          ? deps.proactiveService.verifyWechatDelivery(client, candidate)
          : { ok: 'defer', retryAfterSeconds: 60, failureCode: 'handler_unavailable' };
      default:
        return { ok: 'defer', retryAfterSeconds: 60, failureCode: 'source_kind_unhandled' };
    }
  };
  const activeResult = await runChannelDeliveryTick(pool, {
    listCandidates: listCutoverChannelCandidates,
    prepareCandidate,
    verifySource,
    ...(deps.send ? { send: deps.send } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.batchSize !== undefined ? { batchSize: deps.batchSize } : {}),
    ...(deps.maxAttempts !== undefined ? { maxAttempts: deps.maxAttempts } : {}),
  });
  const pausedConverged = await convergePausedChannelDeliveries(
    pool,
    deps.batchSize ?? DEFAULT_PAUSED_BATCH_SIZE,
  );
  return {
    recovered: activeResult.recovered,
    processed: activeResult.processed + pausedConverged,
  };
}
