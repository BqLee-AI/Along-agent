import { sendKeyFor } from '../scheduler/policy.js';
import type { Pool } from 'pg';
import { withOwnerTransaction } from '../../../db/transaction.js';
import { unauthorized } from '../../../platform/errors.js';
import { listReminderChannelActivity } from '../../channels/public.js';
import { readViewerAccess } from '../../identity/public.js';
import { getReceivedInApp, listNoticeActivity } from '../../notifications/public.js';
import type { ActivityEntry, ActivityQuery } from '../../oversight/public.js';

const eventLabels = {
  created: '提醒已创建',
  scheduled: '提醒已登记调度',
  fired: '提醒触发已记录',
  missed: '提醒已错过',
  cancel_requested: '提醒取消已请求',
  cancelled: '提醒已撤销',
  reconciliation_run: '提醒对账已记录',
};

function taskLink(taskId: string): string {
  return `/activity?${new URLSearchParams({ task_id: taskId })}#task-events`;
}

export async function readTaskActivity(pool: Pool, query: ActivityQuery): Promise<ActivityEntry[]> {
  const { ownerId, sessionId, limit } = query;
  return withOwnerTransaction(
    pool,
    ownerId,
    async (client) => {
      if (!(await readViewerAccess(client, ownerId, sessionId))) throw unauthorized();

      const { rows: events } = await client.query<{
        id: string;
        task_id: string;
        type: keyof typeof eventLabels;
        recorded_at_utc: Date;
      }>(
        `SELECT e.id,e.task_id,e.type,e.recorded_at_utc
       FROM task_events e JOIN tasks t ON (t.id,t.owner_id)=(e.task_id,e.owner_id)
       WHERE e.owner_id=$1 ORDER BY e.recorded_at_utc DESC,e.id LIMIT $2`,
        [ownerId, limit],
      );
      const entries: ActivityEntry[] = events.map((row) => ({
        id: `reminder:${row.id}`,
        recordedAt: row.recorded_at_utc.toISOString(),
        category: row.type === 'fired' ? 'delivery' : 'reminder',
        status: row.type === 'cancel_requested' ? 'pending' : 'recorded',
        label: eventLabels[row.type],
        href: taskLink(row.task_id),
      }));

      // Intake is an independently committed fact, not inferred from the
      // scheduler's fired event. Validate the matching send before calling it
      // received; older in-app rows can establish only a station record.
      const notices = await listNoticeActivity(client, ownerId, limit);
      if (notices.length) {
        const { rows: targets } = await client.query<{
          task_id: string;
          send_key: string;
          fire_at: Date;
          expected_version: number | null;
        }>(
          `SELECT t.id AS task_id,n.send_key,t.fire_at_utc AS fire_at,
                o.expected_state_version AS expected_version
         FROM unnest($2::uuid[],$3::text[]) AS n(task_id,send_key)
         JOIN tasks t ON t.id=n.task_id AND t.owner_id=$1
         LEFT JOIN outbox o ON (o.owner_id,o.task_id,o.idempotency_key)=(t.owner_id,t.id,n.send_key)
           AND o.command->>'kind'='send'`,
          [
            ownerId,
            notices.map((notice) => notice.taskId),
            notices.map((notice) => notice.idempotencyKey),
          ],
        );
        const byKey = new Map(
          targets.map((target) => [`${target.task_id}:${target.send_key}`, target]),
        );
        for (const notice of notices) {
          const target = byKey.get(`${notice.taskId}:${notice.idempotencyKey}`);
          if (!target) continue;
          const fireAt = target.fire_at.toISOString();
          const matchesSend =
            notice.status === 'sent' &&
            notice.fireAtUtc?.toISOString() === fireAt &&
            notice.expectedStateVersion !== null &&
            notice.expectedStateVersion === target.expected_version &&
            notice.idempotencyKey === sendKeyFor(target.task_id, fireAt);
          const received =
            matchesSend &&
            (await getReceivedInApp(client, ownerId, target.task_id, notice.idempotencyKey))
              ?.notificationId === notice.id;
          const status =
            notice.status === 'sent' ? (received ? 'received' : 'recorded') : notice.status;
          entries.push({
            id: `reminder-notice:${notice.id}`,
            recordedAt: notice.recordedAt.toISOString(),
            category: 'delivery',
            status,
            label:
              status === 'received'
                ? '站内接收记录已核验'
                : status === 'recorded'
                  ? '提醒已在站内记录'
                  : status === 'failed'
                    ? '站内通知失败已记录'
                    : '站内通知待处理',
            href: taskLink(notice.taskId),
          });
        }
      }

      const { rows: sends } = await client.query<{
        id: string;
        task_id: string;
        status: 'pending' | 'unknown';
        at: Date;
      }>(
        `SELECT o.id,o.task_id,
              CASE WHEN o.status IN ('pending','dispatched') THEN 'pending' ELSE 'unknown' END AS status,
              CASE WHEN o.status IN ('pending','dispatched') THEN o.created_at ELSE o.updated_at END AS at
       FROM outbox o JOIN tasks t ON (t.id,t.owner_id)=(o.task_id,o.owner_id)
       WHERE o.owner_id=$1 AND o.command->>'kind'='send' AND o.provider_receipt_id IS NULL
         AND (o.status IN ('pending','dispatched','acked_unknown')
           OR (o.status='failed_deadline' AND o.last_error LIKE '%; delivery outcome uncertain; needs rebook'))
       ORDER BY at DESC,o.id LIMIT $2`,
        [ownerId, limit],
      );
      for (const send of sends) {
        entries.push({
          id: `reminder-send:${send.id}`,
          recordedAt: send.at.toISOString(),
          category: 'delivery',
          status: send.status,
          label: send.status === 'pending' ? '提醒投递已排队' : '提醒投递结果暂未核实',
          href: taskLink(send.task_id),
        });
      }
      const localPreflightFailures = new Set([
        'recipient_mismatch',
        'credential_unavailable',
        'channel_unsupported',
      ]);
      const externalRows = await listReminderChannelActivity(client, ownerId, limit);
      for (const row of externalRows) {
        const channelLabel = row.channel_kind === 'feishu_bot' ? '飞书' : '微信';
        const statusLabel =
          row.status === 'accepted'
            ? '通道已受理（不代表手机实收）'
            : row.status === 'unknown'
              ? '投递结果未知（不会自动重发）'
              : row.status === 'failed'
                ? row.failure_code && localPreflightFailures.has(row.failure_code)
                  ? '本地预检未通过（未发起外部发送）'
                  : '通道明确未受理'
                : row.status === 'skipped'
                  ? row.attempt_count > 0
                    ? '本次已跳过发送'
                    : '已跳过（发送前拦截）'
                  : row.status === 'sending'
                    ? '正在投递'
                    : '待外推';
        entries.push({
          id: `reminder-channel:${row.id}`,
          recordedAt: row.recorded_at.toISOString(),
          category: 'delivery',
          status: row.status,
          label: `提醒${channelLabel}外推 · ${statusLabel}`,
          href: `/tasks/${encodeURIComponent(row.source_id)}`,
        });
      }
      entries.sort((a, b) => b.recordedAt.localeCompare(a.recordedAt) || a.id.localeCompare(b.id));
      return entries.slice(0, limit);
    },
    'repeatable read read only',
  );
}
