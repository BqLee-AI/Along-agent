import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { withOwnerTransaction, withSystemClient } from '../../../db/transaction.js';
import { recordSecurityAuditEvent } from '../../../platform/audit/security-audit.js';
import { ApplicationError, isUuid } from '../../../platform/errors.js';
import { isActiveOwner } from '../../identity/public.js';
import { lockOwner } from '../../model-providers/public.js';
import { backgroundPauseGate } from '../../oversight/public.js';
import {
  correlationBlocker,
  loadApproval,
  lockAuthority,
  lockCandidates,
  verifyOnline,
  type BoundUpstreamReceipt,
  type ExternalActionDeps,
  type ExternalActionOutcome,
  type ExternalActionRow,
} from './store.js';
import {
  createExecutorIdentity,
  verifyExecutorExit,
  type ExecutorChildObservation,
  type ExecutorIdentity,
} from './process-identity.js';
import { assertFrozenPresentation } from './presentation.js';

function isPresentationMismatch(error: unknown): boolean {
  return error instanceof ApplicationError && error.errorCode === 'PRESENTATION_MISMATCH';
}

async function audit(client: PoolClient, row: ExternalActionRow, action: string) {
  await recordSecurityAuditEvent(client, {
    ownerId: row.owner_id,
    eventType: 'external_action.approval',
    outcome: 'succeeded',
    resourceType: 'external_action_approval',
    resourceId: row.id,
    metadata: { action },
  });
}

/** Identity share -> owner -> source/target authority -> sorted approvals.
 * No Runtime row lock, network I/O or transport handle in this transaction. */
async function eligible(
  client: PoolClient,
  deps: ExternalActionDeps,
  ownerId: string,
  id: string,
): Promise<ExternalActionRow | null> {
  if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) return null;
  await lockOwner(client, ownerId);
  if (await backgroundPauseGate.isBackgroundPaused(client, ownerId)) return null;
  const before = await loadApproval(client, ownerId, id);
  if (
    !before ||
    before.state !== 'approved' ||
    before.effect_state !== 'not_started' ||
    before.blocked_by_approval_id
  )
    return null;
  // The owner lock serializes approval changes; check immutable facts before
  // using them to select authority locks or consulting any online adapter.
  assertFrozenPresentation(before);
  if (!(await lockAuthority(client, deps.config, before, 'execution'))) return null;
  const row = (await lockCandidates(client, ownerId, before.action_correlation_key)).find(
    (r) => r.id === id,
  );
  if (
    !row ||
    row.state !== 'approved' ||
    row.effect_state !== 'not_started' ||
    (await correlationBlocker(client, row))
  )
    return null;
  const {
    rows: [clock],
  } = await client.query<{ now: Date }>('SELECT clock_timestamp() AS now');
  return row.expires_at > clock!.now ? row : null;
}

async function blockSiblings(client: PoolClient, row: ExternalActionRow, reason: string) {
  await client.query(
    `UPDATE external_action_approvals SET blocked_by_approval_id=$1,blocked_reason=$4
    WHERE owner_id=$2 AND action_correlation_key=$3 AND id<>$1 AND effect_state='not_started'
    AND state IN ('pending','approved') AND blocked_by_approval_id IS NULL`,
    [row.id, row.owner_id, row.action_correlation_key, reason],
  );
}

async function permit(
  deps: ExternalActionDeps,
  identity: ExecutorIdentity,
  before: ExternalActionRow,
  permitId: string,
  stopped: () => boolean,
) {
  return withOwnerTransaction(deps.pool, before.owner_id, async (client) => {
    const row = await eligible(client, deps, before.owner_id, before.id);
    if (!row || stopped()) return null;
    const {
      rows: [permitted],
    } = await client.query<ExternalActionRow>(
      `UPDATE external_action_approvals SET effect_state='dispatching',permit_id=$3,permitted_at=t.now,executor_instance_id=$4,executor_process_identity=$5,effect_updated_at=t.now
      FROM (SELECT clock_timestamp() AS now) t
      WHERE owner_id=$1 AND id=$2 AND state='approved' AND effect_state='not_started' AND blocked_by_approval_id IS NULL AND expires_at>t.now
      RETURNING external_action_approvals.*`,
      [row.owner_id, row.id, permitId, identity.instanceId, identity.processIdentity],
    );
    if (!permitted) return null;
    await blockSiblings(client, permitted, 'related_dispatch_permitted');
    await audit(client, permitted, 'permit');
    return permitted;
  });
}

