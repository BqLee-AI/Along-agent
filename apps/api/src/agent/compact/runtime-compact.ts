import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { PoolClient } from 'pg';
import {
  HARNESS_CONTEXT_PROTOCOL_VERSION,
  HARNESS_MAX_FRAME_BYTES,
  HarnessContextMeasurementSchema,
  HarnessR3SnapshotSchema,
} from '../../platform/harness-contracts';
import { withOwnerRead, withOwnerTransaction } from '../../db/transaction.js';
import {
  ApplicationError,
  forbidden,
  notFound,
  stateConflict,
  validationError,
} from '../../platform/errors.js';
import { isActiveOwner } from '../../features/identity/public.js';
import { assertContextSourcesAuthorized } from '../tools/invocations/context-source.js';
import {
  hasBlockingInvocationFailure,
  readRunInvocationStates,
} from '../tools/invocations/run-state.js';
import { assertCurrentWorkspaceGrant } from '../../features/workspaces/public.js';
import { lockOwner, resolveRunSelection } from '../../features/model-providers/public.js';
import type { ConversationDeps, RunContext } from '../execution/contracts.js';
import { assertBotPromptScope, withBotInstructions } from '../runtime/bot-prompt-scope.js';
import { botScopeAllows, lockRunBotScope } from '../../features/bots/public.js';
import {
  resolveLiveAuthorizedMcpModelNames,
  isMcpModelToolName,
} from '../../features/remote-mcp/public.js';
import { readRunSkillScope } from '../tools/skill-scope.js';
import { readRunPolicy, permitsRunTool } from '../tools/run-policy.js';
import { narrowListTasksDefinition } from '../tools/catalog.js';
import { allowsParallelReads } from '../tools/parallel-reads.js';
import {
  ActionKeySchema,
  isActiveExecutionProfile,
  isServerOwnedLifecycle,
  insertPauseSuccessor,
  activatePauseSuccessor,
  insertCompactPause,
  lockRun,
  assertCompactEligibility,
  decodeRunSnapshot,
  encodeRunSnapshot,
  failCompact,
  recordCompactUsage,
  requirePool,
  requireOwnerRunCapacity,
} from '../../features/conversations/public.js';
import { withRunTransaction, type RunOwnership } from '../execution/driver/ownership.js';
import { commitTerminal } from '../execution/result/commit.js';
import { readRunApprovalDecision } from '../execution/load-approval-decision.js';
import {
  readCompactContinuation,
  validateR3SnapshotContext,
} from '../../features/conversations/public.js';
import { executeCompact } from './execute-compact.js';
import { GOAL_CONTROL_TOOL } from '../tools/goal-control.js';
import { captureRuntimeReply } from '../runtime/runtime-model.js';
import { RuntimeState } from '../runtime/runtime-state.js';
import { activeExecutions } from '../execution/driver/ownership.js';
import {
  buildHarnessStart,
  contextOf,
  readSnapshotObservations,
  withLatest,
} from '../runtime/context.js';

function eventPayload(context: RunContext) {
  return { conversation_id: context.conversationId, run_id: context.runId };
}
/** Register an internal compact pause only for a profile that can resume a
 * compacted view. Existing v7 Runs can never be upgraded by this action. */
