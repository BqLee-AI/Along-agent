import { timingSafeEqual } from 'node:crypto';
import { DatabaseError, type Pool, type PoolClient } from 'pg';
import {
  extractLocalBrowserOrigin,
  LOCAL_BROWSER_LEASE_TTL_SECONDS,
  LOCAL_BROWSER_MAX_ACTIVE_LEASES,
  LOCAL_BROWSER_MAX_ALLOWED_ORIGINS,
  LocalBrowserApprovalDecisionSchema,
  LocalBrowserCommandActionSchema,
  LocalBrowserCommandResultSchema,
  LocalBrowserGrantOriginSchema,
  LocalBrowserHeartbeatSchema,
  LocalBrowserLeaseCreateSchema,
  LocalBrowserRevokeSchema,
  type LocalBrowserApprovalDecided,
  type LocalBrowserCommandAction,
  type LocalBrowserCommandResultAck,
  type LocalBrowserLeaseList,
  type LocalBrowserLeaseView,
  type LocalBrowserNextCommandResponse,
  type LocalBrowserPendingAction,
} from '@along/contracts';
import {
  getSignalHub,
  notifyLocalBrowserLease,
  notifyRunChanged,
  subscribeLocalBrowserLease,
} from '../../db/signal-hub.js';
import { onAfterCommit, withOwnerRead, withOwnerTransaction } from '../../db/transaction.js';
import {
  ApplicationError,
  forbidden,
  isUuid,
  notFound,
  notReady,
  presentationMismatch,
  stateConflict,
  unauthorized,
  validationError,
} from '../../platform/errors.js';
import type { Actor } from '../identity/public.js';
import {
  storeEphemeralLocalBrowserScreenshot,
  stripLocalBrowserResultScreenshot,
} from './ephemeral-screenshots.js';
import {
  cancelPendingCommand,
  claimNextPendingCommand,
  completeClaimedCommand,
  countActiveLeasesForOwner,
  decidePendingApproval,
  existsExtensionTokenBoundLeaseRun,
  expireStaleLeasesForOwner,
  failClaimedCommand,
  insertCommand,
  insertLease,
  isExtensionTokenActive,
  lockOwnerLeaseQuota,
  markLeaseExpiredIfPastDeadline,
  selectActiveLeaseByRunId,
  selectActiveLeases,
  selectCommandByApprovalId,
  selectCommandById,
  selectLatestCompletedCommandForLease,
  selectLeaseById,
  toCommandView,
  toLeaseView,
  updateLeaseAllowedOrigins,
  updateLeaseBoundToRun,
  updateLeaseHeartbeat,
  updateLeaseRevoked,
  type LocalBrowserCommandRow,
  type LocalBrowserLeaseRow,
} from './repository.js';

const DEFAULT_POLL_WAIT_MS = 20_000;
const MAX_POLL_WAIT_MS = 25_000;
const DISCONNECTED_POLL_FALLBACK_MS = 1_000;

function requirePool(pool: Pool | null): Pool {
  if (!pool) throw notReady('local browser control unavailable');
  return pool;
}

function requireExtensionActor(actor: Actor): { ownerId: string; extensionTokenId: string } {
  if (actor.authKind !== 'extension_token' || !actor.extensionTokenId) {
    throw forbidden('extension token is required for this endpoint', {
      reason: 'EXTENSION_TOKEN_REQUIRED',
    });
  }
  return { ownerId: actor.ownerId, extensionTokenId: actor.extensionTokenId };
}

function assertLeaseActorAccess(actor: Actor, lease: LocalBrowserLeaseRow): void {
  if (actor.authKind === 'extension_token') {
    if (!actor.extensionTokenId || lease.extension_token_id !== actor.extensionTokenId) {
      throw forbidden('extension token does not own this lease', {
        reason: 'EXTENSION_TOKEN_LEASE_MISMATCH',
      });
    }
  }
}

function clampWaitMs(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_POLL_WAIT_MS;
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value === 'string' && !/^-?\d+$/u.test(value.trim())) {
    throw validationError('invalid wait_ms');
  }
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) throw validationError('invalid wait_ms');
  return Math.max(0, Math.min(MAX_POLL_WAIT_MS, Math.trunc(num)));
}

function digestsEqual(expectedHex: string, suppliedHex: string): boolean {
  if (expectedHex.length !== 64 || suppliedHex.length !== 64) return false;
  return timingSafeEqual(Buffer.from(expectedHex, 'hex'), Buffer.from(suppliedHex, 'hex'));
}

