import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { notifyWakeTopic } from '../../db/signal-hub.js';
import {
  withOwnerRead,
  withOwnerTransaction,
  withSystemClient,
  withSystemTransaction,
} from '../../db/transaction.js';
import { recordSecurityAuditEvent } from '../../platform/audit/security-audit.js';
import {
  credentialKey,
  decryptCredential,
  encryptCredential,
} from '../../platform/crypto/index.js';
import { notReady, stateConflict, validationError } from '../../platform/errors.js';
import {
  consumeApiRateLimitWithClient,
  resolveEffectiveApiRateLimitPolicy,
  type ApiRateLimitPolicy,
} from '../../platform/rate-limit/api-rate-limit.js';
import { isActiveOwner } from '../identity/public.js';
import { lockActiveInboundAuthorization, lockChannelBindingOwner } from './bindings.js';
import {
  enqueueChannelDelivery,
  type ChannelDeliveryCandidate,
  type SourceFenceResult,
} from './deliveries.js';
import { buildDeliveryIdempotencyKey } from './idempotency.js';
import {
  refreshWechatIlinkContextToken,
  type WechatIlinkInboundDrop,
  type WechatIlinkInboundMessage,
  type WechatIlinkUpdatesResult,
} from './providers/wechat-ilink.js';
import { channelInboundCredentialPurpose } from './rotation.js';
import type { ChannelKind } from './types.js';

const WECHAT_KIND: ChannelKind = 'wechat_ilink';
const DEFAULT_ADMIT_DEADLINE_MS = 15 * 60_000;
const DEFAULT_CURSOR_LEASE_MS = 45_000;
const DEFAULT_MESSAGE_LEASE_MS = 60_000;
const MAX_BACKOFF_SECONDS = 300;
const MAX_INBOUND_TEXT_CHARS = 16_000;
const AUTH_ENABLED_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EXPLICIT_APPROVAL_RE =
  /^(?:确认\s+[A-Za-z]-\w+|同意(?:发送|执行|写入|修改|删除|确认|批准)?|批准(?:执行|发送|写入)?|approve(?:\s+[A-Za-z0-9-]+)?)[。.!！]*$/iu;
const SHORT_ACK_RE = /^(?:确认|好的?|行|可以|ok|yes|confirm)[。.!！]*$/iu;

export class StaleInboundClaimError extends Error {
  constructor() {
    super('Inbound message claim lease is stale');
  }
}

export class InboundDeadlineExpiredError extends Error {
  constructor() {
    super('Inbound message admit deadline exceeded');
  }
}

export const IM_CHAT_RATE_LIMIT_POLICY: ApiRateLimitPolicy = {
  scope: 'conversations:messages',
  dimension: 'owner',
  limit: 30,
  windowSeconds: 60,
};

export const IM_COMMAND_RATE_LIMIT_POLICY: ApiRateLimitPolicy = {
  scope: 'im:commands',
  dimension: 'owner',
  limit: 20,
  windowSeconds: 60,
};

export type ParsedInboundCommand =
  | { kind: 'new' }
  | { kind: 'bot_list' }
  | { kind: 'bot_switch'; target: string }
  | { kind: 'stop' }
  | { kind: 'unknown'; command: string };

/** Parse deterministic IM slash commands; unknown '/' commands never spawn a Run. */
export function parseInboundCommand(rawText: string): ParsedInboundCommand | null {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith('/')) return null;
  const parts = trimmed.split(/\s+/u);
  const head = parts[0]!.toLowerCase();
  if (head === '/new' || head === '/stop') {
    return parts.length === 1
      ? { kind: head === '/new' ? 'new' : 'stop' }
      : { kind: 'unknown', command: head };
  }
  if (head === '/bot') {
    const target = trimmed.slice(parts[0]!.length).trim();
    return target ? { kind: 'bot_switch', target } : { kind: 'bot_list' };
  }
  return { kind: 'unknown', command: head.slice(0, 32) };
}

export function isExplicitApprovalPhrase(rawText: string): boolean {
  return EXPLICIT_APPROVAL_RE.test(rawText.trim());
}

/** Intercept short acks ("确认"/"好"/"行") only when a pending approval exists. */
export function isAmbiguousApprovalAck(rawText: string): boolean {
  return SHORT_ACK_RE.test(rawText.trim());
}

export function sanitizeInboundText(
  rawText: string,
): { ok: true; text: string } | { ok: false; reason: 'empty' | 'too_long' | 'invalid_chars' } {
  if (rawText.includes('\0')) return { ok: false, reason: 'invalid_chars' };
  const text = rawText.trim();
  if (!text) return { ok: false, reason: 'empty' };
  if (text.length > MAX_INBOUND_TEXT_CHARS) return { ok: false, reason: 'too_long' };
  return { ok: true, text };
}

function sealInboundPayload(ownerId: string, inboundId: string, plaintext: string): string {
  return encryptCredential(
    credentialKey(),
    ownerId,
    channelInboundCredentialPurpose(inboundId),
    plaintext,
  );
}

export function openInboundPayload(ownerId: string, inboundId: string, ciphertext: string): string {
  return decryptCredential(
    credentialKey(),
    ownerId,
    channelInboundCredentialPurpose(inboundId),
    ciphertext,
  );
}

