import { GoalResultSchema } from '@along/contracts';
import {
  MAX_PARALLEL_READ_CALLS,
  type HarnessModelReply,
  HarnessObservationSchema,
  type HarnessR3ContextStart,
} from '../../platform/harness-contracts';
import { ApplicationError } from '../../platform/errors.js';
import type { HarnessSessionOperations } from './session.js';
import type { ToolInvokeReply, ToolReservation } from './tools.js';
import { validParallelRead } from '../tools/parallel-reads.js';
import type { RunToolPolicyContext, ToolOutcome, ToolResult } from '../tools/contracts.js';
import {
  classifyToolOutcome,
  isRecoverableToolFailure,
  researchToolRole,
} from '../tools/outcome-policy.js';
import {
  hasMemoryWriteDirective,
  isBlockingReminderDirective,
  isDirectMemoryProfileQuestion,
  permitsMemoryContextTool,
} from './memory-tool-scope.js';
import { modelObservationView, observationEntry, RuntimeContext } from './runtime-context.js';
import { captureRuntimeReply, readRuntimeModel } from './runtime-model.js';
import { RuntimeState } from './runtime-state.js';
import { RuntimeResearch } from './runtime-research.js';

type Start = HarnessR3ContextStart;
const invalidGoal = {
  accepted: false as const,
  code: 'INVALID_GOAL_RESULT' as const,
  message:
    'Goal result was not accepted. Follow the finish_goal schema: include status, nonempty outcomes, clarification (null or a valid question), and answer. Match aggregate and outcome statuses; receipt_refs must be unique accepted successful invocation UUIDs, never denied/failed/provider IDs.',
};

function protocolError(message: string): never {
  throw new ApplicationError(502, 'HARNESS_PROTOCOL_ERROR', message);
}

const BROWSER_LOOP_REPEAT_THRESHOLD = 4;

