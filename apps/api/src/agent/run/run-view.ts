import type { PoolClient } from 'pg';
import { ZodError } from 'zod';
import { workspaceGrantSchema, type RunView } from '@along/contracts';
import { ApplicationError, unauthorized } from '../../platform/errors.js';
import {
  hasPendingPrivateTerminal,
  isActiveExecutionProfile,
  publicRunLifecycle,
  readBrowserReportMetadata,
  type LockedRun,
} from '../../features/conversations/public.js';
import { getDocumentApproval } from '../../features/approvals/public.js';
import {
  lockViewerAccess,
  type Actor,
  type ViewerAuthKind,
} from '../../features/identity/public.js';
import type { ConversationDeps } from '../execution/contracts.js';
import { withLatest } from '../runtime/context.js';
import {
  assertCurrentWorkspaceGrant,
  WorkspaceDeniedError,
} from '../../features/workspaces/public.js';
import {
  readRunCreatedReminders,
  readRunGoalDocumentEvidence,
  readRunReminderTimeErrors,
} from '../tools/evidence/run-evidence.js';
import { getRunSelections, isRunSelectionUsable } from '../../features/model-providers/public.js';
import { readRunApprovalDecision } from '../execution/load-approval-decision.js';
import { supportsFrozenTools } from '../runtime/frozen-tool-eligibility.js';
import { readSnapshot } from '../runtime/restore-snapshot.js';

async function authorizeReportViewer(
  client: PoolClient,
  run: LockedRun['run'],
  sessionId: string | null,
  authKind?: ViewerAuthKind,
) {
  if (!run.frozen_context?.browserDownload) return false;
  if (!(await lockViewerAccess(client, run.owner_id, sessionId, authKind))) throw unauthorized();
  return true;
}

// Preserve the latest-attempt fence, but leave receipts and resume eligibility to the detail view.
export function streamRunning(
  deps: ConversationDeps,
  actor: Actor,
  conversationId: string,
  runId: string,
) {
  return withLatest(deps, actor.ownerId, conversationId, runId, async (client, { run }) => {
    await authorizeReportViewer(client, run, actor.sessionId, actor.authKind);
    return run.status === 'running';
  });
}

