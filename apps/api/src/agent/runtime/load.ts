import type { Pool } from 'pg';
import {
  HarnessR3SnapshotSchema,
  type HarnessR3Snapshot,
  type HarnessR3ContextStart,
  type HarnessApprovalDecision,
  type HarnessR3Context,
} from '../../platform/harness-contracts';
import { forbidden, stateConflict } from '../../platform/errors.js';
import { isActiveOwner } from '../../features/identity/public.js';
import { lockOwner } from '../../features/model-providers/public.js';
import { assertContextSourcesAuthorized } from '../tools/invocations/context-source.js';
import type { ConversationDeps, RunContext } from '../execution/contracts.js';
import { withRunTransaction } from '../execution/driver/ownership.js';
import { decodeRunSnapshot, lockRun } from '../../features/conversations/public.js';
import { lockRunBotScope } from '../../features/bots/public.js';
import { assertAccountMemoryScopeForRun } from '../../features/memory/public.js';
import { assertBotPromptScope } from './bot-prompt-scope.js';
import { readRunSkillScope } from '../tools/skill-scope.js';
import { readSnapshot } from './restore-snapshot.js';
import { readRunApprovalDecision } from '../execution/load-approval-decision.js';
import {
  readConsumedCompactContinuation,
  validateR3SnapshotContext,
} from '../../features/conversations/public.js';
import { contextOf, readSnapshotObservations } from './context.js';

export interface LoadedAttempt {
  context: RunContext;
  snapshot: HarnessR3Snapshot | null;
  observations: HarnessR3ContextStart['observations'];
  approval: HarnessApprovalDecision | null;
  compact: { snapshot: HarnessR3Snapshot; context: HarnessR3Context } | null;
}

export async function guardHarnessStart(
  pool: Pool,
  context: RunContext,
  snapshot: LoadedAttempt['snapshot'],
  signal: AbortSignal,
  transfer: () => undefined,
): Promise<void> {
  await withRunTransaction(pool, context.ownership, async (client) => {
    await lockRun(client, context);
    if (context.personalBot) {
      // Acquire users FOR SHARE -> lockOwner BEFORE lockRunBotScope regardless of frozen memory.
      if (!(await isActiveOwner(client, context.ownerId, { lock: 'share' })))
        throw forbidden('owner authorization revoked');
      await lockOwner(client, context.ownerId);
    }
    // Pin the expected disclosure level, never an authorization result. Restoring
    // an attempt revalidates before any Bot lock or delivery of old observations.
    if (context.authorizationRevision && !context.compactControl) {
      const memory = await assertAccountMemoryScopeForRun(client, context);
      if (memory) context.requiredMemoryScope = memory.disclosureScope;
    }
    if (context.personalBot) {
      const scope = await lockRunBotScope(client, context);
      await readRunSkillScope(client, context, scope);
      await assertBotPromptScope(client, context, scope);
    }
    await assertContextSourcesAuthorized(client, { ...context, signal }, snapshot?.tool_refs ?? []);
    signal.throwIfAborted();
    transfer();
  });
}

export async function loadHarnessSession(
  pool: Pool,
  deps: ConversationDeps,
  supplied: RunContext,
): Promise<LoadedAttempt> {
  return await withRunTransaction(pool, supplied.ownership, async (client) => {
    const locked = await lockRun(client, supplied);
    if (locked.run.execution !== 'harness') throw stateConflict('not a harness Run');
    const feishu = locked.run.frozen_context?.feishuDocx;
    if (feishu && !('kind' in feishu)) throw stateConflict('legacy Feishu Run cannot be restored');
    const resume = (
      await client.query<{ checkpoint_id: string }>(
        `SELECT payload->>'checkpoint_id' AS checkpoint_id
           FROM idempotency_keys
          WHERE scope='harness_resume' AND (payload->>'attempt_id')=$1::text
            AND (payload->>'run_id')=$2::text AND owner_id=$3`,
        [supplied.attemptId, supplied.runId, supplied.ownerId],
      )
    ).rows[0];
    const pausedResume = (
      await client.query<{ id: string; attempt_id: string; snapshot: unknown; source: string }>(
        `SELECT p.id,p.attempt_id,p.snapshot,r.payload->>'source' AS source
       FROM idempotency_keys r JOIN harness_pauses p ON p.id=(r.payload->>'pause_id')::uuid
       WHERE r.scope='harness_pause_resume' AND (r.payload->>'attempt_id')=$1::text
         AND (r.payload->>'run_id')=($2::uuid)::text AND r.owner_id=$3 AND p.state='consumed'
         AND p.run_id=$2 AND p.owner_id=r.owner_id AND p.conversation_id=$4`,
        [supplied.attemptId, supplied.runId, supplied.ownerId, supplied.conversationId],
      )
    ).rows[0];
    if (resume && pausedResume) throw stateConflict('ambiguous continuation');
    const context = await contextOf(
      client,
      deps,
      locked.run,
      supplied.attemptId,
      supplied.requestId,
      resume?.checkpoint_id,
    );
    if (supplied.ownership) context.ownership = supplied.ownership;
    // Resolved by the host from the Run's frozen bindings, not the model snapshot.
    if (supplied.frozenToolPolicies && !context.frozenToolPolicies)
      context.frozenToolPolicies = supplied.frozenToolPolicies;
    const compact =
      pausedResume?.source === 'runtime'
        ? await readConsumedCompactContinuation(client, context)
        : null;
    const pausedPayload =
      pausedResume && !compact
        ? await decodeRunSnapshot(
            client,
            {
              ...context,
              kind: 'pause',
              id: pausedResume.id,
              attemptId: pausedResume.attempt_id,
            },
            pausedResume.snapshot,
          )
        : null;
    const snapshot =
      compact?.snapshot ??
      (pausedResume
        ? HarnessR3SnapshotSchema.parse(pausedPayload)
        : resume
          ? await readSnapshot(client, locked.run, resume.checkpoint_id)
          : null);
    if (snapshot) {
      if (!compact) await validateR3SnapshotContext(client, context, snapshot);
      context.r3Context = compact?.context ?? snapshot.context;
    }
    if (snapshot && context.personalBot) {
      // Acquire users FOR SHARE -> lockOwner BEFORE lockRunBotScope regardless of frozen memory.
      if (!(await isActiveOwner(client, context.ownerId, { lock: 'share' })))
        throw forbidden('owner authorization revoked');
      await lockOwner(client, context.ownerId);
      await assertAccountMemoryScopeForRun(client, context);
      const scope = await lockRunBotScope(client, context);
      await readRunSkillScope(client, context, scope);
      await assertBotPromptScope(client, context, scope);
    }
    const observations = snapshot ? await readSnapshotObservations(client, context, snapshot) : [];
    const approval = snapshot?.waiting
      ? await readRunApprovalDecision(
          client,
          context,
          snapshot.waiting.invocation_id,
          snapshot.waiting.approval_id,
        )
      : null;
    return { context, snapshot, observations, approval, compact };
  });
}
