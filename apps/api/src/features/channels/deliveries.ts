import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Pool, PoolClient } from 'pg';
import { withOwnerRead, withOwnerTransaction, withSystemClient } from '../../db/transaction.js';
import { ownerRankSql } from '../../platform/scheduling/fairness.js';
import { isActiveOwner } from '../identity/public.js';
import { lockActiveChannelBinding } from './bindings.js';
import { deriveClientId } from './idempotency.js';
import { sendWechatIlink } from './providers/wechat-ilink.js';
import type {
  ChannelKind,
  ChannelSendOptions,
  ChannelSendResult,
  DeliverySourceKind,
  DeliveryStatus,
} from './types.js';

const DEFAULT_BATCH_SIZE = 16;
const DEFAULT_MAX_ATTEMPTS = 3;
const PERMIT_TIMEOUT_MINUTES = 5;

export interface EnqueueChannelDeliveryInput {
  ownerId: string;
  channelKind: ChannelKind;
  bindingId: string;
  sourceKind: DeliverySourceKind;
  sourceId: string;
  idempotencyKey: string;
  payloadText: string;
  metadata?: Record<string, unknown>;
  eligibleAt?: Date;
  expiresAt?: Date;
}

export interface ChannelDeliveryCandidate {
  id: string;
  owner_id: string;
  channel_kind: ChannelKind;
  binding_id: string;
  source_kind: DeliverySourceKind;
  source_id: string;
  metadata_json?: Record<string, unknown>;
}

export interface ChannelDeliveryRow extends ChannelDeliveryCandidate {
  idempotency_key: string;
  client_id: string;
  status: DeliveryStatus;
  payload_text: string;
  metadata_json: Record<string, unknown>;
  expires_at: Date | null;
  attempt_count: number;
}

export type PrePermitResult =
  | { ok: true }
  | { ok: false; failureCode: string }
  | { ok: 'defer'; retryAfterSeconds: number; failureCode?: string };

export type SourceFenceResult =
  | { ok: true; payloadText?: string }
  | { ok: false; failureCode: string }
  | { ok: 'defer'; retryAfterSeconds: number; failureCode?: string };

export interface DeliverChannelOptions {
  send?: (
    ciphertext: string,
    ownerId: string,
    bindingId: string,
    recipient: string,
    text: string,
    clientId: string,
    options?: ChannelSendOptions,
  ) => Promise<ChannelSendResult>;
  now?: () => Date;
  maxAttempts?: number;
  batchSize?: number;
  /**
   * Optional out-of-transaction pre-permit verification hook (e.g. live remote
   * source authorization checks). Must never hold DB locks across network I/O.
   */
  prepareCandidate?: (pool: Pool, candidate: ChannelDeliveryCandidate) => Promise<PrePermitResult>;
  /**
   * Optional domain-aware candidate query executed before per-item delivery
   * (e.g. filtering non-terminal bot_run rows and paused background owners prior
   * to applying fairness ordering).
   */
  listCandidates?: (client: PoolClient, limit: number) => Promise<ChannelDeliveryCandidate[]>;
  /**
   * Required Layer-1 business aggregate fence callback (e.g. tasks FOR NO KEY UPDATE
   * or approval disclosure recheck). Executed after users FOR SHARE (isActiveOwner)
   * and strictly BEFORE acquiring the channel_deliveries row lock or channel_bindings
   * leaf lock to keep the global lock graph acyclic and prevent bypassing source fences.
   */
  verifySource: (
    client: PoolClient,
    candidate: ChannelDeliveryCandidate,
  ) => Promise<SourceFenceResult>;
}

/**
 * Enqueue a delivery idempotently under along_app (SELECT, INSERT only) without
 * relying on DO UPDATE privileges. Duplicate idempotency keys return the existing row.
 */