/** Deterministic fingerprint of a browser_use action + observed result for loop detection. */
export function browserLoopFingerprint(
  args: Record<string, unknown>,
  outcome: ToolOutcome,
): string {
  const sortedArgs = JSON.stringify(
    Object.fromEntries(Object.entries(args).sort(([a], [b]) => a.localeCompare(b))),
  );
  if (outcome.status !== 'ok') {
    return `${sortedArgs}|${outcome.status}:${outcome.error.code}:${outcome.error.message}`;
  }
  if (outcome.result.kind !== 'browser_use') {
    return `${sortedArgs}|ok:${outcome.result.kind}`;
  }
  const inner = outcome.result.result;
  if (inner.kind === 'snapshot') {
    return `${sortedArgs}|snapshot:${inner.url}|${inner.title}|${inner.elements.length}|${inner.text.slice(0, 200)}|${inner.dialog?.type ?? ''}`;
  }
  if (inner.kind === 'extract') {
    return `${sortedArgs}|extract:${inner.extract_kind}|${inner.url}|${inner.total}`;
  }
  if (inner.kind === 'batch') {
    return `${sortedArgs}|batch:${inner.completed}/${inner.total}|${inner.stopped_reason ?? ''}`;
  }
  if (inner.kind === 'action') {
    return `${sortedArgs}|action:${inner.matched ?? ''}|${inner.dialog?.type ?? ''}`;
  }
  return `${sortedArgs}|${inner.kind}`;
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function readBatch(
  calls: HarnessModelReply['message']['tool_calls'],
  state: RuntimeState,
  policy: RunToolPolicyContext | null,
): ToolReservation[] | null {
  if (
    state.hardDenied ||
    state.closingGoal ||
    calls.length > MAX_PARALLEL_READ_CALLS ||
    state.toolRefs.length + calls.length > 64 ||
    new Set(calls.map((call) => call.id)).size !== calls.length
  )
    return null;
  const allowlist = [...state.toolNames];
  const inputs: ToolReservation[] = [];
  for (const {
    function: { name, arguments: raw },
  } of calls) {
    const args = parseObject(raw);
    // Only closed, independently bound reads: no deferred result references
    // or interpolation step exists between validation and dispatch.
    if (
      !args ||
      !validParallelRead(name, args, allowlist) ||
      researchToolRole(policy, name) !== 'business'
    )
      return null;
    inputs.push({ call_key: `harness/${state.nextCall + inputs.length}`, tool_id: name, args });
  }
  return inputs;
}

async function invokeBatch(
  ops: HarnessSessionOperations,
  inputs: ToolReservation[],
  ids: string[],
) {
  if (ids.length !== inputs.length || new Set(ids).size !== ids.length)
    protocolError('invalid batch reservation');
  // The admission cap bounds fan-out. Never unwind the session while another
  // invocation still owns IO, or merge a prefix on a failed handoff.
  const batch = new AbortController();
  const settled = await Promise.allSettled(
    inputs.map(({ tool_id, args }, i) =>
      captureRuntimeReply<ToolInvokeReply>((accept) =>
        ops.invokeTool({ invocation_id: ids[i]!, tool_id, args }, accept, batch.signal),
      ).catch((error: unknown) => {
        // Only transport/session exceptions cancel peers, never a ToolOutcome.
        // Preserve the initiating error even if an earlier slot aborts later.
        batch.abort(error);
        throw error;
      }),
    ),
  );
  return settled.map((item, i) => {
    if (item.status === 'rejected') throw batch.signal.reason;
    const reply = item.value;
    if ('auxiliary_usage' in reply || reply.invocationId !== ids[i] || approvalOf(reply))
      protocolError('invalid parallel read reply');
    return reply;
  });
}

function approvalOf(
  result:
    | ToolResult
    | Extract<ReturnType<typeof HarnessObservationSchema.parse>, { view: 'full' }>['result'],
) {
  if (result.status !== 'ok') return null;
  const payload = result.result;
  if (payload.kind === 'document_approval')
    return { kind: 'document' as const, id: payload.approval.approval_id };
  if (payload.kind === 'browser_approval')
    return { kind: 'browser' as const, id: payload.approval.approval_id };
  if (payload.kind === 'desktop_approval')
    return { kind: 'desktop' as const, id: payload.approval.approval_id };
  return null;
}

// Direct-stream auto-completion requires BOTH positive proof that the user prompt is a
// pure read-only personal advice/profile question AND a strictly local read-only Run tool
// surface. Any unavailable write request (e.g. "帮我把周报写到 weekly.md" on a read-only Bot)
// or arbitrary prompt must go through explicit finish_goal so refusals/blocked outcomes are
// never promoted to completed/achieved.
export function isDirectAnswerEligible(
  start: Start,
  flags: { browserDownloadBlock?: boolean; followup?: boolean } = {},
): boolean {
  if (flags.browserDownloadBlock || flags.followup || start.trusted_context?.continuation) {
    return false;
  }
  const input =
    start.r3_context && 'input' in start.r3_context
      ? start.r3_context.input
      : (start.snapshot?.context.input ?? null);
  if (!input || input.type !== 'user') return false;
  const text = input.content.normalize('NFKC').trim();
  if (!text) return false;
  if (isBlockingReminderDirective(text) || hasMemoryWriteDirective(text)) return false;
  const tools = Array.isArray(start.tools) ? start.tools : [];
  return (
    isDirectMemoryProfileQuestion(text) &&
    tools.every(({ name }) => name === 'load_skill' || permitsMemoryContextTool(name))
  );
}

export async function executeRuntimeLoop(
  state: RuntimeState,
  start: Start,
  ops: HarnessSessionOperations,
  options?: { directAnswerEligible?: boolean; toolPolicyContext?: RunToolPolicyContext },
): Promise<void> {
  const directAnswerEligible = options?.directAnswerEligible === true;
  const { budget, toolRefs, toolNames } = state;
  const context = new RuntimeContext(ops, state.context);
  const accepted = new Set<string>();
  const continuation = start.trusted_context?.continuation;
  if (continuation && 'receipts' in continuation) {
    for (const { invocation_id } of continuation.receipts) accepted.add(invocation_id);
  }
  const toolPolicyContext = options?.toolPolicyContext ?? null;
  const research = new RuntimeResearch(toolPolicyContext);
  let searchedPublicWeb = false;
  let bootstrapFailure: string | null = null;
  let lastBrowserLoopKey: string | null = null;
  let browserLoopRepeats = 0;
  for (const observation of state.observations) {
    const { tool_id, invocation_id } = observation;
    if (tool_id === 'browser_search_public_web') {
      if (searchedPublicWeb) protocolError('repeated search receipt conflict');
      searchedPublicWeb = true;
    }
    research.restore(observation);
    if (observation.view === 'projected' || observation.result.status === 'ok')
      accepted.add(invocation_id);
    else {
      const outcome = classifyToolOutcome(
        tool_id,
        observation.result.status,
        observation.result.error.code,
      );
      if (outcome === 'unknown') bootstrapFailure = 'TOOL_EFFECT_UNKNOWN';
      else if (
        bootstrapFailure !== 'TOOL_EFFECT_UNKNOWN' &&
        !(state.delegated && isRecoverableToolFailure(outcome)) &&
        !(state.delegated && outcome === 'denied' && state.restoredPause)
      )
        bootstrapFailure = observation.result.error.code;
    }
  }

  // Ledger order follows proposals, not completion times. Keep permission
  // stops and receipt eligibility identical for single calls and read groups.
  function recordOutcome(tool_id: string, outcome: ToolOutcome, args: Record<string, unknown>) {
    const { invocationId: invocation_id } = outcome;
    if (research.recordTool(tool_id)) research.accept(invocation_id, outcome, args);
    state.nextCall++;
    toolRefs.push(invocation_id);
    if (tool_id === 'browser_search_public_web') searchedPublicWeb = true;
    if (outcome.status === 'ok') accepted.add(invocation_id);
    else if (
      state.delegated &&
      outcome.status === 'denied' &&
      ['TOOL_DENIED', 'TOOL_FORBIDDEN'].includes(outcome.error.code)
    )
      state.hardDenied = outcome.error.code;
    const result =
      outcome.status === 'ok'
        ? { status: outcome.status, result: outcome.result }
        : { status: outcome.status, error: outcome.error };
    return HarnessObservationSchema.parse({ view: 'full', invocation_id, tool_id, result });
  }

  const message = (role: 'system' | 'user' | 'assistant', content: string) => {
    context.protectedMessages.push({ role, content });
  };
  const researchGuidance = async () =>
    research.finishGuidance(
      budget.canStartModel &&
        toolRefs.length < 64 &&
        (ops.permitsTool
          ? await ops.permitsTool('browser_research_public_web')
          : toolNames.has('browser_research_public_web')),
    );
  const finish = async (code?: string) => {
    await ops.finish({
      outcome: code ? 'failed' : 'done',
      usage: budget.usage(),
      ...(code && { error: { code, message: `Harness stopped: ${code}` } }),
    });
  };
  const checkpoint = async () => {
    for (;;) {
      const snapshot = state.snapshot();
      try {
        return (await ops.writeSnapshot(snapshot)).checkpoint_ref;
      } catch (error) {
        // v4 snapshots carry both entries and full observations; project seen
        // observations when needed so the restored start frame stays within 1 MiB.
        if (
          error instanceof ApplicationError &&
          error.errorCode === 'HARNESS_CONTEXT_LIMIT' &&
          (await context.projectOldest())
        )
          continue;
        throw error;
      }
    }
  };
  const pausePoint = async (automatic = false, beforePause?: () => void) => {
    if (!(await ops.pauseProbe(automatic ? { auto_compact: true } : {})).pending) return false;
    const prevProtectedCount = context.protectedMessages.length;
    beforePause?.();
    for (;;) {
      const snapshot = state.snapshot();
      try {
        const paused = (await ops.pausePoint({ context: snapshot })).paused;
        if (!paused) context.protectedMessages.length = prevProtectedCount;
        return paused;
      } catch (error) {
        if (
          error instanceof ApplicationError &&
          error.errorCode === 'HARNESS_CONTEXT_LIMIT' &&
          (await context.projectOldest())
        )
          continue;
        context.protectedMessages.length = prevProtectedCount;
        throw error;
      }
    }
  };

  if (bootstrapFailure) return finish(bootstrapFailure);
  const { approval } = start;
  let directReleaseTool: 'browser_use' | 'desktop_use' | null = null;
  if (state.waiting) {
    const observation = state.observations.find(
      ({ invocation_id }) => invocation_id === state.waiting!.invocation_id,
    );
    const pending = observation?.view === 'full' ? approvalOf(observation.result) : null;
    if (
      !approval ||
      approval.kind === 'task' ||
      approval.approval_id !== state.waiting.approval_id ||
      pending?.id !== approval.approval_id ||
      pending.kind !== approval.kind
    )
      protocolError('approval decision does not match the frozen observation');
    if (approval.status !== 'approved') return finish(`APPROVAL_${approval.status}`);
    state.waiting = null;
    if (approval.kind === 'browser') {
      directReleaseTool = 'browser_use';
    } else if (approval.kind === 'desktop') {
      directReleaseTool = 'desktop_use';
    } else {
      message(
        'user',
        'Actual document authorization decision for the original frozen proposal. This is authorization, not a completed write. Choose workspace_apply_replace with {approval_id} from this original approval, then obtain a new workspace_read of the target to verify the actual outcome: ' +
          JSON.stringify(approval),
      );
    }
  } else if (approval) protocolError('approval has no corresponding waiting observation');

  if (state.compactControl) {
    if (state.waiting || state.pendingModel || context.units.length || toolRefs.length)
      protocolError('invalid compact control context');
    if (state.restoredPause) return finish();
    if (await pausePoint()) return;
    return finish('COMPACT_PAUSE_UNAVAILABLE');
  }
  const notePausedBeforeDirectRelease = () => {
    // Pause snapshots cannot retain `waiting` (`pause.ts` rejects it), so a continued
    // attempt will not have `initial.approval` to dispatch `release`. Record the exact
    // fact before persisting the pause snapshot so a later continue never guesses or
    // repeats the original action.
    if (directReleaseTool === 'browser_use') {
      message(
        'user',
        'The run was paused before the approved browser release was dispatched. Do not repeat the original click, submit, or release action; report truthfully that the approved request was not sent.',
      );
    } else if (directReleaseTool === 'desktop_use') {
      message(
        'user',
        'The run was paused before the approved desktop release was dispatched. Do not repeat the original desktop action or release; report truthfully that the approved action was not sent.',
      );
    }
  };
  if (await pausePoint(false, notePausedBeforeDirectRelease)) return;
  if (directReleaseTool) {
    // Trusted runtime dispatches the bound one-shot release directly after approval
    // resume without spending an extra LLM turn to decide whether to release.
    // Preserves pause safe-points, one-shot claim, live authority checks,
    // revocation/cancellation checks, and snapshot v4 data-only observation framing.
    const releaseArgs = { type: 'release' as const };
    if (!toolNames.has(directReleaseTool)) return finish('TOOL_DENIED');
    if (ops.permitsTool && !(await ops.permitsTool(directReleaseTool)))
      return finish('TOOL_DENIED');
    if (toolRefs.length >= 64) return finish('HARNESS_CONTEXT_LIMIT');
    if (state.nextCall >= Number.MAX_SAFE_INTEGER) protocolError('tool call key overflow');
    let reservation: Awaited<ReturnType<HarnessSessionOperations['reserveTool']>>;
    for (;;) {
      reservation = await ops.reserveTool({
        call_key: `harness/${state.nextCall}`,
        tool_id: directReleaseTool,
        args: releaseArgs,
      });
      if (!('pause_requested' in reservation)) break;
      if (await pausePoint(false, notePausedBeforeDirectRelease)) return;
    }
    const id = reservation.invocation_id;
    const reply = await captureRuntimeReply<ToolInvokeReply>((accept) =>
      ops.invokeTool({ invocation_id: id, tool_id: directReleaseTool, args: releaseArgs }, accept),
    );
    const outcome = 'auxiliary_usage' in reply ? reply.outcome : reply;
    if ('auxiliary_usage' in reply) protocolError('unexpected auxiliary usage');
    if (outcome.invocationId !== id) protocolError('tool reply changed invocation');
    const classification = classifyToolOutcome(
      directReleaseTool,
      outcome.status,
      outcome.status === 'ok' ? undefined : outcome.error.code,
    );
    if (classification === 'unknown') return finish('TOOL_EFFECT_UNKNOWN');
    const observation = recordOutcome(directReleaseTool, outcome, releaseArgs);
    // Append as a standard data-only observation (user entry) rather than fabricating
    // a synthetic assistant/tool_calls pair, keeping snapshot v4 validation intact.
    context.append(observation);
    if (outcome.status !== 'ok') {
      // Only checkpoint completed failures; denied audit-mode invocations (such as
      // Bot permission revocation during prepareRead) keep their reservation row
      // uncompleted so validateSnapshot rejects checkpointing them (matches L663).
      if (!state.delegated || outcome.status === 'failed') {
        await checkpoint();
      }
      return finish(outcome.error.code);
    }
    message(
      'user',
      directReleaseTool === 'desktop_use'
        ? 'The user approved the frozen high-risk desktop action, and the trusted runtime has already dispatched that release once (see the accepted desktop_use released observation and its attached post-action screenshot/elements). Never repeat the action or call release; inspect the attached observation directly to verify the outcome (only call observe if the UI was still loading).'
        : 'The user approved the original held browser request, and the trusted runtime has already dispatched that release once (see the accepted browser_use released observation). Never repeat the click, submit, or release action. Inspect the receipt and observe the page anew to confirm the actual business outcome before claiming success.',
    );
  }
  if (!state.restoredPause && budget.canStartModel) await context.restoreBootstrap(budget);
  while (true) {
    if (await pausePoint()) return;
    let model = state.pendingModel;
    if (!model) {
      if (!budget.canStartModel) return finish('BUDGET_EXCEEDED');
      const { candidate, autoCompactRequested } = await context.measure(budget, true);
      if (state.protocol === 'harness/v8' && (await pausePoint(autoCompactRequested))) return;
      const result = await readRuntimeModel(ops, budget, candidate, () => context.markSeen());
      if (result.type === 'pause_requested') continue;
      if (result.type === 'failed') return finish(result.error.code);
      model = result.reply.message;
    }
    const { content, tool_calls } = model;
    if (budget.knownTokens > budget.maxTokens) return finish('BUDGET_EXCEEDED');
    if (tool_calls.length && budget.knownTokens >= budget.maxTokens)
      return finish('BUDGET_EXCEEDED');
    const batch = tool_calls.length > 1 ? readBatch(tool_calls, state, toolPolicyContext) : null;
    if (
      tool_calls.length > 1 &&
      (!batch || !(await ops.permitsBatch(batch.map((input) => input.tool_id))))
    ) {
      // Invalid/oversize replies are charged, but never become executable pause state.
      state.pendingModel = null;
      message(
        'system',
        'None of the proposed calls was executed. Use one currently offered call, or up to six independent eligible local reads with unique IDs and complete arguments. Never batch writes, approvals, external calls or finish_goal. Respect the remaining receipt limit; finish truthfully when no slots remain.',
      );
      continue;
    }
    state.pendingModel = model;
    if (await pausePoint()) return;
    state.pendingModel = null;
    const call = tool_calls[0];
    if (!call) {
      if (!content) protocolError('model returned an empty answer');
      // For explicitly eligible pure conversational answers with no tool calls, continuation
      // receipts, blocked flags, or active research/correction states, commit the already-streamed
      // prose via finishGoal directly so users get live token-by-token streaming without an extra turn.
      if (
        directAnswerEligible &&
        state.delegated &&
        !state.closingGoal &&
        !state.hardDenied &&
        !research.active &&
        !searchedPublicWeb &&
        !start.approval &&
        state.observations.length === 0 &&
        toolRefs.length === 0 &&
        accepted.size === 0
      ) {
        const direct = await ops.finishGoal({
          goal_result: {
            status: 'completed',
            outcomes: [{ description: '直接回答', status: 'achieved', receipt_refs: [] }],
            clarification: null,
            answer: content,
          },
          usage: budget.usage(),
        });
        if (direct.accepted) return;
      }
      message('assistant', content);
      message(
        'system',
        'The previous prose has not finished this goal. ' +
          (research.active && !state.closingGoal && !state.hardDenied
            ? await researchGuidance()
            : 'Review the actual requested outcomes and accepted receipts; call finish_goal now with a truthful structured result. Do not repeat accepted effects.'),
      );
      continue;
    }
    const { name, arguments: raw } = call.function;
    const assistant = { role: 'assistant' as const, content: content ?? '', tool_calls };
    const toolEntry = (text: string, id = call.id) => ({
      role: 'tool' as const,
      tool_call_id: id,
      content: text,
    });
    if (state.delegated && name === 'finish_goal') {
      const parsed = GoalResultSchema.safeParse(parseObject(raw));
      const valid =
        parsed.success &&
        parsed.data.outcomes.every(({ receipt_refs }) =>
          receipt_refs.every((id) => accepted.has(id)),
        );
      const correction =
        valid && !state.closingGoal && !state.hardDenied
          ? research.missingEvidence(parsed.data)
          : null;
      const feedback = correction
        ? { ...invalidGoal, message: correction }
        : valid
          ? await ops.finishGoal({ goal_result: parsed.data, usage: budget.usage() })
          : invalidGoal;
      if (feedback.accepted) return;
      if (!correction) state.closingGoal = true;
      context.protectedMessages.push(assistant, toolEntry(JSON.stringify(feedback)));
      message(
        'system',
        correction
          ? await researchGuidance()
          : 'Correct only the structured result using the accepted receipts; no further business actions are allowed. The original iteration/token budget still applies.',
      );
      continue;
    }
    if (state.hardDenied || state.closingGoal) {
      message(
        'system',
        state.closingGoal
          ? 'Goal completion is awaiting a valid structured result. The proposed business call was not executed. Call finish_goal only; preserve actual accepted receipts.'
          : `This Run stopped business actions after ${state.hardDenied}. The proposed tool call was not executed. Call finish_goal with truthful blocked/partial outcomes and preserve already accepted receipts.`,
      );
      continue;
    }
    if (batch) {
      const reservation = await ops.reserveToolBatch(batch);
      if ('pause_requested' in reservation) {
        state.pendingModel = model;
        continue;
      }
      const replies = await invokeBatch(ops, batch, reservation.invocation_ids);
      if (replies.some((reply) => reply.status === 'unknown')) return finish('TOOL_EFFECT_UNKNOWN');
      let failure: string | undefined;
      for (const [i, outcome] of replies.entries()) {
        const { tool_id, args } = batch[i]!;
        const observation = recordOutcome(tool_id, outcome, args);
        const entry = toolEntry(
          JSON.stringify(state.delegated ? observation : outcome),
          tool_calls[i]!.id,
        );
        context.append(observation, i === 0 ? [assistant, entry] : [entry]);
        if (outcome.status !== 'ok' && (!state.delegated || outcome.status === 'failed'))
          failure ??= outcome.error.code;
      }
      if (failure) {
        await checkpoint();
        return finish(failure);
      }
      continue;
    }
    const isResearch = name === 'browser_research_public_web';
    if (!toolNames.has(name) || researchToolRole(toolPolicyContext, name) === null)
      return finish('TOOL_DENIED');
    if (name === 'browser_search_public_web' && searchedPublicWeb) {
      message(
        'system',
        'Public web search can be called at most once in this Run. The proposed search was not executed. Continue with the remaining authorized steps or finish_goal using the actual search outcome.',
      );
      continue;
    }
    if (ops.permitsTool && !(await ops.permitsTool(name))) {
      // Once a loaded skill with non-empty allowed_tools has narrowed the frozen
      // catalog, treat a disallowed proposal as a permission stop. Unconstrained
      // skills keep the same soft guidance used when no skill is loaded.
      const narrowedByLoadedSkill = context.units.some(({ observation }) => {
        if (
          observation.tool_id !== 'load_skill' ||
          observation.view !== 'full' ||
          observation.result.status !== 'ok' ||
          observation.result.result.kind !== 'skill_loaded'
        )
          return false;
        const loaded = observation.result.result.skill;
        const candidate = toolPolicyContext?.skillCatalog?.find(
          (item) => item.id === loaded.id && item.revision === loaded.revision,
        );
        return Boolean(candidate?.allowed_tools?.length);
      });
      if (name === 'load_skill' || narrowedByLoadedSkill) return finish('TOOL_DENIED');
      message(
        'system',
        'The proposed tool is no longer available for this Run under its current source and authorization restrictions. The call was not executed. Continue only with the currently offered tools, or call finish_goal with truthful partial/blocked outcomes.',
      );
      continue;
    }
    // Retain malformed load arguments as a schema-invalid object so the local
    // loader records a correctable denial instead of treating it as protocol failure.
    const args = isResearch
      ? research.arguments(raw)
      : (parseObject(raw) ?? (name === 'load_skill' ? { invalid_input: raw } : null));
    if (!args) {
      if (!isResearch) protocolError('invalid tool arguments');
      message(
        'system',
        'The proposed web research action was not executed. Pass {"query":"concise public terms"} with optional purpose (find_sources or verify_facts), or exactly {"sources":["accepted source_id"]} with one to six unique source IDs from this Run\'s search results. Do not supply URLs. If you already have enough evidence, call finish_goal instead.',
      );
      continue;
    }
    if (toolRefs.length >= 64) return finish('HARNESS_CONTEXT_LIMIT');
    if (state.nextCall >= Number.MAX_SAFE_INTEGER) protocolError('tool call key overflow');
    const reservation = await ops.reserveTool({
      call_key: `harness/${state.nextCall}`,
      tool_id: name,
      args,
    });
    if ('pause_requested' in reservation) {
      state.pendingModel = model;
      continue;
    }
    const id = reservation.invocation_id;
    const reply = await captureRuntimeReply<ToolInvokeReply>((accept) =>
      ops.invokeTool({ invocation_id: id, tool_id: name, args }, accept),
    );
    const outcome = 'auxiliary_usage' in reply ? reply.outcome : reply;
    if ('auxiliary_usage' in reply) {
      if (!state.delegated || name !== 'learn_docs_search' || outcome.replayed)
        protocolError('unexpected auxiliary usage');
      budget.acceptAuxiliaryUsage(reply.auxiliary_usage);
    }
    if (outcome.invocationId !== id) protocolError('tool reply changed invocation');
    const classification = classifyToolOutcome(
      name,
      outcome.status,
      outcome.status === 'ok' ? undefined : outcome.error.code,
    );
    if (classification === 'unknown') return finish('TOOL_EFFECT_UNKNOWN');
    const observation = recordOutcome(name, outcome, args);
    const deferFailure =
      name === 'feishu_docx_read' && outcome.status === 'failed' && state.protocol === 'harness/v8';
    const pending = approvalOf(outcome);
    if (
      pending &&
      state.delegated &&
      !(
        (pending.kind === 'document' &&
          name === 'workspace_propose_replace' &&
          toolNames.has('workspace_apply_replace')) ||
        (pending.kind === 'browser' && name === 'browser_use' && state.protocol === 'harness/v8') ||
        (pending.kind === 'desktop' && name === 'desktop_use' && state.protocol === 'harness/v8')
      )
    )
      protocolError('delegated proposal cannot suspend this Run');
    if (!pending || state.protocol === 'harness/v8') {
      const body = pending
        ? observation
        : state.delegated
          ? modelObservationView(observation)
          : outcome;
      // A successful loader supplies bounded user steps, not arbitrary tool-output
      // instructions. Use the same explicit framing on first delivery and restore.
      const skillLoaded =
        observation.view === 'full' &&
        observation.tool_id === 'load_skill' &&
        observation.result.status === 'ok' &&
        observation.result.result.kind === 'skill_loaded';
      context.append(
        observation,
        skillLoaded
          ? [assistant, toolEntry(observationEntry(observation).content)]
          : [assistant, toolEntry(JSON.stringify(body))],
      );
    }
    if (
      outcome.status !== 'ok' &&
      (!state.delegated || outcome.status === 'failed') &&
      !deferFailure &&
      !(state.delegated && isRecoverableToolFailure(classification))
    ) {
      await checkpoint();
      return finish(outcome.error.code);
    }
    if (pending) {
      state.waiting = { approval_id: pending.id, invocation_id: id };
      const ref = await checkpoint();
      await ops.suspend({ checkpoint_ref: ref, invocation_id: id, approval_id: pending.id });
      return;
    }
    if (deferFailure) {
      await checkpoint();
      return finish(outcome.error.code);
    }
    if (name === 'browser_use' && toolNames.has('browser_use')) {
      const fingerprint = browserLoopFingerprint(args, outcome);
      if (fingerprint === lastBrowserLoopKey) {
        browserLoopRepeats++;
      } else {
        lastBrowserLoopKey = fingerprint;
        browserLoopRepeats = 1;
      }
      if (browserLoopRepeats >= BROWSER_LOOP_REPEAT_THRESHOLD) {
        browserLoopRepeats = 0;
        message(
          'system',
          'Repeated identical browser_use actions produced no observable progress. Stop retrying the same step: try an alternative page action/navigation, call browser_use {"type":"wait_for_user"} to request manual takeover, or call finish_goal to report the blocker truthfully.',
        );
      }
    }
  }
}