/** Results remain admissible after pause, revoke, source termination or account
 * disablement. Take the identity share lock even when inactive, then serialize
 * against reconciliation/admission under the owner lock. */
async function effectTransaction<T>(
  deps: ExternalActionDeps,
  ownerId: string,
  id: string,
  work: (client: PoolClient, row: ExternalActionRow) => Promise<T>,
): Promise<T | null> {
  return withOwnerTransaction(deps.pool, ownerId, async (client) => {
    await isActiveOwner(client, ownerId, { lock: 'share' });
    await lockOwner(client, ownerId);
    const before = await loadApproval(client, ownerId, id);
    if (!before) return null;
    await lockAuthority(client, deps.config, before, 'execution');
    const row = (await lockCandidates(client, ownerId, before.action_correlation_key)).find(
      (r) => r.id === id,
    );
    return row ? work(client, row) : null;
  });
}
function matchingPermit(original: ExternalActionRow, row: ExternalActionRow) {
  return (
    row.permit_id !== null &&
    row.permit_id === original.permit_id &&
    row.executor_instance_id === original.executor_instance_id &&
    row.target_connection_id === original.target_connection_id &&
    row.target_grant_revision === original.target_grant_revision &&
    row.action_kind === original.action_kind &&
    row.presentation_hash === original.presentation_hash
  );
}

/** Trusted capability verifies the receipt; equality checks bind it to the
 * exact immutable action/target/permit independently of today's authority. */
export async function acceptExternalActionReceipt(
  deps: ExternalActionDeps,
  ownerId: string,
  id: string,
  receipt: BoundUpstreamReceipt,
): Promise<boolean> {
  ownerId = ownerId.toLowerCase();
  id = id.toLowerCase();
  if (
    typeof receipt.permit_id !== 'string' ||
    !isUuid(receipt.permit_id) ||
    typeof receipt.target_connection_id !== 'string' ||
    !isUuid(receipt.target_connection_id) ||
    typeof receipt.target_grant_revision !== 'string' ||
    !isUuid(receipt.target_grant_revision) ||
    typeof receipt.upstream_receipt_id !== 'string' ||
    !receipt.upstream_receipt_id
  )
    return false;
  const permitId = receipt.permit_id.toLowerCase();
  const targetId = receipt.target_connection_id.toLowerCase();
  const revision = receipt.target_grant_revision.toLowerCase();
  if (
    permitId !== receipt.permit_id ||
    targetId !== receipt.target_connection_id ||
    revision !== receipt.target_grant_revision
  )
    receipt = {
      ...receipt,
      permit_id: permitId,
      target_connection_id: targetId,
      target_grant_revision: revision,
    };
  return (
    (await effectTransaction(deps, ownerId, id, async (client, row) => {
      try {
        assertFrozenPresentation(row);
      } catch (error) {
        if (isPresentationMismatch(error)) return false;
        throw error;
      }
      if (
        !row.permit_id ||
        receipt.permit_id !== row.permit_id ||
        receipt.target_connection_id !== row.target_connection_id ||
        receipt.target_grant_revision !== row.target_grant_revision ||
        receipt.action_kind !== row.action_kind ||
        receipt.presentation_hash !== row.presentation_hash
      )
        return false;
      const executor = deps.config.targets?.[row.action_kind]?.executor;
      if (!executor) return false;
      try {
        if (!executor.verifyReceipt(row, receipt)) return false;
      } catch {
        return false;
      }
      if (row.effect_state === 'executed')
        return row.upstream_receipt_id === receipt.upstream_receipt_id;
      if (row.effect_state !== 'dispatching' && row.effect_state !== 'unknown') return false;
      await client.query(
        `UPDATE external_action_approvals SET effect_state='executed',upstream_receipt_id=$3,upstream_receipt=$4,effect_updated_at=greatest(effect_updated_at,clock_timestamp()) WHERE owner_id=$1 AND id=$2 AND permit_id=$5`,
        [ownerId, id, receipt.upstream_receipt_id, receipt, row.permit_id],
      );
      const { rowCount } = await client.query(
        "SELECT 1 FROM external_action_decisions WHERE owner_id=$1 AND target_approval_id=$2 AND action='resolve_not_effective'",
        [ownerId, id],
      );
      if (rowCount) await blockSiblings(client, row, 'contradictory_upstream_receipt');
      await audit(client, row, rowCount ? 'receipt_conflict' : 'receipt');
      return true;
    })) ?? false
  );
}

