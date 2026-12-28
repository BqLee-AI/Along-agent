import { presentationMismatch, stateConflict } from '../../../platform/errors.js';

export interface ReplayableDecisionRow {
  target_approval_id: string;
  action: string;
  request_hash: string;
}

/** Ensures a replayed idempotency key matches the exact original approval target, action, and request hash. */
export function assertDecisionReplayMatch(
  prior: ReplayableDecisionRow | undefined | null,
  expected: ReplayableDecisionRow,
  conflictMessage: string,
): asserts prior is ReplayableDecisionRow {
  if (
    !prior ||
    prior.target_approval_id !== expected.target_approval_id ||
    prior.action !== expected.action ||
    prior.request_hash !== expected.request_hash
  ) {
    throw stateConflict(conflictMessage);
  }
}

/** Verifies the client-submitted frozen presentation hash (and optional seen content / version). */
export function assertPresentationMatch(options: {
  expectedHash: string;
  submittedHash: string | undefined;
  expectedSeenContent?: string;
  submittedSeenContent?: string;
  expectedVersion?: string;
  submittedVersion?: string;
}): void {
  if (options.submittedHash !== options.expectedHash) throw presentationMismatch();
  if (
    options.expectedVersion !== undefined &&
    options.submittedVersion !== options.expectedVersion
  ) {
    throw presentationMismatch();
  }
  if (
    options.expectedSeenContent !== undefined &&
    options.submittedSeenContent !== options.expectedSeenContent
  ) {
    throw presentationMismatch();
  }
}
