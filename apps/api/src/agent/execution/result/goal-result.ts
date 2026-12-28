import type { PoolClient } from 'pg';
import { GoalResultSchema, type GoalResult } from '@along/contracts';
import { HarnessToolResultSchema } from '../../../platform/harness-contracts';

export type ExternalActionProposalKind = 'email_send' | 'feishu_calendar_upsert';

const LOCAL_OBJECT_RE = /(?:提醒|任务|待办|笔记|备忘|清单|reminder|task|todo|note)/iu;
const ACTION_RULES: Record<
  ExternalActionProposalKind,
  { target: RegExp; exec: RegExp; omittedExec: RegExp; verb: RegExp; noun: RegExp }
> = {
  email_send: {
    target: /(?:邮件|回信|回复|草稿|email|reply)/iu,
    exec: /(?:发邮件|发送邮件|发信|回复邮件|回邮件|回信|send\s+(?:an?\s+)?email|reply\s+to)/iu,
    omittedExec: /(?:发送|发出去|发出|寄出|发给|send(?:\s+it)?)/iu,
    verb: /(?:发送|发出|寄出|投递|发信|回复|回信|send|sent|deliver|delivered|reply|replied)/iu,
    noun: /(?:邮件|信件|发信|回信|email|mail)/iu,
  },
  feishu_calendar_upsert: {
    target: /(?:日程|会议|calendar|event)/iu,
    exec: /(?:建日程|创建日程|新建日程|安排日程|加日程|create\s+(?:a\s+)?calendar\s+event)/iu,
    omittedExec: /(?:创建|新建|安排|提交|create(?:\s+it)?)/iu,
    verb: /(?:创建|新建|写入|安排|create|created|schedule|scheduled)/iu,
    noun: /(?:日程|日历|calendar|event)/iu,
  },
};

