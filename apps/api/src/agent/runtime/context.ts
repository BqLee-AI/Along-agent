import type { PoolClient } from 'pg';
import { withOwnerRead } from '../../db/transaction.js';
import { runWithDbOwner } from '../../db/rls-context.js';
import { z } from 'zod';
import {
  HARNESS_CONTEXT_PROTOCOL_VERSION,
  HARNESS_MAX_FRAME_BYTES,
  HarnessR3ContextStartSchema,
  type HarnessR3ContextStart,
  type HarnessR3Snapshot,
  type HarnessApprovalDecision,
} from '@along/contracts';
import { ApplicationError, stateConflict } from '../../platform/errors.js';
import { omitRetainedDocxObservations } from '../tools/invocations/context-source.js';
import { readRunContextObservations } from '../tools/invocations/context-query.js';
import {
  projectFrozenMcpToolDefinition,
  selectDelegationToolDefinitions,
  R3_COMPACT_MEMORY_TOOL_DEFINITIONS,
  R3_MEMORY_SOURCE_TOOL_DEFINITION,
  LOAD_SKILL_RESERVED_TOOL_DEFINITION,
} from '../tools/catalog.js';
import { buildFrozenMcpToolPolicies } from '../tools/definitions.js';
import type { ConversationDeps, RunContext } from '../execution/contracts.js';
import { readRunContextPolicy } from '../../features/conversations/public.js';
import { withRunTransaction, type RunOwnership } from '../execution/driver/ownership.js';
import {
  latestAttemptId,
  requirePool,
  lockRun,
  type LockedRun,
  type RunRow,
  validateR3SnapshotContext,
  readR3Context,
  readR3ControlContext,
  AutoCompactPolicySchema,
  isActiveExecutionProfile,
} from '../../features/conversations/public.js';
import { supportsFrozenTools } from './frozen-tool-eligibility.js';
import { resolveRunSelection } from '../../features/model-providers/public.js';

export function unavailable(): ApplicationError {
  return new ApplicationError(503, 'HARNESS_UNAVAILABLE', '原生 Agent 暂不可用。');
}
function isStale(error: unknown): boolean {
  return (
    error instanceof ApplicationError &&
    error.errorCode === 'STATE_CONFLICT' &&
    typeof error.details === 'object' &&
    error.details !== null &&
    'reason' in error.details &&
    error.details.reason === 'STALE_ATTEMPT'
  );
}

export async function withLatest<T>(
  deps: ConversationDeps,
  ownerId: string,
  conversationId: string,
  runId: string,
  action: (client: PoolClient, locked: LockedRun) => Promise<T>,
  authorize = true,
  ownership?: RunOwnership,
): Promise<T> {
  const pool = requirePool(deps);
  for (;;) {
    const attemptId = await withOwnerRead(pool, ownerId, (client) =>
      latestAttemptId(client, ownerId, runId),
    );
    try {
      return await runWithDbOwner(ownerId, () =>
        withRunTransaction(pool, ownership, async (client) => {
          if (ownership) await ownership.assert(client, runId);
          const locked = await lockRun(
            client,
            { ownerId, conversationId, runId, attemptId },
            false,
            authorize,
            'read-or-replay',
          );
          return action(client, locked);
        }),
      );
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23505')
        throw stateConflict('action idempotency key conflict');
      if (!isStale(error)) throw error;
      // resume committed after our discovery; relocate without replaying effects.
    }
  }
}

