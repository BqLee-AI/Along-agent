import { normalize, utcToLocal } from '@along/time-core';
import { ERROR_CODES, type BackgroundPauseAction } from '@along/contracts';
import type { Pool, PoolClient } from 'pg';
import { withOwnerTransaction } from '../../db/transaction.js';
import { ApplicationError, notReady, unauthorized } from '../../platform/errors.js';
import { lockViewerAccess, readUserPreferences } from '../identity/public.js';
import { lockOwner } from '../model-providers/public.js';
import { requireTimeContext, utcSecondIso, type TimeContext } from '../time/public.js';
import { backgroundPauseGate } from './pause-gate.js';

async function tomorrowMorning(
  client: PoolClient,
  ownerId: string,
  now: Date,
  time: TimeContext,
): Promise<Date> {
  const { timezone_id: zone } = await readUserPreferences(client, ownerId);
  if (!zone)
    throw new ApplicationError(
      ERROR_CODES.UNKNOWN_TIMEZONE.code,
      'UNKNOWN_TIMEZONE',
      '请先在账户设置中保存时区，再使用「暂停到明天」。',
      { reason: 'ACCOUNT_TIMEZONE_REQUIRED' },
    );
  requireTimeContext(time);
  const unavailable = '无法用账户时区确定明早，请选择其他暂停时长。';
  const local = utcToLocal(utcSecondIso(now), zone, time.ruleset);
  if (local.kind === 'error') {
    if (local.error === 'INVALID_UTC') throw notReady(unavailable);
    throw new ApplicationError(ERROR_CODES[local.error].code, local.error, unavailable);
  }
  // Advance the local calendar date before resolving the wall time against the same ruleset.
  const date = new Date(`${local.wall_time.slice(0, 10)}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  const next = normalize(
    `${date.toISOString().slice(0, 10)}T08:00:00`,
    zone,
    'first',
    time.ruleset,
  );
  if (next.kind === 'error')
    throw new ApplicationError(ERROR_CODES[next.error].code, next.error, unavailable);
  return new Date(next.fire_at_utc);
}

export function updateBackgroundPause(
  pool: Pool,
  actor: { ownerId: string; sessionId: string },
  action: BackgroundPauseAction,
  time: TimeContext,
) {
  const { ownerId, sessionId } = actor;
  return withOwnerTransaction(pool, ownerId, async (client) => {
    if (!(await lockViewerAccess(client, ownerId, sessionId)))
      throw unauthorized('会话已失效，请重新登录。');
    // The same per-owner lock orders pause changes and worker action admission. Never
    // hold this transaction open while waiting for a background network response.
    await lockOwner(client, ownerId);
    if (action === 'resume') {
      await client.query(
        `WITH at AS MATERIALIZED (SELECT clock_timestamp() AS now)
         UPDATE users SET background_resumed_at=at.now, background_pause_updated_at=at.now FROM at
         WHERE id=$1 AND background_paused_since IS NOT NULL AND background_resumed_at IS NULL
           AND (background_paused_until IS NULL OR background_paused_until > at.now)`,
        [ownerId],
      );
    } else {
      const {
        rows: [clock],
      } = await client.query<{ now: Date }>('SELECT clock_timestamp() AS now');
      const now = clock!.now;
      const until =
        action === 'indefinite'
          ? null
          : action === 'two-hours'
            ? new Date(now.getTime() + 7_200_000)
            : await tomorrowMorning(client, ownerId, now, time);
      await client.query(
        `UPDATE users SET
           background_paused_since = CASE
             WHEN background_paused_since IS NOT NULL AND background_resumed_at IS NULL
               AND (background_paused_until IS NULL OR background_paused_until > $3)
             THEN background_paused_since ELSE $3 END,
           background_paused_until = $2,
           background_resumed_at = NULL,
           background_pause_updated_at = $3
         WHERE id = $1`,
        [ownerId, until, now],
      );
    }
    return backgroundPauseGate.readBackgroundPause(client, ownerId);
  });
}
