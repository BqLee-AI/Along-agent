import type { GoalResult } from '@along/contracts';
import {
  MAX_PARALLEL_READ_CALLS,
  HarnessObservationSchema,
  type HarnessApprovalDecision,
  type HarnessModelReply,
  type HarnessObservation,
  type HarnessR3ContextStart,
} from '../../platform/harness-contracts';
import { ApplicationError } from '../../platform/errors.js';
import type { RunToolPolicyContext, ToolOutcome, ToolResult } from '../tools/contracts.js';
import {
  classifyToolOutcome,
  isRecoverableToolFailure,
  researchToolRole,
} from '../tools/outcome-policy.js';
import { validParallelRead } from '../tools/parallel-reads.js';
import {
  modelObservationView,
  skillObservationContent,
  type RuntimeContext,
} from './runtime-context.js';
import { captureRuntimeReply } from './runtime-model.js';
import { RuntimeResearch } from './runtime-research.js';
import type { RuntimeState } from './runtime-state.js';
import type { HarnessSessionOperations } from './session.js';
import type { ToolInvokeReply, ToolReservation } from './tools.js';

type ModelMessage = HarnessModelReply['message'];
type FullObservation = Extract<HarnessObservation, { view: 'full' }>;
type PausePoint = (beforePause?: () => void) => Promise<boolean>;

export type TerminalToolTurn =
  | { kind: 'paused' }
  | { kind: 'failed'; code: string; checkpoint?: boolean }
  | { kind: 'approval'; approval_id: string; invocation_id: string };
type ToolTurn = TerminalToolTurn | { kind: 'retry' } | undefined;
type Continuation = NonNullable<HarnessR3ContextStart['trusted_context']>['continuation'];

const MAX_RECEIPTS = 64;
const WEB_SEARCH = 'browser_search_public_web';
const RESEARCH = 'browser_research_public_web';

function protocolError(message: string): never {
  throw new ApplicationError(502, 'HARNESS_PROTOCOL_ERROR', message);
}

export function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function approvalOf(result: ToolResult | FullObservation['result']) {
  if (result.status !== 'ok') return null;
  const payload = result.result;
  if (payload.kind === 'document_approval')
    return { kind: 'document' as const, id: payload.approval.approval_id };
  if (payload.kind === 'browser_approval')
    return { kind: 'browser' as const, id: payload.approval.approval_id };
  return null;
}

function classify(toolId: string, result: ToolResult | FullObservation['result']) {
  return classifyToolOutcome(
    toolId,
    result.status,
    result.status === 'ok' ? undefined : result.error.code,
  );
}

function failed(code: string, checkpoint = false): TerminalToolTurn {
  return { kind: 'failed', code, checkpoint };
}

/** Browser loop detection compares the action and observable progress, not receipt identity. */
function browserLoopFingerprint(args: Record<string, unknown>, outcome: ToolOutcome): string {
  const sortedArgs = JSON.stringify(
    Object.fromEntries(Object.entries(args).sort(([a], [b]) => a.localeCompare(b))),
  );
  if (outcome.status !== 'ok')
    return `${sortedArgs}|${outcome.status}:${outcome.error.code}:${outcome.error.message}`;
  if (outcome.result.kind !== 'browser_use') return `${sortedArgs}|ok:${outcome.result.kind}`;
  const inner = outcome.result.result;
  switch (inner.kind) {
    case 'snapshot':
      return `${sortedArgs}|snapshot:${inner.url}|${inner.title}|${inner.elements.length}|${inner.text.slice(0, 200)}|${inner.dialog?.type ?? ''}`;
    case 'extract':
      return `${sortedArgs}|extract:${inner.extract_kind}|${inner.url}|${inner.total}`;
    case 'batch':
      return `${sortedArgs}|batch:${inner.completed}/${inner.total}|${inner.stopped_reason ?? ''}`;
    case 'action':
      return `${sortedArgs}|action:${inner.matched ?? ''}|${inner.dialog?.type ?? ''}`;
    default:
      return `${sortedArgs}|${inner.kind}`;
  }
}

