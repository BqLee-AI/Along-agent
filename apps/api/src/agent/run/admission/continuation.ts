import type { PoolClient } from 'pg';
import type { ExecutionKind } from '@along/contracts';
import {
  acceptReminderDate,
  type SendMessageBody,
} from '../../../features/conversations/public.js';
import {
  resolveWorkspaceGrants,
  validateWorkspaceGrant,
} from '../../../features/workspaces/public.js';
import { validationError } from '../../../platform/errors.js';
import type { ConversationDeps } from '../../execution/contracts.js';
import {
  listReminderClarifications,
  readReminderTimeErrors,
} from '../../tools/reminders/reminder-source.js';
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
    execution: ExecutionKind;
    delegation: boolean;
    fromExtension: boolean;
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
    execution,
    delegation,
    fromExtension,
    allowedWorkspaces,
    timeContext,
  } = options;
  let workspaceSet = options.workspaceSet;
  let allowlist: readonly string[] = options.allowlist;

  // Gate each clarification kind by the current Run's own granted capabilities and live
  // workspace intersection so minimal-privilege Bots continue within scope while revoked
  // capabilities or revoked workspace registrations cannot consume an unrelated gap.
  const canContinueReminderCancel =
    allowlist.includes('get_task') && allowlist.includes('cancel_reminder');
  const canContinueReminderCreate = allowlist.includes('create_reminder');
  const currentWorkspaceIds = new Set(workspaceSet.grants.map((grant) => grant.workspace_id));
  const canContinueWorkspace =
    allowlist.includes('workspace_read') && !fromExtension && currentWorkspaceIds.size > 0;
  const continuationCapabilities = {
    workspace: canContinueWorkspace,
    reminderCancel: canContinueReminderCancel,
    reminderCreate: canContinueReminderCreate,
    allowedWorkspaceIds: currentWorkspaceIds,
  };

  let targetContinuation =
    delegation && execution === 'harness' && input.clarification_of_run_id
      ? ((canContinueReminderCancel || canContinueWorkspace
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
      directCreation: delegation && canContinueReminderCreate,
      ...(input.clarification_of_run_id
        ? { clarificationOfRunId: input.clarification_of_run_id }
        : {}),
    },
    { listReminderClarifications, readReminderTimeErrors },
  );

  if (
    !targetContinuation &&
    delegation &&
    execution === 'harness' &&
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

  if (targetContinuation?.workspaceGrants && !fromExtension) {
    const priorIds = new Set(targetContinuation.workspaceGrants.map((grant) => grant.workspace_id));
    if (input.workspace_ids?.some((id) => !priorIds.has(id)))
      throw validationError('workspace selection exceeds the original goal scope');
    const continuedIds = (input.workspace_ids ?? [...priorIds]).filter((id) =>
      allowedWorkspaces.has(id),
    );
    workspaceSet = continuedIds.length
      ? resolveWorkspaceGrants(ownerId, continuedIds)
      : { grants: [], summaries: [] };
    const continuedGrants = workspaceSet.grants.map((grant) => {
      const previous = targetContinuation.workspaceGrants!.find(
        (candidate) => candidate.workspace_id === grant.workspace_id,
      );
      const directories = targetContinuation.workspaceCreateAllowed
        ? grant.output_directories?.filter((directory) =>
            previous?.output_directories?.some(
              (old) => old.path === directory.path && old.identity === directory.identity,
            ),
          )
        : undefined;
      const base = {
        workspace_id: grant.workspace_id,
        owner_id: grant.owner_id,
        registration_digest: grant.registration_digest,
        root_identity: grant.root_identity,
      };
      return directories?.length ? { ...base, output_directories: directories } : base;
    });
    workspaceSet = {
      grants: continuedGrants,
      summaries: continuedGrants.map((grant) => validateWorkspaceGrant(ownerId, grant)),
    };
    allowlist = buildDelegationAllowlist(workspaceSet);
  }

  return { targetContinuation, reminderDate, workspaceSet, allowlist };
}
