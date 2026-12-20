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
        kind: 'reminder' | 'document';
        status: 'pending' | 'approved' | 'rejected' | 'recorded';
        at: Date;
        workspace_grant: WorkspaceGrant | null;
        relative_path: string | null;
      }>(
        `SELECT * FROM (
         SELECT id,'reminder' AS kind,CASE WHEN decided_at IS NOT NULL
           THEN CASE WHEN state='consumed' THEN 'approved' ELSE 'rejected' END
           WHEN state='pending' AND expires_at>clock_timestamp() AND fire_at_utc>clock_timestamp()
           THEN 'pending' ELSE 'recorded' END AS status,coalesce(decided_at,created_at) AS at,
           NULL::jsonb AS workspace_grant,NULL::text AS relative_path
         FROM approvals WHERE owner_id=$1
         UNION ALL
         SELECT a.id,'document',coalesce(d.decision,CASE WHEN a.state='pending' THEN 'pending' ELSE 'recorded' END),
           coalesce(d.created_at,a.created_at),a.workspace_grant,a.relative_path
         FROM document_approvals a LEFT JOIN LATERAL (
           SELECT decision,created_at FROM document_approval_decisions
           WHERE owner_id=$1 AND target_approval_id=a.id ORDER BY created_at LIMIT 1
         ) d ON true WHERE a.owner_id=$1
       ) facts ORDER BY at DESC,id LIMIT $2`,
        [query.ownerId, query.limit],
      );
      return rows;
    },
    'repeatable read read only',
  );
  return Promise.all(
    facts.map(async ({ id, kind, status, at, workspace_grant, relative_path }) => {
      const label = kind === 'document' ? '文档变更审批' : '提醒审批';
      const action =
        status === 'pending'
          ? '待确认'
          : status === 'approved'
            ? '已确认'
            : status === 'rejected'
              ? '已拒绝'
              : '已发起';
      const href =
        kind === 'reminder'
          ? `/approvals/${id}`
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
        label: `${label}${action}`,
        ...(href ? { href } : {}),
      };
    }),
  );
}