/** Run-local tool handling. Every dispatch still reserves and invokes through the session. */
export class RuntimeToolProtocols {
  readonly accepted = new Set<string>();
  private readonly research: RuntimeResearch;
  private searchedPublicWeb = false;
  private lastBrowserLoopKey: string | null = null;
  private browserLoopRepeats = 0;

  constructor(
    private readonly state: RuntimeState,
    private readonly context: RuntimeContext,
    private readonly ops: HarnessSessionOperations,
    private readonly policy: RunToolPolicyContext | null,
  ) {
    this.research = new RuntimeResearch(policy);
  }

  restoreHistory(continuation: Continuation) {
    if (continuation && 'receipts' in continuation) {
      for (const { invocation_id } of continuation.receipts) this.accepted.add(invocation_id);
    }
    let failure: string | null = null;
    for (const observation of this.state.observations) {
      const { tool_id, invocation_id } = observation;
      if (tool_id === WEB_SEARCH) {
        if (this.searchedPublicWeb) protocolError('repeated search receipt conflict');
        this.searchedPublicWeb = true;
      }
      this.research.record(
        tool_id,
        invocation_id,
        observation.view === 'full' ? observation.result : null,
      );
      if (observation.view === 'projected' || observation.result.status === 'ok') {
        this.accepted.add(invocation_id);
        continue;
      }
      const outcome = classify(tool_id, observation.result);
      if (outcome === 'unknown') failure = 'TOOL_EFFECT_UNKNOWN';
      else if (
        failure !== 'TOOL_EFFECT_UNKNOWN' &&
        !(this.state.delegated && isRecoverableToolFailure(outcome)) &&
        !(this.state.delegated && outcome === 'denied' && this.state.restoredPause)
      )
        failure = observation.result.error.code;
    }
    return failure;
  }

  goalEvidenceProblem(goal: GoalResult): string | null {
    if (this.state.closingGoal || this.state.hardDenied) return null;
    return this.research.missingEvidence(goal);
  }

  async goalGuidance() {
    if (!this.research.active || this.state.closingGoal || this.state.hardDenied)
      return 'Review the actual requested outcomes and accepted receipts; call finish_goal now with a truthful structured result. Do not repeat accepted effects.';
    return this.research.finishGuidance(
      this.state.budget.canStartModel &&
        this.state.toolRefs.length < MAX_RECEIPTS &&
        (this.ops.permitsTool
          ? await this.ops.permitsTool(RESEARCH)
          : this.state.toolNames.has(RESEARCH)),
    );
  }

  async resumeApproval(
    decision: HarnessApprovalDecision | null,
    pausePoint: PausePoint,
  ): Promise<TerminalToolTurn | undefined> {
    const { state } = this;
    if (!state.waiting) {
      if (decision) protocolError('approval has no corresponding waiting observation');
    } else {
      const { invocation_id, approval_id } = state.waiting;
      const observation = state.observations.find((entry) => entry.invocation_id === invocation_id);
      const pending = observation?.view === 'full' ? approvalOf(observation.result) : null;
      if (
        !decision ||
        decision.kind === 'task' ||
        decision.approval_id !== approval_id ||
        pending?.id !== decision.approval_id ||
        pending.kind !== decision.kind
      )
        protocolError('approval decision does not match the frozen observation');
      if (decision.status !== 'approved') return failed(`APPROVAL_${decision.status}`);
      state.waiting = null;
      if (decision.kind === 'browser') return this.releaseBrowser(pausePoint);
      this.message(
        'user',
        'Actual document authorization decision for the original frozen proposal. This is authorization, not a completed write. Choose workspace_apply_replace with {approval_id} from this original approval, then obtain a new workspace_read of the target to verify the actual outcome: ' +
          JSON.stringify(decision),
      );
    }
    if (await pausePoint()) return { kind: 'paused' };
  }