export async function contextOf(
  client: PoolClient,
  deps: ConversationDeps,
  run: RunRow,
  attemptId: string,
  requestId: string,
  checkpointId?: string,
  candidatePolicy?: { tableExists: boolean; modelBindingsExist: boolean },
): Promise<RunContext> {
  const frozen = run.frozen_context;
  if (!frozen) throw stateConflict('Run accepted input missing');
  if (!isActiveExecutionProfile(frozen.execution_profile))
    throw stateConflict('retired execution profile cannot run');
  const control = run.input_message_id === null;
  if (!control && !run.input_message_id) throw stateConflict('Run accepted input missing');
  const message = control
    ? null
    : (
        await client.query<{ content: string }>(
          `SELECT content FROM messages WHERE id=$1 AND owner_id=$2 AND conversation_id=$3 AND role='user'`,
          [run.input_message_id, run.owner_id, run.conversation_id],
        )
      ).rows[0];
  if (!control && !message) throw stateConflict('Run accepted message missing');
  const inputText = frozen.executionInputText ?? message?.content ?? '';
  if (
    deps.timeContext.ruleset_id !== frozen.rulesetId ||
    deps.timeContext.tzdb_version !== frozen.tzdbVersion ||
    (frozen.aliasVersion !== null &&
      (!deps.timeContext.available || deps.timeContext.aliases.version !== frozen.aliasVersion))
  )
    throw new ApplicationError(503, 'TZDB_UNAVAILABLE', '接纳时的时间规则暂不可用。');
  if (!control && frozen.authorization_revision !== 'delegation/1')
    throw stateConflict('retired non-delegated Run cannot resume');
  if (candidatePolicy && !candidatePolicy.modelBindingsExist)
    throw stateConflict('legacy Run model binding unavailable; cannot resume');
  const contextPolicy = candidatePolicy
    ? ((candidatePolicy.tableExists
        ? await readRunContextPolicy(client, run.owner_id, run.id)
        : null) ?? deps.harness?.contextPolicy)
    : await readRunContextPolicy(client, run.owner_id, run.id);
  const selected = await resolveRunSelection(client, run.owner_id, run.id);
  if (!selected) throw stateConflict('legacy Run model binding unavailable; cannot resume');
  if (
    !contextPolicy ||
    !deps.harness ||
    contextPolicy.model_binding.model !== selected.model_id ||
    contextPolicy.model_binding.adapter_revision !==
      deps.harness.contextPolicy.model_binding.adapter_revision
  )
    throw unavailable();
  if (!supportsFrozenTools(run)) throw stateConflict('unsupported frozen tool in historical Run');
  if (!deps.modelTransport) throw unavailable();
  const r3Context = control
    ? await readR3ControlContext(client, {
        ownerId: run.owner_id,
        conversationId: run.conversation_id,
        runId: run.id,
      })
    : await readR3Context(client, {
        ownerId: run.owner_id,
        conversationId: run.conversation_id,
        runId: run.id,
        userMessageId: run.input_message_id!,
      });
  if (
    control
      ? r3Context.input.type !== 'compact_control'
      : r3Context.input.type !== 'user' ||
        r3Context.input.message_id !== run.input_message_id ||
        r3Context.input.content !== inputText
  )
    throw stateConflict('R3 context input differs from accepted message');
  return {
    ownerId: run.owner_id,
    conversationId: run.conversation_id,
    runId: run.id,
    attemptId,
    requestId,
    execution: run.execution,
    userMessageId: run.input_message_id,
    ...(control ? { compactControl: true as const } : {}),
    inputText,
    confirmedTimezone: frozen.confirmedTimezone,
    anchorReceivedAtUtc: frozen.anchorReceivedAtUtc,
    receivedAtUtc: frozen.receivedAtUtc,
    foldChoice: frozen.foldChoice,
    timeContext: deps.timeContext,
    maxIterations: run.budget_max_iterations,
    maxTokens: run.budget_max_tokens,
    allowlist: run.tools_allowlist,
    ...(frozen.personalBot ? { personalBot: frozen.personalBot } : {}),
    ...(frozen.autoCompactPolicy
      ? { autoCompactPolicy: AutoCompactPolicySchema.parse(frozen.autoCompactPolicy) }
      : {}),
    ...(frozen.compactCompletionCap === undefined
      ? {}
      : {
          compactCompletionCap: z
            .number()
            .int()
            .positive()
            .safe()
            .parse(frozen.compactCompletionCap),
        }),
    ...(frozen.workspaceGrants ? { workspaceGrants: frozen.workspaceGrants } : {}),
    ...(frozen.feishuDocx ? { feishuDocx: frozen.feishuDocx } : {}),
    ...(frozen.localBrowserLeaseId ? { localBrowserLeaseId: frozen.localBrowserLeaseId } : {}),
    ...(frozen.browserDownloadBlock ? { browserDownloadBlock: frozen.browserDownloadBlock } : {}),
    ...(frozen.followup ? { followup: frozen.followup } : {}),
    ...(frozen.mcpTools?.length
      ? {
          mcpTools: frozen.mcpTools,
          frozenToolPolicies: buildFrozenMcpToolPolicies(frozen.mcpTools),
        }
      : {}),
    ...(deps.remoteMcpOptions ? { remoteMcpOptions: deps.remoteMcpOptions } : {}),
    ...(deps.externalActionConfig ? { externalActionConfig: deps.externalActionConfig } : {}),
    ...(deps.emailConnector?.standing ? { emailStanding: deps.emailConnector.standing } : {}),
    ...(frozen.emailReadScope?.length ? { emailReadScope: frozen.emailReadScope } : {}),
    ...(frozen.frozenMaxLookbackDays !== undefined
      ? { frozenMaxLookbackDays: frozen.frozenMaxLookbackDays }
      : {}),
    ...(frozen.frozenMaxMessages !== undefined
      ? { frozenMaxMessages: frozen.frozenMaxMessages }
      : {}),
    ...(frozen.emailWriteTargets?.length ? { emailWriteTargets: frozen.emailWriteTargets } : {}),
    ...(frozen.calendarWriteTarget ? { calendarWriteTarget: frozen.calendarWriteTarget } : {}),
    ...(frozen.modelImageInput !== undefined ? { modelImageInput: frozen.modelImageInput } : {}),
    ...(frozen.authorization_revision
      ? {
          authorizationRevision: frozen.authorization_revision,
          trustedExecutionContext: frozen.trustedExecutionContext,
        }
      : {}),
    executionProfile: frozen.execution_profile,
    ...(frozen.skillCatalog ? { skillCatalog: frozen.skillCatalog } : {}),
    r3Context,
    contextPolicy,
    ...(checkpointId ? { resumeCheckpointId: checkpointId } : {}),
  };
}

