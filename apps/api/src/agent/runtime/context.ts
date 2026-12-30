import type { PoolClient } from 'pg';
import { withOwnerRead } from '../../db/transaction.js';
import { runWithDbOwner } from '../../db/rls-context.js';
import {
  HARNESS_CONTEXT_PROTOCOL_VERSION,
  HARNESS_MAX_FRAME_BYTES,
  HarnessR3ContextStartSchema,
  type HarnessR3ContextStart,
  type HarnessR3Snapshot,
  type HarnessApprovalDecision,
} from '../../platform/harness-contracts';
import { ApplicationError, stateConflict } from '../../platform/errors.js';
import { omitRetainedDocxObservations } from '../tools/invocations/context-source.js';
import { readRunContextObservations } from '../tools/invocations/context-query.js';
import {
  projectFrozenMcpToolDefinition,
  selectDelegationToolDefinitions,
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
  options: {
    checkpointId?: string;
    candidatePolicy?: { tableExists: boolean; modelBindingsExist: boolean };
    admittedThisStage?: {
      r3Context: NonNullable<RunContext['r3Context']>;
      contextPolicy: NonNullable<RunContext['contextPolicy']>;
    };
    ownership?: RunOwnership;
  } = {},
): Promise<RunContext> {
  const { checkpointId, candidatePolicy, admittedThisStage, ownership } = options;
  const frozen = run.frozen_context;
  if (!frozen) throw stateConflict('Run accepted input missing');
  if (!isActiveExecutionProfile(frozen.execution_profile))
    throw stateConflict('retired execution profile cannot run');
  if (!run.input_message_id) throw stateConflict('Run accepted input missing');
  const message = (
    await client.query<{ content: string }>(
      `SELECT content FROM messages WHERE id=$1 AND owner_id=$2 AND conversation_id=$3 AND role='user'`,
      [run.input_message_id, run.owner_id, run.conversation_id],
    )
  ).rows[0];
  if (!message) throw stateConflict('Run accepted message missing');
  const inputText = frozen.executionInputText ?? message.content;
  if (
    deps.timeContext.ruleset_id !== frozen.rulesetId ||
    deps.timeContext.tzdb_version !== frozen.tzdbVersion ||
    (frozen.aliasVersion !== null &&
      (!deps.timeContext.available || deps.timeContext.aliases.version !== frozen.aliasVersion))
  )
    throw new ApplicationError(503, 'TZDB_UNAVAILABLE', '接纳时的时间规则暂不可用。');
  if (frozen.authorization_revision !== 'delegation/1')
    throw stateConflict('retired non-delegated Run cannot resume');
  if (candidatePolicy && !candidatePolicy.modelBindingsExist)
    throw stateConflict('legacy Run model binding unavailable; cannot resume');
  const contextPolicy =
    admittedThisStage?.contextPolicy ??
    (candidatePolicy
      ? ((candidatePolicy.tableExists
          ? await readRunContextPolicy(client, run.owner_id, run.id)
          : null) ?? deps.harness?.contextPolicy)
      : await readRunContextPolicy(client, run.owner_id, run.id));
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
  const r3Context =
    admittedThisStage?.r3Context ??
    (await readR3Context(client, {
      ownerId: run.owner_id,
      conversationId: run.conversation_id,
      runId: run.id,
      userMessageId: run.input_message_id,
    }));
  if (
    r3Context.input.type !== 'user' ||
    r3Context.input.message_id !== run.input_message_id ||
    r3Context.input.content !== inputText
  )
    throw stateConflict('R3 context input differs from accepted message');
  return runContextFromFrozen(
    deps,
    frozen,
    {
      ownerId: run.owner_id,
      conversationId: run.conversation_id,
      runId: run.id,
      attemptId,
      requestId,
      execution: run.execution,
      userMessageId: run.input_message_id,
      inputText,
      maxIterations: run.budget_max_iterations,
      maxTokens: run.budget_max_tokens,
      allowlist: run.tools_allowlist,
      ...(ownership ? { ownership } : {}),
      ...(checkpointId ? { resumeCheckpointId: checkpointId } : {}),
    },
    r3Context,
    contextPolicy,
  );
}

/** Project already accepted facts; historical eligibility is checked by contextOf. */
export function runContextFromFrozen(
  deps: ConversationDeps,
  frozen: NonNullable<RunRow['frozen_context']>,
  binding: Pick<
    RunContext,
    | 'ownerId'
    | 'conversationId'
    | 'runId'
    | 'attemptId'
    | 'requestId'
    | 'execution'
    | 'userMessageId'
    | 'inputText'
    | 'maxIterations'
    | 'maxTokens'
    | 'allowlist'
    | 'ownership'
    | 'resumeCheckpointId'
  >,
  r3Context: NonNullable<RunContext['r3Context']>,
  contextPolicy: RunContext['contextPolicy'],
): RunContext {
  return {
    ...binding,
    confirmedTimezone: frozen.confirmedTimezone,
    anchorReceivedAtUtc: frozen.anchorReceivedAtUtc,
    receivedAtUtc: frozen.receivedAtUtc,
    foldChoice: frozen.foldChoice,
    timeContext: deps.timeContext,
    ...(frozen.personalBot ? { personalBot: frozen.personalBot } : {}),
    ...(frozen.workspaceGrants ? { workspaceGrants: frozen.workspaceGrants } : {}),
    ...(frozen.feishuDocx ? { feishuDocx: frozen.feishuDocx } : {}),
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
  };
}

// The caller has just loaded/checked the admission context on this transaction.
// Snapshot publication still validates against storage independently.
export async function restoreSnapshotContext(
  client: PoolClient,
  context: RunContext,
  snapshot: HarnessR3Snapshot,
): Promise<void> {
  await validateR3SnapshotContext(client, context, snapshot, context.r3Context);
  context.r3Context = snapshot.context;
}

export function readSnapshotObservations(
  client: PoolClient,
  context: RunContext,
  snapshot: Pick<HarnessR3Snapshot, 'tool_refs'>,
  options?: { inspectOnly: true } | { retainedUnits: HarnessR3Snapshot['native_state']['units'] },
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
): HarnessR3ContextStart {
  if (!context.contextPolicy || !context.r3Context) throw unavailable();
  const mcpToolDefinitions = (context.mcpTools ?? []).map(projectFrozenMcpToolDefinition);
  const extraTools = [
    ...mcpToolDefinitions,
    ...(context.skillCatalog?.length ? [LOAD_SKILL_RESERVED_TOOL_DEFINITION] : []),
  ];
  const tools: HarnessR3ContextStart['tools'] = selectDelegationToolDefinitions(
    context.allowlist,
    extraTools,
  );
  if (tools.length > 64) {
    throw new ApplicationError(422, 'HARNESS_CONTEXT_LIMIT', '工具上下文超过安全范围，已停下。');
  }
  if (!context.trustedExecutionContext) throw stateConflict('delegated trusted context required');
  const r3Context = context.r3Context;
  const start: HarnessR3ContextStart = {
    type: 'start',
    protocol: HARNESS_CONTEXT_PROTOCOL_VERSION,
    trusted_context: context.trustedExecutionContext,
    context_policy: context.contextPolicy,
    tools,
    budget: { max_iterations: context.maxIterations, max_tokens: context.maxTokens },
    approval,
    r3_context: snapshot?.context === r3Context ? null : r3Context,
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
