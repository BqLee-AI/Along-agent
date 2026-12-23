import type { Pool } from 'pg';
import type { WorkspaceGrant } from '@along/contracts';
import { withOwnerRead, withOwnerTransaction } from '../../db/transaction.js';
import { unauthorized } from '../../platform/errors.js';
import { readViewerAccess } from '../identity/public.js';
import type { ActivityEntry, ActivityQuery } from '../oversight/public.js';
import { canOpenWorkspaceFile, isCloudGrant } from '../workspaces/public.js';

export async function readApprovalActivity(
  pool: Pool,
  query: ActivityQuery,
): Promise<ActivityEntry[]> {
  // Read the principal and facts in one snapshot, then validate document
  // links separately, without holding a database connection over file I/O.
  const facts = await withOwnerTransaction(
    pool,
    query.ownerId,
    async (client) => {
      if (!(await readViewerAccess(client, query.ownerId, query.sessionId))) throw unauthorized();
      const { rows } = await client.query<{
        id: string;
        kind: 'reminder' | 'document' | 'external_action';
        status: 'pending' | 'approved' | 'rejected' | 'recorded' | 'unknown' | 'sending' | 'failed';
        at: Date;
        workspace_grant: WorkspaceGrant | null;
        relative_path: string | null;
        external_label: string | null;
      }>(
        `SELECT * FROM (
         SELECT id,'reminder' AS kind,CASE WHEN decided_at IS NOT NULL
           THEN CASE WHEN state='consumed' THEN 'approved' ELSE 'rejected' END
           WHEN state='pending' AND expires_at>clock_timestamp() AND fire_at_utc>clock_timestamp()
           THEN 'pending' ELSE 'recorded' END AS status,coalesce(decided_at,created_at) AS at,
           NULL::jsonb AS workspace_grant,NULL::text AS relative_path,NULL::text AS external_label
         FROM approvals WHERE owner_id=$1
         UNION ALL
         SELECT a.id,'document',coalesce(d.decision,CASE WHEN a.state='pending' THEN 'pending' ELSE 'recorded' END),
           coalesce(d.created_at,a.created_at),a.workspace_grant,a.relative_path,NULL::text
         FROM document_approvals a LEFT JOIN LATERAL (
           SELECT decision,created_at FROM document_approval_decisions
           WHERE owner_id=$1 AND target_approval_id=a.id ORDER BY created_at LIMIT 1
         ) d ON true WHERE a.owner_id=$1
         UNION ALL
         SELECT a.id,'external_action', CASE
           WHEN EXISTS(
             SELECT 1 FROM external_action_approvals x
             JOIN external_action_decisions xd
               ON xd.owner_id=x.owner_id AND xd.target_approval_id=x.id AND xd.action='resolve_not_effective'
             WHERE x.owner_id=$1 AND x.action_correlation_key=a.action_correlation_key AND x.effect_state='executed'
           ) THEN 'unknown'
           WHEN r.created_at IS NOT NULL THEN 'recorded'
           WHEN a.effect_state='unknown' THEN 'unknown'
           WHEN a.effect_state='dispatching' THEN 'sending'
           WHEN a.effect_state='failed' THEN 'failed'
           WHEN a.state='approved' THEN 'approved'
           WHEN a.state='rejected' THEN 'rejected'
           WHEN a.state='pending' AND a.expires_at>clock_timestamp() THEN 'pending'
           ELSE 'recorded' END,
           greatest(coalesce(d.created_at,a.created_at),coalesce(a.effect_updated_at,a.created_at),coalesce(r.created_at,a.created_at)),
           NULL::jsonb,NULL::text,
           CASE
             WHEN EXISTS(
               SELECT 1 FROM external_action_approvals x
               JOIN external_action_decisions xd
                 ON xd.owner_id=x.owner_id AND xd.target_approval_id=x.id AND xd.action='resolve_not_effective'
               WHERE x.owner_id=$1 AND x.action_correlation_key=a.action_correlation_key AND x.effect_state='executed'
             ) THEN '外部行动审批存在核对冲突'
             WHEN r.created_at IS NOT NULL THEN '外部行动审批已登记未生效核对'
             WHEN a.effect_state='unknown' THEN '外部行动审批结果未知'
             WHEN a.effect_state='dispatching' THEN '外部行动审批写许可已占用，尚无确定结果'
             WHEN a.effect_state='executed' THEN '外部行动审批已获上游回执'
             WHEN a.effect_state='failed' THEN '外部行动审批上游明确未受理'
             ELSE NULL END
         FROM external_action_approvals a LEFT JOIN LATERAL (
           SELECT created_at FROM external_action_decisions
           WHERE owner_id=$1 AND target_approval_id=a.id AND action IN ('confirm','reject','revise')
         ) d ON true LEFT JOIN LATERAL (
           SELECT created_at FROM external_action_decisions
           WHERE owner_id=$1 AND target_approval_id=a.id AND action='resolve_not_effective'
         ) r ON true WHERE a.owner_id=$1
       ) facts ORDER BY at DESC,id LIMIT $2`,
        [query.ownerId, query.limit],
      );
      return rows;
    },
    'repeatable read read only',
  );
  return Promise.all(
    facts.map(async ({ id, kind, status, at, workspace_grant, relative_path, external_label }) => {
      const label =
        kind === 'external_action'
          ? '外部行动审批'
          : kind === 'document'
            ? '文档变更审批'
            : '提醒审批';
      const action =
        status === 'pending'
          ? '待确认'
          : status === 'approved'
            ? '已确认'
            : status === 'rejected'
              ? '已拒绝'
              : status === 'unknown'
                ? '结果未知'
                : status === 'sending'
                  ? '写许可已占用，尚无确定结果'
                  : status === 'failed'
                    ? '上游明确未受理'
                    : '已发起';
      const href =
        kind === 'reminder'
          ? `/approvals/${id}`
          : kind === 'external_action'
            ? `/external-action-approvals/${id}`
            : workspace_grant &&
                relative_path &&
                (await (isCloudGrant(workspace_grant)
                  ? withOwnerRead(pool, query.ownerId, (client) =>
                      canOpenWorkspaceFile(query.ownerId, workspace_grant, relative_path, client),
                    )
                  : canOpenWorkspaceFile(query.ownerId, workspace_grant, relative_path)))
              ? `/document-approvals/${id}`
              : undefined;
      return {
        id: `approval:${kind}:${id}`,
        category: 'approval',
        status,
        recordedAt: at.toISOString(),
        label: external_label ?? `${label}${action}`,
        ...(href ? { href } : {}),
      };
    }),
  );
}