export async function restoreSnapshotContext(
  client: PoolClient,
  context: RunContext,
  snapshot: HarnessR3Snapshot,
  options?: { inspectOnly?: true },
): Promise<void> {
  await validateR3SnapshotContext(client, context, snapshot, options);
  context.r3Context = snapshot.context;
}

export function readSnapshotObservations(
  client: PoolClient,
  context: RunContext,
  snapshot: Pick<HarnessR3Snapshot, 'tool_refs'>,
  options?: { inspectOnly: true },
) {
  return readRunContextObservations(client, context, snapshot.tool_refs, {
    project:
      context.allowlist.includes('read_run_observation') ||
      context.allowlist.includes('read_attachment_slice') ||
      context.allowlist.includes('browser_use'),
    ...options,
  });
}

export const AGENT_REVISION = 'assistant/r1';

export function buildHarnessStart(
  context: RunContext,
  snapshot: HarnessR3Snapshot | null,
  observations: HarnessR3ContextStart['observations'],
  approval: HarnessApprovalDecision | null,
  compactPreview?: HarnessR3ContextStart['compact_preview'],
): HarnessR3ContextStart {
  if (!context.contextPolicy || !context.r3Context) throw unavailable();
  const mcpToolDefinitions = (context.mcpTools ?? []).map(projectFrozenMcpToolDefinition);
  const extraTools = [
    ...R3_COMPACT_MEMORY_TOOL_DEFINITIONS,
    R3_MEMORY_SOURCE_TOOL_DEFINITION,
    ...mcpToolDefinitions,
    ...(context.skillCatalog?.length ? [LOAD_SKILL_RESERVED_TOOL_DEFINITION] : []),
  ];
  const tools: HarnessR3ContextStart['tools'] = context.compactControl
    ? []
    : selectDelegationToolDefinitions(context.allowlist, extraTools);
  if (tools.length > 64) {
    throw new ApplicationError(422, 'HARNESS_CONTEXT_LIMIT', '工具上下文超过安全范围，已停下。');
  }
  if (!context.compactControl && !context.trustedExecutionContext)
    throw stateConflict('delegated trusted context required');
  const c = context.contextPolicy;
  const p = context.autoCompactPolicy;
  const autoCompact =
    !compactPreview &&
    context.r3Context.input.type === 'user' &&
    p &&
    c.input_meter !== 'unavailable' &&
    c.model_binding.model === p.model &&
    c.model_binding.adapter_revision === p.adapterRevision &&
    c.meter_revision === p.meterRevision &&
    (c.model_window_tokens === p.windowTokens ||
      (c.model_window_tokens === null && p.evidenceId === 'application-envelope-estimate/1'))
      ? {
          window_tokens: p.windowTokens,
          trigger_ratio: p.triggerRatio,
          input_reserve: p.compactInputTokens,
          output_reserve: context.compactCompletionCap ?? c.completion_cap,
          continuation_tokens: p.continuationTokens,
          continuation_iterations: p.continuationIterations,
        }
      : null;
  const r3Context = context.r3Context;
  let supplied: HarnessR3ContextStart['r3_context'] = r3Context;
  if (compactPreview || snapshot?.context === r3Context) supplied = null;
  else if (snapshot && r3Context.summary && r3Context.summary.id !== snapshot.context.summary?.id)
    supplied = { compact_summary: r3Context.summary };
  const start: HarnessR3ContextStart = {
    type: 'start',
    protocol: HARNESS_CONTEXT_PROTOCOL_VERSION,
    trusted_context: context.compactControl ? null : context.trustedExecutionContext!,
    context_policy: context.contextPolicy,
    tools,
    budget: { max_iterations: context.maxIterations, max_tokens: context.maxTokens },
    approval,
    r3_context: supplied,
    ...(compactPreview && { mode: 'measure_only', compact_preview: compactPreview }),
    ...(autoCompact && { auto_compact: autoCompact }),
    snapshot,
    observations: snapshot ? omitRetainedDocxObservations(snapshot, observations) : observations,
    workspace: null,
  };
  if (Buffer.byteLength(JSON.stringify(start), 'utf8') > HARNESS_MAX_FRAME_BYTES)
    throw new ApplicationError(422, 'HARNESS_CONTEXT_LIMIT', '工具上下文超过安全范围，已停下。');
  const parsed = HarnessR3ContextStartSchema.safeParse(start);
  if (!parsed.success) {
    // Convert schema-level tool/context size overflows into 422 HARNESS_CONTEXT_LIMIT rather than 500.
    const isSizeLimit = parsed.error.issues.some(
      (issue) =>
        issue.code === 'too_big' && (issue.path[0] === 'tools' || issue.path[0] === 'r3_context'),
    );
    if (isSizeLimit) {
      throw new ApplicationError(422, 'HARNESS_CONTEXT_LIMIT', '工具上下文超过安全范围，已停下。');
    }
    throw parsed.error;
  }
  return parsed.data;
}