export async function requestRuntimeCompactPause(
  deps: ConversationDeps,
  ownerId: string,
  conversationId: string,
  runId: string,
  purpose: 'manual_compact' | 'automatic_compact',
  key: string,
): Promise<{ status: string; pause_id: string }> {
  if (
    !ActionKeySchema.safeParse(key).success ||
    (purpose !== 'manual_compact' && purpose !== 'automatic_compact')
  )
    throw validationError('invalid compact pause request');
  return withLatest(deps, ownerId, conversationId, runId, async (client, locked) => {
    const readReplay = async () => {
      const row = (
        await client.query<{
          id: string;
          run_id: string;
          conversation_id: string;
          state: string;
          reason: string;
          purpose: string;
          resume_source: string;
        }>(
          `SELECT id,run_id,conversation_id,state,reason,purpose,resume_source
       FROM harness_pauses WHERE owner_id=$1 AND idempotency_key=$2`,
          [ownerId, key],
        )
      ).rows[0];
      if (!row) return null;
      if (
        row.run_id !== runId ||
        row.conversation_id !== conversationId ||
        row.reason !== 'runtime' ||
        row.purpose !== purpose ||
        row.resume_source !== 'runtime'
      )
        throw stateConflict('pause idempotency key conflict');
      return { status: row.state, pause_id: row.id };
    };
    const replay = await readReplay();
    if (replay) return replay;
    // Scheduled followups freeze only a single isolated user message with empty history
    // (manifest.message_ids: []); reject manual compact cleanly with zero DB side effects.
    if (locked.run.frozen_context?.followup)
      throw new ApplicationError(409, 'COMPACT_NO_CONTENT', '复查运行不包含可压缩的会话历史。');
    if (
      !deps.runDriver ||
      locked.run.execution !== 'harness' ||
      !isServerOwnedLifecycle(locked.run.frozen_context?.execution_lifecycle) ||
      !isActiveExecutionProfile(locked.run.frozen_context?.execution_profile) ||
      locked.run.status !== 'running' ||
      locked.attempt.status !== 'running'
    )
      throw stateConflict('Run cannot compact', { status: locked.run.status });
    for (const grant of locked.run.frozen_context.workspaceGrants ?? [])
      await assertCurrentWorkspaceGrant(client, ownerId, grant);
    if (!(await resolveRunSelection(client, ownerId, runId)))
      throw stateConflict('frozen model binding unavailable');
    const live = await client.query(
      `SELECT 1 FROM harness_pauses WHERE run_id=$1 AND state IN ('pending','paused')`,
      [runId],
    );
    if (live.rowCount) throw stateConflict('Run already has a pending pause');
    const id = randomUUID();
    const inserted = await insertCompactPause(
      client,
      { pauseId: id, ownerId, conversationId, runId, attemptId: locked.attempt.id },
      purpose,
      key,
    );
    if (!inserted) {
      const raced = await readReplay();
      if (!raced) throw stateConflict('pause idempotency key conflict');
      return raced;
    }
    return { status: 'pending' as const, pause_id: id };
  });
}

export async function getCompactReceipt(
  deps: ConversationDeps,
  ownerId: string,
  conversationId: string,
  runId: string,
  pauseId: string,
) {
  return withLatest(deps, ownerId, conversationId, runId, async (client, locked) => {
    const row = (
      await client.query<{
        state: string;
        status: string;
        error_code: string | null;
        candidate_status: string;
        candidate_error_code: string | null;
      }>(
        `SELECT p.state,o.status,
                o.payload->>'error_code' AS error_code,
                o.payload->>'candidate_status' AS candidate_status,
                o.payload->>'candidate_error_code' AS candidate_error_code
      FROM harness_pauses p JOIN conversation_compactions o ON o.kind='operation' AND o.pause_id=p.id
      WHERE p.id=$1 AND p.owner_id=$2 AND p.conversation_id=$3 AND p.run_id=$4
        AND p.reason='runtime' AND p.purpose='manual_compact'`,
        [pauseId, ownerId, conversationId, runId],
      )
    ).rows[0];
    if (!row) throw notFound('compact operation not found');
    const control = locked.run.input_message_id === null;
    const runFailure =
      locked.run.status === 'failed' &&
      row.status !== 'failed' &&
      (control || row.state === 'invalidated')
        ? ((
            await client.query<{ code: string | null }>(
              `SELECT c.payload->'payload'->'error'->>'code' AS code FROM run_checkpoints c
           JOIN run_attempts a ON a.id=c.attempt_id WHERE a.run_id=$1 AND c.kind='thread.failed'
           ORDER BY c.event_seq DESC LIMIT 1`,
              [runId],
            )
          ).rows[0]?.code ?? 'RUN_FAILED')
        : null;
    const status =
      row.status === 'cancelled' ||
      (row.state === 'invalidated' && locked.run.status === 'cancelled')
        ? 'cancelled'
        : row.status === 'failed' || runFailure
          ? 'failed'
          : row.state === 'consumed' && (!control || locked.run.status === 'done')
            ? 'continued'
            : row.status === 'published'
              ? 'published'
              : row.status === 'running'
                ? 'compacting'
                : row.state === 'paused'
                  ? 'paused'
                  : row.state === 'invalidated'
                    ? 'failed'
                    : 'pending';
    return {
      status,
      run_id: runId,
      pause_id: pauseId,
      candidate_status: row.candidate_status,
      ...(row.error_code || runFailure
        ? { error_code: row.error_code ?? runFailure }
        : row.state === 'invalidated' && status === 'failed'
          ? { error_code: 'RUN_TERMINATED' }
          : {}),
      ...(row.candidate_error_code ? { candidate_error_code: row.candidate_error_code } : {}),
    };
  });
}