function extractPendingAction(
  input: Extract<ReturnType<typeof LocalBrowserCommandResultSchema.parse>, { status: 'completed' }>,
): LocalBrowserPendingAction | null {
  if (input.pending_action) return input.pending_action;
  if (input.result.kind === 'pending_action') return input.result.pending_action;
  if (input.result.kind === 'batch' && input.result.pending_action) {
    return input.result.pending_action;
  }
  return null;
}

export async function createLocalBrowserLease(
  pool: Pool | null,
  actor: Actor,
  rawInput: unknown,
): Promise<LocalBrowserLeaseView> {
  const db = requirePool(pool);
  const { ownerId, extensionTokenId } = requireExtensionActor(actor);
  const parsed = LocalBrowserLeaseCreateSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw validationError(parsed.error.issues[0]?.message ?? 'invalid local browser lease payload');
  }
  const initialOrigin = extractLocalBrowserOrigin(parsed.data.url);
  if (!initialOrigin) throw validationError('invalid initial origin');

  return withOwnerTransaction(db, ownerId, async (client) => {
    await lockOwnerLeaseQuota(client, ownerId);
    const expired = await expireStaleLeasesForOwner(client, ownerId);
    for (const stale of expired) {
      await notifyLocalBrowserLease(client, stale.id);
      if (stale.run_id) await notifyRunChanged(client, stale.run_id);
    }
    const activeCount = await countActiveLeasesForOwner(client, ownerId);
    if (activeCount >= LOCAL_BROWSER_MAX_ACTIVE_LEASES) {
      throw new ApplicationError(
        400008,
        'BUDGET_EXCEEDED',
        `active local browser lease limit (${LOCAL_BROWSER_MAX_ACTIVE_LEASES}) exceeded`,
        { limit: LOCAL_BROWSER_MAX_ACTIVE_LEASES },
      );
    }
    const row = await insertLease(client, {
      ownerId,
      extensionTokenId,
      initialOrigin,
      currentUrl: parsed.data.url,
      tabTitle: parsed.data.tab_title,
      approvalMode: parsed.data.approval_mode ?? 'high_impact',
      ttlSeconds: LOCAL_BROWSER_LEASE_TTL_SECONDS,
    });
    return toLeaseView(row);
  });
}

export async function listLocalBrowserLeases(
  pool: Pool | null,
  actor: Actor,
): Promise<LocalBrowserLeaseList> {
  const db = requirePool(pool);
  const extensionTokenId =
    actor.authKind === 'extension_token' ? (actor.extensionTokenId ?? null) : null;
  if (actor.authKind === 'extension_token' && !extensionTokenId) {
    throw forbidden('extension token required', { reason: 'EXTENSION_TOKEN_REQUIRED' });
  }
  const rows = await withOwnerRead(db, actor.ownerId, (client) =>
    selectActiveLeases(client, actor.ownerId, extensionTokenId),
  );
  return { items: rows.map(toLeaseView) };
}

export async function getLocalBrowserLease(
  pool: Pool | null,
  actor: Actor,
  leaseId: string,
): Promise<LocalBrowserLeaseView> {
  const db = requirePool(pool);
  if (!isUuid(leaseId)) throw notFound('local browser lease not found');
  const { row, latestCommand } = await withOwnerRead(db, actor.ownerId, async (client) => {
    const lease = await selectLeaseById(client, actor.ownerId, leaseId);
    if (!lease) return { row: null, latestCommand: null };
    const latest =
      (lease.status === 'open' || lease.status === 'bound') && !lease.is_expired
        ? await selectLatestCompletedCommandForLease(client, actor.ownerId, leaseId)
        : null;
    return { row: lease, latestCommand: latest };
  });
  if (!row) throw notFound('local browser lease not found');
  assertLeaseActorAccess(actor, row);
  const view = toLeaseView(row);
  if (latestCommand) {
    if (
      latestCommand.pending_action &&
      (latestCommand.approval_status === 'pending' || latestCommand.approval_status === 'approved')
    ) {
      view.pending_action = {
        ...latestCommand.pending_action,
        status: latestCommand.approval_status,
      };
    }
    const rawResult = latestCommand.result;
    let candidateOrigin: string | null = null;
    if (rawResult && rawResult.kind === 'origin_changed' && typeof rawResult.origin === 'string') {
      candidateOrigin = rawResult.origin;
    } else if (
      rawResult &&
      rawResult.kind === 'batch' &&
      rawResult.origin_changed &&
      typeof rawResult.origin_changed === 'object' &&
      'origin' in rawResult.origin_changed &&
      typeof (rawResult.origin_changed as { origin?: unknown }).origin === 'string'
    ) {
      candidateOrigin = (rawResult.origin_changed as { origin: string }).origin;
    }
    if (candidateOrigin && !view.allowed_origins.includes(candidateOrigin)) {
      view.blocked_origin = candidateOrigin;
    }
  }
  return view;
}