  async readBatch(calls: ModelMessage['tool_calls']): Promise<ToolReservation[] | null> {
    const { state } = this;
    if (
      state.hardDenied ||
      state.closingGoal ||
      calls.length > MAX_PARALLEL_READ_CALLS ||
      state.toolRefs.length + calls.length > MAX_RECEIPTS ||
      new Set(calls.map((call) => call.id)).size !== calls.length
    )
      return null;
    const allowlist = [...state.toolNames];
    const inputs: ToolReservation[] = [];
    for (const {
      function: { name, arguments: raw },
    } of calls) {
      const args = parseObject(raw);
      // Only closed, independently bound reads: no deferred result references.
      if (
        !args ||
        !validParallelRead(name, args, allowlist) ||
        researchToolRole(this.policy, name) !== 'business'
      )
        return null;
      inputs.push({ call_key: `harness/${state.nextCall + inputs.length}`, tool_id: name, args });
    }
    return (await this.ops.permitsBatch(inputs.map(({ tool_id }) => tool_id))) ? inputs : null;
  }

  async execute(model: ModelMessage, batch: ToolReservation[] | null): Promise<ToolTurn> {
    const [call] = model.tool_calls;
    if (batch) return this.invokeBatch(model, batch);
    const { name, arguments: raw } = call!.function;
    const { state } = this;
    if (!state.toolNames.has(name) || researchToolRole(this.policy, name) === null)
      return failed('TOOL_DENIED');
    if (name === WEB_SEARCH && this.searchedPublicWeb) {
      this.message(
        'system',
        'Public web search can be called at most once in this Run. The proposed search was not executed. Continue with the remaining authorized steps or finish_goal using the actual search outcome.',
      );
      return;
    }
    if (this.ops.permitsTool && !(await this.ops.permitsTool(name))) {
      if (name === 'load_skill' || this.hasNarrowedSkill()) return failed('TOOL_DENIED');
      this.message(
        'system',
        'The proposed tool is no longer available for this Run under its current source and authorization restrictions. The call was not executed. Continue only with the currently offered tools, or call finish_goal with truthful partial/blocked outcomes.',
      );
      return;
    }
    // The loader records a correctable denial for malformed JSON rather than a protocol error.
    const args =
      name === RESEARCH
        ? this.research.arguments(raw)
        : (parseObject(raw) ?? (name === 'load_skill' ? { invalid_input: raw } : null));
    if (!args) {
      if (name !== RESEARCH) protocolError('invalid tool arguments');
      this.message(
        'system',
        'The proposed web research action was not executed. Pass {"query":"concise public terms"} with optional purpose (find_sources or verify_facts), or exactly {"sources":["accepted source_id"]} with one to six unique source IDs from this Run\'s search results. Do not supply URLs. If you already have enough evidence, call finish_goal instead.',
      );
      return;
    }
    return this.invokeSingle(name, args, model);
  }

  private async releaseBrowser(pausePoint: PausePoint): Promise<TerminalToolTurn | undefined> {
    const noteBeforeRelease = () => {
      // A continue from this pause no longer has the approval decision. Record
      // that the bound one-shot release was never dispatched before persisting.
      this.message(
        'user',
        'The run was paused before the approved browser release was dispatched. Do not repeat the original click, submit, or release action; report truthfully that the approved request was not sent.',
      );
    };
    if (await pausePoint(noteBeforeRelease)) return { kind: 'paused' };
    if (
      !this.state.toolNames.has('browser_use') ||
      (this.ops.permitsTool && !(await this.ops.permitsTool('browser_use')))
    )
      return failed('TOOL_DENIED');
    const args = { type: 'release' };
    for (;;) {
      const result = await this.invokeSingle('browser_use', args);
      if (result?.kind !== 'retry') return result;
      if (await pausePoint(noteBeforeRelease)) return { kind: 'paused' };
    }
  }