export async function enqueueChannelDelivery(
  client: PoolClient,
  input: EnqueueChannelDeliveryInput,
): Promise<{ id: string; client_id: string; status: DeliveryStatus; inserted: boolean }> {
  const id = randomUUID();
  const clientId = deriveClientId(id);
  const { rows: inserted } = await client.query<{
    id: string;
    client_id: string;
    status: DeliveryStatus;
  }>(
    `INSERT INTO channel_deliveries (
       id, owner_id, channel_kind, binding_id, source_kind, source_id,
       idempotency_key, client_id, status, payload_text, metadata_json, eligible_at, expires_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9, $10::jsonb, COALESCE($11::timestamptz, clock_timestamp()), $12::timestamptz)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING id, client_id, status`,
    [
      id,
      input.ownerId,
      input.channelKind,
      input.bindingId,
      input.sourceKind,
      input.sourceId,
      input.idempotencyKey,
      clientId,
      input.payloadText,
      JSON.stringify(input.metadata ?? {}),
      input.eligibleAt ?? null,
      input.expiresAt ?? null,
    ],
  );
  if (inserted[0]) return { ...inserted[0], inserted: true };

  const { rows: existing } = await client.query<{
    id: string;
    client_id: string;
    status: DeliveryStatus;
  }>(
    `SELECT id, client_id, status
     FROM channel_deliveries
     WHERE owner_id = $1 AND idempotency_key = $2`,
    [input.ownerId, input.idempotencyKey],
  );
  if (!existing[0]) throw new Error('channel delivery idempotency lookup failed');
  return { ...existing[0], inserted: false };
}

export async function readChannelDeliveryStatus(
  db: Pool | PoolClient,
  ownerId: string,
  sourceKinds: readonly DeliverySourceKind[],
  sourceId: string,
  channelKind: ChannelKind = 'wechat_ilink',
): Promise<DeliveryStatus | null> {
  if (!sourceKinds.length) return null;
  const query = (client: PoolClient) =>
    client.query<{ status: DeliveryStatus }>(
      `SELECT status
       FROM channel_deliveries
       WHERE owner_id = $1
         AND channel_kind = $2
         AND source_id = $3
         AND source_kind = ANY($4::text[])
       ORDER BY (source_kind = 'im_run_reply') DESC, created_at DESC, id DESC
       LIMIT 1`,
      [ownerId, channelKind, sourceId, [...sourceKinds]],
    );
  const { rows } = await ('release' in db ? query(db) : withOwnerRead(db, ownerId, query));
  return rows[0]?.status ?? null;
}

export async function listChannelDeliveryStatuses(
  db: Pool | PoolClient,
  ownerId: string,
  sourceKinds: readonly DeliverySourceKind[],
  sourceIds: readonly string[],
  channelKind: ChannelKind = 'wechat_ilink',
): Promise<Map<string, DeliveryStatus>> {
  const result = new Map<string, DeliveryStatus>();
  if (!sourceKinds.length || !sourceIds.length) return result;
  const query = (client: PoolClient) =>
    client.query<{ source_id: string; status: DeliveryStatus }>(
      `SELECT DISTINCT ON (source_id) source_id, status
       FROM channel_deliveries
       WHERE owner_id = $1
         AND channel_kind = $2
         AND source_id = ANY($3::text[])
         AND source_kind = ANY($4::text[])
       ORDER BY source_id, (source_kind = 'im_run_reply') DESC, created_at DESC, id DESC`,
      [ownerId, channelKind, [...sourceIds], [...sourceKinds]],
    );
  const { rows } = await ('release' in db ? query(db) : withOwnerRead(db, ownerId, query));
  for (const row of rows) result.set(row.source_id, row.status);
  return result;
}

/**
 * Converge crashed/stuck sending permits past the 5-minute threshold to unknown.
 * Never re-queues or triggers upstream receipt polling for unsupported protocols.
 */