export async function heartbeatLocalBrowserLease(
  pool: Pool | null,
  actor: Actor,
  leaseId: string,
  rawInput: unknown,
): Promise<LocalBrowserLeaseView> {
  const db = requirePool(pool);
  const { ownerId, extensionTokenId } = requireExtensionActor(actor);
  if (!isUuid(leaseId)) throw notFound('local browser lease not found');
  const parsed = LocalBrowserHeartbeatSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw validationError(parsed.error.issues[0]?.message ?? 'invalid heartbeat payload');
  }
  return withOwnerTransaction(db, ownerId, async (client) => {
    const existing = await selectLeaseById(client, ownerId, leaseId, 'update');
    if (!existing) throw notFound('local browser lease not found');
    if (existing.extension_token_id !== extensionTokenId) {
      throw forbidden('extension token does not own this lease', {
        reason: 'EXTENSION_TOKEN_LEASE_MISMATCH',
      });
    }
    // Never resurrect a revoked or expired lease.
    if (existing.status === 'revoked' || existing.status === 'expired') {
      return toLeaseView(existing);
    }
    if (existing.is_expired) {
      const expired = await markLeaseExpiredIfPastDeadline(client, ownerId, leaseId);
      if (expired) {
        await notifyLocalBrowserLease(client, leaseId);
        if (expired.run_id) await notifyRunChanged(client, expired.run_id);
        return toLeaseView(expired);
      }
      return toLeaseView(existing);
    }
    const updated = await updateLeaseHeartbeat(client, {
      ownerId,
      leaseId,
      currentUrl: parsed.data.url,
      tabTitle: parsed.data.tab_title,
      ttlSeconds: LOCAL_BROWSER_LEASE_TTL_SECONDS,
    });
    return toLeaseView(updated ?? existing);
  });
}

export async function grantLocalBrowserOrigin(
  pool: Pool | null,
  actor: Actor,
  leaseId: string,
  rawInput: unknown,
): Promise<LocalBrowserLeaseView> {
  const db = requirePool(pool);
  if (!isUuid(leaseId)) throw notFound('local browser lease not found');
  const parsed = LocalBrowserGrantOriginSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw validationError(parsed.error.issues[0]?.message ?? 'invalid origin');
  }
  return withOwnerTransaction(db, actor.ownerId, async (client) => {
    const existing = await selectLeaseById(client, actor.ownerId, leaseId, 'update');
    if (!existing) throw notFound('local browser lease not found');
    assertLeaseActorAccess(actor, existing);
    if (existing.status !== 'open' && existing.status !== 'bound') {
      throw stateConflict('local browser lease is not active');
    }
    if (existing.is_expired) {
      const expired = await markLeaseExpiredIfPastDeadline(client, actor.ownerId, leaseId);
      if (expired) {
        await notifyLocalBrowserLease(client, leaseId);
        if (expired.run_id) await notifyRunChanged(client, expired.run_id);
      }
      throw stateConflict('local browser lease has expired');
    }
    const origins = Array.isArray(existing.allowed_origins) ? [...existing.allowed_origins] : [];
    if (origins.includes(parsed.data.origin)) {
      await notifyLocalBrowserLease(client, leaseId);
      return toLeaseView(existing);
    }
    if (origins.length >= LOCAL_BROWSER_MAX_ALLOWED_ORIGINS) {
      throw stateConflict(`allowed origins limit (${LOCAL_BROWSER_MAX_ALLOWED_ORIGINS}) exceeded`);
    }
    origins.push(parsed.data.origin);
    const updated = await updateLeaseAllowedOrigins(client, actor.ownerId, leaseId, origins);
    await notifyLocalBrowserLease(client, leaseId);
    if (updated.run_id) await notifyRunChanged(client, updated.run_id);
    return toLeaseView(updated);
  });
}