const utcUs = (expr: string) =>
  `to_char(${expr} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export function isValidAuthEnabledAtUtc(value: unknown): value is string {
  return typeof value === 'string' && AUTH_ENABLED_AT_RE.test(value);
}

function nextBackoff(prevCode: string | null, failureCode: string): [number, string] {
  const m = prevCode?.match(/:retry=(\d+)$/);
  const count = m ? Math.min(8, Number(m[1]) + 1) : 1;
  return [
    Math.min(MAX_BACKOFF_SECONDS, 5 * 2 ** (count - 1)),
    `${failureCode.slice(0, 48)}:retry=${count}`,
  ];
}

async function releaseCursorLeaseInTx(
  client: PoolClient,
  bindingId: string,
  fencingToken: string,
): Promise<void> {
  await client.query(
    `UPDATE channel_inbound_cursors SET lease_owner = NULL, lease_expires_at = NULL, updated_at = clock_timestamp()
      WHERE binding_id = $1 AND lease_owner = $2`,
    [bindingId, fencingToken],
  );
}

async function closeInboundRowInTx(
  client: PoolClient,
  id: string,
  status: 'handled' | 'rejected' | 'expired' | 'admitted',
  opts: {
    ownerId?: string;
    failureReason?: string;
    replyDeliveryId?: string | null;
    conversationId?: string | null;
    runId?: string | null;
    guardSql?: string;
    guardParams?: unknown[];
  } = {},
): Promise<void> {
  const params: unknown[] = [
    id,
    status,
    opts.failureReason?.slice(0, 64) ?? null,
    opts.replyDeliveryId ?? null,
    opts.conversationId ?? null,
    opts.runId ?? null,
  ];
  let where = 'WHERE id = $1';
  if (opts.ownerId) {
    params.push(opts.ownerId);
    where += ` AND owner_id = $${params.length}`;
  }
  if (opts.guardSql && opts.guardParams) {
    params.push(...opts.guardParams);
    where += ` AND ${opts.guardSql}`;
  }
  await client.query(
    `UPDATE channel_inbound_messages
        SET status = $2,
            failure_reason = COALESCE($3, failure_reason),
            reply_delivery_id = COALESCE($4, reply_delivery_id),
            route_conversation_id = COALESCE($5, route_conversation_id),
            admitted_run_id = COALESCE($6, admitted_run_id),
            payload_ciphertext = NULL,
            processing_lease_owner = NULL,
            processing_lease_expires_at = NULL,
            updated_at = clock_timestamp()
      ${where}`,
    params,
  );
}

export interface InboundAuthorizationState {
  binding_id: string | null;
  binding_status: 'active' | 'needs_rebind' | null;
  enabled: boolean;
  default_bot_id: string | null;
  active_conversation_id: string | null;
  enabled_at: string | null;
}

export async function readInboundAuthorizationState(
  pool: Pool,
  ownerId: string,
  channelKind: ChannelKind = WECHAT_KIND,
): Promise<InboundAuthorizationState> {
  return withOwnerRead(pool, ownerId, async (client) => {
    const {
      rows: [row],
    } = await client.query<{
      id: string;
      status: 'active' | 'needs_rebind';
      enabled: boolean | null;
      default_bot_id: string | null;
      active_conversation_id: string | null;
      enabled_at_utc: string | null;
      revoked_at: Date | null;
    }>(
      `SELECT b.id, b.status, a.enabled, a.default_bot_id, a.active_conversation_id, a.revoked_at,
              CASE WHEN a.enabled_at IS NOT NULL THEN ${utcUs('a.enabled_at')} END AS enabled_at_utc
         FROM channel_bindings b
         LEFT JOIN channel_inbound_authorizations a
           ON (a.owner_id, a.channel_kind, a.binding_id) = (b.owner_id, b.channel_kind, b.id)
        WHERE b.owner_id = $1 AND b.channel_kind = $2 AND b.revoked_at IS NULL`,
      [ownerId, channelKind],
    );
    if (!row) {
      return {
        binding_id: null,
        binding_status: null,
        enabled: false,
        default_bot_id: null,
        active_conversation_id: null,
        enabled_at: null,
      };
    }
    const active = Boolean(row.enabled && row.revoked_at === null && row.status === 'active');
    return {
      binding_id: row.id,
      binding_status: row.status,
      enabled: active,
      default_bot_id: row.default_bot_id ?? null,
      active_conversation_id: active ? (row.active_conversation_id ?? null) : null,
      enabled_at: active ? (row.enabled_at_utc ?? null) : null,
    };
  });
}

export interface UpsertInboundAuthInput {
  channelKind?: ChannelKind;
  enabled: boolean;
  expectedBindingId?: string;
  defaultBotId?: string;
  validateBot?: (client: PoolClient, ownerId: string, botId: string) => Promise<void>;
}

/**
 * Enable, disable, or change default Bot for bidirectional IM inbound.
 * Lock order: users (S) -> optional Bot (L1) -> channel-binding:<owner> (L3) ->
 * channel_bindings (U) -> channel_inbound_authorizations (U).
 * Every false -> true transition mints a fresh microsecond enabled_at generation.
 */
export async function upsertInboundAuthorization(
  pool: Pool,
  ownerId: string,
  input: UpsertInboundAuthInput,
): Promise<InboundAuthorizationState> {
  const channelKind = input.channelKind ?? WECHAT_KIND;
  if (!input.expectedBindingId) {
    throw validationError('Updating inbound authorization requires binding_id');
  }
  if (input.enabled && !input.defaultBotId) {
    throw validationError('Enabling inbound requires binding_id and default_bot_id');
  }
  return withOwnerTransaction(pool, ownerId, async (client) => {
    if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) {
      throw stateConflict('Owner account is not active');
    }
    if (input.enabled && input.defaultBotId && input.validateBot) {
      await input.validateBot(client, ownerId, input.defaultBotId);
    }
    await lockChannelBindingOwner(client, ownerId);
    const {
      rows: [binding],
    } = await client.query<{ id: string; status: 'active' | 'needs_rebind' }>(
      `SELECT id, status FROM channel_bindings
        WHERE owner_id = $1 AND channel_kind = $2 AND revoked_at IS NULL FOR UPDATE`,
      [ownerId, channelKind],
    );
    if (!binding) throw stateConflict('No active channel binding');
    if (binding.id !== input.expectedBindingId) {
      throw stateConflict('Channel binding changed; please refresh and confirm again');
    }
    if (input.enabled && binding.status !== 'active') {
      throw stateConflict('Channel binding requires rebinding before enabling inbound');
    }
    const {
      rows: [prev],
    } = await client.query<{
      enabled: boolean;
      default_bot_id: string | null;
      active_conversation_id: string | null;
      revoked_at: Date | null;
    }>(
      `SELECT enabled, default_bot_id, active_conversation_id, revoked_at
         FROM channel_inbound_authorizations
        WHERE owner_id = $1 AND channel_kind = $2 AND binding_id = $3 FOR UPDATE`,
      [ownerId, channelKind, binding.id],
    );
    const wasEnabled = Boolean(prev?.enabled && prev.revoked_at === null);
    const saved = input.enabled
      ? (
          await client.query<{
            default_bot_id: string | null;
            active_conversation_id: string | null;
            enabled_at_utc: string | null;
          }>(
            `INSERT INTO channel_inbound_authorizations
               (owner_id, channel_kind, binding_id, enabled, default_bot_id, active_conversation_id, enabled_at, revoked_at, updated_at)
             VALUES ($1, $2, $3, true, $4, NULL, clock_timestamp(), NULL, clock_timestamp())
             ON CONFLICT (owner_id, channel_kind, binding_id) DO UPDATE SET
               enabled = true,
               default_bot_id = EXCLUDED.default_bot_id,
               active_conversation_id = $5,
               enabled_at = CASE
                 WHEN channel_inbound_authorizations.enabled = true AND channel_inbound_authorizations.revoked_at IS NULL
                   THEN channel_inbound_authorizations.enabled_at
                 ELSE clock_timestamp()
               END,
               revoked_at = NULL,
               updated_at = clock_timestamp()
             RETURNING default_bot_id, active_conversation_id, ${utcUs('enabled_at')} AS enabled_at_utc`,
            [
              ownerId,
              channelKind,
              binding.id,
              input.defaultBotId!,
              wasEnabled && prev?.default_bot_id === input.defaultBotId
                ? (prev?.active_conversation_id ?? null)
                : null,
            ],
          )
        ).rows[0]!
      : (
          await client.query<{
            default_bot_id: string | null;
            active_conversation_id: string | null;
            enabled_at_utc: string | null;
          }>(
            `INSERT INTO channel_inbound_authorizations
               (owner_id, channel_kind, binding_id, enabled, default_bot_id, active_conversation_id, enabled_at, revoked_at, updated_at)
             VALUES ($1, $2, $3, false, NULL, NULL, NULL, NULL, clock_timestamp())
             ON CONFLICT (owner_id, channel_kind, binding_id) DO UPDATE SET
               enabled = false, active_conversation_id = NULL, updated_at = clock_timestamp()
             RETURNING default_bot_id, NULL::uuid AS active_conversation_id, NULL::text AS enabled_at_utc`,
            [ownerId, channelKind, binding.id],
          )
        ).rows[0]!;
    await recordSecurityAuditEvent(client, {
      eventType: 'credential.wechat',
      outcome: 'succeeded',
      ownerId,
      actorId: ownerId,
      resourceType: 'wechat_inbound',
      resourceId: binding.id,
      metadata: {
        action: !input.enabled
          ? 'inbound_disable'
          : wasEnabled
            ? 'inbound_bot_change'
            : 'inbound_enable',
      },
    });
    return {
      binding_id: binding.id,
      binding_status: binding.status,
      enabled: input.enabled,
      default_bot_id: saved.default_bot_id,
      active_conversation_id: input.enabled ? saved.active_conversation_id : null,
      enabled_at: input.enabled ? saved.enabled_at_utc : null,
    };
  });
}

export interface InboundPollTarget {
  owner_id: string;
  channel_kind: ChannelKind;
  binding_id: string;
  platform_user_id: string;
  credential_ciphertext: string;
  enabled_at_utc: string;
}

/**
 * List active explicitly-authorized inbound bindings eligible for polling.
 * Intentionally ignores account_background_pauses so /stop remains reachable (Q2).
 */
export async function listActiveInboundPollTargets(
  pool: Pool,
  limit = 16,
): Promise<InboundPollTarget[]> {
  return withSystemClient(pool, async (client) => {
    const { rows } = await client.query<InboundPollTarget>(
      `SELECT b.owner_id, b.channel_kind, b.id AS binding_id, b.platform_user_id,
              b.credential_ciphertext, ${utcUs('a.enabled_at')} AS enabled_at_utc
         FROM channel_bindings b
         JOIN channel_inbound_authorizations a
           ON (a.owner_id, a.channel_kind, a.binding_id) = (b.owner_id, b.channel_kind, b.id)
         LEFT JOIN channel_inbound_cursors c ON c.binding_id = b.id
        WHERE b.channel_kind = 'wechat_ilink' AND b.revoked_at IS NULL AND b.status = 'active'
          AND a.enabled = true AND a.revoked_at IS NULL
          AND EXISTS (SELECT 1 FROM users u WHERE u.id = b.owner_id)
          AND (c.lease_expires_at IS NULL OR c.lease_expires_at <= clock_timestamp())
          AND (c.backoff_until IS NULL OR c.backoff_until <= clock_timestamp())
        ORDER BY COALESCE(c.updated_at, '-infinity'::timestamptz) ASC, b.id ASC
        LIMIT $1`,
      [limit],
    );
    return rows;
  });
}

export interface InboundCursorClaim {
  ownerId: string;
  channelKind: ChannelKind;
  bindingId: string;
  platformUserId: string;
  credentialCiphertext: string;
  cursorToken: string;
  fencingToken: string;
  lastErrorCode: string | null;
}

export async function claimInboundCursorLease(
  pool: Pool,
  target: Pick<InboundPollTarget, 'owner_id' | 'channel_kind' | 'binding_id'>,
  workerId: string,
  leaseMs = DEFAULT_CURSOR_LEASE_MS,
): Promise<InboundCursorClaim | null> {
  const fencingToken = `${workerId}:${randomUUID()}`;
  return withOwnerTransaction(pool, target.owner_id, async (client) => {
    if (!(await isActiveOwner(client, target.owner_id, { lock: 'share' }))) return null;
    await client.query(
      `INSERT INTO channel_inbound_cursors (binding_id, owner_id, channel_kind, cursor_token, updated_at)
       VALUES ($1, $2, $3, '', clock_timestamp()) ON CONFLICT (binding_id) DO NOTHING`,
      [target.binding_id, target.owner_id, target.channel_kind],
    );
    const {
      rows: [cursor],
    } = await client.query<{ cursor_token: string; last_error_code: string | null }>(
      `UPDATE channel_inbound_cursors
          SET lease_owner = $2,
              lease_expires_at = clock_timestamp() + ($3::int * interval '1 millisecond'),
              updated_at = clock_timestamp()
        WHERE binding_id = $1 AND owner_id = $4
          AND (lease_expires_at IS NULL OR lease_expires_at <= clock_timestamp())
          AND (backoff_until IS NULL OR backoff_until <= clock_timestamp())
        RETURNING cursor_token, last_error_code`,
      [target.binding_id, fencingToken, leaseMs, target.owner_id],
    );
    if (!cursor) return null;
    const auth = await lockActiveInboundAuthorization(
      client,
      target.owner_id,
      target.channel_kind,
      target.binding_id,
      'share',
    );
    if (!auth) {
      await releaseCursorLeaseInTx(client, target.binding_id, fencingToken);
      return null;
    }
    return {
      ownerId: target.owner_id,
      channelKind: target.channel_kind,
      bindingId: target.binding_id,
      platformUserId: auth.platform_user_id,
      credentialCiphertext: auth.credential_ciphertext,
      cursorToken: cursor.cursor_token,
      fencingToken,
      lastErrorCode: cursor.last_error_code,
    };
  });
}

/**
 * Tx1 commit after out-of-transaction /ilink/bot/getupdates.
 * Lock order: users (S) -> channel_inbound_cursors (U) -> channel_bindings (FOR NO KEY UPDATE) ->
 * channel_inbound_authorizations (S) -> channel_inbound_messages (INSERT).
 * Compares every message individually against auth.enabled_at at PG microsecond precision.
 */
export async function commitInboundPollBatch(
  pool: Pool,
  claim: InboundCursorClaim,
  outcome: WechatIlinkUpdatesResult,
  options?: { admitDeadlineMs?: number },
): Promise<{ accepted: number; dropped: number; sessionExpired: boolean; staleLease: boolean }> {
  const admitDeadlineSeconds = Math.max(
    1,
    Math.trunc((options?.admitDeadlineMs ?? DEFAULT_ADMIT_DEADLINE_MS) / 1000),
  );
  return withOwnerTransaction(pool, claim.ownerId, async (client) => {
    const ownerActive = await isActiveOwner(client, claim.ownerId, { lock: 'share' });
    const {
      rows: [cursor],
    } = await client.query<{ binding_id: string; last_error_code: string | null }>(
      `SELECT binding_id, last_error_code FROM channel_inbound_cursors
        WHERE binding_id = $1 AND owner_id = $2 AND lease_owner = $3
          AND lease_expires_at > clock_timestamp() FOR UPDATE`,
      [claim.bindingId, claim.ownerId, claim.fencingToken],
    );
    if (!cursor) return { accepted: 0, dropped: 0, sessionExpired: false, staleLease: true };
    if (!ownerActive) {
      await releaseCursorLeaseInTx(client, claim.bindingId, claim.fencingToken);
      return { accepted: 0, dropped: 0, sessionExpired: false, staleLease: false };
    }
    const auth = await lockActiveInboundAuthorization(
      client,
      claim.ownerId,
      claim.channelKind,
      claim.bindingId,
      'binding_refresh',
    );
    if (!auth) {
      await releaseCursorLeaseInTx(client, claim.bindingId, claim.fencingToken);
      return { accepted: 0, dropped: 0, sessionExpired: false, staleLease: false };
    }

    if (!outcome.ok) {
      if (outcome.kind === 'session_expired') {
        await client.query(
          `UPDATE channel_bindings SET status = 'needs_rebind', updated_at = clock_timestamp()
            WHERE owner_id = $1 AND channel_kind = $2 AND id = $3 AND revoked_at IS NULL`,
          [claim.ownerId, claim.channelKind, claim.bindingId],
        );
        await client.query(
          `UPDATE channel_inbound_cursors
              SET lease_owner = NULL, lease_expires_at = NULL, backoff_until = NULL,
                  last_error_code = 'ilink_-14', updated_at = clock_timestamp()
            WHERE binding_id = $1 AND lease_owner = $2`,
          [claim.bindingId, claim.fencingToken],
        );
        await recordSecurityAuditEvent(client, {
          eventType: 'credential.wechat',
          outcome: 'failed',
          ownerId: claim.ownerId,
          resourceType: 'wechat_binding',
          resourceId: claim.bindingId,
          metadata: { action: 'needs_rebind' },
        });
        return { accepted: 0, dropped: 0, sessionExpired: true, staleLease: false };
      }
      const [delaySec, nextErr] = nextBackoff(cursor.last_error_code, outcome.failureCode);
      await client.query(
        `UPDATE channel_inbound_cursors
            SET lease_owner = NULL, lease_expires_at = NULL,
                backoff_until = clock_timestamp() + ($3::int * interval '1 second'),
                last_error_code = $4, updated_at = clock_timestamp()
          WHERE binding_id = $1 AND lease_owner = $2`,
        [claim.bindingId, claim.fencingToken, delaySec, nextErr],
      );
      return { accepted: 0, dropped: 0, sessionExpired: false, staleLease: false };
    }

    let dropped = outcome.drops.length;
    const dropReasons = new Set<string>(outcome.drops.map((d: WechatIlinkInboundDrop) => d.reason));
    const eligible: WechatIlinkInboundMessage[] = [];
    for (const msg of outcome.messages) {
      if (!Number.isFinite(msg.timestampMs)) {
        dropped++;
        dropReasons.add('before_enabled_at');
        continue;
      }
      const {
        rows: [cmp],
      } = await client.query<{ ok: boolean }>(
        `SELECT to_timestamp($1::numeric / 1000.0) >= $2::timestamptz AS ok`,
        [String(msg.timestampMs), auth.enabled_at_utc],
      );
      if (!cmp?.ok) {
        dropped++;
        dropReasons.add('before_enabled_at');
        continue;
      }
      eligible.push(msg);
    }

    let batchBaseIso: string | null = null;
    if (eligible.length > 0) {
      // Serialized cursor lock ensures monotonic microsecond ordering across and within batches.
      const {
        rows: [b],
      } = await client.query<{ base_ts: string }>(
        `SELECT ${utcUs(`GREATEST(
           COALESCE((SELECT MAX(received_at) + interval '1 microsecond' FROM channel_inbound_messages
                      WHERE owner_id = $1 AND channel_kind = $2 AND binding_id = $3), '-infinity'::timestamptz),
           clock_timestamp()
         )`)} AS base_ts`,
        [claim.ownerId, claim.channelKind, claim.bindingId],
      );
      batchBaseIso = b!.base_ts;
    }

    let accepted = 0;
    let latestContextToken: string | null = null;
    for (let i = 0; i < eligible.length; i++) {
      const msg = eligible[i]!;
      const id = randomUUID();
      const messageKind =
        msg.kind === 'unsupported'
          ? 'unsupported'
          : msg.text && parseInboundCommand(msg.text)
            ? 'command'
            : 'text';
      const ciphertext =
        msg.kind === 'text' && msg.text !== undefined
          ? sealInboundPayload(claim.ownerId, id, msg.text)
          : null;
      const { rowCount } = await client.query(
        `INSERT INTO channel_inbound_messages
           (id, owner_id, channel_kind, binding_id, external_message_id, idempotency_key,
            message_kind, payload_ciphertext, status, admit_deadline_at, received_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'received',
                 ($9::timestamptz + ($10::int * interval '1 microsecond') + make_interval(secs => $11::int)),
                 ($9::timestamptz + ($10::int * interval '1 microsecond')),
                 clock_timestamp())
         ON CONFLICT (channel_kind, binding_id, external_message_id) DO NOTHING`,
        [
          id,
          claim.ownerId,
          claim.channelKind,
          claim.bindingId,
          msg.externalMessageId,
          `${claim.channelKind}:${claim.bindingId}:${msg.externalMessageId}`,
          messageKind,
          ciphertext,
          batchBaseIso!,
          i,
          admitDeadlineSeconds,
        ],
      );
      if (rowCount && rowCount > 0) {
        accepted++;
        latestContextToken = msg.contextToken;
      }
    }

    if (latestContextToken) {
      const refreshed = refreshWechatIlinkContextToken(
        claim.ownerId,
        claim.bindingId,
        auth.credential_ciphertext,
        auth.platform_user_id,
        latestContextToken,
      );
      await client.query(
        `UPDATE channel_bindings SET credential_ciphertext = $4, updated_at = clock_timestamp()
          WHERE owner_id = $1 AND channel_kind = $2 AND id = $3 AND revoked_at IS NULL`,
        [claim.ownerId, claim.channelKind, claim.bindingId, refreshed],
      );
    }
    for (const reason of dropReasons) {
      await recordSecurityAuditEvent(client, {
        eventType: 'credential.wechat',
        outcome: 'denied',
        ownerId: claim.ownerId,
        resourceType: 'wechat_inbound',
        resourceId: claim.bindingId,
        metadata: {
          action: 'inbound_dropped',
          reason: reason.replace(/[^a-z0-9_]/gi, '_').slice(0, 48) || 'dropped',
        },
      });
    }
    await client.query(
      `UPDATE channel_inbound_cursors
          SET cursor_token = $3, lease_owner = NULL, lease_expires_at = NULL,
              backoff_until = NULL, last_error_code = NULL, updated_at = clock_timestamp()
        WHERE binding_id = $1 AND lease_owner = $2`,
      [claim.bindingId, claim.fencingToken, outcome.nextCursor],
    );
    if (accepted > 0) {
      await notifyWakeTopic(client, 'channel_inbound');
    }
    return { accepted, dropped, sessionExpired: false, staleLease: false };
  });
}

export interface InboundMessageClaim {
  id: string;
  ownerId: string;
  channelKind: ChannelKind;
  bindingId: string;
  externalMessageId: string;
  messageKind: 'text' | 'command' | 'unsupported';
  payloadCiphertext: string | null;
  rateLimitChargedAt: Date | null;
  receivedAt: Date;
  receivedAtUtc: string;
  fencingToken: string;
}

export async function listBindingsWithPendingInboundMessages(
  pool: Pool,
  limit = 16,
): Promise<Array<{ owner_id: string; binding_id: string }>> {
  return withSystemClient(pool, async (client) => {
    const { rows } = await client.query<{ owner_id: string; binding_id: string }>(
      `SELECT owner_id, binding_id FROM channel_inbound_messages
        WHERE status IN ('received', 'processing')
          AND admit_deadline_at > clock_timestamp()
          AND (status = 'received' OR processing_lease_expires_at IS NULL OR processing_lease_expires_at <= clock_timestamp())
        GROUP BY owner_id, binding_id
        ORDER BY MIN(received_at) ASC, binding_id ASC
        LIMIT $1`,
      [limit],
    );
    return rows;
  });
}

/** DB-level atomic head-of-line claim per binding ordered by (received_at ASC, id ASC). */
export async function claimNextInboundMessage(
  pool: Pool,
  ownerId: string,
  bindingId: string,
  workerId: string,
  leaseMs = DEFAULT_MESSAGE_LEASE_MS,
): Promise<InboundMessageClaim | null> {
  const fencingToken = `${workerId}:${randomUUID()}`;
  return withOwnerTransaction(pool, ownerId, async (client) => {
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('channel-inbound-consume:' || $1, 0))",
      [bindingId],
    );
    const { rowCount: busy } = await client.query(
      `SELECT 1 FROM channel_inbound_messages
        WHERE owner_id = $1 AND binding_id = $2 AND status = 'processing'
          AND processing_lease_expires_at > clock_timestamp() LIMIT 1`,
      [ownerId, bindingId],
    );
    if (busy && busy > 0) return null;

    const {
      rows: [row],
    } = await client.query<{
      id: string;
      owner_id: string;
      channel_kind: ChannelKind;
      binding_id: string;
      external_message_id: string;
      message_kind: 'text' | 'command' | 'unsupported';
      payload_ciphertext: string | null;
      rate_limit_charged_at: Date | null;
      received_at: Date;
      received_at_utc: string;
    }>(
      `SELECT id, owner_id, channel_kind, binding_id, external_message_id,
              message_kind, payload_ciphertext, rate_limit_charged_at, received_at,
              ${utcUs('received_at')} AS received_at_utc
         FROM channel_inbound_messages
        WHERE owner_id = $1 AND binding_id = $2 AND status IN ('received', 'processing')
          AND admit_deadline_at > clock_timestamp()
        ORDER BY received_at ASC, id ASC LIMIT 1 FOR UPDATE`,
      [ownerId, bindingId],
    );
    if (!row) return null;
    await client.query(
      `UPDATE channel_inbound_messages
          SET status = 'processing', processing_lease_owner = $2,
              processing_lease_expires_at = clock_timestamp() + ($3::int * interval '1 millisecond'),
              updated_at = clock_timestamp()
        WHERE id = $1`,
      [row.id, fencingToken, leaseMs],
    );
    return {
      id: row.id,
      ownerId: row.owner_id,
      channelKind: row.channel_kind,
      bindingId: row.binding_id,
      externalMessageId: row.external_message_id,
      messageKind: row.message_kind,
      payloadCiphertext: row.payload_ciphertext,
      rateLimitChargedAt: row.rate_limit_charged_at,
      receivedAt: row.received_at,
      receivedAtUtc: row.received_at_utc,
      fencingToken,
    };
  });
}

export async function expireStaleInboundMessages(pool: Pool, limit = 100): Promise<number> {
  const { rowCount } = await withSystemTransaction(pool, (client) =>
    client.query(
      `WITH victims AS (
         SELECT id FROM channel_inbound_messages
          WHERE status IN ('received', 'processing') AND admitted_run_id IS NULL
            AND admit_deadline_at <= clock_timestamp()
          ORDER BY admit_deadline_at ASC, id ASC LIMIT $1 FOR UPDATE SKIP LOCKED
       )
       UPDATE channel_inbound_messages m
          SET status = 'expired', failure_reason = 'admit_deadline_exceeded',
              payload_ciphertext = NULL, processing_lease_owner = NULL,
              processing_lease_expires_at = NULL, updated_at = clock_timestamp()
         FROM victims v WHERE m.id = v.id`,
      [limit],
    ),
  );
  return rowCount ?? 0;
}

export async function enqueueInboundCmdReply(
  client: PoolClient,
  input: {
    ownerId: string;
    channelKind: ChannelKind;
    bindingId: string;
    inboundMessageId: string;
    authEnabledAtUtc: string;
    text: string;
  },
): Promise<{ id: string; client_id: string; inserted: boolean }> {
  if (!isValidAuthEnabledAtUtc(input.authEnabledAtUtc)) {
    throw validationError('Invalid inbound auth_enabled_at generation');
  }
  const result = await enqueueChannelDelivery(client, {
    ownerId: input.ownerId,
    channelKind: input.channelKind,
    bindingId: input.bindingId,
    sourceKind: 'im_cmd_reply',
    sourceId: input.inboundMessageId,
    idempotencyKey: buildDeliveryIdempotencyKey({
      sourceKind: 'im_cmd_reply',
      inboundMessageId: input.inboundMessageId,
      channelKind: input.channelKind,
    }),
    payloadText: input.text,
    metadata: { auth_enabled_at: input.authEnabledAtUtc },
  });
  return { id: result.id, client_id: result.client_id, inserted: result.inserted };
}

/** Tx2a atomic fixed-window rate-limit charge with post-lock DB deadline verification. */
export async function chargeInboundRateLimit(
  pool: Pool,
  claim: InboundMessageClaim,
  options: {
    policy: ApiRateLimitPolicy;
    replyOnLimit: string;
    rateLimitKey?: string | Buffer;
    env?: NodeJS.ProcessEnv;
    enabledOverride?: boolean;
  },
): Promise<
  | { ok: true }
  | { ok: false; reason: 'stale_lease' | 'inbound_auth_revoked' | 'rate_limited' | 'expired' }
> {
  const effective = resolveEffectiveApiRateLimitPolicy(
    options.policy,
    options.env ?? process.env,
    options.enabledOverride,
  );
  const key = options.rateLimitKey ?? process.env.BETTER_AUTH_SECRET;
  if (effective.enabled && !key?.length) throw notReady('API rate limit unavailable');

  return withOwnerTransaction(pool, claim.ownerId, async (client) => {
    const {
      rows: [row],
    } = await client.query<{
      rate_limit_charged_at: Date | null;
      received_at_utc: string;
      admit_deadline_at_utc: string;
      status: string;
    }>(
      `SELECT rate_limit_charged_at, status,
              ${utcUs('received_at')} AS received_at_utc,
              ${utcUs('admit_deadline_at')} AS admit_deadline_at_utc
         FROM channel_inbound_messages
        WHERE id = $1 AND owner_id = $2 AND processing_lease_owner = $3
          AND processing_lease_expires_at > clock_timestamp() FOR UPDATE`,
      [claim.id, claim.ownerId, claim.fencingToken],
    );
    if (!row || row.status !== 'processing') return { ok: false, reason: 'stale_lease' };
    if (row.rate_limit_charged_at !== null) return { ok: true };

    const auth = await lockActiveInboundAuthorization(
      client,
      claim.ownerId,
      claim.channelKind,
      claim.bindingId,
      'share',
    );
    if (!auth || row.received_at_utc < auth.enabled_at_utc) {
      await closeInboundRowInTx(client, claim.id, 'rejected', {
        failureReason: 'inbound_auth_revoked',
      });
      return { ok: false, reason: 'inbound_auth_revoked' };
    }
    const {
      rows: [deadline],
    } = await client.query<{ ok: boolean }>(`SELECT ($1::timestamptz > clock_timestamp()) AS ok`, [
      row.admit_deadline_at_utc,
    ]);
    if (!deadline?.ok) {
      await closeInboundRowInTx(client, claim.id, 'expired', {
        failureReason: 'admit_deadline_exceeded',
      });
      return { ok: false, reason: 'expired' };
    }

    if (effective.enabled) {
      const retryAfter = await consumeApiRateLimitWithClient(
        client,
        {
          scope: effective.scope,
          dimension: effective.dimension,
          limit: effective.limit,
          windowSeconds: effective.windowSeconds,
          subject: claim.ownerId,
        },
        key,
      );
      if (retryAfter > 0) {
        const reply = await enqueueInboundCmdReply(client, {
          ownerId: claim.ownerId,
          channelKind: claim.channelKind,
          bindingId: claim.bindingId,
          inboundMessageId: claim.id,
          authEnabledAtUtc: auth.enabled_at_utc,
          text: options.replyOnLimit,
        });
        await closeInboundRowInTx(client, claim.id, 'rejected', {
          failureReason: 'rate_limited',
          replyDeliveryId: reply.id,
        });
        return { ok: false, reason: 'rate_limited' };
      }
    }
    await client.query(
      `UPDATE channel_inbound_messages SET rate_limit_charged_at = clock_timestamp(), updated_at = clock_timestamp()
        WHERE id = $1`,
      [claim.id],
    );
    return { ok: true };
  });
}

/** Lock inbound row (L2) strictly before lockActiveInboundAuthorization (L3). */
export async function lockClaimedInboundMessage(
  client: PoolClient,
  ownerId: string,
  inboundMessageId: string,
  fencingToken: string,
): Promise<{
  id: string;
  status: string;
  received_at: Date;
  received_at_utc: string;
  admit_deadline_at_utc: string;
  admitted_run_id: string | null;
  route_conversation_id: string | null;
  reply_delivery_id: string | null;
} | null> {
  const {
    rows: [row],
  } = await client.query<{
    id: string;
    status: string;
    received_at: Date;
    received_at_utc: string;
    admit_deadline_at_utc: string;
    admitted_run_id: string | null;
    route_conversation_id: string | null;
    reply_delivery_id: string | null;
  }>(
    `SELECT id, status, received_at,
            ${utcUs('received_at')} AS received_at_utc,
            ${utcUs('admit_deadline_at')} AS admit_deadline_at_utc,
            admitted_run_id, route_conversation_id, reply_delivery_id
       FROM channel_inbound_messages
      WHERE id = $1 AND owner_id = $2
        AND ((status = 'processing' AND processing_lease_owner = $3 AND processing_lease_expires_at > clock_timestamp())
             OR status IN ('admitted', 'handled'))
      FOR UPDATE`,
    [inboundMessageId, ownerId, fencingToken],
  );
  return row ?? null;
}

export async function expireInboundMessageByClaim(
  pool: Pool,
  claim: InboundMessageClaim,
): Promise<void> {
  await withOwnerTransaction(pool, claim.ownerId, (client) =>
    closeInboundRowInTx(client, claim.id, 'expired', {
      ownerId: claim.ownerId,
      failureReason: 'admit_deadline_exceeded',
      guardSql:
        "status = 'processing' AND admitted_run_id IS NULL AND processing_lease_owner = $8 AND admit_deadline_at <= clock_timestamp()",
      guardParams: [claim.fencingToken],
    }),
  );
}

export async function markInboundMessageAdmittedInTx(
  client: PoolClient,
  input: {
    ownerId: string;
    inboundMessageId: string;
    runId: string;
    conversationId: string;
    replyDeliveryId: string;
  },
): Promise<void> {
  await closeInboundRowInTx(client, input.inboundMessageId, 'admitted', {
    ownerId: input.ownerId,
    runId: input.runId,
    conversationId: input.conversationId,
    replyDeliveryId: input.replyDeliveryId,
  });
}

export async function markInboundCommandHandledInTx(
  client: PoolClient,
  input: {
    ownerId: string;
    channelKind: ChannelKind;
    bindingId: string;
    inboundMessageId: string;
    authEnabledAtUtc: string;
    replyText: string;
    conversationId?: string | null;
  },
): Promise<string> {
  const reply = await enqueueInboundCmdReply(client, {
    ownerId: input.ownerId,
    channelKind: input.channelKind,
    bindingId: input.bindingId,
    inboundMessageId: input.inboundMessageId,
    authEnabledAtUtc: input.authEnabledAtUtc,
    text: input.replyText,
  });
  await closeInboundRowInTx(client, input.inboundMessageId, 'handled', {
    ownerId: input.ownerId,
    conversationId: input.conversationId ?? null,
    replyDeliveryId: reply.id,
  });
  return reply.id;
}

export async function updateInboundAuthRouteInTx(
  client: PoolClient,
  input: {
    ownerId: string;
    channelKind: ChannelKind;
    bindingId: string;
    defaultBotId?: string;
    activeConversationId: string | null;
    onlyIfConversationNull?: boolean;
  },
): Promise<boolean> {
  const params: unknown[] = [
    input.ownerId,
    input.channelKind,
    input.bindingId,
    input.activeConversationId,
  ];
  let setClause = 'active_conversation_id = $4, updated_at = clock_timestamp()';
  if (input.defaultBotId !== undefined) {
    params.push(input.defaultBotId);
    setClause = `default_bot_id = $${params.length}, ` + setClause;
  }
  const guard = input.onlyIfConversationNull ? ' AND active_conversation_id IS NULL' : '';
  const { rowCount } = await client.query(
    `UPDATE channel_inbound_authorizations SET ${setClause}
      WHERE owner_id = $1 AND channel_kind = $2 AND binding_id = $3
        AND enabled = true AND revoked_at IS NULL${guard}`,
    params,
  );
  return (rowCount ?? 0) > 0;
}

export async function rejectInboundMessage(
  pool: Pool,
  claim: InboundMessageClaim,
  failureReason: string,
  reply?: { text: string; authEnabledAtUtc?: string },
): Promise<void> {
  await withOwnerTransaction(pool, claim.ownerId, async (client) => {
    const locked = await lockClaimedInboundMessage(
      client,
      claim.ownerId,
      claim.id,
      claim.fencingToken,
    );
    if (!locked || locked.status !== 'processing') return;
    let replyDeliveryId: string | null = null;
    if (reply) {
      const auth = await lockActiveInboundAuthorization(
        client,
        claim.ownerId,
        claim.channelKind,
        claim.bindingId,
        'share',
      );
      if (
        auth &&
        locked.received_at_utc >= auth.enabled_at_utc &&
        (!reply.authEnabledAtUtc || auth.enabled_at_utc === reply.authEnabledAtUtc)
      ) {
        replyDeliveryId = (
          await enqueueInboundCmdReply(client, {
            ownerId: claim.ownerId,
            channelKind: claim.channelKind,
            bindingId: claim.bindingId,
            inboundMessageId: claim.id,
            authEnabledAtUtc: auth.enabled_at_utc,
            text: reply.text,
          })
        ).id;
      }
    }
    await closeInboundRowInTx(client, claim.id, 'rejected', {
      ownerId: claim.ownerId,
      failureReason,
      replyDeliveryId,
    });
  });
}

/** Mark admitted inbound rows 'replied' ONLY after linked im_run_reply is upstream 'accepted'. */
export async function syncAcceptedInboundReplies(pool: Pool, limit = 64): Promise<number> {
  const { rowCount } = await withSystemTransaction(pool, (client) =>
    client.query(
      `WITH ready AS (
         SELECT m.id FROM channel_inbound_messages m
           JOIN channel_deliveries d
             ON (d.owner_id, d.channel_kind, d.id) = (m.owner_id, m.channel_kind, m.reply_delivery_id)
          WHERE m.status = 'admitted' AND d.source_kind = 'im_run_reply' AND d.status = 'accepted'
          ORDER BY m.updated_at ASC, m.id ASC LIMIT $1 FOR UPDATE OF m SKIP LOCKED
       )
       UPDATE channel_inbound_messages m SET status = 'replied', updated_at = clock_timestamp()
         FROM ready r WHERE m.id = r.id`,
      [limit],
    ),
  );
  return rowCount ?? 0;
}

/** Layer-1 verifySource for im_cmd_reply (never acquires Layer-3 binding/auth locks here). */
export async function verifyInboundCmdReplySource(
  client: PoolClient,
  candidate: ChannelDeliveryCandidate,
): Promise<SourceFenceResult> {
  if (!UUID_RE.test(candidate.source_id)) {
    return { ok: false, failureCode: 'invalid_inbound_source' };
  }
  const { rows } = await client.query(
    `SELECT 1 FROM channel_inbound_messages
      WHERE id = $1 AND owner_id = $2 AND channel_kind = $3 AND binding_id = $4`,
    [candidate.source_id, candidate.owner_id, candidate.channel_kind, candidate.binding_id],
  );
  return rows.length > 0 ? { ok: true } : { ok: false, failureCode: 'inbound_message_not_found' };
}
