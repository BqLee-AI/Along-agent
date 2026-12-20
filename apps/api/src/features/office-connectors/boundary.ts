import type { Pool } from 'pg';
import { withOwnerTransaction } from '../../db/transaction.js';
import { lockViewerAccess } from '../identity/public.js';
import { readOwnerFeishuAppId } from './feishu/connections/bot.js';
import { loadConfig, type Purpose } from './learning/feishu.js';

type BoundaryRow = {
  label: string;
  state: string;
  href: '/connectors?app=feishu' | '/connectors?app=tencent-docs';
};

export async function readOfficeBoundary(pool: Pool, ownerId: string, appId = loadConfig()?.appId) {
  return withOwnerTransaction(pool, ownerId, async (client) => {
    const connections: BoundaryRow[] = [];
    const learning: BoundaryRow[] = [];
    if (!(await lockViewerAccess(client, ownerId, null))) return { connections, learning };
    const {
      rows: [managed],
    } = await client.query<{ bot: boolean; tencent: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM feishu_bot_connections WHERE owner_id=$1 AND app_id IS NOT NULL) AS bot,
              EXISTS (SELECT 1 FROM tencent_docs_connections WHERE owner_id=$1 AND space_id IS NOT NULL) AS tencent`,
      [ownerId],
    );
    const resolvedAppId = appId ?? (await readOwnerFeishuAppId(client, ownerId)) ?? undefined;
    const { rows } = await client.query<{ purpose: Purpose; state: string; selected: boolean }>(
      `SELECT g.purpose,
              CASE WHEN g.status='connected' AND (g.app_id IS DISTINCT FROM $2 OR
                g.refresh_expires_at IS NULL OR g.refresh_expires_at<=clock_timestamp())
                THEN 'reconnect' ELSE g.status END AS state,
              EXISTS (SELECT 1 FROM office_learning_roots r
                WHERE r.owner_id=g.owner_id AND r.purpose=g.purpose AND r.status<>'permission_denied') AS selected
       FROM office_learning_grants g WHERE g.owner_id=$1`,
      [ownerId, resolvedAppId],
    );
    connections.push(
      {
        label: '飞书机器人',
        state: managed?.bot ? 'connected' : 'disconnected',
        href: '/connectors?app=feishu',
      },
      {
        label: '腾讯文档',
        state: managed?.tencent ? 'connected' : 'disconnected',
        href: '/connectors?app=tencent-docs',
      },
    );
    for (const [purpose, label] of [
      ['documents', '飞书文档'],
      ['calendar', '飞书日历'],
    ] as const) {
      const row = rows.find((row) => row.purpose === purpose);
      const state = row?.state ?? 'disconnected';
      const href = '/connectors?app=feishu' as const;
      connections.push({ label, state, href });
      learning.push({
        label,
        state: state === 'connected' && row?.selected ? 'enabled' : 'disabled',
        href,
      });
    }
    return { connections, learning };
  });
}
