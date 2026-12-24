import type { PoolClient } from 'pg';
import type {
  LocalBrowserApprovalMode,
  LocalBrowserCommandAction,
  LocalBrowserCommandView,
  LocalBrowserLeaseStatus,
  LocalBrowserLeaseView,
  LocalBrowserPendingAction,
} from '@along/contracts';

export interface LocalBrowserLeaseRow {
  id: string;
  owner_id: string;
  extension_token_id: string;
  run_id: string | null;
  initial_origin: string;
  allowed_origins: string[];
  current_url: string;
  tab_title: string;
  approval_mode: LocalBrowserApprovalMode;
  status: LocalBrowserLeaseStatus;
  heartbeat_at: Date;
  expires_at: Date;
  revoked_at: Date | null;
  revoke_reason: string | null;
  created_at: Date;
  updated_at: Date;
  is_expired?: boolean;
}

export interface LocalBrowserCommandRow {
  id: string;
  lease_id: string;
  owner_id: string;
  run_id: string;
  invocation_id: string;
  action: LocalBrowserCommandAction;
  status: 'pending' | 'claimed' | 'completed' | 'failed' | 'cancelled';
  result: Record<string, unknown> | null;
  error_code: string | null;
  pending_approval_id: string | null;
  pending_action: LocalBrowserPendingAction | null;
  approval_status: 'pending' | 'approved' | 'rejected' | null;
  approval_decided_at: Date | null;
  created_at: Date;
  claimed_at: Date | null;
  completed_at: Date | null;
}

const LEASE_COLUMNS = `
  id, owner_id, extension_token_id, run_id, initial_origin, allowed_origins,
  current_url, tab_title, approval_mode, status, heartbeat_at, expires_at,
  revoked_at, revoke_reason, created_at, updated_at,
  (status IN ('open', 'bound') AND expires_at <= clock_timestamp()) AS is_expired
`;

const COMMAND_COLUMNS = `
  id, lease_id, owner_id, run_id, invocation_id, action, status, result,
  error_code, pending_approval_id, pending_action, approval_status,
  approval_decided_at, created_at, claimed_at, completed_at
`;

function iso(value: Date): string {
  return new Date(value).toISOString();
}

export function toLeaseView(row: LocalBrowserLeaseRow): LocalBrowserLeaseView {
  const effectiveStatus: LocalBrowserLeaseStatus =
    row.is_expired && (row.status === 'open' || row.status === 'bound') ? 'expired' : row.status;
  return {
    id: row.id,
    run_id: row.run_id,
    initial_origin: row.initial_origin,
    allowed_origins: Array.isArray(row.allowed_origins) ? row.allowed_origins : [],
    current_url: row.current_url,
    tab_title: row.tab_title,
    approval_mode: row.approval_mode,
    status: effectiveStatus,
    heartbeat_at: iso(row.heartbeat_at),
    expires_at: iso(row.expires_at),
    revoked_at: row.revoked_at ? iso(row.revoked_at) : null,
    revoke_reason: row.revoke_reason,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  };
}

export function toCommandView(
  cmd: Pick<
    LocalBrowserCommandRow,
    'id' | 'lease_id' | 'run_id' | 'invocation_id' | 'action' | 'created_at'
  >,
  lease: Pick<LocalBrowserLeaseRow, 'allowed_origins' | 'approval_mode'>,
): LocalBrowserCommandView {
  return {
    id: cmd.id,
    lease_id: cmd.lease_id,
    run_id: cmd.run_id,
    invocation_id: cmd.invocation_id,
    action: cmd.action,
    allowed_origins: Array.isArray(lease.allowed_origins) ? lease.allowed_origins : [],
    approval_mode: lease.approval_mode,
    created_at: iso(cmd.created_at),
  };
}

/** Serialize per-owner lease creation so concurrent requests cannot bypass the 5-lease cap. */
export async function lockOwnerLeaseQuota(client: PoolClient, ownerId: string): Promise<void> {
  await client.query(
    `SELECT pg_advisory_xact_lock(hashtextextended('local_browser_lease:' || $1, 0))`,
    [ownerId],
  );
}