  private async invokeSingle(
    name: string,
    args: Record<string, unknown>,
    model?: ModelMessage,
  ): Promise<ToolTurn> {
    const { state, ops, context } = this;
    if (state.toolRefs.length >= MAX_RECEIPTS) return failed('HARNESS_CONTEXT_LIMIT');
    if (state.nextCall >= Number.MAX_SAFE_INTEGER) protocolError('tool call key overflow');
    const reservation = await ops.reserveTool({
      call_key: `harness/${state.nextCall}`,
      tool_id: name,
      args,
    });
    if ('pause_requested' in reservation) return { kind: 'retry' };
    const id = reservation.invocation_id;
    const reply = await this.invoke(name, args, id);
    const outcome = 'auxiliary_usage' in reply ? reply.outcome : reply;
    if ('auxiliary_usage' in reply) {
      if (!model || !state.delegated || name !== 'learn_docs_search' || outcome.replayed)
        protocolError('unexpected auxiliary usage');
      state.budget.acceptAuxiliaryUsage(reply.auxiliary_usage);
    }
    if (outcome.invocationId !== id) protocolError('tool reply changed invocation');
    const classification = classify(name, outcome);
    if (classification === 'unknown') return failed('TOOL_EFFECT_UNKNOWN');
    const observation = this.recordOutcome(name, outcome, args);
    if (!model) {
      // Bound browser release is data-only; no synthetic function call or LLM turn.
      context.append(observation);
      if (outcome.status !== 'ok') {
        // A delegated denial may have an uncompleted reservation and cannot checkpoint.
        return failed(outcome.error.code, !state.delegated || outcome.status === 'failed');
      }
      this.message(
        'user',
        'The user approved the original held browser request, and the trusted runtime has already dispatched that release once (see the accepted browser_use released observation). Never repeat the click, submit, or release action. Inspect the receipt and observe the page anew to confirm the actual business outcome before claiming success.',
      );
      return;
    }
    const pending = approvalOf(outcome);
    if (
      pending &&
      state.delegated &&
      !(
        (pending.kind === 'document' &&
          name === 'workspace_propose_replace' &&
          state.toolNames.has('workspace_apply_replace')) ||
        (pending.kind === 'browser' && name === 'browser_use')
      )
    )
      protocolError('delegated proposal cannot suspend this Run');
    this.appendModelOutcome(model, 0, observation, outcome, pending !== null);
    if (
      outcome.status !== 'ok' &&
      (!state.delegated || outcome.status === 'failed') &&
      !(state.delegated && isRecoverableToolFailure(classification))
    )
      return failed(outcome.error.code, true);
    if (pending) return { kind: 'approval', approval_id: pending.id, invocation_id: id };
    if (name === 'browser_use') this.noteBrowserProgress(args, outcome);
  }

  private async invokeBatch(model: ModelMessage, inputs: ToolReservation[]): Promise<ToolTurn> {
    const reservation = await this.ops.reserveToolBatch(inputs);
    if ('pause_requested' in reservation) return { kind: 'retry' };
    const ids = reservation.invocation_ids;
    if (ids.length !== inputs.length || new Set(ids).size !== ids.length)
      protocolError('invalid batch reservation');
    const batch = new AbortController();
    // Never unwind while a peer still owns IO, nor merge a prefix on failed handoff.
    const settled = await Promise.allSettled(
      inputs.map(({ tool_id, args }, i) =>
        this.invoke(tool_id, args, ids[i]!, batch.signal).catch((error: unknown) => {
          // Only transport/session exceptions cancel peers, never a ToolOutcome.
          batch.abort(error);
          throw error;
        }),
      ),
    );
    const outcomes = settled.map((item, i) => {
      if (item.status === 'rejected') throw batch.signal.reason;
      const reply = item.value;
      if ('auxiliary_usage' in reply || reply.invocationId !== ids[i] || approvalOf(reply))
        protocolError('invalid parallel read reply');
      return reply;
    });
    if (outcomes.some(({ status }) => status === 'unknown')) return failed('TOOL_EFFECT_UNKNOWN');
    let failure: string | undefined;
    // Receipt and history order follow the proposals, never completion timing.
    for (const [i, outcome] of outcomes.entries()) {
      const { tool_id, args } = inputs[i]!;
      const observation = this.recordOutcome(tool_id, outcome, args);
      this.appendModelOutcome(model, i, observation, outcome);
      if (outcome.status !== 'ok' && (!this.state.delegated || outcome.status === 'failed'))
        failure ??= outcome.error.code;
    }
    if (failure) return failed(failure, true);
  }