async function settleOutcome(
  deps: ExternalActionDeps,
  original: ExternalActionRow,
  outcome: ExternalActionOutcome,
) {
  if (
    outcome.kind === 'executed' &&
    (await acceptExternalActionReceipt(deps, original.owner_id, original.id, outcome.receipt))
  )
    return;
  await effectTransaction(deps, original.owner_id, original.id, async (client, row) => {
    if (!matchingPermit(original, row) || row.effect_state !== 'dispatching') return;
    const state = outcome.kind === 'failed' ? 'failed' : 'unknown';
    await client.query(
      'UPDATE external_action_approvals SET effect_state=$3,effect_updated_at=greatest(effect_updated_at,clock_timestamp()) WHERE owner_id=$1 AND id=$2 AND permit_id=$4',
      [row.owner_id, row.id, state, row.permit_id],
    );
    await audit(client, row, state);
  });
}

async function persistEnd(
  deps: ExternalActionDeps,
  original: ExternalActionRow,
  reason: 'transport_drained' | 'never_started',
  evidence: Record<string, unknown>,
) {
  await effectTransaction(deps, original.owner_id, original.id, async (client, row) => {
    if (!matchingPermit(original, row) || row.dispatch_ended_at) return;
    await client.query(
      `UPDATE external_action_approvals SET dispatch_ended_at=greatest(permitted_at,clock_timestamp()),dispatch_end_reason=$3,dispatch_end_evidence=$4 WHERE owner_id=$1 AND id=$2 AND permit_id=$5`,
      [row.owner_id, row.id, reason, evidence, row.permit_id],
    );
    await audit(client, row, reason);
  });
}

/** Only the stack that received a definite COMMIT may invoke executeOnce.
 * Unknown commit outcomes are never replayed or inferred from a durable read. */
export async function executeExternalAction(
  deps: ExternalActionDeps,
  identity: ExecutorIdentity,
  ownerId: string,
  id: string,
  stopped: () => boolean = () => false,
): Promise<boolean> {
  if (stopped()) return false;
  ownerId = ownerId.toLowerCase();
  id = id.toLowerCase();
  const before = await withOwnerTransaction(deps.pool, ownerId, (c) =>
    eligible(c, deps, ownerId, id),
  );
  if (!before || stopped()) return false;
  const executor = deps.config.targets?.[before.action_kind]?.executor;
  if (!executor || !(await verifyOnline(deps.config, before, 'execution')) || stopped())
    return false;
  let prepared: unknown;
  try {
    prepared = await executor.prepare(before);
  } catch {
    return false;
  }
  if (stopped()) return false;
  const permitId = randomUUID();
  let row: ExternalActionRow | null;
  try {
    row = await permit(deps, identity, before, permitId, stopped);
  } catch (error) {
    if (isPresentationMismatch(error)) throw error;
    // A lost COMMIT response is never permission to execute. This original
    // stack has positive knowledge it never called the adapter, so if its own
    // exact permit is durable it may record that end fact, not reissue.
    try {
      const durable = await withOwnerTransaction(deps.pool, ownerId, (c) =>
        loadApproval(c, ownerId, id),
      );
      if (durable?.permit_id === permitId && durable.executor_instance_id === identity.instanceId) {
        await settleOutcome(deps, durable, { kind: 'unknown' });
        await persistEnd(deps, durable, 'never_started', {
          proof: 'commit_not_acknowledged_before_execute_once',
        });
      }
    } catch {
      /* No durable proof established; independent recovery only. */
    }
    return false;
  }
  if (!row) return false;
  if (stopped()) {
    await settleOutcome(deps, row, { kind: 'unknown' });
    await persistEnd(deps, row, 'never_started', { proof: 'stopped_before_execute_once' });
    return true;
  }
  let dispatch: ReturnType<typeof executor.executeOnce>;
  try {
    dispatch = executor.executeOnce(row, prepared);
  } catch {
    // A synchronous adapter exception may have opened transport before throwing.
    await settleOutcome(deps, row, { kind: 'unknown' });
    return true;
  }
  // Outcome and drain remain independent. If the outcome is already available,
  // let its transaction finish before publishing end proof that permits a
  // recovery worker to mark an unsettled dispatch unknown. A transport that
  // drains without an outcome can still establish its end independently.
  let settling: Promise<void> | undefined;
  const settle = (outcome: ExternalActionOutcome) => (settling = settleOutcome(deps, row, outcome));
  const result = dispatch.outcome.then(settle, () => settle({ kind: 'unknown' }));
  void dispatch.ended
    .then(async (evidence) => {
      await settling?.catch(() => {});
      await persistEnd(deps, row, 'transport_drained', evidence);
    })
    .catch(() => {});
  await result;
  return true;
}