export async function recoverTimedOutChannelDeliveries(
  pool: Pool,
  timeoutMinutes = PERMIT_TIMEOUT_MINUTES,
): Promise<number> {
  const { rowCount } = await withSystemClient(pool, (client) =>
    client.query(
      `UPDATE channel_deliveries
       SET status = 'unknown',
           failure_code = 'permit_timeout',
           updated_at = clock_timestamp()
       WHERE status = 'sending'
         AND permitted_at < clock_timestamp() - make_interval(mins => $1)`,
      [timeoutMinutes],
    ),
  );
  return rowCount ?? 0;
}

function backoffSeconds(attemptCount: number): number {
  return Math.min(300, 15 * 2 ** Math.max(0, attemptCount - 1));
}

interface PermitOutcome {
  id: string;
  owner_id: string;
  channel_kind: ChannelKind;
  binding_id: string;
  client_id: string;
  payload_text: string;
  expires_at: Date | null;
  attempt_count: number;
  platform_user_id: string;
  credential_ciphertext: string;
}

export async function deliverOneChannelItem(
  pool: Pool,
  candidate: ChannelDeliveryCandidate,
  options: DeliverChannelOptions,
): Promise<DeliveryStatus | null> {
  // Fail closed even if a caller bypasses TypeScript types at runtime.
  if (typeof options?.verifySource !== 'function') {
    throw new Error('verifySource fence is required');
  }
  const send = options.send ?? sendWechatIlink;
  const now = options.now ?? (() => new Date());
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;

  // Optional out-of-transaction pre-permit check (e.g. live remote source authorization).
  // Never hold DB row locks while calling external services.
  let preDeniedFailureCode: string | null = null;
  if (options.prepareCandidate) {
    const preCheck = await options.prepareCandidate(pool, candidate);
    if (preCheck.ok === 'defer') {
      await withOwnerTransaction(pool, candidate.owner_id, (client) =>
        client.query(
          `UPDATE channel_deliveries
           SET eligible_at = clock_timestamp() + make_interval(secs => $3),
               failure_code = COALESCE($4, failure_code),
               updated_at = clock_timestamp()
           WHERE id = $1 AND owner_id = $2 AND status = 'pending'`,
          [
            candidate.id,
            candidate.owner_id,
            Math.max(1, preCheck.retryAfterSeconds),
            preCheck.failureCode ?? null,
          ],
        ),
      );
      return null;
    }
    if (!preCheck.ok) {
      preDeniedFailureCode = preCheck.failureCode;
    }
  }

  // Step 1: Short atomic permit transaction. Global lock order matches oversight/pause.ts:
  // (0) users FOR SHARE (isActiveOwner) -> (1) verifySource business aggregate lock ->
  // (2) channel_deliveries row (FOR UPDATE SKIP LOCKED) -> (3) channel_bindings FOR SHARE.
  const permitted = await withOwnerTransaction<PermitOutcome | null>(
    pool,
    candidate.owner_id,
    async (client) => {
      const activeOwner = await isActiveOwner(client, candidate.owner_id, { lock: 'share' });
      const sourceCheck: SourceFenceResult = !activeOwner
        ? { ok: false, failureCode: 'owner_inactive' }
        : preDeniedFailureCode !== null
          ? { ok: false, failureCode: preDeniedFailureCode }
          : await options.verifySource(client, candidate);

      const {
        rows: [row],
      } = await client.query<ChannelDeliveryRow>(
        `SELECT id, owner_id, channel_kind, binding_id, source_kind, source_id,
                idempotency_key, client_id, status, payload_text, metadata_json,
                expires_at, attempt_count
         FROM channel_deliveries
         WHERE id = $1 AND owner_id = $2 AND status = 'pending' AND eligible_at <= clock_timestamp()
         FOR UPDATE SKIP LOCKED`,
        [candidate.id, candidate.owner_id],
      );
      if (!row) return null;

      // Never permit if the locked row identity or frozen metadata drifted from candidate.
      if (
        row.channel_kind !== candidate.channel_kind ||
        row.binding_id !== candidate.binding_id ||
        row.source_kind !== candidate.source_kind ||
        row.source_id !== candidate.source_id ||
        (candidate.metadata_json !== undefined &&
          !isDeepStrictEqual(row.metadata_json, candidate.metadata_json))
      ) {
        return null;
      }

      const skip = async (failureCode: string) => {
        await client.query(
          `UPDATE channel_deliveries
           SET status = 'skipped', failure_code = $2, updated_at = clock_timestamp()
           WHERE id = $1 AND status = 'pending'`,
          [row.id, failureCode],
        );
        return null;
      };

      if (sourceCheck.ok === 'defer') {
        await client.query(
          `UPDATE channel_deliveries
           SET eligible_at = clock_timestamp() + make_interval(secs => $2),
               failure_code = COALESCE($3, failure_code),
               updated_at = clock_timestamp()
           WHERE id = $1 AND status = 'pending'`,
          [row.id, Math.max(1, sourceCheck.retryAfterSeconds), sourceCheck.failureCode ?? null],
        );
        return null;
      }
      if (!sourceCheck.ok) return skip(sourceCheck.failureCode);

      // A7: On first permit (attempt_count === 0), allow dynamic owner-projected payload
      // and freeze it atomically with status='sending'. On retries (attempt_count > 0),
      // strictly reuse the already-frozen row.payload_text and never regenerate/overwrite.
      const resolvedText =
        row.attempt_count === 0 ? (sourceCheck.payloadText ?? row.payload_text) : row.payload_text;
      if (resolvedText.trim().length === 0) {
        return skip('empty_payload');
      }

      if (row.expires_at && row.expires_at.getTime() <= now().getTime()) {
        return skip('past_fire_window');
      }
      const binding = await lockActiveChannelBinding(
        client,
        row.owner_id,
        row.channel_kind,
        row.binding_id,
      );
      if (!binding) return skip('binding_revoked');
      if (binding.status !== 'active') return skip('binding_needs_rebind');

      const {
        rows: [updated],
      } =
        row.attempt_count === 0
          ? await client.query<{ attempt_count: number }>(
              `UPDATE channel_deliveries
               SET status = 'sending',
                   payload_text = $2,
                   permitted_at = clock_timestamp(),
                   attempt_count = attempt_count + 1,
                   updated_at = clock_timestamp()
               WHERE id = $1 AND status = 'pending'
               RETURNING attempt_count`,
              [row.id, resolvedText],
            )
          : await client.query<{ attempt_count: number }>(
              `UPDATE channel_deliveries
               SET status = 'sending',
                   permitted_at = clock_timestamp(),
                   attempt_count = attempt_count + 1,
                   updated_at = clock_timestamp()
               WHERE id = $1 AND status = 'pending'
               RETURNING attempt_count`,
              [row.id],
            );
      if (!updated) return null;

      return {
        id: row.id,
        owner_id: row.owner_id,
        channel_kind: row.channel_kind,
        binding_id: row.binding_id,
        client_id: row.client_id,
        payload_text: resolvedText,
        expires_at: row.expires_at,
        attempt_count: updated.attempt_count,
        platform_user_id: binding.platform_user_id,
        credential_ciphertext: binding.credential_ciphertext,
      };
    },
  );
  // Only a clearly resolved COMMIT grants the single outbound send permit.
  if (!permitted) return null;

  // Step 2: Final pre-send deadline recheck outside the DB transaction.
  // Never fall back to pending once the window has elapsed after permit commit.
  if (permitted.expires_at && permitted.expires_at.getTime() <= now().getTime()) {
    await withOwnerTransaction(pool, permitted.owner_id, (client) =>
      client.query(
        `UPDATE channel_deliveries
         SET status = 'skipped',
             failure_code = 'past_fire_window_after_permit',
             updated_at = clock_timestamp()
         WHERE id = $1 AND status = 'sending'`,
        [permitted.id],
      ),
    );
    return 'skipped';
  }

  // Step 3: External HTTP call outside any database lock, dispatching on the locked row's channel_kind.
  let result: ChannelSendResult;
  if (permitted.channel_kind !== 'wechat_ilink') {
    result = { status: 'failed', failureCode: 'channel_unsupported', retryable: false };
  } else {
    result = await send(
      permitted.credential_ciphertext,
      permitted.owner_id,
      permitted.binding_id,
      permitted.platform_user_id,
      permitted.payload_text,
      permitted.client_id,
      { expiresAt: permitted.expires_at, now },
    );
  }

  // Step 4: Conditional update guarded by status='sending' so late responses
  // cannot overwrite a terminal unknown already converged by the 5-minute sweeper.
  if (result.status === 'skipped') {
    const { rowCount } = await withOwnerTransaction(pool, permitted.owner_id, (client) =>
      client.query(
        `UPDATE channel_deliveries
         SET status = 'skipped',
             failure_code = $2,
             updated_at = clock_timestamp()
         WHERE id = $1 AND status = 'sending'`,
        [permitted.id, result.failureCode],
      ),
    );
    return rowCount ? 'skipped' : null;
  }

  if (
    result.status === 'failed' &&
    result.retryable &&
    permitted.attempt_count < maxAttempts &&
    (!permitted.expires_at || permitted.expires_at.getTime() > now().getTime())
  ) {
    const delaySeconds = backoffSeconds(permitted.attempt_count);
    const { rowCount } = await withOwnerTransaction(pool, permitted.owner_id, (client) =>
      client.query(
        `UPDATE channel_deliveries
         SET status = 'pending',
             failure_code = $2,
             eligible_at = clock_timestamp() + make_interval(secs => $3),
             updated_at = clock_timestamp()
         WHERE id = $1 AND status = 'sending'`,
        [permitted.id, result.failureCode ?? 'retryable_failure', delaySeconds],
      ),
    );
    return rowCount ? 'pending' : null;
  }

  const nextStatus = result.status;
  const receiptId = result.status === 'accepted' ? (result.receiptId ?? null) : null;
  const failureCode = result.status === 'accepted' ? null : (result.failureCode ?? null);
  const { rowCount } = await withOwnerTransaction(pool, permitted.owner_id, (client) =>
    client.query(
      `UPDATE channel_deliveries
       SET status = $2,
           provider_receipt_id = $3,
           failure_code = $4,
           updated_at = clock_timestamp()
       WHERE id = $1 AND status = 'sending'`,
      [permitted.id, nextStatus, receiptId, failureCode],
    ),
  );
  return rowCount ? nextStatus : null;
}