export async function revokeLocalBrowserLease(
  pool: Pool | null,
  actor: Actor,
  leaseId: string,
  rawInput: unknown,
): Promise<LocalBrowserLeaseView> {
  const db = requirePool(pool);
  if (!isUuid(leaseId)) throw notFound('local browser lease not found');
  const parsed = LocalBrowserRevokeSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw validationError(parsed.error.issues[0]?.message ?? 'invalid revoke payload');
  }
  return withOwnerTransaction(db, actor.ownerId, async (client) => {
    const existing = await selectLeaseById(client, actor.ownerId, leaseId, 'update');
    if (!existing) throw notFound('local browser lease not found');
    assertLeaseActorAccess(actor, existing);
    if (existing.status === 'revoked') {
      return toLeaseView(existing);
    }
    const updated = await updateLeaseRevoked(
      client,
      actor.ownerId,
      leaseId,
      parsed.data.reason ?? null,
    );
    await notifyLocalBrowserLease(client, leaseId);
    if (updated.run_id) await notifyRunChanged(client, updated.run_id);
    return toLeaseView(updated);
  });
}

export async function pollNextLocalBrowserCommand(
  pool: Pool | null,
  actor: Actor,
  leaseId: string,
  rawWaitMs: unknown,
  abortSignal: AbortSignal,
): Promise<LocalBrowserNextCommandResponse> {
  const db = requirePool(pool);
  const { ownerId, extensionTokenId } = requireExtensionActor(actor);
  if (!isUuid(leaseId)) throw notFound('local browser lease not found');
  const waitMs = clampWaitMs(rawWaitMs);
  const deadline = Date.now() + waitMs;

  // Subscribe before reading PostgreSQL so a command enqueued or revocation committed
  // concurrently with our initial check coalesces into the dirty flag and never sleeps.
  const hub = getSignalHub(db);
  const sub = subscribeLocalBrowserLease(db, leaseId);
  const unsubRevoke = hub.subscribeViewerRevocation({ ownerId, extensionTokenId }, () =>
    sub.wake(),
  );

  let latestLease: LocalBrowserLeaseView | null = null;
  try {
    while (true) {
      const attempt = await withOwnerTransaction(db, ownerId, async (client) => {
        if (!(await isExtensionTokenActive(client, ownerId, extensionTokenId))) {
          throw unauthorized();
        }
        const lease = await selectLeaseById(client, ownerId, leaseId);
        if (!lease) throw notFound('local browser lease not found');
        if (lease.extension_token_id !== extensionTokenId) {
          throw forbidden('extension token does not own this lease', {
            reason: 'EXTENSION_TOKEN_LEASE_MISMATCH',
          });
        }
        if (lease.status === 'revoked' || lease.status === 'expired') {
          return { terminal: true as const, lease: toLeaseView(lease), command: null };
        }
        if (lease.is_expired) {
          const expired = await markLeaseExpiredIfPastDeadline(client, ownerId, leaseId);
          if (expired) {
            await notifyLocalBrowserLease(client, leaseId);
            if (expired.run_id) await notifyRunChanged(client, expired.run_id);
          }
          return {
            terminal: true as const,
            lease: toLeaseView(expired ?? lease),
            command: null,
          };
        }
        const claimed = await claimNextPendingCommand(client, ownerId, leaseId);
        if (claimed) {
          return {
            terminal: true as const,
            lease: toLeaseView(lease),
            command: toCommandView(claimed, lease),
          };
        }
        return { terminal: false as const, lease: toLeaseView(lease), command: null };
      });

      latestLease = attempt.lease;
      if (attempt.terminal) {
        return { command: attempt.command, lease: attempt.lease };
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0 || abortSignal.aborted) {
        return { command: null, lease: latestLease };
      }
      const stepMs = hub.isConnected()
        ? remainingMs
        : Math.min(remainingMs, DISCONNECTED_POLL_FALLBACK_MS);
      const outcome = await sub.wait(abortSignal, stepMs);
      if (outcome === 'aborted') {
        return { command: null, lease: latestLease };
      }
    }
  } finally {
    unsubRevoke();
    sub.close();
  }
}

