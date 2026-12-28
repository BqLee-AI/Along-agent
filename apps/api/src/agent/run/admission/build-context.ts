import {
  CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT,
  TrustedExecutionContextSchema,
  type WorkspaceGrant,
  type WorkspaceSummary,
} from '@along/contracts';
import {
  AutoCompactPolicySchema,
  createAutoCompactPolicy,
  type SendMessageBody,
} from '../../../features/conversations/public.js';
import type { ConversationDeps, RunContext } from '../../execution/contracts.js';
import type { RunOwnership } from '../../execution/driver/ownership.js';
import type { ContextPolicy } from '../../../platform/harness-contracts';
import type { FrozenAdmissionGrants } from './freeze-grants.js';
import type { AdmitChannelSource } from './preflight.js';
import type { resolveAdmissionContinuation } from './continuation.js';

type ContinuationResult = Awaited<ReturnType<typeof resolveAdmissionContinuation>>;

export interface BuildAdmissionContextsInput {
  deps: ConversationDeps;
  ownerId: string;
  conversationId: string;
  runId: string;
  attemptId: string;
  requestId: string;
  userMessageId: string;
  receivedAtUtc: string;
  timezone: string | null;
  confirmedTimezone: string | null;
  input: SendMessageBody;
  executionInputText: string;
  maxIterations: number;
  maxTokens: number;
  serverOwned: boolean;
  ownership: RunOwnership | undefined;
  modelContextPolicy: ContextPolicy;
  compactCompletionCap: number;
  selectedImageInput: boolean | null | undefined;
  hasDocumentAttachments: boolean;
  bot: { id: string; revision: number; config: { role: string; instructions: string } };
  skill:
    | { id: string; revision: number; name: string; body: string; allowed_tools?: string[] }
    | undefined;
  workspaceSet: { grants: WorkspaceGrant[]; summaries: WorkspaceSummary[] };
  targetContinuation: ContinuationResult['targetContinuation'];
  reminderDate: ContinuationResult['reminderDate'];
  grants: FrozenAdmissionGrants;
  channelSource: AdmitChannelSource | undefined;
}

/** Pure builder assembling `trustedExecutionContext`, persisted `frozenContext`, and runtime `RunContext`. */
export function buildAdmissionContexts(opts: BuildAdmissionContextsInput) {
  const {
    deps,
    ownerId,
    conversationId,
    runId,
    attemptId,
    requestId,
    userMessageId,
    receivedAtUtc,
    timezone,
    confirmedTimezone,
    input,
    executionInputText,
    maxIterations,
    maxTokens,
    serverOwned,
    ownership,
    modelContextPolicy,
    compactCompletionCap,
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
    desktopUse,
    desktopUnavailableReason,
    feishuDocx,
    wechatTask,
    browserDownload,
    browserDownloadBlock,
    browserSearch,
    missingPermissions,
    skillCatalog,
    skillProfile,
    executionProfile,
    frozenMcpTools,
    frozenToolPolicies,
    emailReadScope,
    frozenMaxLookbackDays,
    frozenMaxMessages,
    emailWriteTargets,
    calendarWriteTarget,
  } = grants;

  // Decouple R3 context freezing from auto-compact execution eligibility (strictly server-owned).
  const autoCompactPolicy = serverOwned
    ? deps.harness!.autoCompactPolicy
      ? AutoCompactPolicySchema.parse(deps.harness!.autoCompactPolicy)
      : (createAutoCompactPolicy(modelContextPolicy, deps.harness!.autoCompactPlanningTokens) ??
        undefined)
    : undefined;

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
      wall_rules: deps.timeContext.available
        ? {
            ruleset_id: deps.timeContext.ruleset_id,
            tzdb_version: deps.timeContext.tzdb_version,
            alias_version: deps.timeContext.aliases.version,
          }
        : null,
    },
    workspaces: workspaceSet.summaries,
    ...(missingPermissions.length ? { missing_permissions: missingPermissions } : {}),
    ...(desktopUnavailableReason ? { desktop_unavailable_reason: desktopUnavailableReason } : {}),
  });

  const personalBot = {
    id: bot.id,
    revision: bot.revision,
    role: bot.config.role,
    instructions: bot.config.instructions,
    ...(skill ? { skill } : {}),
  };

  const frozenContext = {
    ...(wechatTask === null ? {} : { executionInputText }),
    personalBot,
    execution_profile: executionProfile,
    ...(skillCatalog.length ? { skillCatalog } : {}),
    ...(autoCompactPolicy ? { autoCompactPolicy } : {}),
    compactCompletionCap,
    confirmedTimezone,
    anchorReceivedAtUtc,
    receivedAtUtc,
    foldChoice: input.fold_choice,
    rulesetId: deps.timeContext.ruleset_id,
    tzdbVersion: deps.timeContext.tzdb_version,
    aliasVersion: deps.timeContext.available ? deps.timeContext.aliases.version : null,
    reminderDateSource: reminderDate.source,
    ...(allowlist.includes('cancel_reminder')
      ? { cancellationScopeRevision: 'scope/1' as const }
      : {}),
    workspaceGrants: workspaceSet.grants,
    ...(feishuDocx ? { feishuDocx } : {}),
    ...(browserSearch ? { publicWebSearchGrant: CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT } : {}),
    ...(browserDownload
      ? { browserDownload: { input_message_id: userMessageId, args: browserDownload } }
      : {}),
    ...(browserDownloadBlock ? { browserDownloadBlock } : {}),
    ...(browserUse ? { browserUse } : {}),
    ...(desktopUse ? { desktopUse } : {}),
    ...(missingPermissions.length ? { missingPermissions } : {}),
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

  function buildRunContext(
    r3Context: NonNullable<RunContext['r3Context']>,
    contextPolicy: RunContext['contextPolicy'],
  ): RunContext {
    return {
      ownerId,
      conversationId,
      runId,
      attemptId,
      requestId,
      ...(ownership ? { ownership } : {}),
      inputText: executionInputText,
      ...(reminderDate.originalText ? { reminderInputText: reminderDate.originalText } : {}),
      ...(reminderDate.source.kind === 'unresolved' ? { reminderNeedsRestatement: true } : {}),
      confirmedTimezone,
      anchorReceivedAtUtc,
      receivedAtUtc,
      foldChoice: input.fold_choice,
      maxIterations,
      maxTokens,
      execution: 'harness',
      executionProfile,
      ...(skillCatalog.length ? { skillCatalog } : {}),
      userMessageId,
      allowlist,
      personalBot,
      ...(autoCompactPolicy ? { autoCompactPolicy } : {}),
      compactCompletionCap,
      r3Context,
      contextPolicy,
      workspaceGrants: workspaceSet.grants,
      ...(feishuDocx ? { feishuDocx } : {}),
      ...(browserDownloadBlock ? { browserDownloadBlock } : {}),
      ...(frozenMcpTools.length > 0 ? { mcpTools: frozenMcpTools } : {}),
      ...(frozenToolPolicies ? { frozenToolPolicies } : {}),
      ...(deps.remoteMcpOptions ? { remoteMcpOptions: deps.remoteMcpOptions } : {}),
      ...(deps.externalActionConfig ? { externalActionConfig: deps.externalActionConfig } : {}),
      ...(deps.emailConnector?.standing ? { emailStanding: deps.emailConnector.standing } : {}),
      authorizationRevision: 'delegation/1',
      trustedExecutionContext,
      timeContext: deps.timeContext,
      modelImageInput: selectedImageInput,
      ...(desktopUse ? { desktopUse } : {}),
    };
  }

  return { frozenContext, buildRunContext };
}
