import { findReminderDirective } from '@along/time-core';
import {
  GoalResultSchema,
  HarnessObservationSchema,
  type HarnessR3ContextStart,
} from '@along/contracts';
import { ApplicationError } from '../../platform/errors.js';
import type { HarnessSessionOperations } from './session.js';
import type { ToolInvokeReply } from './tools.js';
import type { ToolResult } from '../tools/contracts.js';
import { hasMemoryWriteDirective, isAccountMemoryAdvice } from './memory-tool-scope.js';
import { modelObservationView, RuntimeContext } from './runtime-context.js';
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
  return null;
}

function recoverableFailure(state: RuntimeState, tool: string, status: string): boolean {
  return (
    state.delegated &&
    status === 'failed' &&
    (tool === 'learn_docs_search' ||
      tool === 'browser_read_public_page' ||
      tool === 'browser_download_public_csv' ||
      tool === 'browser_search_public_web' ||
      tool === 'browser_research_public_web')
  );
}

// Direct-stream auto-completion is reserved strictly for plain conversational Q&A; any
// actionable delegation, reminder/timezone/file/download/search/memory-write request, or
// clarification-bearing turn must go through structured finish_goal so blocked/clarification
// states are never silently promoted to achieved.
const actionableDelegationPattern =
  /https?:\/\/|提醒|待办|取消|日程|时区|闹钟|倒计时|工作区|文件|文档|表格|下载|上传|创建|新建|写入|修改|改成|改为|保存|删除|删掉|记住|记下|忘掉|忘记|定期|每周|每天|定时|核对|复查|发送|转发|联网|搜索|检索|查一下|帮我查|\b(?:remind|reminder|cancel|timer|alarm|countdown|schedule|timezone|workspace|file|document|csv|download|upload|create|write|edit|save|delete|remember|forget|send|search|browse|lookup|follow[- ]?up)\b/iu;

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
  // Unconditionally exclude canonical reminder directives and explicit memory-write commands
  // before checking vetted read-only memory advice shortcuts (e.g. "明天记得叫我起床").
  if (findReminderDirective(text) !== -1 || hasMemoryWriteDirective(text)) return false;
  if (isAccountMemoryAdvice(text)) return true;
  return !actionableDelegationPattern.test(text);
}