export async function submitLocalBrowserCommandResult(
  pool: Pool | null,
  actor: Actor,
  leaseId: string,
  commandId: string,
  rawInput: unknown,
): Promise<LocalBrowserCommandResultAck> {
  const db = requirePool(pool);
  const { ownerId, extensionTokenId } = requireExtensionActor(actor);
  if (!isUuid(leaseId) || !isUuid(commandId)) {
    throw notFound('local browser command not found');
  }
  const parsed = LocalBrowserCommandResultSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw validationError(parsed.error.issues[0]?.message ?? 'invalid command result payload');
  }

  try {
    return await withOwnerTransaction(db, ownerId, async (client) => {
      const lease = await selectLeaseById(client, ownerId, leaseId, 'share');
      if (!lease) throw notFound('local browser lease not found');
      if (lease.extension_token_id !== extensionTokenId) {
        throw forbidden('extension token does not own this lease', {
          reason: 'EXTENSION_TOKEN_LEASE_MISMATCH',
        });
      }
      const cmd = await selectCommandById(client, ownerId, leaseId, commandId, true);
      if (!cmd) throw notFound('local browser command not found');
      if (cmd.status !== 'claimed') {
        throw stateConflict('command is not in claimed state', { status: cmd.status });
      }

      if (parsed.data.status === 'completed') {
        const { sanitizedResult, ephemeralImage } = stripLocalBrowserResultScreenshot(
          parsed.data.result,
        );
        // Defense-in-depth invariant: raw screenshot bytes must never touch PostgreSQL.
        if ('screenshot' in sanitizedResult || 'screenshot_media_type' in sanitizedResult) {
          throw new ApplicationError(500, 'INTERNAL_ERROR', 'screenshot strip invariant failed');
        }
        const pendingAction = extractPendingAction(parsed.data);
        const updated = await completeClaimedCommand(client, {
          ownerId,
          leaseId,
          commandId,
          sanitizedResult,
          pendingAction,
        });
        if (!updated) throw stateConflict('command is no longer in claimed state');
        if (ephemeralImage) {
          onAfterCommit(client, () => {
            storeEphemeralLocalBrowserScreenshot(cmd.invocation_id, ephemeralImage);
          });
        }
        await notifyLocalBrowserLease(client, leaseId);
        if (lease.run_id) await notifyRunChanged(client, lease.run_id);
        return {
          command_id: updated.id,
          status: 'completed' as const,
          pending_approval_id: updated.pending_approval_id,
        };
      }

      const updated = await failClaimedCommand(client, {
        ownerId,
        leaseId,
        commandId,
        errorCode: parsed.data.error_code,
        message: parsed.data.message,
      });
      if (!updated) throw stateConflict('command is no longer in claimed state');
      await notifyLocalBrowserLease(client, leaseId);
      if (lease.run_id) await notifyRunChanged(client, lease.run_id);
      return {
        command_id: updated.id,
        status: 'failed' as const,
        pending_approval_id: null,
      };
    });
  } catch (error) {
    if (error instanceof DatabaseError && error.code === '23505') {
      throw stateConflict('duplicate pending approval id');
    }
    throw error;
  }
}

export async function decideLocalBrowserApproval(
  pool: Pool | null,
  actor: Actor,
  leaseId: string,
  approvalId: string,
  rawInput: unknown,
): Promise<LocalBrowserApprovalDecided> {
  const db = requirePool(pool);
  if (!isUuid(leaseId) || !isUuid(approvalId)) {
    throw notFound('local browser approval not found');
  }
  const parsed = LocalBrowserApprovalDecisionSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw validationError(parsed.error.issues[0]?.message ?? 'invalid approval decision');
  }

  return withOwnerTransaction(db, actor.ownerId, async (client) => {
    const lease = await selectLeaseById(client, actor.ownerId, leaseId, 'share');
    if (!lease) throw notFound('local browser lease not found');
    assertLeaseActorAccess(actor, lease);
    if (lease.status !== 'open' && lease.status !== 'bound') {
      throw stateConflict('local browser lease is not active');
    }
    if (lease.is_expired) {
      throw stateConflict('local browser lease has expired');
    }

    const cmd = await selectCommandByApprovalId(client, actor.ownerId, leaseId, approvalId, true);
    if (!cmd || !cmd.pending_action) throw notFound('local browser approval not found');
    if (cmd.approval_status !== 'pending') {
      throw stateConflict('local browser approval has already been decided', {
        status: cmd.approval_status,
      });
    }
    if (!digestsEqual(cmd.pending_action.digest, parsed.data.digest)) {
      throw presentationMismatch('local browser approval digest mismatch');
    }
    const nextStatus = parsed.data.decision === 'approve' ? 'approved' : 'rejected';
    const updated = await decidePendingApproval(client, {
      ownerId: actor.ownerId,
      leaseId,
      commandId: cmd.id,
      status: nextStatus,
    });
    if (!updated || !updated.approval_decided_at) {
      throw stateConflict('local browser approval has already been decided');
    }
    await notifyLocalBrowserLease(client, leaseId);
    if (lease.run_id) await notifyRunChanged(client, lease.run_id);
    return {
      approval_id: approvalId,
      command_id: updated.id,
      status: nextStatus,
      decided_at: new Date(updated.approval_decided_at).toISOString(),
    };
  });
}

