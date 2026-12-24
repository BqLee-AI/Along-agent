import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withOwnerRead, withOwnerTransaction } from '../../db/transaction.js';
import { recordSecurityAuditEvent } from '../../platform/audit/security-audit.js';
import { notReady, stateConflict } from '../../platform/errors.js';
import { isActiveOwner } from '../identity/public.js';
import {
  createWechatIlinkProvider,
  openWechatIlinkPairing,
  sealWechatIlinkBinding,
  sealWechatIlinkPairing,
  sendWechatIlink,
  WECHAT_ILINK_POLL_TIMEOUT_MS,
  type WechatIlinkPairing,
  type WechatIlinkPoll,
} from './providers/wechat-ilink.js';
import type { ChannelKind, ChannelSendResult } from './types.js';

const WECHAT_KIND: ChannelKind = 'wechat_ilink';
const PAIRING_TTL_MS = 8 * 60_000;
const LEASE_TTL_MS = WECHAT_ILINK_POLL_TIMEOUT_MS + 10_000;
const TEST_TEXT = '这是一条 Along 微信连接测试消息。';
const ACTIVE_PLATFORM_USER_INDEX = 'channel_bindings_active_platform_user_idx';

type PollResult =
  | { status: WechatIlinkPairing['status'] | 'expired' }
  | { status: 'bound'; binding_id: string };

type PairRow = { secret_ciphertext: string; polling: boolean };
type ActiveBindingRow = { id: string; credential_ciphertext: string; platform_user_id: string };

const defaultProvider = createWechatIlinkProvider((input, init) => fetch(input, init));

/**
 * Layer-3 leaf advisory lock for channel bind/unbind/pairing mutations.
 * Global lock order: business aggregate locks -> channel_deliveries/channel_inbound_messages
 * row locks -> channel-binding:<owner> -> channel_bindings -> channel_inbound_authorizations.
 * Callers holding this lock MUST NEVER acquire model-provider, task, bot, or run locks.
 */
export async function lockChannelBindingOwner(client: PoolClient, ownerId: string): Promise<void> {
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('channel-binding:' || $1, 0))",
    [ownerId],
  );
}