export async function viewOf(
  client: PoolClient,
  locked: LockedRun,
  modelTransportAvailable: boolean,
  sessionId: string | null,
  authKind?: ViewerAuthKind,
): Promise<RunView> {
  const { run, attempt } = locked;
  const pause = (
    await client.query<{
      id: string;
      reason: 'user' | 'runtime';
      purpose: 'none' | 'manual_compact' | 'automatic_compact';
      state: 'pending' | 'paused';
    }>(
      `SELECT id,reason,purpose,state FROM harness_pauses
     WHERE owner_id=$1 AND run_id=$2 AND state IN ('pending','paused')`,
      [run.owner_id, run.id],
    )
  ).rows[0];
  const waiting =
    run.waiting_checkpoint_id && run.waiting_invocation_id && run.waiting_approval_id
      ? {
          checkpoint_id: run.waiting_checkpoint_id,
          invocation_id: run.waiting_invocation_id,
          approval_id: run.waiting_approval_id,
        }
      : null;
  // Retired historical task approvals remain readable in run views with can_resume: false
  // while resumeConversationRun still rejects them with 409 STATE_CONFLICT.
  let decision = null;
  if (waiting) {
    try {
      decision = await readRunApprovalDecision(
        client,
        {
          ownerId: run.owner_id,
          conversationId: run.conversation_id,
          runId: run.id,
        },
        waiting.invocation_id,
        waiting.approval_id,
      );
    } catch (error) {
      if (!(error instanceof ApplicationError) || error.errorCode !== 'STATE_CONFLICT') throw error;
    }
  }
  const modelSelection =
    (await getRunSelections(client, run.owner_id, [run.id])).get(run.id) ??
    (run.execution === 'business'
      ? { state: 'not_applicable' as const }
      : { state: 'legacy_unavailable' as const });
  let canResume =
    run.execution === 'harness' &&
    run.frozen_context?.authorization_revision === 'delegation/1' &&
    isActiveExecutionProfile(run.frozen_context?.execution_profile) &&
    modelTransportAvailable &&
    modelSelection.state === 'available' &&
    run.status === 'suspended_approval' &&
    decision !== null &&
    decision.status !== 'pending' &&
    supportsFrozenTools(run);
  if (canResume) {
    canResume = await isRunSelectionUsable(client, run.owner_id, run.id);
  }
  // Delegated document approval is tied to one frozen member, not the
  // registration currently associated with the same name or another member.
  if (canResume && decision?.kind === 'document') {
    canResume = decision.status === 'approved';
    if (canResume) {
      const approval = await getDocumentApproval(client, run.owner_id, decision.approval_id);
      const grant = workspaceGrantSchema.parse(approval.workspace_grant);
      const members = run.frozen_context?.workspaceGrants ?? [];
      canResume =
        approval.conversation_id === run.conversation_id &&
        approval.run_id === run.id &&
        members.some(
          (member) => JSON.stringify(workspaceGrantSchema.parse(member)) === JSON.stringify(grant),
        );
      if (canResume) {
        try {
          await assertCurrentWorkspaceGrant(client, run.owner_id, grant);
        } catch (error) {
          if (!(error instanceof WorkspaceDeniedError)) throw error;
          canResume = false;
        }
      }
    }
  }
  if (canResume && waiting) {
    try {
      const snapshot = await readSnapshot(client, run, waiting.checkpoint_id);
      const used = await client.query(
        `SELECT 1 FROM idempotency_keys
          WHERE scope='harness_resume' AND (payload->>'checkpoint_id')=$1::text`,
        [waiting.checkpoint_id],
      );
      canResume =
        snapshot.waiting?.invocation_id === waiting.invocation_id &&
        snapshot.waiting?.approval_id === waiting.approval_id &&
        snapshot.usage.iterations < run.budget_max_iterations &&
        (snapshot.usage.tokens === null || snapshot.usage.tokens < run.budget_max_tokens) &&
        !used.rowCount;
    } catch (error) {
      if (!(error instanceof ApplicationError) && !(error instanceof ZodError)) throw error;
      canResume = false;
    }
  }
  const documentEffects =
    run.frozen_context?.authorization_revision === 'delegation/1' &&
    run.frozen_context.workspaceGrants !== undefined &&
    run.tools_allowlist.includes('workspace_read')
      ? (
          await readRunGoalDocumentEvidence(client, {
            ownerId: run.owner_id,
            conversationId: run.conversation_id,
            runId: run.id,
          })
        ).effects.map(
          ({
            status,
            workspace_id,
            path,
            invocation_id,
            read_invocation_id,
            version,
            operation,
          }) => ({
            status,
            workspace_id,
            path,
            invocation_id,
            read_invocation_id,
            version,
            ...(operation ? { operation } : {}),
          }),
        )
      : undefined;
  let browserReport;
  if (await authorizeReportViewer(client, run, sessionId, authKind)) {
    browserReport = await readBrowserReportMetadata(
      client,
      run.owner_id,
      run.conversation_id,
      run.id,
    );
  }
  return {
    run_id: run.id,
    conversation_id: run.conversation_id,
    execution: run.execution,
    model_selection: modelSelection,
    status: run.status,
    ...(browserReport ? { browser_report: browserReport } : {}),
    ...(run.frozen_context?.browserUse ? { browser_use: true as const } : {}),
    ...(run.frozen_context?.missingPermissions?.length
      ? { missing_permissions: run.frozen_context.missingPermissions }
      : {}),
    attempt_id: attempt.id,
    pause: pause
      ? { pause_id: pause.id, reason: pause.reason, purpose: pause.purpose, status: pause.state }
      : null,
    can_pause:
      run.execution === 'harness' &&
      isActiveExecutionProfile(run.frozen_context?.execution_profile) &&
      run.status === 'running' &&
      !pause,
    can_continue:
      run.execution === 'harness' &&
      isActiveExecutionProfile(run.frozen_context?.execution_profile) &&
      run.status === 'paused' &&
      pause?.state === 'paused' &&
      pause.reason === 'user' &&
      pause.purpose === 'none' &&
      modelTransportAvailable &&
      modelSelection.state === 'available' &&
      (await isRunSelectionUsable(client, run.owner_id, run.id)),
    can_authorize_waiting:
      run.execution === 'harness' &&
      run.frozen_context?.authorization_revision === 'delegation/1' &&
      isActiveExecutionProfile(run.frozen_context?.execution_profile) &&
      run.status === 'suspended_approval' &&
      waiting !== null,
    attempt_no: attempt.attempt_no,
    waiting:
      waiting && (decision?.kind === 'document' || decision?.kind === 'browser')
        ? { ...waiting, approval_kind: decision.kind }
        : waiting,
    ...(documentEffects ? { document_effects: documentEffects } : {}),
    ...(run.frozen_context?.workspaceGrants !== undefined &&
    run.frozen_context.trustedExecutionContext
      ? { workspaces: run.frozen_context.trustedExecutionContext.workspaces }
      : {}),
    ...(run.frozen_context?.authorization_revision
      ? {
          authorization_revision: run.frozen_context.authorization_revision,
          execution_lifecycle: publicRunLifecycle(run.frozen_context.execution_lifecycle),
          goal_result:
            run.goal_result && !(await hasPendingPrivateTerminal(client, run.id))
              ? run.goal_result
              : null,
          created_reminders: await readRunCreatedReminders(client, {
            ownerId: run.owner_id,
            conversationId: run.conversation_id,
            runId: run.id,
          }),
          reminder_time_errors: await readRunReminderTimeErrors(client, {
            ownerId: run.owner_id,
            conversationId: run.conversation_id,
            runId: run.id,
          }),
        }
      : {}),
    can_resume: canResume,
  };
}
