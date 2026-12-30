import type { PoolClient } from 'pg';
import {
  decodeChatMessage,
  GoalResultSchema,
  workspaceGrantSchema,
  type GoalResult,
  type WorkspaceGrant,
} from '@along/contracts';
import type { TimeContext } from '../../../features/time/public.js';
import { canResolveReminderCancellation, type ToolContext } from '../../tools/contracts.js';
import {
  readInvocationSnapshots,
  type InvocationSnapshot,
} from '../../tools/invocations/invocations.js';
import { readRunInvocationStates } from '../../tools/invocations/run-state.js';
import { stateConflict } from '../../../platform/errors.js';
import {
  readShownCancellationCandidates,
  type CancellationCandidate,
} from '../../tools/reminders/reminder-cancel-scope.js';

type Binding = { ownerId: string; conversationId: string };
type Frozen = {
  authorization_revision?: 'delegation/1';
  anchorReceivedAtUtc?: string;
  receivedAtUtc?: string;
  confirmedTimezone?: string | null;
  foldChoice?: 'first' | 'second' | 'none';
  reminderDateSource?: { inputMessageId?: string };
  workspaceGrants?: WorkspaceGrant[];
  createdArtifactReadRevision?: 'owner-created/1';
  trustedExecutionContext?: { continuation?: { run_id: string } | null };
};
type ContinuationKind = 'target_selection' | 'destination' | 'time' | 'timezone';

export interface TargetContinuation {
  continuation: {
    run_id: string;
    invocation_id: string | null;
    original_input_message_id: string;
    original_text: string;
    goal_result: GoalResult;
    receipts: InvocationSnapshot[];
    source_result: InvocationSnapshot | null;
  };
  anchor: string | undefined;
  workspaceGrants?: WorkspaceGrant[];
  workspaceCreateAllowed: boolean;
  createdArtifactReadAllowed: boolean;
}

interface ContinuationCapabilityGates {
  allowWorkspace: boolean;
  allowReminderCancel: boolean;
  allowReminderCreate: boolean;
  recurringTools?: readonly string[];
  currentWorkspaceGrants?: readonly WorkspaceGrant[];
}

function hasWorkspaceScope(
  run: { tools_allowlist: string[]; frozen_context: Frozen },
  ownerId: string,
): boolean {
  const grants = workspaceGrantSchema.array().safeParse(run.frozen_context?.workspaceGrants);
  return (
    run.tools_allowlist.includes('workspace_read') &&
    grants.success &&
    grants.data.length > 0 &&
    grants.data.every((grant) => grant.owner_id === ownerId)
  );
}

function sameWorkspaceRegistration(
  prior: WorkspaceGrant,
  current: WorkspaceGrant,
  ownerId: string,
): boolean {
  return (
    prior.owner_id === ownerId &&
    current.owner_id === ownerId &&
    current.workspace_id === prior.workspace_id &&
    current.registration_digest === prior.registration_digest &&
    current.root_identity === prior.root_identity
  );
}

function hasValidWorkspaceIntersection(
  run: { tools_allowlist: string[]; frozen_context: Frozen },
  ownerId: string,
  currentWorkspaceGrants?: readonly WorkspaceGrant[],
): boolean {
  if (!hasWorkspaceScope(run, ownerId)) return false;
  if (!currentWorkspaceGrants) return true;
  const grants = workspaceGrantSchema.array().safeParse(run.frozen_context?.workspaceGrants);
  if (!grants.success) return false;
  // Require exact registration identity match (digest + root_identity), not bare workspace_id,
  // so re-registering the same ID to a new root or wider paths cannot silently expand scope.
  return grants.data.some((prior) =>
    currentWorkspaceGrants.some((current) => sameWorkspaceRegistration(prior, current, ownerId)),
  );
}