export async function readActiveChannelBindingId(
  client: Pick<PoolClient, 'query'>,
  ownerId: string,
  channelKind: ChannelKind = WECHAT_KIND,
): Promise<string | null> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM channel_bindings
     WHERE owner_id = $1 AND channel_kind = $2 AND revoked_at IS NULL`,
    [ownerId, channelKind],
  );
  return rows[0]?.id ?? null;
}

export async function lockActiveChannelBinding(
  client: PoolClient,
  ownerId: string,
  channelKind: ChannelKind,
  bindingId: string,
) {
  const { rows } = await client.query<{
    id: string;
    platform_user_id: string;
    credential_ciphertext: string;
    status: 'active' | 'needs_rebind' | 'revoked';
  }>(
    `SELECT id, platform_user_id, credential_ciphertext, status
     FROM channel_bindings
     WHERE owner_id = $1 AND channel_kind = $2 AND id = $3 AND revoked_at IS NULL
     FOR SHARE`,
    [ownerId, channelKind, bindingId],
  );
  return rows[0] ?? null;
}

export type InboundAuthLockMode = 'share' | 'route_write' | 'binding_refresh';

export interface LockedInboundAuthorization {
  binding_id: string;
  default_bot_id: string;
  active_conversation_id: string | null;
  platform_user_id: string;
  credential_ciphertext: string;
  enabled_at: Date;
  enabled_at_utc: string;
}

/**
 * Lock channel_bindings THEN channel_inbound_authorizations explicitly at the
 * exact required strength up front to eliminate FOR SHARE -> UPDATE deadlocks.
 */
export async function lockActiveInboundAuthorization(
  client: PoolClient,
  ownerId: string,
  channelKind: ChannelKind,
  bindingId: string,
  mode: InboundAuthLockMode = 'share',
): Promise<LockedInboundAuthorization | null> {
  const bindingLock = mode === 'binding_refresh' ? 'FOR NO KEY UPDATE' : 'FOR SHARE';
  const authLock = mode === 'route_write' ? 'FOR NO KEY UPDATE' : 'FOR SHARE';
  const {
    rows: [binding],
  } = await client.query<{
    id: string;
    platform_user_id: string;
    credential_ciphertext: string;
    status: 'active' | 'needs_rebind' | 'revoked';
  }>(
    `SELECT id, platform_user_id, credential_ciphertext, status
       FROM channel_bindings
      WHERE owner_id = $1 AND channel_kind = $2 AND id = $3 AND revoked_at IS NULL
      ${bindingLock}`,
    [ownerId, channelKind, bindingId],
  );
  if (!binding || binding.status !== 'active') return null;

  const {
    rows: [auth],
  } = await client.query<{
    binding_id: string;
    default_bot_id: string;
    active_conversation_id: string | null;
    enabled_at: Date;
    enabled_at_utc: string;
  }>(
    `SELECT binding_id,
            default_bot_id,
            active_conversation_id,
            enabled_at,
            to_char(enabled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS enabled_at_utc
       FROM channel_inbound_authorizations
      WHERE owner_id = $1
        AND channel_kind = $2
        AND binding_id = $3
        AND enabled = true
        AND revoked_at IS NULL
      ${authLock}`,
    [ownerId, channelKind, bindingId],
  );
  if (!auth) return null;

  return {
    binding_id: auth.binding_id,
    default_bot_id: auth.default_bot_id,
    active_conversation_id: auth.active_conversation_id,
    platform_user_id: binding.platform_user_id,
    credential_ciphertext: binding.credential_ciphertext,
    enabled_at: auth.enabled_at,
    enabled_at_utc: auth.enabled_at_utc,
  };
}

/**
 * Layer-3 helper called strictly AFTER channel_bindings FOR SHARE inside outbound
 * permit transactions so channel_deliveries never re-locks channel_bindings.
 */
export async function lockActiveInboundAuthRow(
  client: PoolClient,
  ownerId: string,
  channelKind: ChannelKind,
  bindingId: string,
): Promise<{
  enabled: boolean;
  revoked_at: Date | null;
  enabled_at: Date | null;
  enabled_at_utc: string | null;
  default_bot_id: string | null;
  active_conversation_id: string | null;
} | null> {
  const {
    rows: [row],
  } = await client.query<{
    enabled: boolean;
    revoked_at: Date | null;
    enabled_at: Date | null;
    enabled_at_utc: string | null;
    default_bot_id: string | null;
    active_conversation_id: string | null;
  }>(
    `SELECT enabled,
            revoked_at,
            enabled_at,
            CASE WHEN enabled_at IS NOT NULL
              THEN to_char(enabled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
            END AS enabled_at_utc,
            default_bot_id,
            active_conversation_id
       FROM channel_inbound_authorizations
      WHERE owner_id = $1 AND channel_kind = $2 AND binding_id = $3
      FOR SHARE`,
    [ownerId, channelKind, bindingId],
  );
  return row ?? null;
}

function isPlatformUserConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const pgErr = error as { code?: string; constraint?: string };
  return pgErr.code === '23505' && pgErr.constraint === ACTIVE_PLATFORM_USER_INDEX;
}

async function revokeActiveBindings(
  client: PoolClient,
  ownerId: string,
): Promise<string | undefined> {
  const { rows } = await client.query<{ id: string }>(
    `UPDATE channel_bindings
     SET status = 'revoked', revoked_at = clock_timestamp(), updated_at = clock_timestamp()
     WHERE owner_id = $1 AND channel_kind = $2 AND revoked_at IS NULL
     RETURNING id`,
    [ownerId, WECHAT_KIND],
  );
  // Revoke any inbound authorization tied to the old binding generation in the same tx.
  await client.query(
    `UPDATE channel_inbound_authorizations
     SET enabled = false, revoked_at = clock_timestamp(), updated_at = clock_timestamp()
     WHERE owner_id = $1 AND channel_kind = $2 AND revoked_at IS NULL`,
    [ownerId, WECHAT_KIND],
  );
  // Reset preferences pointing at revoked bindings so rebinding never silently inherits them.
  const revokedIds = rows.map((row) => row.id);
  if (revokedIds.length > 0) {
    await client.query(
      `UPDATE channel_notification_preferences
       SET enabled = false,
           binding_id = NULL,
           revision = revision + 1,
           updated_at = clock_timestamp()
       WHERE owner_id = $1
         AND channel_kind = $2
         AND binding_id = ANY($3::uuid[])`,
      [ownerId, WECHAT_KIND, revokedIds],
    );
  }
  return rows[0]?.id;
}

async function terminalPairing(
  client: PoolClient,
  ownerId: string,
  pairId: string,
): Promise<PollResult> {
  // The completed pairing ID doubles as the immutable binding_id generation so retried polls are safe.
  const { rowCount } = await client.query(
    `SELECT 1 FROM channel_bindings
     WHERE owner_id = $1 AND channel_kind = $2 AND id = $3 AND revoked_at IS NULL`,
    [ownerId, WECHAT_KIND, pairId],
  );
  return rowCount ? { status: 'bound', binding_id: pairId } : { status: 'expired' };
}

function decodePairing(ownerId: string, pairId: string, ciphertext: string): WechatIlinkPairing {
  try {
    return openWechatIlinkPairing(ownerId, pairId, ciphertext);
  } catch {
    throw notReady('WeChat pairing unavailable');
  }
}

export interface ChannelBindingsDeps {
  send?: typeof sendWechatIlink;
  provider?: ReturnType<typeof createWechatIlinkProvider>;
}

export function createChannelBindings(pool: Pool, deps: ChannelBindingsDeps = {}) {
  const send = deps.send ?? sendWechatIlink;
  const provider = deps.provider ?? defaultProvider;

  async function finish(
    ownerId: string,
    pairId: string,
    lease: string,
    result: WechatIlinkPoll,
  ): Promise<PollResult> {
    try {
      return await withOwnerTransaction(pool, ownerId, async (client) => {
        await lockChannelBindingOwner(client, ownerId);
        const { rowCount } = await client.query(
          `SELECT 1 FROM channel_pairings
           WHERE owner_id = $1 AND channel_kind = $2 AND id = $3
             AND poll_lease_id = $4 AND expires_at > clock_timestamp()
           FOR UPDATE`,
          [ownerId, WECHAT_KIND, pairId, lease],
        );
        if (!rowCount) return terminalPairing(client, ownerId, pairId);
        if (result.status === 'bound' || result.status === 'expired') {
          if (result.status === 'bound') {
            const ciphertext = sealWechatIlinkBinding(ownerId, pairId, result.credential);
            await revokeActiveBindings(client, ownerId);
            await client.query(
              `INSERT INTO channel_bindings (id, owner_id, channel_kind, platform_user_id, credential_ciphertext, status)
               VALUES ($1, $2, $3, $4, $5, 'active')`,
              [pairId, ownerId, WECHAT_KIND, result.credential.recipient, ciphertext],
            );
            // Never auto-insert channel_inbound_authorizations on bind/rebind.
            await recordSecurityAuditEvent(client, {
              eventType: 'credential.wechat',
              outcome: 'succeeded',
              ownerId,
              actorId: ownerId,
              resourceType: 'wechat_binding',
              resourceId: pairId,
              metadata: { action: 'bind' },
            });
          }
          await client.query(
            'DELETE FROM channel_pairings WHERE owner_id = $1 AND channel_kind = $2',
            [ownerId, WECHAT_KIND],
          );
          return result.status === 'bound' ? { status: 'bound', binding_id: pairId } : result;
        }
        await client.query(
          `UPDATE channel_pairings
           SET secret_ciphertext = $3, poll_lease_id = NULL, poll_lease_expires_at = NULL
           WHERE owner_id = $1 AND channel_kind = $2`,
          [ownerId, WECHAT_KIND, sealWechatIlinkPairing(ownerId, pairId, result.pairing)],
        );
        return { status: result.status };
      });
    } catch (error) {
      if (isPlatformUserConflict(error)) {
        // Never leak the conflicting owner, binding ID, or credentials.
        throw stateConflict('WeChat account is already bound to another user');
      }
      throw error;
    }
  }

  return {
    async status(ownerId: string): Promise<{ binding_id: string | null }> {
      const { rows } = await withOwnerRead(pool, ownerId, (client) =>
        client.query<{ id: string }>(
          `SELECT id FROM channel_bindings
           WHERE owner_id = $1 AND channel_kind = $2 AND revoked_at IS NULL`,
          [ownerId, WECHAT_KIND],
        ),
      );
      return { binding_id: rows[0]?.id ?? null };
    },

    async begin(ownerId: string) {
      const id = randomUUID();
      const { pairing, qrDataUrl } = await provider.begin();
      let ciphertext: string;
      try {
        ciphertext = sealWechatIlinkPairing(ownerId, id, pairing);
      } catch {
        throw notReady('WeChat pairing unavailable');
      }
      await withOwnerTransaction(pool, ownerId, async (client) => {
        await lockChannelBindingOwner(client, ownerId);
        // Pairings live solely in channel_pairings (no ongoing dual-write to news_wechat_pairings).
        await client.query(
          `INSERT INTO channel_pairings (owner_id, channel_kind, id, secret_ciphertext, expires_at)
           VALUES ($1, $2, $3, $4, clock_timestamp() + $5 * interval '1 millisecond')
           ON CONFLICT (owner_id, channel_kind) DO UPDATE SET
             id = EXCLUDED.id,
             secret_ciphertext = EXCLUDED.secret_ciphertext,
             expires_at = EXCLUDED.expires_at,
             poll_lease_id = NULL,
             poll_lease_expires_at = NULL`,
          [ownerId, WECHAT_KIND, id, ciphertext, PAIRING_TTL_MS],
        );
      });
      return { pair_id: id, qr_data_url: qrDataUrl };
    },

    async poll(ownerId: string, pairId: string, pin?: string): Promise<PollResult> {
      const lease = randomUUID();
      const acquired = await withOwnerTransaction<PollResult | { pairing: WechatIlinkPairing }>(
        pool,
        ownerId,
        async (client) => {
          await lockChannelBindingOwner(client, ownerId);
          const { rows } = await client.query<PairRow>(
            `SELECT secret_ciphertext, COALESCE(poll_lease_expires_at > clock_timestamp(), false) AS polling
             FROM channel_pairings
             WHERE owner_id = $1 AND channel_kind = $2 AND id = $3 AND expires_at > clock_timestamp()`,
            [ownerId, WECHAT_KIND, pairId],
          );
          const row = rows[0];
          if (!row) return terminalPairing(client, ownerId, pairId);
          const pairing = decodePairing(ownerId, pairId, row.secret_ciphertext);
          if (row.polling || (pairing.status === 'pin_required' && pin === undefined)) {
            return { status: pairing.status };
          }
          await client.query(
            `UPDATE channel_pairings
             SET poll_lease_id = $3,
                 poll_lease_expires_at = clock_timestamp() + $4 * interval '1 millisecond'
             WHERE owner_id = $1 AND channel_kind = $2`,
            [ownerId, WECHAT_KIND, lease, LEASE_TTL_MS],
          );
          return { pairing };
        },
      );
      if (!('pairing' in acquired)) return acquired;
      return finish(ownerId, pairId, lease, await provider.poll(acquired.pairing, pin));
    },

    /**
     * Synchronous owner-initiated diagnostic check. Intentionally does NOT write
     * channel_deliveries so along_app stays SELECT/INSERT-only on deliveries and
     * diagnostics never retry automatically.
     */
    async test(ownerId: string): Promise<{ status: ChannelSendResult['status'] }> {
      const binding = await withOwnerTransaction(pool, ownerId, async (client) => {
        if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) return undefined;
        await lockChannelBindingOwner(client, ownerId);
        const { rows } = await client.query<ActiveBindingRow>(
          `SELECT id, credential_ciphertext, platform_user_id
           FROM channel_bindings
           WHERE owner_id = $1 AND channel_kind = $2 AND revoked_at IS NULL AND status = 'active'
           FOR SHARE`,
          [ownerId, WECHAT_KIND],
        );
        return rows[0];
      });
      if (!binding) return { status: 'failed' };
      const diagnosticClientId = `along-test-${randomUUID()}`;
      const result = await send(
        binding.credential_ciphertext,
        ownerId,
        binding.id,
        binding.platform_user_id,
        TEST_TEXT,
        diagnosticClientId,
      );
      return { status: result.status };
    },

    async remove(ownerId: string): Promise<{ binding_id: null }> {
      await withOwnerTransaction(pool, ownerId, async (client) => {
        await lockChannelBindingOwner(client, ownerId);
        await client.query(
          'DELETE FROM channel_pairings WHERE owner_id = $1 AND channel_kind = $2',
          [ownerId, WECHAT_KIND],
        );
        const id = await revokeActiveBindings(client, ownerId);
        if (id) {
          await recordSecurityAuditEvent(client, {
            eventType: 'credential.wechat',
            outcome: 'succeeded',
            ownerId,
            actorId: ownerId,
            resourceType: 'wechat_binding',
            resourceId: id,
            metadata: { action: 'unbind' },
          });
        }
      });
      return { binding_id: null };
    },
  };
}