/** Consume only the runtime-owned compact pause, after all model and candidate
 * facts are durable. The returned context is launched by the existing owner. */
export async function continueRuntimeCompact(
  deps: ConversationDeps,
  ownerId: string,
  conversationId: string,
  runId: string,
  pauseId: string,
  requestId: string,
  ownership?: RunOwnership,
): Promise<RunContext> {
  return withLatest(
    deps,
    ownerId,
    conversationId,
    runId,
    async (client, locked) => {
      if (
        !isActiveExecutionProfile(locked.run.frozen_context?.execution_profile) ||
        locked.run.status !== 'paused'
      )
        throw stateConflict('compact continuation unavailable');
      await lockOwner(client, ownerId);
      const binding = {
        ownerId,
        conversationId,
        runId,
        attemptId: locked.attempt.id,
        pauseId,
        ownership,
      };
      const guard = async (guardClient: PoolClient) => {
        for (const grant of locked.run.frozen_context?.workspaceGrants ?? [])
          await assertCurrentWorkspaceGrant(guardClient, ownerId, grant);
        if (!(await resolveRunSelection(guardClient, ownerId, runId)))
          throw stateConflict('frozen model binding unavailable');
      };
      const restored = await readCompactContinuation(
        client,
        binding,
        locked.run.input_message_id,
        {
          maxIterations: locked.run.budget_max_iterations,
          maxTokens: locked.run.budget_max_tokens,
        },
        guard,
      );
      const attemptId = randomUUID();
      const context = await contextOf(client, deps, locked.run, attemptId, requestId);
      if (ownership) context.ownership = ownership;
      context.r3Context = restored.context;
      const observations = await readSnapshotObservations(client, context, restored.snapshot);
      buildHarnessStart(context, restored.snapshot, observations, null);
      // Compact work took place while paused; only the successor occupies a Run slot.
      await requireOwnerRunCapacity(client, ownerId);
      await insertPauseSuccessor(client, {
        attemptId,
        ownerId,
        runId,
        pauseId,
        source: 'runtime',
        attemptNo: locked.attempt.attempt_no + 1,
        ...(ownership ? { leaseToken: ownership.token } : {}),
      });
      const continuation = { ownerId, conversationId, runId, attemptId, id: pauseId };
      const storedSnapshot = await encodeRunSnapshot(
        client,
        {
          ...continuation,
          kind: 'compact-snapshot',
        },
        restored.snapshot,
      );
      const storedContext = await encodeRunSnapshot(
        client,
        {
          ...continuation,
          kind: 'compact-context',
        },
        restored.context,
      );
      await client.query(
        `UPDATE conversation_compactions
            SET continuation_attempt_id=$2,
                payload = payload || jsonb_build_object('continuation_snapshot', $3::jsonb, 'continuation_context', $4::jsonb),
                updated_at=now()
          WHERE kind='operation' AND pause_id=$1`,
        [pauseId, attemptId, storedSnapshot, storedContext],
      );
      await activatePauseSuccessor(client, pauseId, runId);
      return context;
    },
    true,
    ownership,
  );
}

/** Run only after execution has durably stopped at a runtime pause.
 * All external I/O is outside the authority transaction. */
export async function executeRuntimeCompact(
  deps: ConversationDeps,
  context: RunContext,
  interruption?: AbortSignal,
): Promise<RunContext | null> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  context.ownership?.signal.addEventListener('abort', abort, { once: true });
  interruption?.addEventListener('abort', abort, { once: true });
  if (context.ownership?.signal.aborted || interruption?.aborted) controller.abort();
  activeExecutions.set(context.runId, controller);
  try {
    return await executeRuntimeCompactWork(deps, context, controller.signal);
  } finally {
    context.ownership?.signal.removeEventListener('abort', abort);
    interruption?.removeEventListener('abort', abort);
    if (activeExecutions.get(context.runId) === controller) activeExecutions.delete(context.runId);
  }
}