function hasCancellationTargetEvidence(run: {
  cancellation_scope_candidates?: unknown;
  has_cancel_clarification?: boolean;
}): boolean {
  if (run.has_cancel_clarification) return true;
  if (!run.cancellation_scope_candidates || typeof run.cancellation_scope_candidates !== 'object')
    return false;
  const record = run.cancellation_scope_candidates as Record<string, unknown>;
  return typeof record.question === 'string' && record.question.length > 0;
}

// Bind a recurring clarification to the actual tool's accepted zero-effect
// receipt, not merely to the presence of an unrelated tool in the prior Bot.
// The model may identify a missing date/time before it has enough fields to
// call a strict command schema. In that case a typed terminal clarification in
// a genuinely recurring request is the source, rather than a tool receipt.
function recurringClarificationTools(text: string, granted: readonly string[]): string[] {
  const instruction = decodeChatMessage(text)?.instruction ?? text;
  const recurring =
    /每天|每周|每星期|每月|每个工作日|隔[日天周月]|重复提醒|整组|\b(?:daily|weekly|monthly|recurring|every|series)\b/iu.test(
      instruction,
    );
  if (!recurring) return [];
  if (/取消|停止|停用|跳过|\b(?:cancel|stop|skip)\b/iu.test(instruction))
    return granted.filter((tool) => tool === 'cancel_recurring_reminder');
  if (
    /修改|改期|改成|改为|暂停|恢复|\b(?:change|pause|resume|update|replace|reschedule)\b/iu.test(
      instruction,
    )
  )
    return granted.filter((tool) => tool === 'update_recurring_reminder');
  return granted.filter((tool) => tool === 'create_recurring_reminder');
}

const RECURRING_CLARIFICATION_TOOLS_SQL = `ARRAY(
  SELECT DISTINCT i.tool_id FROM tool_invocations i
  WHERE i.owner_id=r.owner_id AND i.conversation_id=r.conversation_id AND i.run_id=r.id
    AND i.tool_id IN ('create_recurring_reminder','update_recurring_reminder','cancel_recurring_reminder')
    AND i.state='completed'
    AND (
      (i.outcome_kind='clarification' AND i.accepted_result->'result'->>'text'=r.goal_result->'clarification'->>'question')
      OR (i.outcome_kind='time_error' AND r.goal_result->'clarification'->>'kind' IN ('time','timezone'))
    )
)`;

const CANCEL_CLARIFICATION_EXISTS_SQL = `EXISTS (
  SELECT 1 FROM tool_invocations i
  WHERE i.owner_id = r.owner_id
    AND i.conversation_id = r.conversation_id
    AND i.run_id = r.id
    AND i.tool_id = 'cancel_reminder'
    AND i.state = 'completed'
    AND i.outcome_kind = 'clarification'
    AND i.accepted_result->>'status' = 'ok'
    AND i.accepted_result->'result'->>'kind' = 'clarify'
    AND i.accepted_result->'result'->>'reason' = 'TARGET_SCOPE_UNCLEAR'
    AND (
      i.accepted_result->'result'->>'text' = r.goal_result->'clarification'->>'question'
      OR i.accepted_result->'result'->>'text' = r.goal_result->>'answer'
    )
)`;

/**
 * Shared eligibility predicate for both the target predecessor check and the
 * unanswered-candidate uniqueness filter so the two paths can never diverge.
 */
