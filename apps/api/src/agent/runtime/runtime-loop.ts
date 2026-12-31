import { GoalResultSchema } from '@along/contracts';
import type { HarnessR3ContextStart, HarnessR3Snapshot } from '../../platform/harness-contracts';
import { ApplicationError } from '../../platform/errors.js';
import { rejection } from '../execution/context-diagnostics.js';
import type { RunToolPolicyContext } from '../tools/contracts.js';
import {
  hasMemoryWriteDirective,
  isBlockingReminderDirective,
  isDirectMemoryProfileQuestion,
  permitsMemoryContextTool,
} from './memory-tool-scope.js';
import { RuntimeContext } from './runtime-context.js';
import { readRuntimeModel } from './runtime-model.js';
import type { RuntimeState } from './runtime-state.js';
import {
  parseObject,
  RuntimeToolProtocols,
  type TerminalToolTurn,
} from './runtime-tool-protocols.js';
import type { HarnessSessionOperations } from './session.js';

type Start = HarnessR3ContextStart;
const invalidGoal = {
  accepted: false as const,
  code: 'INVALID_GOAL_RESULT' as const,
  message:
    'Goal result was not accepted. Follow the finish_goal schema: include status, nonempty outcomes, clarification (null or a valid question), and answer. Match aggregate and outcome statuses; receipt_refs must be unique accepted successful invocation UUIDs, never denied/failed/provider IDs.',
};

// Direct-stream completion needs positive proof of a read-only personal advice/profile
// question and a strictly local read-only tool surface. Other requests must go through
// finish_goal so refusals and blocked outcomes cannot become completed/achieved.
export function isDirectAnswerEligible(start: Start, flags: { followup?: boolean } = {}): boolean {
  if (flags.followup || start.trusted_context?.continuation) return false;
  const supplied = start.r3_context;
  const input = supplied && 'input' in supplied ? supplied.input : start.snapshot?.context.input;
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
  const { budget } = state;
  const context = new RuntimeContext(ops, state.context);
  const tools = new RuntimeToolProtocols(state, context, ops, options?.toolPolicyContext ?? null);
  const { accepted } = tools;
  const bootstrapFailure = tools.restoreHistory(start.trusted_context?.continuation ?? null);
  const message = (role: 'system' | 'assistant', content: string) => {
    context.protectedMessages.push({ role, content });
  };
  const finish = async (code: string) => {
    await ops.finish({
      outcome: 'failed',
      usage: budget.usage(),
      error: { code, message: `Harness stopped: ${code}` },
    });
  };
  const persistSnapshot = async <T>(
    persist: (snapshot: HarnessR3Snapshot) => Promise<T>,
    onRejected?: () => void,
  ): Promise<T> => {
    for (;;) {
      const snapshot = state.snapshot();
      try {
        return await persist(snapshot);
      } catch (error) {
        // Project seen observations if the restored v4 start frame would exceed 1 MiB.
        if (
          error instanceof ApplicationError &&
          error.errorCode === 'HARNESS_CONTEXT_LIMIT' &&
          (await context.projectOldest())
        )
          continue;
        onRejected?.();
        throw error;
      }
    }
  };
  const pausePoint = async (beforePause?: () => void) => {
    if (!(await ops.pauseProbe()).pending) return false;
    const prevProtectedCount = context.protectedMessages.length;
    const reset = () => {
      context.protectedMessages.length = prevProtectedCount;
    };
    beforePause?.();
    const { paused } = await persistSnapshot(
      (snapshot) => ops.pausePoint({ context: snapshot }),
      reset,
    );
    if (!paused) reset();
    return paused;
  };
  const stopForTool = async (result: TerminalToolTurn) => {
    if (result.kind === 'failed') {
      if (result.checkpoint) await persistSnapshot((snapshot) => ops.writeSnapshot(snapshot));
      await finish(result.code);
    } else if (result.kind === 'approval') {
      const { approval_id, invocation_id } = result;
      state.waiting = { approval_id, invocation_id };
      const { checkpoint_ref } = await persistSnapshot((snapshot) => ops.writeSnapshot(snapshot));
      await ops.suspend({ checkpoint_ref, invocation_id, approval_id });
    }
  };

  if (bootstrapFailure) return finish(bootstrapFailure);
  const resumed = await tools.resumeApproval(start.approval, pausePoint);
  if (resumed) return stopForTool(resumed);
  if (!state.restoredPause && budget.canStartModel) await context.restoreBootstrap(budget);
  while (true) {
    if (await pausePoint()) return;
    let model = state.pendingModel;
    if (!model) {
      if (!budget.canStartModel) {
        ops.observeContext?.({ phase: 'rejected', reason: 'budget' });
        return finish('BUDGET_EXCEEDED');
      }
      let candidate;
      try {
        candidate = await context.measure(budget, true);
      } catch (error) {
        if (error instanceof ApplicationError) ops.observeContext?.(rejection(error.errorCode));
        throw error;
      }
      if (await pausePoint()) return;
      const result = await readRuntimeModel(ops, budget, candidate, () => context.markSeen());
      if (result.type === 'pause_requested') continue;
      if (result.type === 'failed') return finish(result.error.code);
      model = result.reply.message;
    }
    const { content, tool_calls } = model;
    if (budget.knownTokens > budget.maxTokens) return finish('BUDGET_EXCEEDED');
    if (tool_calls.length && budget.knownTokens >= budget.maxTokens)
      return finish('BUDGET_EXCEEDED');
    const batch = tool_calls.length > 1 ? await tools.readBatch(tool_calls) : null;
    if (tool_calls.length > 1 && !batch) {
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
      if (!content)
        throw new ApplicationError(502, 'HARNESS_PROTOCOL_ERROR', 'model returned an empty answer');
      if (
        options?.directAnswerEligible === true &&
        state.delegated &&
        !state.closingGoal &&
        !state.hardDenied &&
        !start.approval &&
        state.toolRefs.length === 0 &&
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
        'The previous prose has not finished this goal. ' + (await tools.goalGuidance()),
      );
      continue;
    }
    if (state.delegated && call.function.name === 'finish_goal') {
      const parsed = GoalResultSchema.safeParse(parseObject(call.function.arguments));
      const valid =
        parsed.success &&
        parsed.data.outcomes.every(({ receipt_refs }) =>
          receipt_refs.every((id) => accepted.has(id)),
        );
      const correction = valid ? tools.goalEvidenceProblem(parsed.data) : null;
      const feedback = correction
        ? { ...invalidGoal, message: correction }
        : valid
          ? await ops.finishGoal({ goal_result: parsed.data, usage: budget.usage() })
          : invalidGoal;
      if (feedback.accepted) return;
      if (!correction) state.closingGoal = true;
      context.protectedMessages.push(
        { role: 'assistant', content: content ?? '', tool_calls },
        { role: 'tool', tool_call_id: call.id, content: JSON.stringify(feedback) },
      );
      message(
        'system',
        correction
          ? await tools.goalGuidance()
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
    const result = await tools.execute(model, batch);
    if (result?.kind === 'retry') state.pendingModel = model;
    else if (result) return stopForTool(result);
  }
}