/** Marks expired open/bound leases as expired and cancels their still-pending commands. */
export async function expireStaleLeasesForOwner(
  client: PoolClient,
  ownerId: string,
): Promise<Array<{ id: string; run_id: string | null }>> {
  const { rows } = await client.query<{ id: string; run_id: string | null }>(
    `UPDATE local_browser_leases
        SET status = 'expired',
            updated_at = clock_timestamp()
      WHERE owner_id = $1
        AND status IN ('open', 'bound')
        AND expires_at <= clock_timestamp()
      RETURNING id, run_id`,
    [ownerId],
  );
  if (rows.length > 0) {
    const expiredIds = rows.map((row) => row.id);
    await client.query(
      `UPDATE local_browser_commands
          SET status = 'cancelled',
              error_code = 'LEASE_EXPIRED',
              completed_at = clock_timestamp()
        WHERE owner_id = $1
          AND lease_id = ANY($2::uuid[])
          AND status = 'pending'`,
      [ownerId, expiredIds],
    );
  }
  return rows;
}

export async function markLeaseExpiredIfPastDeadline(
  client: PoolClient,
  ownerId: string,
  leaseId: string,
): Promise<LocalBrowserLeaseRow | null> {
  const { rows } = await client.query<LocalBrowserLeaseRow>(
    `UPDATE local_browser_leases
        SET status = 'expired',
            updated_at = clock_timestamp()
      WHERE id = $1
        AND owner_id = $2
        AND status IN ('open', 'bound')
        AND expires_at <= clock_timestamp()
      RETURNING ${LEASE_COLUMNS}`,
    [leaseId, ownerId],
  );
  const row = rows[0] ?? null;
  if (row) {
    await client.query(
      `UPDATE local_browser_commands
          SET status = 'cancelled',
              error_code = 'LEASE_EXPIRED',
              completed_at = clock_timestamp()
        WHERE owner_id = $1
          AND lease_id = $2
          AND status = 'pending'`,
      [ownerId, leaseId],
    );
  }
  return row;
}

export async function countActiveLeasesForOwner(
  client: PoolClient,
  ownerId: string,
): Promise<number> {
  const { rows } = await client.query<{ count: number }>(
    `SELECT count(*)::int AS count
       FROM local_browser_leases
      WHERE owner_id = $1
        AND status IN ('open', 'bound')
        AND expires_at > clock_timestamp()`,
    [ownerId],
  );
  return rows[0]?.count ?? 0;
}

export async function insertLease(
  client: PoolClient,
  params: {
    ownerId: string;
    extensionTokenId: string;
    initialOrigin: string;
    currentUrl: string;
    tabTitle: string;
    approvalMode: LocalBrowserApprovalMode;
    ttlSeconds: number;
  },
): Promise<LocalBrowserLeaseRow> {
  const { rows } = await client.query<LocalBrowserLeaseRow>(
    `INSERT INTO local_browser_leases (
       owner_id, extension_token_id, initial_origin, allowed_origins,
       current_url, tab_title, approval_mode, status, heartbeat_at, expires_at
     )
     VALUES (
       $1, $2, $3, jsonb_build_array($3::text),
       $4, $5, $6, 'open', clock_timestamp(),
       clock_timestamp() + make_interval(secs => $7)
     )
     RETURNING ${LEASE_COLUMNS}`,
    [
      params.ownerId,
      params.extensionTokenId,
      params.initialOrigin,
      params.currentUrl,
      params.tabTitle,
      params.approvalMode,
      params.ttlSeconds,
    ],
  );
  return rows[0]!;
}

export async function selectActiveLeases(
  client: PoolClient,
  ownerId: string,
  extensionTokenId?: string | null,
): Promise<LocalBrowserLeaseRow[]> {
  if (extensionTokenId) {
    const { rows } = await client.query<LocalBrowserLeaseRow>(
      `SELECT ${LEASE_COLUMNS}
         FROM local_browser_leases
        WHERE owner_id = $1
          AND extension_token_id = $2
          AND status IN ('open', 'bound')
          AND expires_at > clock_timestamp()
        ORDER BY expires_at DESC, id DESC`,
      [ownerId, extensionTokenId],
    );
    return rows;
  }
  const { rows } = await client.query<LocalBrowserLeaseRow>(
    `SELECT ${LEASE_COLUMNS}
       FROM local_browser_leases
      WHERE owner_id = $1
        AND status IN ('open', 'bound')
        AND expires_at > clock_timestamp()
      ORDER BY expires_at DESC, id DESC`,
    [ownerId],
  );
  return rows;
}