export async function runChannelDeliveryTick(
  pool: Pool,
  options: DeliverChannelOptions,
): Promise<{ recovered: number; processed: number }> {
  if (typeof options?.verifySource !== 'function') {
    throw new Error('verifySource fence is required');
  }
  const recovered = await recoverTimedOutChannelDeliveries(pool);
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  // Read candidate identifiers without holding row locks so deliverOneChannelItem
  // can strictly acquire Layer-1 business locks before Layer-2 delivery locks.
  const candidates = await withSystemClient(pool, (client) =>
    options.listCandidates
      ? options.listCandidates(client, batchSize)
      : client
          .query<ChannelDeliveryCandidate>(
            `SELECT d.id, d.owner_id, d.channel_kind, d.binding_id, d.source_kind, d.source_id, d.metadata_json
             FROM channel_deliveries d
             WHERE d.status = 'pending' AND d.eligible_at <= clock_timestamp()
             ORDER BY ${ownerRankSql('d.owner_id', 'd.eligible_at, d.created_at, d.id')},
                      d.eligible_at, d.created_at, d.id
             LIMIT $1`,
            [batchSize],
          )
          .then((result) => result.rows),
  );
  let processed = 0;
  for (const candidate of candidates) {
    const outcome = await deliverOneChannelItem(pool, candidate, options);
    if (outcome !== null) processed++;
  }
  return { recovered, processed };
}
