import type { PoolClient } from 'pg';
import {
  HarnessR3SnapshotSchema,
  type HarnessApprovalDecision,
  type HarnessR3Snapshot,
} from '../../platform/harness-contracts';
import { stateConflict } from '../../platform/errors.js';
import {
  readLatestRunSnapshotPayload,
  isActiveExecutionProfile,
} from '../../features/conversations/public.js';
import {
  readRunInvocationStates,
  type RunInvocationState,
} from '../tools/invocations/run-state.js';
import type { RunContext } from '../execution/contracts.js';
import { buildHarnessStart, readSnapshotObservations } from './context.js';
import { readRunApprovalDecision } from '../execution/load-approval-decision.js';
import { canonicalJson } from '../../platform/canonical-json.js';
import { validateR3SnapshotContext } from '../../features/conversations/public.js';

interface SnapshotState {
  readonly modelStarted: boolean;
  readonly cumulative: { iterations: number; tokens: number | null };
  readonly modelToolCount: number;
  readonly delivered: Set<string>;
  readonly latestModelMessage: unknown;
  readonly lastSnapshot: HarnessR3Snapshot | null;
}

export function createSnapshotValidator(context: RunContext, state: SnapshotState) {
  async function validateSnapshot(
    client: PoolClient,
    snapshot: HarnessR3Snapshot,
    states?: RunInvocationState[],
  ) {
    if (
      snapshot.usage.iterations !== state.cumulative.iterations ||
      snapshot.usage.tokens !== state.cumulative.tokens
    )
      throw stateConflict('snapshot usage must match accepted model steps');
    if (
      !isActiveExecutionProfile(context.executionProfile) ||
      canonicalJson(snapshot.context, 'invalid snapshot context') !==
        canonicalJson(context.r3Context, 'invalid snapshot context')
    )
      throw stateConflict('snapshot context differs from trusted execution view');
    await validateR3SnapshotContext(client, context, snapshot);
    if (new Set(snapshot.tool_refs).size !== snapshot.tool_refs.length)
      throw stateConflict('duplicate snapshot tool reference');
    states ??= await readRunInvocationStates(client, context);
    const accepted = states.filter((row) => row.state === 'completed');
    const acceptedById = new Map(accepted.map((row) => [row.invocation_id, row]));
    if (
      accepted.length !== states.length ||
      accepted.length !== snapshot.tool_refs.length ||
      snapshot.tool_refs.some(
        (id, index) =>
          acceptedById.get(id)?.call_key !== `harness/${index + 1}` || !state.delivered.has(id),
      )
    )
      throw stateConflict('snapshot must retain delivered Run invocations in slot order');
    const observations = await readSnapshotObservations(client, context, snapshot, {
      retainedUnits: snapshot.native_state.units,
    });
    if (
      snapshot.native_state.pending_model &&
      (state.modelToolCount !== state.delivered.size ||
        canonicalJson(snapshot.native_state.pending_model, 'invalid snapshot pending model') !==
          canonicalJson(state.latestModelMessage, 'invalid snapshot pending model'))
    )
      throw stateConflict('snapshot pending model differs from accepted response');
    const next = accepted.length + 1;
    if (snapshot.next_call_no !== next || snapshot.usage.iterations > context.maxIterations)
      throw stateConflict('snapshot usage or call counter conflict');
    const previous = await readLatestRunSnapshotPayload(client, context);
    const baseline = previous
      ? HarnessR3SnapshotSchema.parse(previous.payload)
      : state.lastSnapshot;
    if (
      baseline &&
      (snapshot.next_call_no < baseline.next_call_no ||
        snapshot.usage.iterations < baseline.usage.iterations ||
        (baseline.usage.tokens !== null &&
          snapshot.usage.tokens !== null &&
          snapshot.usage.tokens < baseline.usage.tokens))
    )
      throw stateConflict('snapshot cannot move backwards');
    if (
      baseline &&
      baseline.usage.iterations > 0 &&
      baseline.usage.tokens === null &&
      snapshot.usage.tokens !== null
    )
      throw stateConflict('unknown cumulative token usage must remain unknown');
    const pending = accepted.filter((row) => row.outcome_kind === 'approval_pending');
    const unresolved = [];
    for (const row of pending) {
      if (!row.approval_id) throw stateConflict('missing approval reference');
      if (
        (await readRunApprovalDecision(client, context, row.invocation_id, row.approval_id, row))
          .status === 'pending'
      )
        unresolved.push(row);
    }
    let waitingDecision: HarnessApprovalDecision | null = null;
    if (snapshot.waiting) {
      const { invocation_id, approval_id } = snapshot.waiting;
      const row = acceptedById.get(invocation_id);
      if (
        row?.outcome_kind !== 'approval_pending' ||
        row.approval_id !== approval_id ||
        !state.delivered.has(invocation_id)
      )
        throw stateConflict('snapshot waiting reference conflict');
      if (unresolved.some((pending) => pending.invocation_id !== invocation_id))
        throw stateConflict('snapshot omits unresolved approval');
      waitingDecision = await readRunApprovalDecision(
        client,
        context,
        invocation_id,
        approval_id,
        row,
      );
    } else if (unresolved.length) throw stateConflict('snapshot omits unresolved approval');
    buildHarnessStart(context, snapshot, observations, waitingDecision);
    return { states, observations };
  }
  return validateSnapshot;
}