// ---------------------------------------------------------------------------
// Public cross-feature use cases consumed by P2-3 runtime/admit-message
// ---------------------------------------------------------------------------

export async function bindLeaseToRun(
  client: PoolClient,
  args: {
    ownerId: string;
    leaseId: string;
    runId: string;
    extensionTokenId?: string | null;
  },
): Promise<LocalBrowserLeaseView> {
  if (!isUuid(args.leaseId) || !isUuid(args.runId)) {
    throw validationError('invalid lease or run id');
  }
  const existing = await selectLeaseById(client, args.ownerId, args.leaseId, 'update');
  if (!existing) throw notFound('local browser lease not found');
  if (args.extensionTokenId && existing.extension_token_id !== args.extensionTokenId) {
    throw forbidden('extension token does not own this lease', {
      reason: 'EXTENSION_TOKEN_LEASE_MISMATCH',
    });
  }
  if (existing.status === 'bound' && existing.run_id === args.runId && !existing.is_expired) {
    return toLeaseView(existing);
  }
  if (existing.status !== 'open' || existing.run_id !== null) {
    throw stateConflict('local browser lease is already bound or inactive');
  }
  if (existing.is_expired) {
    await markLeaseExpiredIfPastDeadline(client, args.ownerId, args.leaseId);
    await notifyLocalBrowserLease(client, args.leaseId);
    throw stateConflict('local browser lease has expired');
  }
  try {
    const updated = await updateLeaseBoundToRun(client, args.ownerId, args.leaseId, args.runId);
    await notifyLocalBrowserLease(client, args.leaseId);
    return toLeaseView(updated);
  } catch (error) {
    if (error instanceof DatabaseError && error.code === '23505') {
      throw stateConflict('run is already bound to a local browser lease');
    }
    throw error;
  }
}

export interface EnqueuedLocalBrowserCommand {
  id: string;
  leaseId: string;
  runId: string;
  invocationId: string;
  status: LocalBrowserCommandRow['status'];
  createdAt: string;
}

export async function enqueueLocalBrowserCommand(
  pool: Pool,
  args: {
    ownerId: string;
    leaseId: string;
    runId: string;
    invocationId: string;
    action: LocalBrowserCommandAction;
  },
): Promise<EnqueuedLocalBrowserCommand> {
  if (!isUuid(args.leaseId) || !isUuid(args.runId) || !isUuid(args.invocationId)) {
    throw validationError('invalid local browser command identifiers');
  }
  const parsedAction = LocalBrowserCommandActionSchema.safeParse(args.action);
  if (!parsedAction.success) {
    throw validationError(parsedAction.error.issues[0]?.message ?? 'invalid local browser action');
  }
  return withOwnerTransaction(pool, args.ownerId, async (client) => {
    const lease = await selectLeaseById(client, args.ownerId, args.leaseId, 'update');
    if (!lease) throw notFound('local browser lease not found');
    if (lease.status !== 'bound' || lease.run_id !== args.runId) {
      throw stateConflict('local browser lease is not bound to this run');
    }
    if (lease.is_expired) {
      await markLeaseExpiredIfPastDeadline(client, args.ownerId, args.leaseId);
      await notifyLocalBrowserLease(client, args.leaseId);
      throw stateConflict('local browser lease has expired');
    }
    const { row, inserted } = await insertCommand(client, {
      leaseId: args.leaseId,
      ownerId: args.ownerId,
      runId: args.runId,
      invocationId: args.invocationId,
      action: parsedAction.data,
    });
    if (row.lease_id !== args.leaseId || row.run_id !== args.runId) {
      throw stateConflict('invocation_id is already bound to a different command');
    }
    if (inserted) {
      await notifyLocalBrowserLease(client, args.leaseId);
    }
    return {
      id: row.id,
      leaseId: row.lease_id,
      runId: row.run_id,
      invocationId: row.invocation_id,
      status: row.status,
      createdAt: new Date(row.created_at).toISOString(),
    };
  });
}