function isEligibleContinuationCandidate(
  candidate: {
    tools_allowlist: string[];
    frozen_context: Frozen;
    cancellation_scope_candidates?: unknown;
    has_cancel_clarification?: boolean;
    recurring_clarification_tools?: string[];
    input_text?: string;
  },
  kind: ContinuationKind,
  ownerId: string,
  gates: ContinuationCapabilityGates,
): boolean {
  const ws =
    gates.allowWorkspace &&
    hasValidWorkspaceIntersection(candidate, ownerId, gates.currentWorkspaceGrants);
  const reminderCancel =
    gates.allowReminderCancel && canResolveReminderCancellation(candidate.tools_allowlist);
  const reminderCreate =
    gates.allowReminderCreate && candidate.tools_allowlist.includes('create_reminder');
  const recurringGap = candidate.recurring_clarification_tools?.length
    ? candidate.recurring_clarification_tools
    : candidate.has_cancel_clarification
      ? []
      : recurringClarificationTools(candidate.input_text ?? '', candidate.tools_allowlist);
  const recurring = recurringGap.some((tool) => gates.recurringTools?.includes(tool));
  if (candidate.recurring_clarification_tools?.length && kind !== 'destination') return recurring;
  if (recurring && kind !== 'destination') return true;
  if (kind === 'destination') return ws;
  if (kind === 'target_selection') {
    // Persisted cancellation-target evidence proves this gap belongs to reminder
    // cancellation; a workspace-only current Bot must not consume it.
    if (hasCancellationTargetEvidence(candidate)) return reminderCancel;
    return ws || reminderCancel;
  }
  return reminderCancel || reminderCreate;
}

type PredecessorBinding = Binding & { inputMessageId: string; sourceRunId: string };
type TargetContinuationOptions = {
  timeContext: TimeContext;
  kind?: ContinuationKind | readonly ContinuationKind[];
  sourceInvocationId?: string;
  /** A minimal-privilege Bot can continue only gaps within its current grants. */
  capabilities?: {
    workspace?: boolean;
    reminderCancel?: boolean;
    reminderCreate?: boolean;
    recurringTools?: readonly string[];
    currentWorkspaceGrants?: readonly WorkspaceGrant[];
  };
};
type ReceiptRun = { frozen_context: Frozen; tools_allowlist: string[] };
type Predecessor = ReceiptRun & {
  id: string;
  status: string;
  input_message_id: string;
  goal_result: unknown;
  cancellation_scope_candidates: unknown;
  has_cancel_clarification: boolean;
  recurring_clarification_tools: string[];
  input_text: string;
};

async function readPredecessor(client: PoolClient, binding: PredecessorBinding) {
  const { rows } = await client.query<Predecessor>(
    `WITH previous AS (
      SELECT id,content FROM messages WHERE owner_id=$1 AND conversation_id=$2 AND role='user' AND id<>$3
      ORDER BY created_at DESC,id DESC LIMIT 1
    ) SELECT r.id,r.status,r.input_message_id,r.goal_result,r.frozen_context,r.tools_allowlist,r.cancellation_scope_candidates,
      ${CANCEL_CLARIFICATION_EXISTS_SQL} AS has_cancel_clarification,
      ${RECURRING_CLARIFICATION_TOOLS_SQL} AS recurring_clarification_tools,p.content AS input_text
      FROM previous p JOIN agent_runs r ON r.input_message_id=p.id
      WHERE r.owner_id=$1 AND r.conversation_id=$2`,
    [binding.ownerId, binding.conversationId, binding.inputMessageId],
  );
  return rows.length === 1 ? rows[0] : undefined;
}

// The caller holds the conversation admission lock. Reuse the immutable predecessor
// only within this admission; each capability set still checks its own uniqueness.
export function createTargetContinuationResolver(client: PoolClient, binding: PredecessorBinding) {
  let predecessor: Promise<Predecessor | undefined> | undefined;
  return async (options: TargetContinuationOptions): Promise<TargetContinuation | null> => {
    const run = await (predecessor ??= readPredecessor(client, binding));
    if (!run || run.id !== binding.sourceRunId) return null;
    return acceptTargetContinuation(client, binding, run, options);
  };
}