/** Identify proposal kinds whose user prompt asked for actual execution, not just drafting. */
export function detectRequestedExternalExecutionKinds(
  text: string,
  proposalKinds: readonly string[],
): ExternalActionProposalKind[] {
  const clauses = text.split(/[，,。；;！!\n]+|(?:然后|再|并|接着|随后|之后|then)/iu);
  return proposalKinds
    .filter((k): k is ExternalActionProposalKind => k in ACTION_RULES)
    .filter((kind) => {
      const rule = ACTION_RULES[kind];
      const hasTarget = rule.target.test(text);
      return clauses.some((raw) => {
        const clause = raw.trim();
        if (!clause) return false;
        const match = rule.exec.exec(clause) ?? (hasTarget ? rule.omittedExec.exec(clause) : null);
        if (!match) return false;
        // Only skip generic verbs ("创建提醒"), never explicit send verbs ("发送草稿给小王").
        if (
          kind !== 'email_send' &&
          !rule.exec.test(clause) &&
          LOCAL_OBJECT_RE.test(clause.slice(match.index))
        ) {
          return false;
        }
        const prefix = clause.slice(0, match.index);
        return !(
          /(?:只|仅|先)\s*(?:拟|起草|写草稿|准备|提案|草稿)/iu.test(prefix) ||
          /(?:只|仅)(?:生成|创建)(?:提案|草稿)/iu.test(clause) ||
          /(?:draft|propose)\s+only/iu.test(clause) ||
          /(?:不要|不用|别|禁止|无需|不|\b(?:don't|do\s+not|never|not)\b)/iu.test(prefix)
        );
      });
    });
}

/** Require BOTH the action verb and its exclusive object noun on `not_done` outcomes. */
export function matchesExternalActionNotDone(
  kind: ExternalActionProposalKind,
  description: string,
): boolean {
  const { verb, noun } = ACTION_RULES[kind];
  return verb.test(description) && noun.test(description) && !LOCAL_OBJECT_RE.test(description);
}
import type { ToolContext } from '../../tools/contracts.js';
import { readRunInvocationStates } from '../../tools/invocations/run-state.js';
import { classifyLedgerOutcome, researchToolRole } from '../../tools/outcome-policy.js';
import {
  readInvocationSnapshots,
  type InvocationSnapshot,
} from '../../tools/invocations/invocations.js';
import {
  readRunTimezoneSettings,
  readRunCreatedReminders,
  readRunCancelledReminders,
  readRunRecurringChanges,
  readRunInterruptionEvidence,
  readRunGoalDocumentEvidence,
  validateCreateResolutionEvidence,
  type RunGoalDocumentEvidence,
} from '../../tools/evidence/run-evidence.js';
import {
  readCancellationScopeInput,
  readContinuationReceipts,
} from '../../run/continuation/target.js';
import { stateConflict } from '../../../platform/errors.js';
import {
  hasAccountMemoryForRun,
  type AccountMemoryRunScope,
} from '../../../features/memory/public.js';
import { botScopeAllows, lockRunBotScope } from '../../../features/bots/public.js';
import {
  readActiveSameNoteTasks,
  readRepeatedNotesMentioned,
} from '../../../features/tasks/public.js';
import {
  candidatesInCancellationRequest,
  isBoundedCancellationForNote,
  renderCancellationClarification,
} from '../../tools/reminders/reminder-cancel-scope.js';

type Binding = Pick<ToolContext, 'ownerId' | 'conversationId' | 'runId'>;
export function validateGoalDocuments(goal: GoalResult, documents: RunGoalDocumentEvidence): void {
  for (const effect of documents.effects) {
    const referenced = goal.outcomes.filter((item) =>
      item.receipt_refs.includes(effect.invocation_id),
    );
    if ((effect.status === 'applied' || effect.status === 'verified') && referenced.length === 0)
      throw stateConflict('goal omits an accepted document effect');
    if (
      effect.status !== 'verified' &&
      referenced.some(
        (item) =>
          item.status === 'achieved' &&
          !(
            effect.status === 'conflict' &&
            item.create_resolution?.zero_write_invocation_ids.includes(effect.invocation_id)
          ),
      )
    )
      throw stateConflict('goal claims an unverified document effect');
    if (
      effect.status === 'verified' &&
      referenced.some((item) => item.status === 'achieved') &&
      (!effect.read_invocation_id ||
        !goal.outcomes.some(
          (item) =>
            item.status === 'achieved' && item.receipt_refs.includes(effect.read_invocation_id!),
        ))
    )
      throw stateConflict('goal omits the fresh document read');
  }
  if (
    goal.status === 'completed' &&
    (documents.hasPendingApproval ||
      documents.effects.some(
        (effect) =>
          effect.status !== 'verified' && !(effect.status === 'conflict' && effect.superseded),
      ))
  )
    throw stateConflict('goal completion has unresolved document effects');
}

async function inheritedGoal(
  client: PoolClient,
  binding: Binding,
): Promise<{
  runId: string;
  goal: GoalResult;
  cancellations: Array<{
    invocationId: string;
    taskId: string;
    state: 'cancel_pending' | 'cancelled';
  }>;
} | null> {
  const row = (
    await client.query<{ continuation: unknown }>(
      `SELECT frozen_context->'trustedExecutionContext'->'continuation' AS continuation
     FROM agent_runs WHERE id=$1 AND owner_id=$2 AND conversation_id=$3`,
      [binding.runId, binding.ownerId, binding.conversationId],
    )
  ).rows[0];
  const continuation = row?.continuation;
  if (
    !continuation ||
    typeof continuation !== 'object' ||
    !('goal_result' in continuation) ||
    !('run_id' in continuation) ||
    typeof continuation.run_id !== 'string'
  )
    return null;
  const goal = GoalResultSchema.safeParse(continuation.goal_result);
  if (!goal.success) return null;
  const cancellations: Array<{
    invocationId: string;
    taskId: string;
    state: 'cancel_pending' | 'cancelled';
  }> = [];
  if ('receipts' in continuation && Array.isArray(continuation.receipts)) {
    for (const receipt of continuation.receipts) {
      if (
        !receipt ||
        typeof receipt !== 'object' ||
        receipt.tool_id !== 'cancel_reminder' ||
        typeof receipt.invocation_id !== 'string'
      )
        continue;
      const result = HarnessToolResultSchema.safeParse(receipt.result);
      if (
        result.success &&
        result.data.status === 'ok' &&
        result.data.result.kind === 'reminder_cancelled'
      )
        cancellations.push({
          invocationId: receipt.invocation_id,
          taskId: result.data.result.task_id,
          state: result.data.result.state,
        });
    }
  }
  return { runId: continuation.run_id, goal: goal.data, cancellations };
}

async function applyCreateResolutions(
  client: PoolClient,
  binding: Binding,
  goal: GoalResult,
  documents: RunGoalDocumentEvidence,
): Promise<void> {
  const outcomes = goal.outcomes.filter((item) => item.create_resolution);
  if (!outcomes.length) return;
  const row = (
    await client.query<{
      input_message_id: string;
      revision: string | null;
      original_id: string | null;
      original_text: string | null;
    }>(
      `SELECT input_message_id,frozen_context->>'createResolutionRevision' AS revision,
        frozen_context->'trustedExecutionContext'->'continuation'->>'original_input_message_id' AS original_id,
        frozen_context->'trustedExecutionContext'->'continuation'->>'original_text' AS original_text
       FROM agent_runs WHERE id=$1 AND owner_id=$2 AND conversation_id=$3
         AND frozen_context->>'authorization_revision'='delegation/1'`,
      [binding.runId, binding.ownerId, binding.conversationId],
    )
  ).rows[0];
  if (!row || !['create-resolution/1', 'create-resolution/2'].includes(row.revision ?? ''))
    throw stateConflict('create resolution is not enabled for this run');
  const messages = await client.query<{ id: string; content: string }>(
    `SELECT id,content FROM messages WHERE owner_id=$1 AND conversation_id=$2
       AND role='user' AND id=ANY($3::uuid[])`,
    [
      binding.ownerId,
      binding.conversationId,
      [row.input_message_id, ...(row.original_id ? [row.original_id] : [])],
    ],
  );
  const used = new Set<string>();
  for (const outcome of outcomes) {
    const resolution = outcome.create_resolution!;
    const source = messages.rows.find((message) => message.id === resolution.source_message_id);
    const authenticOriginal =
      source?.id === row.original_id && source.content === row.original_text;
    if (
      !source ||
      (source.id !== row.input_message_id && !authenticOriginal) ||
      !resolution.source_quote ||
      !source.content.includes(resolution.source_quote)
    )
      throw stateConflict('invalid create resolution source');
    const refs = [
      ...resolution.zero_write_invocation_ids,
      resolution.created_invocation_id,
      resolution.read_invocation_id,
    ];
    if (
      outcome.status !== 'achieved' ||
      !resolution.zero_write_invocation_ids.length ||
      new Set(refs).size !== refs.length ||
      refs.some(
        (ref) =>
          used.has(ref) ||
          !outcome.receipt_refs.includes(ref) ||
          goal.outcomes.some((other) => other !== outcome && other.receipt_refs.includes(ref)),
      )
    )
      throw stateConflict(
        'create resolution requires all distinct collision, creation and read IDs in the same outcome receipt_refs, not reused by other outcomes',
      );
    refs.forEach((ref) => used.add(ref));
    await validateCreateResolutionEvidence(client, binding, resolution, documents);
    for (const id of resolution.zero_write_invocation_ids)
      documents.effects.find((effect) => effect.invocation_id === id)!.superseded = true;
    documents.effects.find(
      (effect) => effect.invocation_id === resolution.created_invocation_id,
    )!.read_invocation_id = resolution.read_invocation_id;
  }
}

/** Unlike a malformed final result, missing evidence can still be collected. */
export class MissingResearchEvidence extends Error {}

async function validateResearchCompletion(
  client: PoolClient,
  context: ToolContext,
  mixed: boolean,
  referenced: readonly InvocationSnapshot[],
): Promise<void> {
  const research = 'browser_research_public_web';
  if (!botScopeAllows(await lockRunBotScope(client, context), research))
    throw stateConflict('public web research authorization revoked');
  // Use acceptance order, not reservation order, and never let later searches
  // or failed attempts change the first accepted search's purpose.
  const { rows } = await client.query<{ purpose: string | null }>(
    `SELECT accepted_result->'result'->>'purpose' AS purpose FROM tool_invocations
     WHERE owner_id=$1 AND conversation_id=$2 AND run_id=$3 AND tool_id=$4
       AND state='completed' AND outcome_kind='success' AND result_version=1
       AND accepted_result->>'status'='ok' AND accepted_result->'result'->>'action'='search'
     ORDER BY accepted_at, invocation_id LIMIT 1`,
    [context.ownerId, context.conversationId, context.runId, research],
  );
  const discovery = rows[0]?.purpose === 'find_sources' && !mixed;
  // This is a Run-level provenance floor, not a semantic check of each claim.
  const supported = referenced.some(({ tool_id, result }) => {
    if (tool_id !== research || result.status !== 'ok' || result.result.kind !== research)
      return false;
    const { action, items } = result.result;
    return discovery
      ? items.length > 0
      : action === 'read' && items.some((item) => Boolean(item.page?.text.trim()));
  });
  if (!supported)
    throw new MissingResearchEvidence(
      discovery
        ? 'Completed source discovery must reference an accepted receipt that returned sources.'
        : 'Completed verification must reference an accepted read receipt with actual page text.',
    );
}

// Use accepted effects, not a model claim, approval preview or unresolved write.
function withCopyNotice(
  goal: GoalResult,
  documents: RunGoalDocumentEvidence['effects'],
  reminder: boolean,
) {
  const workspace = documents.some(({ status }) => status === 'applied' || status === 'verified');
  if (!workspace && !reminder) return goal;
  const notice =
    workspace && reminder
      ? '删除原记忆不会自动删除已写入的工作区内容，也不会自动取消已创建的提醒。请另行编辑或删除文件、取消提醒。'
      : workspace
        ? '删除原记忆不会自动删除已写入的工作区内容。请另行编辑或删除文件。'
        : '删除原记忆不会自动取消已创建的提醒。请另行取消提醒。';
  // Reserve space inside GoalResult's answer limit without splitting a surrogate pair.
  const text = goal.answer
    .slice(0, 1024 * 1024 - notice.length - 2)
    .replace(/[\uD800-\uDBFF]$/u, '');
  return { ...goal, answer: `${text}\n\n${notice}` };
}

export async function validateGoalResult(
  client: PoolClient,
  context: ToolContext,
  supplied: unknown,
  memory: AccountMemoryRunScope | null = null,
): Promise<GoalResult> {
  const goal = GoalResultSchema.parse(supplied);
  const states = await readRunInvocationStates(client, context);
  let hasResearch = false;
  let mixed = false;
  for (const row of states) {
    const role = researchToolRole(context, row.tool_id);
    if (role === null) throw stateConflict('unresolved tool policy in Run invocation ledger');
    if (role === 'research') hasResearch = true;
    if (role === 'business') mixed = true;
  }
  const refs = [...new Set(goal.outcomes.flatMap((item) => item.receipt_refs))];
  const inherited = await inheritedGoal(client, context);
  const inheritedRefs = new Set(
    inherited?.goal.outcomes
      .filter((item) => item.status === 'achieved')
      .flatMap((item) => item.receipt_refs) ?? [],
  );
  const inheritedCancellations = new Set(
    inherited?.cancellations.map((item) => item.invocationId) ?? [],
  );
  if (inherited) {
    await readContinuationReceipts(
      client,
      context,
      inherited.runId,
      [...new Set([...inheritedRefs, ...inheritedCancellations])],
      context.timeContext,
    );
    for (const ref of inheritedRefs) {
      if (
        !goal.outcomes.some((item) => item.status === 'achieved' && item.receipt_refs.includes(ref))
      )
        throw stateConflict('goal omits an inherited accepted effect');
    }
    for (const ref of inheritedCancellations) {
      if (!goal.outcomes.some((item) => item.receipt_refs.includes(ref)))
        throw stateConflict('goal omits an inherited cancellation request');
    }
  }
  const accepted = await readInvocationSnapshots(
    client,
    context,
    refs.filter((ref) => !inheritedRefs.has(ref) && !inheritedCancellations.has(ref)),
  );
  if (accepted.some((row) => row.result.status !== 'ok'))
    throw stateConflict('goal references unsuccessful receipt');
  for (const snapshot of accepted) {
    if (
      snapshot.result.status === 'ok' &&
      snapshot.result.result.kind === 'browser_use' &&
      (snapshot.result.result.result.kind === 'stale' || snapshot.result.result.blocked_origin) &&
      goal.outcomes.some(
        (item) => item.status === 'achieved' && item.receipt_refs.includes(snapshot.invocation_id),
      )
    )
      throw stateConflict('goal claims a blocked browser action as a result');
    if (
      snapshot.tool_id.startsWith('workspace_') &&
      snapshot.result.status === 'ok' &&
      snapshot.result.result.kind === 'operation_error' &&
      goal.outcomes.some(
        (item) => item.status === 'achieved' && item.receipt_refs.includes(snapshot.invocation_id),
      )
    )
      throw stateConflict('goal claims a document operation error as an effect');
  }
  for (const state of states) {
    if (
      state.tool_id === 'remember_memory' &&
      state.state === 'completed' &&
      state.outcome_kind === 'success' &&
      !goal.outcomes.some(
        (item) => item.status === 'achieved' && item.receipt_refs.includes(state.invocation_id),
      )
    )
      throw stateConflict('goal omits an accepted memory save');
  }
  const settings = await readRunTimezoneSettings(client, context);
  for (const setting of settings) {
    if (
      !goal.outcomes.some(
        (item) => item.status === 'achieved' && item.receipt_refs.includes(setting.invocation_id),
      )
    )
      throw stateConflict('goal omits an accepted setting effect');
  }
  const creations = await readRunCreatedReminders(client, context);
  for (const creation of creations) {
    if (
      !goal.outcomes.some(
        (item) => item.status === 'achieved' && item.receipt_refs.includes(creation.invocation_id),
      )
    )
      throw stateConflict('goal omits an accepted reminder creation');
  }
  for (const invocationId of await readRunRecurringChanges(client, context)) {
    if (
      !goal.outcomes.some(
        (item) => item.status === 'achieved' && item.receipt_refs.includes(invocationId),
      )
    )
      throw stateConflict('goal omits an accepted recurring reminder change');
  }
  const cancellations = await readRunCancelledReminders(client, context);
  for (const cancellation of cancellations) {
    if (!goal.outcomes.some((item) => item.receipt_refs.includes(cancellation.invocation_id)))
      throw stateConflict('goal omits an accepted reminder cancellation');
  }
  const documents = await readRunGoalDocumentEvidence(client, context);
  await applyCreateResolutions(client, context, goal, documents);
  validateGoalDocuments(goal, documents);
  // A browser or desktop approval alone is not evidence of dispatch. A completed goal
  // referencing the effect needs the accepted release bound to that request.
  const releasedBrowserApprovals = new Set(
    accepted.flatMap(({ result }) =>
      result.status === 'ok' &&
      result.result.kind === 'browser_use' &&
      result.result.result.kind === 'released' &&
      result.result.released_approval_id
        ? [result.result.released_approval_id]
        : [],
    ),
  );
  const releasedDesktopApprovals = new Set(
    accepted.flatMap(({ result }) =>
      result.status === 'ok' &&
      result.result.kind === 'desktop_use' &&
      result.result.result.kind === 'released' &&
      result.result.released_approval_id
        ? [result.result.released_approval_id]
        : [],
    ),
  );
  if (
    states.some((row) => classifyLedgerOutcome(row) === 'unknown') &&
    goal.status !== 'unknown' &&
    goal.status !== 'cancelled'
  )
    throw stateConflict('goal masks unknown tool effect');
  // External action proposals prove only that a pending proposal was created, never
  // that SMTP or Feishu writes executed. Scan the COMPLETE accepted invocation ledger
  // (NOT only model-cited `accepted` refs) so the model can never omit a proposal receipt
  // to disguise an unexecuted action as `completed` (P1-02).
  const ledgerProposalIds = states
    .filter(
      (row) =>
        (row.tool_id === 'propose_email_send' || row.tool_id === 'propose_feishu_calendar_event') &&
        row.state === 'completed' &&
        row.outcome_kind === 'success',
    )
    .map((row) => row.invocation_id);
  if (ledgerProposalIds.length > 0) {
    const achievedRefs = goal.outcomes
      .filter((o) => o.status === 'achieved')
      .flatMap((o) => o.receipt_refs);
    const missingFromAchieved = ledgerProposalIds.filter((id) => !achievedRefs.includes(id));
    if (missingFromAchieved.length > 0) {
      throw stateConflict(
        'goal omits accepted external action proposal receipt; record each proposal invocation_id as achieved in outcomes',
      );
    }
    const proposalSnapshots = await readInvocationSnapshots(client, context, ledgerProposalIds);
    const verifiedProposalKinds = [
      ...new Set(
        proposalSnapshots.flatMap((snapshot) =>
          snapshot.result.status === 'ok' &&
          snapshot.result.result.kind === 'external_action_proposal'
            ? [snapshot.result.result.action_kind]
            : [],
        ),
      ),
    ];
    if (
      verifiedProposalKinds.length > 0 &&
      (goal.status === 'completed' || goal.status === 'partial')
    ) {
      const {
        rows: [inputMsg],
      } = await client.query<{ content: string }>(
        `SELECT m.content
         FROM agent_runs r
         JOIN messages m ON m.id = r.input_message_id AND m.owner_id = r.owner_id
           AND m.conversation_id = r.conversation_id
         WHERE r.owner_id = $1 AND r.conversation_id = $2 AND r.id = $3`,
        [context.ownerId, context.conversationId, context.runId],
      );
      const asksExecutionKinds = detectRequestedExternalExecutionKinds(
        inputMsg?.content ?? '',
        verifiedProposalKinds,
      );
      if (asksExecutionKinds.length > 0 && goal.status === 'completed') {
        throw stateConflict(
          'external action proposal receipt proves proposal creation only, not execution; report partial with not_done',
        );
      }
      if (asksExecutionKinds.length > 0 && goal.status === 'partial') {
        const unexecuted = asksExecutionKinds.filter(
          (kind) =>
            !goal.outcomes.some(
              (o) => o.status === 'not_done' && matchesExternalActionNotDone(kind, o.description),
            ),
        );
        if (unexecuted.length > 0) {
          throw stateConflict(
            `partial goal for requested external execution (${unexecuted.join(', ')}) must explicitly record that external effect as not_done`,
          );
        }
      }
    }
  }
  if (
    goal.status === 'completed' &&
    states.some((row) => {
      const outcome = classifyLedgerOutcome(row);
      return (
        outcome !== 'success' &&
        outcome !== 'recoverable_research_failure' &&
        outcome !== 'recoverable_skill_input' &&
        !(
          outcome === 'approval_pending' &&
          (documents.resolvedApprovalInvocationIds.includes(row.invocation_id) ||
            (row.approval_ref?.kind === 'browser' &&
              releasedBrowserApprovals.has(row.approval_ref.approval_id)) ||
            (row.approval_ref?.kind === 'desktop' &&
              releasedDesktopApprovals.has(row.approval_ref.approval_id)))
        )
      );
    })
  )
    throw stateConflict('goal completion has unresolved or rejected actions');
  if (goal.status === 'completed' && hasResearch)
    await validateResearchCompletion(client, context, mixed, accepted);
  if (
    goal.status === 'blocked' &&
    goal.clarification?.kind === 'target_selection' &&
    !states.some(
      (row) =>
        row.outcome_kind === 'clarification' &&
        [
          'create_recurring_reminder',
          'update_recurring_reminder',
          'cancel_recurring_reminder',
        ].includes(row.tool_id),
    ) &&
    cancellations.length === 0 &&
    creations.length === 0 &&
    settings.length === 0 &&
    documents.effects.length === 0 &&
    !documents.hasPendingApproval &&
    inheritedRefs.size === 0 &&
    inheritedCancellations.size === 0
  ) {
    const scope = await readCancellationScopeInput(client, context);
    if (scope.revision === 'scope/1') {
      const notes = await readRepeatedNotesMentioned(
        client,
        context.ownerId,
        scope.original ?? scope.current,
      );
      if (
        notes.length === 1 &&
        isBoundedCancellationForNote(scope.original ?? scope.current, notes[0]!)
      ) {
        const candidates = await readActiveSameNoteTasks(client, context.ownerId, notes[0]!);
        if (candidates.length > 1) {
          const question = renderCancellationClarification(
            candidatesInCancellationRequest(scope.original ?? scope.current, notes[0]!, candidates),
          );
          await client.query(
            `UPDATE agent_runs SET cancellation_scope_candidates=$3::jsonb WHERE id=$1 AND owner_id=$2`,
            [
              context.runId,
              context.ownerId,
              JSON.stringify({ original: scope.original ?? scope.current, question }),
            ],
          );
          return {
            ...goal,
            clarification: { kind: 'target_selection', question },
            answer: question,
          };
        }
      }
    }
  }
  return memory?.disclosureScope === 'private_readonly' && !memory.hasOfficeEvidence
    ? withCopyNotice(goal, documents.effects, creations.length > 0)
    : goal;
}

// Interruption is not a semantic reassessment of the user's goals: preserve
// known setting receipts and explicitly leave the remaining request unfinished.
export async function interruptedGoalResult(
  client: PoolClient,
  binding: Binding,
  status: 'failed' | 'cancelled',
): Promise<GoalResult> {
  const {
    settings,
    creations,
    cancellations,
    recurringChanges,
    documents,
    memories,
    hasUnknown: unknown,
  } = await readRunInterruptionEvidence(client, binding);
  const inherited = await inheritedGoal(client, binding);
  // Interruption may follow revocation. Read only the frozen classification,
  // never reopen private memory or echo a derived reminder's note.
  const privateCopies =
    (documents.length > 0 || creations.length > 0) &&
    (await hasAccountMemoryForRun(client, binding, 'private_readonly'));
  const outcomes: GoalResult['outcomes'] = settings.map((setting) => ({
    description:
      setting.timezone_id === null ? '已清除默认时区' : `已保存默认时区：${setting.timezone_id}`,
    status: 'achieved',
    receipt_refs: [setting.invocation_id],
  }));
  outcomes.push(
    ...memories.map((invocationId) => ({
      description: '已记住这条信息',
      status: 'achieved' as const,
      receipt_refs: [invocationId],
    })),
  );
  outcomes.push(...(inherited?.goal.outcomes.filter((item) => item.status === 'achieved') ?? []));
  const alreadyInherited = new Set(outcomes.flatMap((item) => item.receipt_refs));
  outcomes.push(
    ...(inherited?.cancellations
      .filter((item) => !alreadyInherited.has(item.invocationId))
      .map((item) => ({
        description:
          item.state === 'cancelled'
            ? `提醒 ${item.taskId} 已取消`
            : `提醒 ${item.taskId} 取消请求已接受，等待撤销回执`,
        status: 'achieved' as const,
        receipt_refs: [item.invocationId],
      })) ?? []),
  );
  outcomes.push(
    ...creations.map((creation) => ({
      description: `已记录提醒：${privateCopies ? creation.task_id : (creation.original_note ?? creation.task_id)}`,
      status: 'achieved' as const,
      receipt_refs: [creation.invocation_id],
    })),
  );
  // A sequence mutation is an accepted local effect; it is not proof of
  // scheduling, notification delivery or completion of a revocation.
  outcomes.push(
    ...recurringChanges.map((invocationId) => ({
      description: '已更新重复提醒',
      status: 'achieved' as const,
      receipt_refs: [invocationId],
    })),
  );
  outcomes.push(
    ...cancellations.map((cancellation) => ({
      description:
        cancellation.state === 'cancelled'
          ? `提醒 ${cancellation.task_id} 已取消`
          : `提醒 ${cancellation.task_id} 取消请求已接受，等待撤销回执`,
      status: 'achieved' as const,
      receipt_refs: [cancellation.invocation_id],
    })),
  );
  outcomes.push(
    ...documents
      .filter((effect) => effect.status !== 'unknown')
      .map((effect) => ({
        description:
          effect.status === 'verified'
            ? `资料 ${effect.path} 已${effect.operation === 'create' ? '创建' : '保存'}并经新读取验证`
            : effect.status === 'applied'
              ? `资料 ${effect.path} 已${effect.operation === 'create' ? '创建' : '保存'}，但尚未经新读取验证`
              : effect.status === 'failed'
                ? `资料 ${effect.path} 创建失败，未写入`
                : effect.superseded
                  ? `资料 ${effect.path} 曾发生零写冲突，已有后续调用`
                  : `资料 ${effect.path} ${effect.operation === 'create' ? '创建' : '修改'}发生冲突，未确认完成`,
        status: effect.status === 'verified' ? ('achieved' as const) : ('not_done' as const),
        receipt_refs:
          effect.status === 'verified' && effect.read_invocation_id
            ? [effect.invocation_id, effect.read_invocation_id]
            : [effect.invocation_id],
      })),
  );
  outcomes.push({
    description: '本轮剩余目标未完成；不会自动重做已接受效果',
    status: unknown ? 'unknown' : 'not_done',
    receipt_refs: [],
  });
  const goal = GoalResultSchema.parse({
    status:
      status === 'cancelled'
        ? 'cancelled'
        : unknown
          ? 'unknown'
          : outcomes.some((item) => item.status === 'achieved')
            ? 'partial'
            : 'blocked',
    outcomes,
    clarification: null,
    answer:
      outcomes.length > 1
        ? `${outcomes
            .slice(0, -1)
            .map((item) => item.description)
            .join(
              '；',
            )}。处理中途中断，但已完成的操作已生效并保留，刷新页面不会重复执行。${unknown ? '有部分操作结果暂未确认，系统未自动重试。' : ''}`
        : `处理中途中断，未完成剩余操作。${unknown ? '有部分操作结果暂未确认，系统未自动重试。' : ''}`,
  });
  return privateCopies ? withCopyNotice(goal, documents, creations.length > 0) : goal;
}