export type LocalBrowserCommandAwaitOutcome =
  | {
      outcome: 'completed';
      result: Record<string, unknown>;
      pendingApprovalId: string | null;
      pendingAction: LocalBrowserPendingAction | null;
      approvalStatus: 'pending' | 'approved' | 'rejected' | null;
    }
  | {
      outcome: 'failed';
      errorCode: string;
      message: string | null;
    }
  | {
      outcome: 'cancelled';
      errorCode: string;
    }
  | {
      /** Command was already claimed by the extension before timeout/revocation/abort; never resend. */
      outcome: 'unknown';
      reason: 'lease_revoked' | 'lease_expired' | 'timeout' | 'aborted';
    };

function mapTerminalCommand(cmd: LocalBrowserCommandRow): LocalBrowserCommandAwaitOutcome | null {
  if (cmd.status === 'completed') {
    return {
      outcome: 'completed',
      result: cmd.result ?? {},
      pendingApprovalId: cmd.pending_approval_id,
      pendingAction: cmd.pending_action,
      approvalStatus: cmd.approval_status,
    };
  }
  if (cmd.status === 'failed') {
    const rawMsg = cmd.result && typeof cmd.result.message === 'string' ? cmd.result.message : null;
    return {
      outcome: 'failed',
      errorCode: cmd.error_code ?? 'ACTION_FAILED',
      message: rawMsg,
    };
  }
  if (cmd.status === 'cancelled') {
    return {
      outcome: 'cancelled',
      errorCode: cmd.error_code ?? 'LEASE_REVOKED',
    };
  }
  return null;
}

export async function awaitLocalBrowserCommandResult(
  pool: Pool,
  args: {
    ownerId: string;
    leaseId: string;
    commandId: string;
    timeoutMs: number;
    signal?: AbortSignal;
  },
): Promise<LocalBrowserCommandAwaitOutcome> {
  const deadline = Date.now() + Math.max(0, Math.trunc(args.timeoutMs));
  const hub = getSignalHub(pool);
  const sub = subscribeLocalBrowserLease(pool, args.leaseId);
  const localAbort = new AbortController();
  const waitSignal = args.signal
    ? AbortSignal.any([args.signal, localAbort.signal])
    : localAbort.signal;

  try {
    while (true) {
      const snapshot = await withOwnerRead(pool, args.ownerId, async (client) => {
        const lease = await selectLeaseById(client, args.ownerId, args.leaseId);
        const cmd = await selectCommandById(client, args.ownerId, args.leaseId, args.commandId);
        return { lease, cmd };
      });

      if (!snapshot.cmd) {
        return { outcome: 'cancelled', errorCode: 'COMMAND_NOT_FOUND' };
      }
      const terminal = mapTerminalCommand(snapshot.cmd);
      if (terminal) return terminal;

      const lease = snapshot.lease;
      const leaseExpired = !lease || lease.status === 'expired' || lease.is_expired === true;
      const leaseRevoked = lease?.status === 'revoked';

      if (leaseRevoked || leaseExpired) {
        // Persist expiration if needed and cancel only if still unclaimed; never re-dispatch claimed work.
        return await withOwnerTransaction(pool, args.ownerId, async (client) => {
          if (leaseExpired && lease && (lease.status === 'open' || lease.status === 'bound')) {
            await markLeaseExpiredIfPastDeadline(client, args.ownerId, args.leaseId);
            await notifyLocalBrowserLease(client, args.leaseId);
          }
          const latest = await selectCommandById(
            client,
            args.ownerId,
            args.leaseId,
            args.commandId,
            true,
          );
          if (!latest) return { outcome: 'cancelled', errorCode: 'COMMAND_NOT_FOUND' };
          const settled = mapTerminalCommand(latest);
          if (settled) return settled;
          if (latest.status === 'pending') {
            const errorCode = leaseRevoked ? 'LEASE_REVOKED' : 'LEASE_EXPIRED';
            await cancelPendingCommand(client, {
              ownerId: args.ownerId,
              leaseId: args.leaseId,
              commandId: args.commandId,
              errorCode,
            });
            return { outcome: 'cancelled', errorCode };
          }
          return {
            outcome: 'unknown',
            reason: leaseRevoked ? 'lease_revoked' : 'lease_expired',
          };
        });
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0 || waitSignal.aborted) {
        const aborted = Boolean(args.signal?.aborted);
        return await withOwnerTransaction(pool, args.ownerId, async (client) => {
          const latest = await selectCommandById(
            client,
            args.ownerId,
            args.leaseId,
            args.commandId,
            true,
          );
          if (!latest) return { outcome: 'cancelled', errorCode: 'COMMAND_NOT_FOUND' };
          const settled = mapTerminalCommand(latest);
          if (settled) return settled;
          if (latest.status === 'pending') {
            const errorCode = aborted ? 'CANCELLED' : 'TIMEOUT';
            await cancelPendingCommand(client, {
              ownerId: args.ownerId,
              leaseId: args.leaseId,
              commandId: args.commandId,
              errorCode,
            });
            await notifyLocalBrowserLease(client, args.leaseId);
            return { outcome: 'cancelled', errorCode };
          }
          return { outcome: 'unknown', reason: aborted ? 'aborted' : 'timeout' };
        });
      }

      const stepMs = hub.isConnected()
        ? remainingMs
        : Math.min(remainingMs, DISCONNECTED_POLL_FALLBACK_MS);
      await sub.wait(waitSignal, stepMs);
    }
  } finally {
    localAbort.abort();
    sub.close();
  }
}

