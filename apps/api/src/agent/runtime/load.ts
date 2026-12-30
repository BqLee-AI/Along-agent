import type { Pool } from 'pg';
import type {
  HarnessR3Snapshot,
  HarnessR3ContextStart,
  HarnessApprovalDecision,
} from '../../platform/harness-contracts';
import { forbidden, stateConflict } from '../../platform/errors.js';
import { isActiveOwner } from '../../features/identity/public.js';
import { lockOwner } from '../../features/model-providers/public.js';
import { assertContextSourcesAuthorized } from '../tools/invocations/context-source.js';
import type { ConversationDeps, RunContext } from '../execution/contracts.js';
import { withRunTransaction } from '../execution/driver/ownership.js';
import { lockRun } from '../../features/conversations/public.js';
import { lockRunBotScope } from '../../features/bots/public.js';
import { assertAccountMemoryScopeForRun } from '../../features/memory/public.js';
import { assertBotPromptScope } from './bot-prompt-scope.js';
import { readRunSkillScope } from '../tools/skill-scope.js';
import { readSnapshot } from './restore-snapshot.js';
import { readRunApprovalDecision } from '../execution/load-approval-decision.js';
import { readPauseResumeSnapshot, readResumeByAttempt } from '../run/resume-run.js';
import { contextOf, readSnapshotObservations, restoreSnapshotContext } from './context.js';

export interface LoadedAttempt {
  context: RunContext;
  snapshot: HarnessR3Snapshot | null;
  observations: HarnessR3ContextStart['observations'];
  approval: HarnessApprovalDecision | null;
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
    if (context.authorizationRevision) {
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
    const resume = await readResumeByAttempt(client, supplied);
    const context = await contextOf(
      client,
      deps,
      locked.run,
      supplied.attemptId,
      supplied.requestId,
      {
        ...(resume?.kind === 'approval' ? { checkpointId: resume.checkpoint_id } : {}),
        ...(supplied.ownership ? { ownership: supplied.ownership } : {}),
      },
    );
    const snapshot =
      resume?.kind === 'pause'
        ? await readPauseResumeSnapshot(client, context, resume)
        : resume
          ? await readSnapshot(client, locked.run, resume.checkpoint_id)
          : null;
    if (snapshot) await restoreSnapshotContext(client, context, snapshot);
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
    return { context, snapshot, observations, approval };
  });
}