export async function selectLeaseById(
  client: PoolClient,
  ownerId: string,
  leaseId: string,
  lockMode?: 'update' | 'share',
): Promise<LocalBrowserLeaseRow | null> {
  const lockSql = lockMode === 'update' ? ' FOR UPDATE' : lockMode === 'share' ? ' FOR SHARE' : '';
  const { rows } = await client.query<LocalBrowserLeaseRow>(
    `SELECT ${LEASE_COLUMNS}
       FROM local_browser_leases
      WHERE id = $1 AND owner_id = $2${lockSql}`,
    [leaseId, ownerId],
  );
  return rows[0] ?? null;
}

export async function selectActiveLeaseByRunId(
  client: PoolClient,
  ownerId: string,
  runId: string,
  lockForUpdate = false,
): Promise<LocalBrowserLeaseRow | null> {
  const { rows } = await client.query<LocalBrowserLeaseRow>(
    `SELECT ${LEASE_COLUMNS}
       FROM local_browser_leases
      WHERE owner_id = $1
        AND run_id = $2
      LIMIT 1${lockForUpdate ? ' FOR UPDATE' : ''}`,
    [ownerId, runId],
  );
  return rows[0] ?? null;
}

export async function updateLeaseHeartbeat(
  client: PoolClient,
  params: {
    ownerId: string;
    leaseId: string;
    currentUrl: string;
    tabTitle?: string;
    ttlSeconds: number;
  },
): Promise<LocalBrowserLeaseRow | null> {
  const { rows } = await client.query<LocalBrowserLeaseRow>(
    `UPDATE local_browser_leases
        SET heartbeat_at = clock_timestamp(),
            expires_at = clock_timestamp() + make_interval(secs => $5),
            current_url = $3,
            tab_title = COALESCE($4, tab_title),
            updated_at = clock_timestamp()
      WHERE id = $1
        AND owner_id = $2
        AND status IN ('open', 'bound')
        AND expires_at > clock_timestamp()
      RETURNING ${LEASE_COLUMNS}`,
    [params.leaseId, params.ownerId, params.currentUrl, params.tabTitle ?? null, params.ttlSeconds],
  );
  return rows[0] ?? null;
}

export async function updateLeaseAllowedOrigins(
  client: PoolClient,
  ownerId: string,
  leaseId: string,
  allowedOrigins: string[],
): Promise<LocalBrowserLeaseRow> {
  const { rows } = await client.query<LocalBrowserLeaseRow>(
    `UPDATE local_browser_leases
        SET allowed_origins = $3::jsonb,
            updated_at = clock_timestamp()
      WHERE id = $1 AND owner_id = $2
      RETURNING ${LEASE_COLUMNS}`,
    [leaseId, ownerId, JSON.stringify(allowedOrigins)],
  );
  return rows[0]!;
}

export async function updateLeaseRevoked(
  client: PoolClient,
  ownerId: string,
  leaseId: string,
  reason: string | null,
): Promise<LocalBrowserLeaseRow> {
  const { rows } = await client.query<LocalBrowserLeaseRow>(
    `UPDATE local_browser_leases
        SET status = 'revoked',
            revoked_at = COALESCE(revoked_at, clock_timestamp()),
            revoke_reason = COALESCE($3, revoke_reason),
            updated_at = clock_timestamp()
      WHERE id = $1 AND owner_id = $2
      RETURNING ${LEASE_COLUMNS}`,
    [leaseId, ownerId, reason],
  );
  await client.query(
    `UPDATE local_browser_commands
        SET status = 'cancelled',
            error_code = 'LEASE_REVOKED',
            completed_at = clock_timestamp()
      WHERE lease_id = $1
        AND owner_id = $2
        AND status = 'pending'`,
    [leaseId, ownerId],
  );
  return rows[0]!;
}

export async function updateLeaseBoundToRun(
  client: PoolClient,
  ownerId: string,
  leaseId: string,
  runId: string,
): Promise<LocalBrowserLeaseRow> {
  const { rows } = await client.query<LocalBrowserLeaseRow>(
    `UPDATE local_browser_leases
        SET status = 'bound',
            run_id = $3,
            updated_at = clock_timestamp()
      WHERE id = $1 AND owner_id = $2
      RETURNING ${LEASE_COLUMNS}`,
    [leaseId, ownerId, runId],
  );
  return rows[0]!;
}