async function executeRuntimeCompactWork(
  deps: ConversationDeps,
  context: RunContext,
  signal: AbortSignal,
): Promise<RunContext | null> {
  if (!deps.harness || !deps.modelTransport || !context.contextPolicy || !context.ownership)
    return null;
  const pool = requirePool(deps);
  const tx = <T>(fn: (client: PoolClient) => Promise<T>) =>
    withRunTransaction(pool, context.ownership, fn);
  const prepared = await tx(async (client) => {
    const locked = await lockRun(client, context, false, false);
    if (
      locked.run.status !== 'paused' ||
      !isActiveExecutionProfile(locked.run.frozen_context?.execution_profile)
    )
      return null;
    const row = (
      await client.query<{ id: string; snapshot: unknown; purpose: string }>(
        `SELECT p.id,p.snapshot,p.purpose FROM harness_pauses p
         JOIN conversation_compactions o ON o.kind='operation' AND o.pause_id=p.id
       WHERE p.owner_id=$1 AND p.conversation_id=$2 AND p.run_id=$3 AND p.attempt_id=$4
         AND p.state='paused' AND p.reason='runtime' AND o.status='pending'`,
        [context.ownerId, context.conversationId, context.runId, context.attemptId],
      )
    ).rows[0];
    if (!row) return null;
    const snapshot = HarnessR3SnapshotSchema.parse(
      await decodeRunSnapshot(
        client,
        {
          ...context,
          kind: 'pause',
          id: row.id,
        },
        row.snapshot,
      ),
    );
    await validateR3SnapshotContext(client, context, snapshot);
    const selected = await resolveRunSelection(client, context.ownerId, context.runId);
    if (!selected || selected.model_id !== context.contextPolicy!.model_binding.model)
      throw stateConflict('frozen model binding unavailable');
    // Establish users FOR SHARE -> lockOwner BEFORE any Bot/skill lock even when no
    // account memory is frozen so compact restore never deadlocks against Bot edits (P0-01).
    if (context.personalBot) {
      if (!(await isActiveOwner(client, context.ownerId, { lock: 'share' })))
        throw forbidden('owner authorization revoked');
      await lockOwner(client, context.ownerId);
    }
    // Restore accepted bodies only after the owner -> memory -> Bot -> skills lock order.
    await readRunPolicy(client, context);
    const scope = await lockRunBotScope(client, context);
    await readRunSkillScope(client, context, scope);
    await assertBotPromptScope(client, context, scope);
    const observations = await readSnapshotObservations(client, context, snapshot);
    return { pauseId: row.id, snapshot, selected, observations, purpose: row.purpose };
  });
  if (!prepared) return null;
  const { snapshot, pauseId, observations } = prepared;
  const binding = {
    ownerId: context.ownerId,
    conversationId: context.conversationId,
    runId: context.runId,
    attemptId: context.attemptId,
    pauseId,
    ownership: context.ownership,
  };
  const guard = async (client: PoolClient, ids: readonly string[]) => {
    for (const grant of context.workspaceGrants ?? [])
      await assertCurrentWorkspaceGrant(client, context.ownerId, grant);
    const selected = await resolveRunSelection(client, context.ownerId, context.runId);
    if (!selected || selected.model_id !== context.contextPolicy!.model_binding.model)
      throw stateConflict('frozen model binding unavailable');
    const row = (
      await client.query<{
        snapshot: unknown;
        head: string | null;
        own_head: boolean;
        usage_recorded: boolean;
        usage_tokens: string | null;
      }>(
        `SELECT p.snapshot,h.id AS head,
          (h.id IS NOT NULL AND h.freeze_id=o.freeze_id) AS own_head,
          COALESCE((o.payload->>'usage_recorded')::boolean,false) AS usage_recorded,
          o.payload->>'usage_tokens' AS usage_tokens
        FROM harness_pauses p JOIN conversation_compactions o ON o.kind='operation' AND o.pause_id=p.id
        LEFT JOIN conversation_compactions h
          ON h.owner_id=p.owner_id AND h.conversation_id=p.conversation_id AND h.kind='summary' AND h.is_head
        WHERE p.id=$1 AND p.owner_id=$2 AND p.run_id=$3 AND p.attempt_id=$4 AND p.conversation_id=$5`,
        [pauseId, context.ownerId, context.runId, context.attemptId, context.conversationId],
      )
    ).rows[0];
    if (
      !row ||
      JSON.stringify(
        HarnessR3SnapshotSchema.parse(
          await decodeRunSnapshot(
            client,
            {
              ...context,
              kind: 'pause',
              id: pauseId,
            },
            row.snapshot,
          ),
        ),
      ) !== JSON.stringify(snapshot) ||
      ((row.head ?? null) !== (snapshot.context.summary?.id ?? null) && !row.own_head)
    )
      throw stateConflict('compact protected view changed');
    const permitted = new Set(snapshot.original_manifest.message_ids);
    if (ids.some((id) => !permitted.has(id) || id === context.userMessageId))
      throw stateConflict('compact source outside protected view');
    if (
      row.usage_recorded &&
      (row.usage_tokens === null ||
        (snapshot.usage.tokens !== null &&
          snapshot.usage.tokens + Number(row.usage_tokens) >= context.maxTokens) ||
        snapshot.usage.iterations + 1 >= context.maxIterations)
    )
      throw stateConflict('compact leaves no continuation budget');
    const states = await readRunInvocationStates(client, context);
    for (const state of states) {
      if (state.state !== 'completed' || hasBlockingInvocationFailure(state))
        throw stateConflict('compact has unresolved tool effects');
      if (
        state.outcome_kind === 'approval_pending' &&
        (!state.approval_id ||
          !snapshot.tool_refs.includes(state.invocation_id) ||
          (await readRunApprovalDecision(client, context, state.invocation_id, state.approval_id))
            .status === 'pending')
      )
        throw stateConflict('compact has unresolved approval');
    }
  };
  const reject = async (code: string) => {
    await tx(async (client) => {
      await assertCompactEligibility(client, binding, (c) => guard(c, []));
      await failCompact(client, binding, code);
    });
  };
  try {
    if (
      (snapshot.usage.tokens !== null && snapshot.usage.tokens >= context.maxTokens) ||
      snapshot.usage.iterations + 1 >= context.maxIterations ||
      !snapshot.context.messages.length
    ) {
      await reject(
        snapshot.context.messages.length
          ? 'COMPACT_CONTINUATION_UNAVAILABLE'
          : 'COMPACT_NO_CONTENT',
      );
    } else {
      const transport = await deps.modelTransport(prepared.selected, {
        runId: context.runId,
        attemptId: context.attemptId,
        operation: 'compact',
      });
      const compactCompletionCap =
        context.compactCompletionCap ?? context.contextPolicy.completion_cap;
      await executeCompact({
        pool,
        binding,
        messageIds: snapshot.context.messages.map((message) => message.message_id),
        promptRevision: 'compact/1',
        policy: { ...context.contextPolicy, completion_cap: compactCompletionCap },
        budget: {
          iterationsRemaining: context.maxIterations - snapshot.usage.iterations,
          continuationIterations:
            prepared.purpose === 'automatic_compact'
              ? context.autoCompactPolicy!.continuationIterations
              : 1,
          tokensRemaining:
            snapshot.usage.tokens === null ? null : context.maxTokens - snapshot.usage.tokens,
          continuationTokens:
            prepared.purpose === 'automatic_compact'
              ? context.autoCompactPolicy!.continuationTokens
              : context.contextPolicy.completion_cap,
          maxOutputTokens: compactCompletionCap,
        },
        transport,
        signal,
        guard,
        validateContinuation: async (frozen, result) => {
          if (!result.usage) throw stateConflict('compact continuation measurement unavailable');
          const total =
            snapshot.usage.tokens === null
              ? null
              : snapshot.usage.tokens + result.usage.total_tokens;
          if (total !== null && (!Number.isSafeInteger(total) || total >= context.maxTokens))
            throw stateConflict('compact continuation budget exhausted');
          const revision = (
            await withOwnerRead(pool, context.ownerId, (client) =>
              client.query<{ revision: string }>(
                "SELECT (revision+1)::text AS revision FROM conversation_compactions WHERE id=$1 AND owner_id=$2 AND kind='freeze'",
                [frozen.freezeId, context.ownerId],
              ),
            )
          ).rows[0]?.revision;
          if (!revision) throw stateConflict('compact freeze unavailable');
          const start = buildHarnessStart(context, snapshot, observations, null, {
            summary: {
              id: randomUUID(),
              revision,
              text: result.text,
              message_ids: frozen.coverageMessageIds,
            },
            used_tokens: result.usage.total_tokens,
          });
          if (start.protocol !== HARNESS_CONTEXT_PROTOCOL_VERSION)
            throw stateConflict('compact requires v8');
          const guardPreview = (enqueue: () => undefined) =>
            tx((client) =>
              assertCompactEligibility(client, binding, async (current) => {
                await guard(current, frozen.coverageMessageIds);
                // Establish users FOR SHARE -> lockOwner BEFORE any Bot/skill lock in
                // compact preview even when no account memory is frozen (P0-01).
                if (context.personalBot) {
                  if (!(await isActiveOwner(current, context.ownerId, { lock: 'share' })))
                    throw forbidden('owner authorization revoked');
                  await lockOwner(current, context.ownerId);
                }
                await readRunPolicy(current, context);
                const scope = await lockRunBotScope(current, context);
                await readRunSkillScope(current, context, scope);
                await assertBotPromptScope(current, context, scope);
                await assertContextSourcesAuthorized(
                  current,
                  { ...context, signal },
                  snapshot.tool_refs,
                );
                signal.throwIfAborted();
                enqueue();
              }),
            );
          const admitted = await captureRuntimeReply<typeof start>((accept) =>
            guardPreview(() => accept(start)),
          );
          const { pending_model, ...request } = new RuntimeState(admitted).preview();
          if (
            pending_model !== (snapshot.native_state.pending_model !== null) ||
            request.remaining_tokens !== (total === null ? null : context.maxTokens - total) ||
            request.max_output_tokens === 0
          )
            throw stateConflict('compact continuation preview unavailable');
          // Compact preview must measure the continuation's actual restricted
          // surface, not the original frozen tools or a freshly widened Bot.
          const usesSkillScope = context.executionProfile === 'compact-memory/skills/1';
          const { permittedTools, catalog, hasLoadedSkill } = await tx(async (client) => {
            if (!usesSkillScope) {
              if (context.personalBot) {
                // Strict lock order: attempt -> Run -> users FOR SHARE -> lockOwner -> Bot (P0-2).
                await lockRun(client, context, false, false);
                if (!(await isActiveOwner(client, context.ownerId, { lock: 'share' })))
                  throw forbidden('owner authorization revoked');
                await lockOwner(client, context.ownerId);
              }
              const scope = await lockRunBotScope(client, context);
              // Ordinary and unrestricted explicit Runs retain their original preview bytes.
              return {
                permittedTools: start.tools.filter((tool) => botScopeAllows(scope, tool.name)),
                catalog: undefined,
                hasLoadedSkill: false,
              };
            }
            // Strict lock order: attempt -> Run -> users FOR SHARE -> lockOwner -> Bot (P0-2).
            await lockRun(client, context, false, false);
            if (context.personalBot) {
              if (!(await isActiveOwner(client, context.ownerId, { lock: 'share' })))
                throw forbidden('owner authorization revoked');
              await lockOwner(client, context.ownerId);
            }
            const policy = await readRunPolicy(client, context);
            const scope = await lockRunBotScope(client, context);
            const skill = await readRunSkillScope(client, context, scope);
            await assertBotPromptScope(client, context, scope);
            const liveMcp = context.mcpTools?.length
              ? await resolveLiveAuthorizedMcpModelNames(client, context.ownerId, context.mcpTools)
              : new Set<string>();
            let tools = start.tools.filter(
              ({ name }) =>
                skill.allowedTools.has(name) &&
                (!isMcpModelToolName(name) || liveMcp.has(name)) &&
                permitsRunTool(name, policy),
            );
            if (
              tools.some(({ name }) => isMcpModelToolName(name)) &&
              !policy.taint.has('external_untrusted')
            ) {
              const exposed = {
                ...policy,
                taint: new Set([...policy.taint, 'external_untrusted' as const]),
                externalToolDefinitionExposed: true,
              };
              tools = tools.filter(({ name }) => permitsRunTool(name, exposed));
            }
            const names = tools.map(({ name }) => name);
            return {
              permittedTools: tools.map((tool) => narrowListTasksDefinition(tool, names)),
              catalog: names.includes('load_skill') ? skill.catalog : undefined,
              hasLoadedSkill: Boolean(context.skillCatalog?.length && skill.active.length),
            };
          });
          const measuredTools = context.authorizationRevision
            ? [...permittedTools, GOAL_CONTROL_TOOL]
            : permittedTools;
          const measurement = HarnessContextMeasurementSchema.parse(
            await transport.measure(
              {
                ...withBotInstructions(request, context.personalBot, catalog, hasLoadedSkill),
                type: 'measure_context',
                ...(usesSkillScope
                  ? {
                      parallel_tool_calls: allowsParallelReads(
                        measuredTools.map(({ name }) => name),
                      ),
                    }
                  : {}),
              },
              measuredTools,
              context.contextPolicy!,
            ),
          );
          const meter = measurement.input_meter;
          if (
            measurement.limit_reason ||
            measurement.wire_bytes > HARNESS_MAX_FRAME_BYTES ||
            measurement.http_bytes > HARNESS_MAX_FRAME_BYTES ||
            measurement.output_ceiling < request.max_output_tokens ||
            (request.remaining_tokens !== null &&
              meter.quality !== 'unavailable' &&
              (meter.input_tokens === null ||
                meter.input_tokens + request.max_output_tokens > request.remaining_tokens))
          )
            throw stateConflict('compact continuation exceeds measured capacity');
          await guardPreview(() => undefined);
        },
      });
    }
  } catch (error) {
    // Preserve unknown usage if a provider reservation committed but the
    // surrounding transport failed before returning an accountable result.
    await withOwnerTransaction(pool, context.ownerId, async (client) => {
      const operation = (
        await client.query<{ status: string; call_started: boolean; usage_recorded: boolean }>(
          `SELECT status,
                  COALESCE((payload->>'call_started')::boolean,false) AS call_started,
                  COALESCE((payload->>'usage_recorded')::boolean,false) AS usage_recorded
             FROM conversation_compactions WHERE kind='operation' AND pause_id=$1 AND owner_id=$2`,
          [pauseId, context.ownerId],
        )
      ).rows[0];
      if (!operation || !['pending', 'running'].includes(operation.status)) return;
      if (operation.call_started && !operation.usage_recorded)
        await recordCompactUsage(client, binding, null);
      await failCompact(
        client,
        binding,
        error instanceof ApplicationError ? error.errorCode : 'COMPACT_RUNTIME_FAILED',
      );
    });
  }
  try {
    for (;;) {
      signal.throwIfAborted();
      try {
        return await continueRuntimeCompact(
          deps,
          context.ownerId,
          context.conversationId,
          context.runId,
          pauseId,
          context.requestId,
          context.ownership,
        );
      } catch (error) {
        const details = error instanceof ApplicationError ? error.details : null;
        if (
          !(error instanceof ApplicationError) ||
          error.code !== 429 ||
          error.errorCode !== 'BUDGET_EXCEEDED' ||
          !details ||
          typeof details !== 'object' ||
          !('reason' in details) ||
          !(
            details.reason === 'OWNER_CONCURRENT_RUN_LIMIT' ||
            (details.reason === 'QUOTA_EXCEEDED' &&
              'quota_key' in details &&
              details.quota_key === 'maxConcurrentRuns')
          )
        )
          throw error;
        // The model work and compact receipt are already durable. Keep the
        // runtime pause owned, not consumed, until another Run frees a slot.
        // The driver deadline, cancellation and lost ownership bound this wait.
        await delay(1000, undefined, { signal });
      }
    }
  } catch {
    // A failed control or automatic compact has no safe conversational successor.
    // Cancellation or lost authority wins over terminalizing the paused Run.
    if (context.compactControl || prepared.purpose === 'automatic_compact') {
      try {
        await tx(async (client) => {
          const locked = await lockRun(client, context, false, false);
          if (locked.run.status !== 'paused') return;
          const failed = (
            await client.query<{ error_code: string | null }>(
              `SELECT payload->>'error_code' AS error_code FROM conversation_compactions
                WHERE kind='operation' AND pause_id=$1 AND owner_id=$2 AND status='failed'`,
              [pauseId, context.ownerId],
            )
          ).rows[0];
          if (!failed) return;
          await commitTerminal(
            client,
            context,
            'failed',
            {
              ...eventPayload(context),
              error: {
                code: failed.error_code ?? 'COMPACT_FAILED',
                message: 'compact failed',
                http_status: 422,
              },
            },
            { preserveAttemptStatus: true },
          );
        });
      } catch {
        /* cancellation or lost authority wins */
      }
    }
    return null;
  }
}
