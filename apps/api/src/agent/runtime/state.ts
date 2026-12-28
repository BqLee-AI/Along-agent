import type { Pool, PoolClient } from 'pg';
import type {
  HarnessApprovalDecision,
  HarnessR3ContextStart,
} from '../../platform/harness-contracts';
import type { ConversationDeps, RunContext } from '../execution/contracts.js';
import type { LockedRun } from '../../features/conversations/public.js';
import type {
  InMemoryBrowserImagePart,
  InMemoryDesktopImagePart,
} from '../../features/model-providers/public.js';
import type { ModelDeltaBatcher } from './delta-batch.js';
import type { LoadedAttempt } from './load.js';
import { stateConflict } from '../../platform/errors.js';
import {
  hasBlockingInvocationFailure,
  type RunInvocationState,
} from '../tools/invocations/run-state.js';

export function assertActionsUnblocked(
  states: readonly RunInvocationState[],
  restoredInvocations: readonly string[] | undefined,
  replayInvocation?: string,
  batch?: ReadonlySet<string>,
): void {
  // A committed failure in this batch is consumed after the whole group drains.
  // Unknown effects and failures outside this reservation remain blocking.
  if (
    states.some(
      (row) =>
        hasBlockingInvocationFailure(row) &&
        !(
          row.outcome_kind === 'failed' &&
          row.state === 'completed' &&
          batch?.has(row.invocation_id)
        ),
    )
  )
    throw stateConflict('Run has unresolved tool effects');
  if (
    states.some(
      (row) =>
        row.outcome_kind === 'approval_pending' &&
        row.invocation_id !== replayInvocation &&
        !restoredInvocations?.includes(row.invocation_id),
    )
  )
    throw stateConflict('approval requires suspension before further actions');
}

export type AttemptGuard = <T>(
  action: (client: PoolClient, locked: LockedRun) => Promise<T>,
) => Promise<T>;

/** Exactly one mutable state object is shared by the synchronous attempt handlers. */
export interface AttemptState {
  stopped: boolean;
  correctingGoal: boolean;
  lastSnapshot: LoadedAttempt['snapshot'];
  delivered: Set<string>;
  cumulative: { iterations: number; tokens: number | null };
  modelStarted: boolean;
  latestModelMessage:
    | NonNullable<LoadedAttempt['snapshot']>['native_state']['pending_model']
    | null;
  modelToolCount: number;
  nextPermit: boolean;
  lastModelInputTokens: number | null;
  measuredForCompact: boolean;
  /** Single-turn redacted browser screenshot kept strictly in memory (never written to PG/snapshot v4). */
  ephemeralBrowserImage?: InMemoryBrowserImagePart | null;
  /** Latest-2 in-memory desktop observation screenshots (never persisted to PG or snapshot v4). */
  ephemeralDesktopImages?: InMemoryDesktopImagePart[];
  modelStream: {
    ref: string;
    batcher: ModelDeltaBatcher;
    pendingDelta: string | null;
    pulling: boolean;
  } | null;
}

export interface AttemptEnvironment {
  pool: Pool;
  deps: ConversationDeps;
  context: RunContext;
  initial: LoadedAttempt;
  state: AttemptState;
  tools: HarnessR3ContextStart['tools'];
  guarded: AttemptGuard;
  assertActionAuthority(client: PoolClient): Promise<void>;
  sessionSignal: AbortSignal;
  modelSignal: AbortSignal;
  modelController: AbortController;
}

export function approvalAuthorizesActions(decision: HarnessApprovalDecision | null): boolean {
  return (
    decision === null ||
    (decision.kind === 'task' ? decision.status === 'consumed' : decision.status === 'approved')
  );
}