/** Trusted maintenance/worker only. A live dispatch remains dispatching.
 * Recovery needs a stored end fact or positive original-process exit proof. */
export async function recoverExternalAction(
  deps: ExternalActionDeps,
  ownerId: string,
  id: string,
  observation?: ExecutorChildObservation,
): Promise<boolean> {
  ownerId = ownerId.toLowerCase();
  id = id.toLowerCase();
  const before = await withOwnerTransaction(deps.pool, ownerId, (c) =>
    loadApproval(c, ownerId, id),
  );
  if (!before?.permit_id || !before.executor_instance_id || !before.executor_process_identity)
    return false;
  const evidence = before.dispatch_ended_at
    ? null
    : await verifyExecutorExit(
        {
          instanceId: before.executor_instance_id,
          processIdentity: before.executor_process_identity,
        },
        before.executor_process_identity,
        observation,
      );
  return (
    (await effectTransaction(deps, ownerId, id, async (client, row) => {
      if (!matchingPermit(before, row)) return false;
      let changed = false;
      if (row.effect_state === 'dispatching' && (row.dispatch_ended_at || evidence)) {
        await client.query(
          "UPDATE external_action_approvals SET effect_state='unknown',effect_updated_at=greatest(effect_updated_at,clock_timestamp()) WHERE owner_id=$1 AND id=$2 AND permit_id=$3",
          [ownerId, id, row.permit_id],
        );
        await audit(client, row, 'recover_unknown');
        changed = true;
      }
      if (evidence && !row.dispatch_ended_at) {
        await client.query(
          "UPDATE external_action_approvals SET dispatch_ended_at=greatest(permitted_at,clock_timestamp()),dispatch_end_reason='process_exit_verified',dispatch_end_evidence=$3 WHERE owner_id=$1 AND id=$2 AND permit_id=$4",
          [ownerId, id, evidence, row.permit_id],
        );
        await audit(client, row, 'process_exit_verified');
        changed = true;
      }
      return changed;
    })) ?? false
  );
}

export interface ExternalActionWorker {
  tick(): Promise<void>;
  stop(): void;
}
export function createExternalActionWorker(deps: ExternalActionDeps): ExternalActionWorker {
  const identity = createExecutorIdentity();
  let stopped = false,
    running: Promise<void> | null = null;
  let cursor: string | null = null;
  async function scan() {
    const current = await identity;
    const kinds = Object.keys(deps.config.targets ?? {});
    // Keyset rotation prevents an unavailable authority/transport from starving
    // later approvals. Worker role has cross-owner scan, all mutations scope owner.
    const { rows } = await withSystemClient(deps.pool, (c) =>
      c.query<Pick<ExternalActionRow, 'id' | 'owner_id' | 'effect_state'>>(
        `SELECT id,owner_id,effect_state FROM external_action_approvals
      WHERE ($1::uuid IS NULL OR id>$1) AND ((state='approved' AND effect_state='not_started' AND blocked_by_approval_id IS NULL AND expires_at>clock_timestamp() AND action_kind=ANY($2::text[])) OR
      (permit_id IS NOT NULL AND (effect_state='dispatching' OR dispatch_ended_at IS NULL))) ORDER BY id LIMIT 64`,
        [cursor, kinds],
      ),
    );
    cursor = rows.length === 64 ? rows.at(-1)!.id : null;
    for (const row of rows) {
      if (stopped) break;
      if (row.effect_state === 'not_started') {
        try {
          await executeExternalAction(deps, current, row.owner_id, row.id, () => stopped);
        } catch (error) {
          if (!isPresentationMismatch(error)) throw error;
        }
      } else await recoverExternalAction(deps, row.owner_id, row.id);
    }
  }
  return {
    tick() {
      if (stopped) return Promise.resolve();
      return (running ??= scan().finally(() => {
        running = null;
      }));
    },
    stop() {
      stopped = true;
    },
  };
}