/**
 * Atomically claims the oldest pending command for a lease using SKIP LOCKED so
 * concurrent long-poll requests can never dispatch the same one-shot command twice.
 */
export async function claimNextPendingCommand(
  client: PoolClient,
  ownerId: string,
  leaseId: string,
): Promise<LocalBrowserCommandRow | null> {
  const { rows } = await client.query<LocalBrowserCommandRow>(
    `WITH next_cmd AS (
       SELECT id
         FROM local_browser_commands
        WHERE lease_id = $1
          AND owner_id = $2
          AND status = 'pending'
        ORDER BY created_at ASC, id ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1
     )
     UPDATE local_browser_commands c
        SET status = 'claimed',
            claimed_at = clock_timestamp()
       FROM next_cmd
      WHERE c.id = next_cmd.id
      RETURNING c.id, c.lease_id, c.owner_id, c.run_id, c.invocation_id, c.action,
                c.status, c.result, c.error_code, c.pending_approval_id, c.pending_action,
                c.approval_status, c.approval_decided_at, c.created_at, c.claimed_at, c.completed_at`,
    [leaseId, ownerId],
  );
  return rows[0] ?? null;
}

export async function insertCommand(
  client: PoolClient,
  params: {
    leaseId: string;
    ownerId: string;
    runId: string;
    invocationId: string;
    action: LocalBrowserCommandAction;
  },
): Promise<{ row: LocalBrowserCommandRow; inserted: boolean }> {
  const { rows } = await client.query<LocalBrowserCommandRow>(
    `INSERT INTO local_browser_commands (lease_id, owner_id, run_id, invocation_id, action)
     VALUES ($1, $2, $3, $4, $5::jsonb)
     ON CONFLICT (invocation_id) DO NOTHING
     RETURNING ${COMMAND_COLUMNS}`,
    [
      params.leaseId,
      params.ownerId,
      params.runId,
      params.invocationId,
      JSON.stringify(params.action),
    ],
  );
  if (rows[0]) return { row: rows[0], inserted: true };
  const existing = await client.query<LocalBrowserCommandRow>(
    `SELECT ${COMMAND_COLUMNS}
       FROM local_browser_commands
      WHERE invocation_id = $1 AND owner_id = $2`,
    [params.invocationId, params.ownerId],
  );
  return { row: existing.rows[0]!, inserted: false };
}

export async function selectCommandById(
  client: PoolClient,
  ownerId: string,
  leaseId: string,
  commandId: string,
  lockForUpdate = false,
): Promise<LocalBrowserCommandRow | null> {
  const { rows } = await client.query<LocalBrowserCommandRow>(
    `SELECT ${COMMAND_COLUMNS}
       FROM local_browser_commands
      WHERE id = $1 AND lease_id = $2 AND owner_id = $3${lockForUpdate ? ' FOR UPDATE' : ''}`,
    [commandId, leaseId, ownerId],
  );
  return rows[0] ?? null;
}

export async function selectCommandByApprovalId(
  client: PoolClient,
  ownerId: string,
  leaseId: string,
  approvalId: string,
  lockForUpdate = false,
): Promise<LocalBrowserCommandRow | null> {
  const { rows } = await client.query<LocalBrowserCommandRow>(
    `SELECT ${COMMAND_COLUMNS}
       FROM local_browser_commands
      WHERE lease_id = $1
        AND owner_id = $2
        AND pending_approval_id = $3${lockForUpdate ? ' FOR UPDATE' : ''}`,
    [leaseId, ownerId, approvalId],
  );
  return rows[0] ?? null;
}

export async function completeClaimedCommand(
  client: PoolClient,
  params: {
    ownerId: string;
    leaseId: string;
    commandId: string;
    sanitizedResult: Record<string, unknown>;
    pendingAction: LocalBrowserPendingAction | null;
  },
): Promise<LocalBrowserCommandRow | null> {
  const { rows } = await client.query<LocalBrowserCommandRow>(
    `UPDATE local_browser_commands
        SET status = 'completed',
            result = $4::jsonb,
            pending_approval_id = $5,
            pending_action = $6::jsonb,
            approval_status = CASE WHEN $5::uuid IS NOT NULL THEN 'pending' ELSE NULL END,
            completed_at = clock_timestamp()
      WHERE id = $1
        AND lease_id = $2
        AND owner_id = $3
        AND status = 'claimed'
      RETURNING ${COMMAND_COLUMNS}`,
    [
      params.commandId,
      params.leaseId,
      params.ownerId,
      JSON.stringify(params.sanitizedResult),
      params.pendingAction?.approval_id ?? null,
      params.pendingAction ? JSON.stringify(params.pendingAction) : null,
    ],
  );
  return rows[0] ?? null;
}