  private invoke(name: string, args: Record<string, unknown>, id: string, signal?: AbortSignal) {
    return captureRuntimeReply<ToolInvokeReply>((accept) =>
      this.ops.invokeTool({ invocation_id: id, tool_id: name, args }, accept, signal),
    );
  }

  private recordOutcome(tool_id: string, outcome: ToolOutcome, args: Record<string, unknown>) {
    const { invocationId: invocation_id } = outcome;
    this.research.record(tool_id, invocation_id, outcome, args);
    this.state.nextCall++;
    this.state.toolRefs.push(invocation_id);
    if (tool_id === WEB_SEARCH) this.searchedPublicWeb = true;
    if (outcome.status === 'ok') this.accepted.add(invocation_id);
    else if (
      this.state.delegated &&
      outcome.status === 'denied' &&
      (outcome.error.code === 'TOOL_DENIED' || outcome.error.code === 'TOOL_FORBIDDEN')
    )
      this.state.hardDenied = outcome.error.code;
    const result =
      outcome.status === 'ok'
        ? { status: outcome.status, result: outcome.result }
        : { status: outcome.status, error: outcome.error };
    return HarnessObservationSchema.parse({ view: 'full', invocation_id, tool_id, result });
  }

  private appendModelOutcome(
    model: ModelMessage,
    index: number,
    observation: HarnessObservation,
    outcome: ToolOutcome,
    approval = false,
  ) {
    const isSingle = model.tool_calls.length === 1;
    const skill = isSingle ? skillObservationContent(observation) : undefined;
    const body =
      approval || (this.state.delegated && !isSingle)
        ? observation
        : this.state.delegated
          ? modelObservationView(observation)
          : outcome;
    const entry = {
      role: 'tool' as const,
      tool_call_id: model.tool_calls[index]!.id,
      content: skill ?? JSON.stringify(body),
    };
    this.context.append(
      observation,
      index === 0
        ? [{ role: 'assistant', content: model.content ?? '', tool_calls: model.tool_calls }, entry]
        : [entry],
    );
  }

  private hasNarrowedSkill(): boolean {
    const catalog = this.policy?.skillCatalog;
    if (!catalog?.length) return false;
    return this.context.units.some(({ observation }) => {
      if (
        observation.tool_id !== 'load_skill' ||
        observation.view !== 'full' ||
        observation.result.status !== 'ok' ||
        observation.result.result.kind !== 'skill_loaded'
      )
        return false;
      const loaded = observation.result.result.skill;
      return Boolean(
        catalog.find(({ id, revision }) => id === loaded.id && revision === loaded.revision)
          ?.allowed_tools?.length,
      );
    });
  }

  private noteBrowserProgress(args: Record<string, unknown>, outcome: ToolOutcome) {
    const fingerprint = browserLoopFingerprint(args, outcome);
    this.browserLoopRepeats =
      fingerprint === this.lastBrowserLoopKey ? this.browserLoopRepeats + 1 : 1;
    this.lastBrowserLoopKey = fingerprint;
    if (this.browserLoopRepeats < 4) return;
    this.browserLoopRepeats = 0;
    this.message(
      'system',
      'Repeated identical browser_use actions produced no observable progress. Stop retrying the same step: try an alternative page action/navigation, call browser_use {"type":"wait_for_user"} to request manual takeover, or call finish_goal to report the blocker truthfully.',
    );
  }

  private message(role: 'system' | 'user', content: string) {
    this.context.protectedMessages.push({ role, content });
  }
}
