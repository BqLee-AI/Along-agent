import {
  CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT,
  TrustedExecutionContextSchema,
  type WorkspaceGrant,
  type WorkspaceSummary,
} from '@along/contracts';
import type { RunRow, SendMessageBody } from '../../../features/conversations/public.js';
import type { ConversationDeps } from '../../execution/contracts.js';
import type { FrozenAdmissionGrants } from './freeze-grants.js';
import type { AdmitChannelSource } from './preflight.js';
import type { TargetContinuation } from '../continuation/target.js';

type FrozenContext = NonNullable<RunRow['frozen_context']>;

interface BuildFrozenAdmissionContextInput {
  timeContext: ConversationDeps['timeContext'];
  ownerId: string;
  userMessageId: string;
  receivedAtUtc: string;
  timezone: string | null;
  confirmedTimezone: string | null;
  input: SendMessageBody;
  serverOwned: boolean;
  selectedImageInput: boolean | null | undefined;
  hasDocumentAttachments: boolean;
  bot: { id: string; revision: number; config: { role: string; instructions: string } };
  skill:
    | { id: string; revision: number; name: string; body: string; allowed_tools?: string[] }
    | undefined;
  workspaceSet: { grants: WorkspaceGrant[]; summaries: WorkspaceSummary[] };
  targetContinuation: TargetContinuation | null;
  reminderDate: { anchor: string; source: NonNullable<FrozenContext['reminderDateSource']> };
  grants: FrozenAdmissionGrants;
  channelSource: AdmitChannelSource | undefined;
}

/** Assemble the frozen facts admitted for a chat Run. */
export function buildFrozenAdmissionContext(opts: BuildFrozenAdmissionContextInput): FrozenContext {
  const {
    timeContext,
    ownerId,
    userMessageId,
    receivedAtUtc,
    timezone,
    confirmedTimezone,
    input,
    serverOwned,
    selectedImageInput,
    hasDocumentAttachments,
    bot,
    skill,
    workspaceSet,
    targetContinuation,
    reminderDate,
    grants,
    channelSource,
  } = opts;
  const {
    allowlist,
    browserUse,
    feishuDocx,
    browserSearch,
    skillCatalog,
    skillProfile,
    executionProfile,
    frozenMcpTools,
    emailReadScope,
    frozenMaxLookbackDays,
    frozenMaxMessages,
    emailWriteTargets,
    calendarWriteTarget,
  } = grants;

  const anchorReceivedAtUtc = targetContinuation?.anchor ?? reminderDate.anchor;
  const trustedExecutionContext = TrustedExecutionContextSchema.parse({
    version: 1,
    authorization_revision: 'delegation/1',
    execution_lifecycle: serverOwned ? 'server-owned' : 'request-bound',
    ...(allowlist.includes('workspace_create') && allowlist.includes('workspace_read')
      ? { create_resolution_revision: 'create-resolution/2' as const }
      : {}),
    input_message_id: userMessageId,
    received_at_utc: receivedAtUtc,
    request_anchor_utc: anchorReceivedAtUtc,
    continuation:
      targetContinuation?.continuation ??
      (reminderDate.source.kind === 'clarification'
        ? {
            run_id: reminderDate.source.sourceRunId,
            invocation_id: reminderDate.source.sourceInvocationId ?? null,
          }
        : null),
    timezone: confirmedTimezone
      ? {
          timezone_id: confirmedTimezone,
          source: timezone ? 'explicit' : 'preference',
          reference: timezone ? userMessageId : ownerId,
        }
      : null,
    time_capabilities: {
      elapsed_revision:
        allowlist.includes('create_reminder') || allowlist.includes('register_followup')
          ? 'elapsed/1'
          : null,
      wall_rules: timeContext.available
        ? {
            ruleset_id: timeContext.ruleset_id,
            tzdb_version: timeContext.tzdb_version,
            alias_version: timeContext.aliases.version,
          }
        : null,
    },
    workspaces: workspaceSet.summaries,
  });

  const personalBot = {
    id: bot.id,
    revision: bot.revision,
    role: bot.config.role,
    instructions: bot.config.instructions,
    ...(skill ? { skill } : {}),
  };

  return {
    personalBot,
    execution_profile: executionProfile,
    ...(skillCatalog.length ? { skillCatalog } : {}),
    confirmedTimezone,
    anchorReceivedAtUtc,
    receivedAtUtc,
    foldChoice: input.fold_choice,
    rulesetId: timeContext.ruleset_id,
    tzdbVersion: timeContext.tzdb_version,
    aliasVersion: timeContext.available ? timeContext.aliases.version : null,
    reminderDateSource: reminderDate.source,
    ...(allowlist.includes('cancel_reminder')
      ? { cancellationScopeRevision: 'scope/1' as const }
      : {}),
    workspaceGrants: workspaceSet.grants,
    ...(feishuDocx ? { feishuDocx } : {}),
    ...(browserSearch ? { publicWebSearchGrant: CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT } : {}),
    ...(browserUse ? { browserUse } : {}),
    ...(frozenMcpTools.length > 0 ? { mcpTools: frozenMcpTools } : {}),
    ...((!targetContinuation || targetContinuation.createdArtifactReadAllowed) &&
    workspaceSet.grants.some((grant) => (grant.output_directories?.length ?? 0) > 0)
      ? { createdArtifactReadRevision: 'owner-created/1' as const }
      : {}),
    ...(allowlist.includes('workspace_create') && allowlist.includes('workspace_read')
      ? { createResolutionRevision: 'create-resolution/2' as const }
      : {}),
    authorization_revision: 'delegation/1' as const,
    // Old orphan scanners select only the original server-owned lifecycle.
    execution_lifecycle: serverOwned
      ? skillProfile
        ? ('server-owned-skills/1' as const)
        : ('server-owned' as const)
      : ('request-bound' as const),
    trustedExecutionContext,
    modelImageInput: selectedImageInput,
    ...(hasDocumentAttachments ? { hasDocumentAttachments: true } : {}),
    ...(allowlist.includes('sandbox_run') ? { sandboxEnabled: true } : {}),
    ...(channelSource
      ? {
          channelOrigin: {
            authKind: 'channel_im' as const,
            channelKind: channelSource.channelKind,
            bindingId: channelSource.bindingId,
            authEnabledAt: channelSource.authEnabledAt,
          },
        }
      : {}),
    ...(emailReadScope && allowlist.includes('email_search_read')
      ? { emailReadScope, frozenMaxLookbackDays, frozenMaxMessages }
      : {}),
    ...(emailWriteTargets && allowlist.includes('propose_email_send') ? { emailWriteTargets } : {}),
    ...(calendarWriteTarget && allowlist.includes('propose_feishu_calendar_event')
      ? { calendarWriteTarget }
      : {}),
  };
}
