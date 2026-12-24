import type { Pool, PoolClient } from 'pg';
import { withOwnerRead, withOwnerTransaction } from '../../db/transaction.js';
import { stateConflict } from '../../platform/errors.js';
import { lockChannelBindingOwner } from './bindings.js';
import type { ChannelKind, NotificationSourceKind } from './types.js';

export interface ActiveNotificationPreference {
  channel_kind: ChannelKind;
  binding_id: string;
  revision: number;
}

export interface LockedNotificationPreference {
  enabled: boolean;
  binding_id: string | null;
  revision: number;
}

export interface ChannelNotificationPreferencesState {
  binding_id: string | null;
  reminder: boolean;
  approval_notice: boolean;
}

/**
 * Lock one preference row inside Layer 3 AFTER channel_bindings FOR SHARE.
 * Requires migration 0094 (GRANT UPDATE (updated_at) to along_worker).
 */
export async function lockNotificationPreference(
  client: PoolClient,
  ownerId: string,
  sourceKind: NotificationSourceKind,
  channelKind: ChannelKind,
): Promise<LockedNotificationPreference | null> {
  const { rows } = await client.query<LockedNotificationPreference>(
    `SELECT enabled, binding_id, revision
       FROM channel_notification_preferences
      WHERE owner_id = $1 AND source_kind = $2 AND channel_kind = $3
      FOR SHARE`,
    [ownerId, sourceKind, channelKind],
  );
  return rows[0] ?? null;
}

/**
 * Return active channel preferences eligible for enqueueing new deliveries.
 * Requires the referenced binding generation to remain active and unrevoked.
 */
export async function listActiveChannelPreferencesForEnqueue(
  client: Pick<PoolClient, 'query'>,
  ownerId: string,
  sourceKind: NotificationSourceKind,
): Promise<ActiveNotificationPreference[]> {
  const { rows } = await client.query<ActiveNotificationPreference>(
    `SELECT p.channel_kind, p.binding_id, p.revision
       FROM channel_notification_preferences p
       JOIN channel_bindings b
         ON (b.owner_id, b.channel_kind, b.id) = (p.owner_id, p.channel_kind, p.binding_id)
      WHERE p.owner_id = $1
        AND p.source_kind = $2
        AND p.enabled = true
        AND b.revoked_at IS NULL
        AND b.status = 'active'
      ORDER BY p.channel_kind`,
    [ownerId, sourceKind],
  );
  return rows;
}

export async function readNotificationPreferences(
  pool: Pool,
  ownerId: string,
  channelKind: ChannelKind = 'wechat_ilink',
): Promise<ChannelNotificationPreferencesState> {
  return withOwnerRead(pool, ownerId, async (client) => {
    const {
      rows: [binding],
    } = await client.query<{ id: string }>(
      `SELECT id FROM channel_bindings
        WHERE owner_id = $1 AND channel_kind = $2 AND revoked_at IS NULL AND status = 'active'`,
      [ownerId, channelKind],
    );
    const activeBindingId = binding?.id ?? null;
    if (!activeBindingId) {
      return { binding_id: null, reminder: false, approval_notice: false };
    }
    const { rows } = await client.query<{
      source_kind: NotificationSourceKind;
      enabled: boolean;
      binding_id: string | null;
    }>(
      `SELECT source_kind, enabled, binding_id
         FROM channel_notification_preferences
        WHERE owner_id = $1
          AND channel_kind = $2
          AND source_kind IN ('reminder', 'approval_notice')`,
      [ownerId, channelKind],
    );
    let reminder = false;
    let approvalNotice = false;
    for (const row of rows) {
      const effective = row.enabled && row.binding_id === activeBindingId;
      if (row.source_kind === 'reminder') reminder = effective;
      if (row.source_kind === 'approval_notice') approvalNotice = effective;
    }
    return {
      binding_id: activeBindingId,
      reminder,
      approval_notice: approvalNotice,
    };
  });
}

export async function upsertNotificationPreference(
  pool: Pool,
  ownerId: string,
  input: {
    channelKind?: ChannelKind;
    sourceKind: 'reminder' | 'approval_notice';
    enabled: boolean;
    expectedBindingId?: string;
  },
): Promise<{
  channel_kind: ChannelKind;
  source_kind: 'reminder' | 'approval_notice';
  enabled: boolean;
  binding_id: string | null;
  revision: number;
}> {
  const channelKind = input.channelKind ?? 'wechat_ilink';
  return withOwnerTransaction(pool, ownerId, async (client) => {
    await lockChannelBindingOwner(client, ownerId);
    let bindingId: string | null = null;
    if (input.enabled) {
      const {
        rows: [binding],
      } = await client.query<{ id: string }>(
        `SELECT id FROM channel_bindings
          WHERE owner_id = $1 AND channel_kind = $2 AND revoked_at IS NULL AND status = 'active'
          FOR UPDATE`,
        [ownerId, channelKind],
      );
      if (!binding) throw stateConflict('No active channel binding');
      if (input.expectedBindingId && binding.id !== input.expectedBindingId) {
        throw stateConflict('Channel binding changed; please refresh and confirm again');
      }
      bindingId = binding.id;
    }
    const {
      rows: [saved],
    } = await client.query<{
      channel_kind: ChannelKind;
      source_kind: 'reminder' | 'approval_notice';
      enabled: boolean;
      binding_id: string | null;
      revision: number;
    }>(
      `INSERT INTO channel_notification_preferences (
         owner_id, source_kind, channel_kind, enabled, binding_id, revision, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, 1, clock_timestamp())
       ON CONFLICT (owner_id, source_kind, channel_kind) DO UPDATE SET
         enabled = EXCLUDED.enabled,
         binding_id = EXCLUDED.binding_id,
         revision = channel_notification_preferences.revision + 1,
         updated_at = clock_timestamp()
       RETURNING channel_kind, source_kind, enabled, binding_id, revision`,
      [ownerId, input.sourceKind, channelKind, input.enabled, bindingId],
    );
    return saved!;
  });
}