async function acceptTargetContinuation(
  client: PoolClient,
  binding: PredecessorBinding,
  run: Predecessor,
  input: TargetContinuationOptions,
): Promise<TargetContinuation | null> {
  const goal = GoalResultSchema.safeParse(run.goal_result);
  const kind = goal.success ? goal.data.clarification?.kind : undefined;
  const requested = input.kind ?? 'target_selection';
  if (!kind || (typeof requested === 'string' ? kind !== requested : !requested.includes(kind)))
    return null;
  const gates: ContinuationCapabilityGates = {
    allowWorkspace: input.capabilities?.workspace ?? true,
    allowReminderCancel: input.capabilities?.reminderCancel ?? true,
    allowReminderCreate: input.capabilities?.reminderCreate ?? true,
    recurringTools: input.capabilities?.recurringTools,
    currentWorkspaceGrants: input.capabilities?.currentWorkspaceGrants,
  };
  const workspaceScope = hasWorkspaceScope(run, binding.ownerId);
  const eligible = isEligibleContinuationCandidate(run, kind, binding.ownerId, gates);
  if (
    run.status !== 'done' ||
    run.frozen_context?.authorization_revision !== 'delegation/1' ||
    !eligible ||
    !goal.success ||
    !['blocked', 'partial'].includes(goal.data.status)
  )
    return null;
  // Do not promote private or isolated web content into trusted continuation facts.
  const isolatedRun = await client.query(
    `SELECT 1 FROM tool_invocations WHERE owner_id=$1 AND conversation_id=$2 AND run_id=$3
     AND ((tool_id='feishu_docx_read' AND state='completed' AND outcome_kind='success')
       OR tool_id IN ('browser_search_public_web','browser_research_public_web')) LIMIT 1`,
    [binding.ownerId, binding.conversationId, run.id],
  );
  if (isolatedRun.rowCount) return null;
  const candidates = await client.query<{
    id: string;
    frozen_context: Frozen;
    tools_allowlist: string[];
    cancellation_scope_candidates: unknown;
    has_cancel_clarification: boolean;
    recurring_clarification_tools: string[];
    input_text: string;
    kind: ContinuationKind;
  }>(
    `SELECT r.id,r.frozen_context,r.tools_allowlist,r.cancellation_scope_candidates,
      ${CANCEL_CLARIFICATION_EXISTS_SQL} AS has_cancel_clarification,
      ${RECURRING_CLARIFICATION_TOOLS_SQL} AS recurring_clarification_tools,
      r.goal_result->'clarification'->>'kind' AS kind,m.content AS input_text
    FROM agent_runs r
    JOIN messages m ON m.id=r.input_message_id AND m.owner_id=r.owner_id AND m.conversation_id=r.conversation_id AND m.role='user'
    WHERE r.owner_id=$1 AND r.conversation_id=$2 AND r.status='done'
      AND r.frozen_context->>'authorization_revision'='delegation/1'
      AND r.goal_result->>'status' IN ('blocked','partial')
      AND r.goal_result->'clarification'->>'kind' = ANY($3::text[])
      AND NOT EXISTS (SELECT 1 FROM tool_invocations i WHERE i.run_id=r.id
        AND i.tool_id IN ('browser_search_public_web','browser_research_public_web'))
      AND NOT EXISTS (SELECT 1 FROM agent_runs n WHERE n.owner_id=$1 AND n.conversation_id=$2
        AND (n.frozen_context->'trustedExecutionContext'->'continuation'->>'run_id'=r.id::text
          OR n.frozen_context->'reminderDateSource'->>'sourceRunId'=r.id::text))`,
    [
      binding.ownerId,
      binding.conversationId,
      kind === 'target_selection' || kind === 'destination'
        ? ['target_selection', 'destination']
        : [kind],
    ],
  );
  const eligibleCandidates = candidates.rows.filter((candidate) =>
    isEligibleContinuationCandidate(candidate, candidate.kind, binding.ownerId, gates),
  );
  if (eligibleCandidates.length !== 1 || eligibleCandidates[0]!.id !== run.id) return null;
  const previousContinuation = run.frozen_context.trustedExecutionContext?.continuation;
  const originalId =
    previousContinuation && 'original_input_message_id' in previousContinuation
      ? String(previousContinuation.original_input_message_id)
      : (run.frozen_context.reminderDateSource?.inputMessageId ??
        (workspaceScope ? run.input_message_id : undefined));
  if (!originalId) return null;
  const original = (
    await client.query<{ content: string }>(
      `SELECT content FROM messages WHERE id=$1 AND owner_id=$2 AND conversation_id=$3 AND role='user'`,
      [originalId, binding.ownerId, binding.conversationId],
    )
  ).rows[0];
  if (!original) return null;
  const achieved = new Set(
    goal.data.outcomes.filter((o) => o.status === 'achieved').flatMap((o) => o.receipt_refs),
  );
  const refs = [...new Set(goal.data.outcomes.flatMap((o) => o.receipt_refs))];
  const snapshots = await walkContinuationReceipts(
    client,
    binding,
    run.id,
    refs,
    input.timeContext,
    run,
  );
  const receipts = snapshots.filter(
    (snapshot) =>
      achieved.has(snapshot.invocation_id) ||
      (snapshot.tool_id === 'cancel_reminder' &&
        snapshot.result.status === 'ok' &&
        snapshot.result.result.kind === 'reminder_cancelled'),
  );
  const sourceResult = input.sourceInvocationId
    ? (snapshots.find((receipt) => receipt.invocation_id === input.sourceInvocationId) ??
      (
        await walkContinuationReceipts(
          client,
          binding,
          run.id,
          [input.sourceInvocationId],
          input.timeContext,
          run,
        )
      )[0] ??
      null)
    : null;
  return {
    continuation: {
      run_id: run.id,
      invocation_id: input.sourceInvocationId ?? null,
      original_input_message_id: originalId,
      original_text: original.content,
      goal_result: goal.data,
      receipts,
      source_result: sourceResult,
    },
    anchor: run.frozen_context.anchorReceivedAtUtc,
    ...(workspaceScope ? { workspaceGrants: run.frozen_context.workspaceGrants! } : {}),
    workspaceCreateAllowed: run.tools_allowlist.includes('workspace_create'),
    createdArtifactReadAllowed:
      run.frozen_context.createdArtifactReadRevision === 'owner-created/1',
  };
}