export interface LocalBrowserApprovalDecisionView {
  approvalId: string;
  commandId: string;
  leaseId: string;
  runId: string;
  pendingAction: LocalBrowserPendingAction;
  status: 'pending' | 'approved' | 'rejected';
  decidedAt: string | null;
}

export async function readLocalBrowserApprovalDecision(
  db: Pool | PoolClient,
  args: { ownerId: string; leaseId: string; approvalId: string },
): Promise<LocalBrowserApprovalDecisionView | null> {
  if (!isUuid(args.leaseId) || !isUuid(args.approvalId)) return null;
  const query = async (client: PoolClient) => {
    const cmd = await selectCommandByApprovalId(
      client,
      args.ownerId,
      args.leaseId,
      args.approvalId,
    );
    if (!cmd || !cmd.pending_approval_id || !cmd.pending_action || !cmd.approval_status) {
      return null;
    }
    return {
      approvalId: cmd.pending_approval_id,
      commandId: cmd.id,
      leaseId: cmd.lease_id,
      runId: cmd.run_id,
      pendingAction: cmd.pending_action,
      status: cmd.approval_status,
      decidedAt: cmd.approval_decided_at ? new Date(cmd.approval_decided_at).toISOString() : null,
    };
  };
  return 'release' in db ? query(db) : withOwnerRead(db, args.ownerId, query);
}

export async function isExtensionTokenBoundLeaseRun(
  db: Pool | PoolClient,
  args: { ownerId: string; runId: string; extensionTokenId: string },
): Promise<boolean> {
  if (!isUuid(args.runId) || !isUuid(args.extensionTokenId)) return false;
  const query = (client: PoolClient) =>
    existsExtensionTokenBoundLeaseRun(client, args.ownerId, args.runId, args.extensionTokenId);
  return 'release' in db ? query(db) : withOwnerRead(db, args.ownerId, query);
}

export async function isLeaseBoundAndActiveForRun(
  db: Pool | PoolClient,
  args: { ownerId: string; leaseId: string; runId: string },
): Promise<boolean> {
  if (!isUuid(args.leaseId) || !isUuid(args.runId)) return false;
  const query = async (client: PoolClient) => {
    const lease = await selectLeaseById(client, args.ownerId, args.leaseId);
    return Boolean(
      lease && lease.status === 'bound' && lease.run_id === args.runId && !lease.is_expired,
    );
  };
  return 'release' in db ? query(db) : withOwnerRead(db, args.ownerId, query);
}

export async function revokeLeaseForRun(
  db: Pool | PoolClient,
  args: { ownerId: string; runId: string; reason?: string },
): Promise<LocalBrowserLeaseView | null> {
  if (!isUuid(args.runId)) return null;
  const work = async (client: PoolClient) => {
    const lease = await selectActiveLeaseByRunId(client, args.ownerId, args.runId, true);
    if (!lease) return null;
    if (lease.status === 'revoked') return toLeaseView(lease);
    const updated = await updateLeaseRevoked(
      client,
      args.ownerId,
      lease.id,
      args.reason ?? 'run_ended',
    );
    await notifyLocalBrowserLease(client, lease.id);
    await notifyRunChanged(client, args.runId);
    return toLeaseView(updated);
  };
  return 'release' in db ? work(db) : withOwnerTransaction(db, args.ownerId, work);
}