export async function executeRuntimeLoop(
  state: RuntimeState,
  start: Start,
  ops: HarnessSessionOperations,
  options?: { directAnswerEligible?: boolean },
): Promise<void> {
  const directAnswerEligible = options?.directAnswerEligible === true;
  const { budget, toolRefs, toolNames } = state;
  const context = new RuntimeContext(ops, state.context);
  const accepted = new Set<string>();
  const continuation = start.trusted_context?.continuation;
  if (continuation && 'receipts' in continuation) {
    for (const { invocation_id } of continuation.receipts) accepted.add(invocation_id);
  }
  const research = new RuntimeResearch();
  let searchedPublicWeb = false;
  let bootstrapFailure: string | null = null;
  for (const observation of state.observations) {
    const { tool_id, invocation_id } = observation;
    if (tool_id === 'browser_search_public_web') {
      if (state.observations.length !== 1) protocolError('exclusive search receipt conflict');
      searchedPublicWeb = true;
    }
    if (tool_id === 'browser_research_public_web') {
      if (!research.active && observation !== state.observations[0])
        protocolError('exclusive research receipt conflict');
      research.restore(observation);
    } else if (research.active) protocolError('exclusive research receipt conflict');
    if (observation.view === 'projected' || observation.result.status === 'ok')
      accepted.add(invocation_id);
    else if (observation.result.status === 'unknown') bootstrapFailure = 'TOOL_EFFECT_UNKNOWN';
    else if (
      bootstrapFailure !== 'TOOL_EFFECT_UNKNOWN' &&
      !recoverableFailure(state, tool_id, observation.result.status) &&
      !(state.delegated && observation.result.status === 'denied' && state.restoredPause)
    )
      bootstrapFailure = observation.result.error.code;
  }

  const message = (role: 'system' | 'user' | 'assistant', content: string) => {
    context.protectedMessages.push({ role, content });
  };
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
  const pausePoint = async (automatic = false) => {
    if (!(await ops.pauseProbe(automatic ? { auto_compact: true } : {})).pending) return false;
    for (;;) {
      const snapshot = state.snapshot();
      try {
        return (await ops.pausePoint({ context: snapshot })).paused;
      } catch (error) {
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

  if (bootstrapFailure) return finish(bootstrapFailure);
  const { approval } = start;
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
    message(
      'user',
      (approval.kind === 'browser'
        ? 'The user approved the original held browser request. Call the release action of browser_use to dispatch that original request once; never repeat the click or submit. Inspect the receipt before claiming any outcome: '
        : 'Actual document authorization decision for the original frozen proposal. This is authorization, not a completed write. Choose workspace_apply_replace with {approval_id} from this original approval, then obtain a new workspace_read of the target to verify the actual outcome: ') +
        JSON.stringify(approval),
    );
  } else if (approval) protocolError('approval has no corresponding waiting observation');

  if (state.compactControl) {
    if (state.waiting || state.pendingModel || context.units.length || toolRefs.length)
      protocolError('invalid compact control context');
    if (state.restoredPause) return finish();
    if (await pausePoint()) return;
    return finish('COMPACT_PAUSE_UNAVAILABLE');
  }
  if (await pausePoint()) return;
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
    if (tool_calls.length > 1) {
      message(
        'system',
        'Your last response proposed multiple tool calls despite the single-call protocol. None of those proposed calls was executed. Continue with exactly one tool call per response, using actual results before choosing the next action.',
      );
      continue;
    }
    if (tool_calls.length && budget.knownTokens >= budget.maxTokens)
      return finish('BUDGET_EXCEEDED');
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
            ? research.finishGuidance()
            : 'Review the actual requested outcomes and accepted receipts; call finish_goal now with a truthful structured result. Do not repeat accepted effects.'),
      );
      continue;
    }
    const { name, arguments: raw } = call.function;
    const assistant = { role: 'assistant' as const, content: content ?? '', tool_calls: [call] };
    const toolEntry = (text: string) => ({
      role: 'tool' as const,
      tool_call_id: call.id,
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
          ? research.finishGuidance()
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
    const isResearch = name === 'browser_research_public_web';
    if (research.active && !isResearch) {
      message(
        'system',
        "Public web research is this Run's sole business tool. The proposed call was not executed. Continue with browser_research_public_web only if evidence is still needed, or call finish_goal.",
      );
      continue;
    }
    if (!toolNames.has(name)) return finish('TOOL_DENIED');
    if (searchedPublicWeb) {
      message(
        'system',
        "Public web search was this Run's sole business tool. The proposed call was not executed. Call finish_goal only, using the actual search outcome.",
      );
      continue;
    }
    if (name === 'browser_search_public_web' && toolRefs.length) {
      message(
        'system',
        'Public web search is only available as the first and sole business tool. The proposed search was not executed. Continue without public web search.',
      );
      continue;
    }
    if (isResearch && !research.active && toolRefs.length) {
      message(
        'system',
        'Public web research must be the first and sole business tool. The proposed call was not executed. Continue without public web research.',
      );
      continue;
    }
    const args = isResearch ? research.arguments(raw) : parseObject(raw);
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
    if (outcome.status === 'unknown') return finish('TOOL_EFFECT_UNKNOWN');
    if (isResearch) research.accept(id, outcome, args);
    state.nextCall++;
    toolRefs.push(id);
    if (name === 'browser_search_public_web') searchedPublicWeb = true;
    const deferFailure =
      name === 'feishu_docx_read' && outcome.status === 'failed' && state.protocol === 'harness/v8';
    if (
      state.delegated &&
      outcome.status === 'denied' &&
      ['TOOL_DENIED', 'TOOL_FORBIDDEN'].includes(outcome.error.code)
    )
      state.hardDenied = outcome.error.code;
    if (outcome.status === 'ok') accepted.add(id);
    const result =
      outcome.status === 'ok'
        ? { status: outcome.status, result: outcome.result }
        : { status: outcome.status, error: outcome.error };
    const observation = HarnessObservationSchema.parse({
      view: 'full',
      invocation_id: id,
      tool_id: name,
      result,
    });
    const pending = approvalOf(outcome);
    if (
      pending &&
      state.delegated &&
      !(
        (pending.kind === 'document' &&
          name === 'workspace_propose_replace' &&
          toolNames.has('workspace_apply_replace')) ||
        (pending.kind === 'browser' && name === 'browser_use' && state.protocol === 'harness/v8')
      )
    )
      protocolError('delegated proposal cannot suspend this Run');
    if (!pending || state.protocol === 'harness/v8') {
      const body = pending
        ? observation
        : state.delegated
          ? modelObservationView(observation)
          : outcome;
      context.append(observation, [assistant, toolEntry(JSON.stringify(body))]);
    }
    if (
      outcome.status !== 'ok' &&
      (!state.delegated || outcome.status === 'failed') &&
      !deferFailure &&
      !recoverableFailure(state, name, outcome.status)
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
  }
}