// Read only the admitted user input and server-frozen predecessor, never a
// model-provided quote. The predecessor text does not itself select a target.
export async function readCancellationScopeInput(
  client: PoolClient,
  binding: Binding & { runId: string },
): Promise<{
  current: string;
  original: string | null;
  revision: string | null;
  shownCandidates: CancellationCandidate[];
  recurringTools: string[];
}> {
  const row = (
    await client.query<{
      current: string;
      original: string | null;
      revision: string | null;
      goal: unknown;
      snapshot_original: string | null;
      snapshot_question: string | null;
      recurring_tools: string[] | null;
      prior_tools: string[] | null;
    }>(
      `SELECT m.content AS current,
        r.frozen_context->'trustedExecutionContext'->'continuation'->>'original_text' AS original,
        r.frozen_context->>'cancellationScopeRevision' AS revision,
        r.frozen_context->'trustedExecutionContext'->'continuation'->'goal_result' AS goal,
        source.cancellation_scope_candidates->>'original' AS snapshot_original,
        source.cancellation_scope_candidates->>'question' AS snapshot_question,
        (SELECT ${RECURRING_CLARIFICATION_TOOLS_SQL} FROM agent_runs r WHERE r.id=source.id) AS recurring_tools,
        source.tools_allowlist AS prior_tools
       FROM agent_runs r JOIN messages m ON m.id=r.input_message_id
       LEFT JOIN agent_runs source ON source.id::text=r.frozen_context->'trustedExecutionContext'->'continuation'->>'run_id'
         AND source.owner_id=r.owner_id AND source.conversation_id=r.conversation_id
       WHERE r.id=$1 AND r.owner_id=$2 AND r.conversation_id=$3
         AND m.owner_id=$2 AND m.conversation_id=$3 AND m.role='user'`,
      [binding.runId, binding.ownerId, binding.conversationId],
    )
  ).rows[0];
  if (!row) throw stateConflict('cancellation input missing');
  const goal = GoalResultSchema.safeParse(row.goal);
  const shownCandidates =
    row.original &&
    row.original === row.snapshot_original &&
    row.snapshot_question &&
    goal.success &&
    goal.data.clarification?.kind === 'target_selection' &&
    goal.data.answer === row.snapshot_question
      ? readShownCancellationCandidates(row.snapshot_question)
      : [];
  return {
    current: row.current,
    original: row.original,
    revision: row.revision,
    shownCandidates,
    recurringTools: row.recurring_tools?.length
      ? row.recurring_tools
      : shownCandidates.length === 0 && goal.success && goal.data.clarification && row.original
        ? recurringClarificationTools(row.original, row.prior_tools ?? [])
        : [],
  };
}

