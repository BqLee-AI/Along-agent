import type { PoolClient } from 'pg';
import type { WorkspaceGrant, WorkspaceSummary } from '@along/contracts';
import {
  acceptReminderDate,
  type SendMessageBody,
} from '../../../features/conversations/public.js';
import {
  validateCurrentWorkspaceGrant,
  WorkspaceDeniedError,
} from '../../../features/workspaces/public.js';
import { validationError } from '../../../platform/errors.js';
import type { ConversationDeps } from '../../execution/contracts.js';
import { canResolveReminderCancellation } from '../../tools/contracts.js';
import { readReminderTimeErrors } from '../../tools/reminders/reminder-source.js';
import { acceptTargetContinuation } from '../continuation/target.js';
import { buildDelegationAllowlist, type WorkspaceGrantSet } from './allowlist.js';

/**
 * Resolves explicit clarification continuation and reminder date anchoring inside the
 * admission transaction, reusing the caller's locked transaction client and narrowing
 * inherited workspace grants to the original goal scope.
 */
export async function resolveAdmissionContinuation(
  client: PoolClient,
  options: {
    ownerId: string;
    conversationId: string;
    userMessageId: string;
    text: string;
    receivedAtUtc: string;
    confirmedTimezone: string | null;
    input: SendMessageBody;
    excludeWorkspace: boolean;
    allowedWorkspaces: ReadonlySet<string>;
    workspaceSet: WorkspaceGrantSet;
    allowlist: readonly string[];
    timeContext: ConversationDeps['timeContext'];
  },
) {
  const {
    ownerId,
    conversationId,
    userMessageId,
    text,
    receivedAtUtc,
    confirmedTimezone,
    input,
    excludeWorkspace,
    allowedWorkspaces,
    timeContext,
  } = options;
  let workspaceSet = options.workspaceSet;
  let allowlist: readonly string[] = options.allowlist;

  // Gate each clarification kind by the current Run's own granted capabilities and live
  // workspace intersection so minimal-privilege Bots continue within scope while revoked
  // capabilities or revoked workspace registrations cannot consume an unrelated gap.
  const canContinueReminderCancel = canResolveReminderCancellation(allowlist);
  const canContinueReminderCreate = allowlist.includes('create_reminder');
  const canContinueWorkspace =
    allowlist.includes('workspace_read') && !excludeWorkspace && workspaceSet.grants.length > 0;
  const recurringTools = allowlist.filter((tool) =>
    [
      'create_recurring_reminder',
      'update_recurring_reminder',
      'cancel_recurring_reminder',
    ].includes(tool),
  );
  const continuationCapabilities = {
    recurringTools,
    workspace: canContinueWorkspace,
    reminderCancel: canContinueReminderCancel,
    reminderCreate: canContinueReminderCreate,
    currentWorkspaceGrants: workspaceSet.grants,
  };

  let targetContinuation = input.clarification_of_run_id
    ? ((canContinueReminderCancel || canContinueWorkspace || recurringTools.length
        ? await acceptTargetContinuation(client, {
            ownerId,
            conversationId,
            inputMessageId: userMessageId,
            sourceRunId: input.clarification_of_run_id,
            timeContext,
            capabilities: continuationCapabilities,
          })
        : null) ??
      (canContinueWorkspace
        ? await acceptTargetContinuation(client, {
            ownerId,
            conversationId,
            inputMessageId: userMessageId,
            sourceRunId: input.clarification_of_run_id,
            timeContext,
            kind: 'destination',
            capabilities: continuationCapabilities,
          })
        : null))
    : null;

  const reminderDate = await acceptReminderDate(
    client,
    {
      ownerId,
      conversationId,
      inputMessageId: userMessageId,
      text,
      receivedAtUtc,
      foldChoice: input.fold_choice,
      confirmedTimezone,
      directCreation: canContinueReminderCreate,
      ...(input.clarification_of_run_id
        ? { clarificationOfRunId: input.clarification_of_run_id }
        : {}),
    },
    { readReminderTimeErrors },
  );

  if (
    !targetContinuation &&
    reminderDate.source.kind === 'clarification' &&
    reminderDate.source.sourceRunId &&
    (canContinueReminderCancel || canContinueReminderCreate)
  ) {
    const sourceInput = {
      ownerId,
      conversationId,
      inputMessageId: userMessageId,
      sourceRunId: reminderDate.source.sourceRunId,
      sourceInvocationId: reminderDate.source.sourceInvocationId,
      timeContext,
      capabilities: continuationCapabilities,
    };
    targetContinuation =
      (await acceptTargetContinuation(client, { ...sourceInput, kind: 'time' })) ??
      (await acceptTargetContinuation(client, { ...sourceInput, kind: 'timezone' }));
  }

  if (!targetContinuation && input.clarification_of_run_id && recurringTools.length) {
    // Unlike one-time relative dates, a recurring command carries a fixed local
    // anchor; only a matching recurring clarification can take this path.
    const recurringInput = {
      ownerId,
      conversationId,
      inputMessageId: userMessageId,
      sourceRunId: input.clarification_of_run_id,
      timeContext,
      capabilities: {
        recurringTools,
        workspace: false,
        reminderCancel: false,
        reminderCreate: false,
      },
    };
    targetContinuation =
      (await acceptTargetContinuation(client, { ...recurringInput, kind: 'time' })) ??
      (await acceptTargetContinuation(client, { ...recurringInput, kind: 'timezone' }));
  }

  if (targetContinuation?.workspaceGrants && !excludeWorkspace) {
    const priorById = new Map(
      targetContinuation.workspaceGrants.map((grant) => [grant.workspace_id, grant]),
    );
    if (input.workspace_ids?.some((id) => !priorById.has(id)))
      throw validationError('workspace selection exceeds the original goal scope');
    const requestedIds = input.workspace_ids ?? [...priorById.keys()];
    const continuedGrants: WorkspaceGrant[] = [];
    const continuedSummaries: WorkspaceSummary[] = [];
    for (const id of requestedIds) {
      if (!allowedWorkspaces.has(id)) {
        if (input.workspace_ids) throw validationError('workspace selection is no longer allowed');
        continue;
      }
      const prior = priorById.get(id);
      if (!prior) continue;
      // Validate the exact original frozen grant (registration_digest, root_identity, owner_id,
      // and output_directories) against the live registry; never silently substitute a re-registered grant.
      let summary: WorkspaceSummary;
      try {
        summary = await validateCurrentWorkspaceGrant(client, ownerId, prior);
      } catch (error) {
        if (error instanceof WorkspaceDeniedError) {
          if (input.workspace_ids) throw error;
          continue;
        }
        throw error;
      }
      const directories = targetContinuation.workspaceCreateAllowed
        ? prior.output_directories
        : undefined;
      const base = {
        workspace_id: prior.workspace_id,
        owner_id: prior.owner_id,
        registration_digest: prior.registration_digest,
        root_identity: prior.root_identity,
      };
      continuedGrants.push(
        directories?.length ? { ...base, output_directories: directories } : base,
      );
      continuedSummaries.push(summary);
    }
    workspaceSet = {
      grants: continuedGrants,
      summaries: continuedSummaries,
    };
    allowlist = buildDelegationAllowlist(workspaceSet);
  }

  return { targetContinuation, reminderDate, workspaceSet, allowlist };
}