export async function failClaimedCommand(
  client: PoolClient,
  params: {
    ownerId: string;
    leaseId: string;
    commandId: string;
    errorCode: string;
    message?: string;
  },
): Promise<LocalBrowserCommandRow | null> {
  const { rows } = await client.query<LocalBrowserCommandRow>(
    `UPDATE local_browser_commands
        SET status = 'failed',
            error_code = $4,
            result = CASE WHEN $5::text IS NOT NULL THEN jsonb_build_object('message', $5::text) ELSE NULL END,
            completed_at = clock_timestamp()
      WHERE id = $1
        AND lease_id = $2
        AND owner_id = $3
        AND status = 'claimed'
      RETURNING ${COMMAND_COLUMNS}`,
    [params.commandId, params.leaseId, params.ownerId, params.errorCode, params.message ?? null],
  );
  return rows[0] ?? null;
}

export async function cancelPendingCommand(
  client: PoolClient,
  params: { ownerId: string; leaseId: string; commandId: string; errorCode: string },
): Promise<LocalBrowserCommandRow | null> {
  const { rows } = await client.query<LocalBrowserCommandRow>(
    `UPDATE local_browser_commands
        SET status = 'cancelled',
            error_code = $4,
            completed_at = clock_timestamp()
      WHERE id = $1
        AND lease_id = $2
        AND owner_id = $3
        AND status = 'pending'
      RETURNING ${COMMAND_COLUMNS}`,
    [params.commandId, params.leaseId, params.ownerId, params.errorCode],
  );
  return rows[0] ?? null;
}

export async function decidePendingApproval(
  client: PoolClient,
  params: {
    ownerId: string;
    leaseId: string;
    commandId: string;
    status: 'approved' | 'rejected';
  },
): Promise<LocalBrowserCommandRow | null> {
  const { rows } = await client.query<LocalBrowserCommandRow>(
    `UPDATE local_browser_commands
        SET approval_status = $4,
            approval_decided_at = clock_timestamp()
      WHERE id = $1
        AND lease_id = $2
        AND owner_id = $3
        AND approval_status = 'pending'
      RETURNING ${COMMAND_COLUMNS}`,
    [params.commandId, params.leaseId, params.ownerId, params.status],
  );
  return rows[0] ?? null;
}

export async function isExtensionTokenActive(
  client: PoolClient,
  ownerId: string,
  extensionTokenId: string,
): Promise<boolean> {
  const { rows } = await client.query<{ active: boolean }>(
    `SELECT EXISTS (
       SELECT 1
         FROM browser_extension_tokens t
         JOIN users u ON u.id = t.owner_id
        WHERE t.id = $1
          AND t.owner_id = $2
          AND t.revoked_at IS NULL
          AND u.status = 'active'
     ) AS active`,
    [extensionTokenId, ownerId],
  );
  return rows[0]?.active === true;
}

export async function selectLatestCompletedCommandForLease(
  client: PoolClient,
  ownerId: string,
  leaseId: string,
): Promise<LocalBrowserCommandRow | null> {
  const { rows } = await client.query<LocalBrowserCommandRow>(
    `SELECT ${COMMAND_COLUMNS}
       FROM local_browser_commands
      WHERE lease_id = $1
        AND owner_id = $2
        AND status = 'completed'
      ORDER BY completed_at DESC NULLS LAST, created_at DESC, id DESC
      LIMIT 1`,
    [leaseId, ownerId],
  );
  return rows[0] ?? null;
}

export async function existsExtensionTokenBoundLeaseRun(
  client: PoolClient,
  ownerId: string,
  runId: string,
  extensionTokenId: string,
): Promise<boolean> {
  const { rows } = await client.query<{ present: boolean }>(
    `SELECT EXISTS (
       SELECT 1
         FROM local_browser_leases
        WHERE owner_id = $1
          AND run_id = $2
          AND extension_token_id = $3
          AND status = 'bound'
          AND expires_at > clock_timestamp()
     ) AS present`,
    [ownerId, runId, extensionTokenId],
  );
  return rows[0]?.present === true;
}