// Walk only the frozen, already-admitted predecessor chain. Historical receipts
// remain historical facts and are never supplied as this Run's observations.
export function readContinuationReceipts(
  client: PoolClient,
  binding: Binding,
  runId: string,
  refs: readonly string[],
  timeContext: TimeContext,
): Promise<InvocationSnapshot[]> {
  return walkContinuationReceipts(client, binding, runId, refs, timeContext);
}

async function walkContinuationReceipts(
  client: PoolClient,
  binding: Binding,
  runId: string,
  refs: readonly string[],
  timeContext: TimeContext,
  predecessor?: Predecessor,
): Promise<InvocationSnapshot[]> {
  if (refs.length > 4096) throw stateConflict('too many continuation receipts');
  const remaining = new Set(refs);
  const receipts: InvocationSnapshot[] = [];
  const visited = new Set<string>();
  let current: string | undefined = runId;
  while (current && remaining.size) {
    if (visited.has(current)) throw stateConflict('invalid continuation chain');
    visited.add(current);
    const row: ReceiptRun | undefined =
      predecessor?.id === current
        ? predecessor
        : (
            await client.query<ReceiptRun>(
              `SELECT frozen_context,tools_allowlist FROM agent_runs WHERE id=$1 AND owner_id=$2 AND conversation_id=$3`,
              [current, binding.ownerId, binding.conversationId],
            )
          ).rows[0];
    if (!row || row.frozen_context?.authorization_revision !== 'delegation/1')
      throw stateConflict('invalid continuation receipt source');
    const matching = (await readRunInvocationStates(client, { ...binding, runId: current })).filter(
      (r) => remaining.has(r.invocation_id),
    );
    if (
      matching.some(
        (r) =>
          r.tool_id === 'feishu_docx_read' ||
          r.tool_id === 'browser_search_public_web' ||
          r.tool_id === 'browser_research_public_web',
      )
    )
      throw stateConflict('isolated source receipts cannot be inherited');
    const own = matching.map((r) => r.invocation_id);
    if (own.length) {
      const f = row.frozen_context;
      const ctx: ToolContext = {
        ...binding,
        runId: current,
        attemptId: '',
        requestId: '',
        allowlist: row.tools_allowlist,
        authorizationRevision: 'delegation/1',
        ...(f.workspaceGrants ? { workspaceGrants: f.workspaceGrants } : {}),
        confirmedTimezone: f.confirmedTimezone ?? null,
        anchorReceivedAtUtc: f.anchorReceivedAtUtc ?? '',
        receivedAtUtc: f.receivedAtUtc ?? '',
        foldChoice: f.foldChoice ?? 'none',
        timeContext,
      };
      const found = await readInvocationSnapshots(client, ctx, own);
      if (found.some((r) => r.result.status !== 'ok'))
        throw stateConflict('continuation receipt unsuccessful');
      for (const receipt of found) {
        receipts.push(receipt);
        remaining.delete(receipt.invocation_id);
      }
    }
    current = row.frozen_context.trustedExecutionContext?.continuation?.run_id;
  }
  if (remaining.size) throw stateConflict('continuation receipt missing');
  return receipts;
}
