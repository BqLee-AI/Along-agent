import type { PoolClient } from 'pg';
import type { FrozenMcpTool, MissingBotPermission } from '@along/contracts';
import type { SendMessageBody } from '../../../features/conversations/public.js';
import { findOnlineDesktopDeviceId } from '../../../features/desktop/public.js';
import {
  listActiveEmailWriteGrants,
  type ActiveEmailWriteGrantOption,
  type FrozenEmailReadScopeEntry,
} from '../../../features/email-connectors/public.js';
import { lockViewerAccess } from '../../../features/identity/public.js';
import { enqueueLearningMessage } from '../../../features/memory/public.js';
import {
  freezeFeishuBotDocxGrant,
  loadFeishuBotDocxConfiguration,
  readActiveCalendarWriteGrant,
  readFeishuBotObservationKey,
  type ActiveCalendarWriteGrantOption,
} from '../../../features/office-connectors/public.js';
import { freezeBotMcpToolsForRun } from '../../../features/remote-mcp/public.js';
import { freezeAssignedSkillCatalog } from '../../../features/skills/public.js';
import { storageEnabled } from '../../../features/storage/public.js';
import type { botScopeAllows } from '../../../features/bots/public.js';
import { browserRunnerConfigured } from '../../../platform/browser-runner-client.js';
import { interactiveBrowserQualified } from '../../../platform/browser-qualification.js';
import { codeRunnerConfigured } from '../../../platform/code-runner-client.js';
import type { ConversationDeps, RunContext } from '../../execution/contracts.js';
import { requestsBrowserDownload } from '../../tools/browser-download-grant.js';
import { buildFrozenMcpToolPolicies } from '../../tools/definitions.js';
import { readWechatResultTask } from '../wechat-result-request.js';
import {
  narrowImAllowlist,
  narrowPrivateSourceAllowlist,
  resolveBrowserAndSearchAllowlist,
} from './allowlist.js';
import { resolveNaturalBrowserUse } from './browser-trigger.js';
import { detectMissingBotPermissions } from './missing-permissions.js';

export interface FreezeAdmissionGrantsInput {
  deps: ConversationDeps;
  ownerId: string;
  conversationId: string;
  runId: string;
  userMessageId: string;
  sessionId: string | null;
  text: string;
  input: SendMessageBody;
  effectiveInput: SendMessageBody;
  isImOrigin: boolean;
  serverOwned: boolean;
  hasOwnership: boolean;
  claimedAttachmentsCount: number;
  hasDocumentAttachments: boolean;
  selectedImageInput: boolean | null | undefined;
  suppliedFeishuUrl: string | null;
  hasTargetContinuation: boolean;
  reminderSourceKind: string;
  explicitBrowserUse: { url: string } | undefined;
  explicitDesktopUse: { device_id: string; app_scope?: string[] } | undefined;
  naturalDesktopRequested: boolean;
  allowedTools: ReadonlySet<string>;
  allowedWorkspaces: ReadonlySet<string>;
  botConfig: Parameters<typeof botScopeAllows>[0] & {
    skill_ids?: readonly string[];
    mcp_bindings?: Parameters<typeof freezeBotMcpToolsForRun>[2];
  };
  skill:
    | { id: string; revision: number; name: string; body: string; allowed_tools?: string[] }
    | undefined;
  initialAllowlist: readonly string[];
}

export interface FrozenAdmissionGrants {
  allowlist: string[];
  browserUse: { url: string } | undefined;
  desktopUse: { device_id: string; app_scope?: string[] } | undefined;
  desktopUnavailableReason: 'device_offline' | 'unsupported_modality' | undefined;
  feishuDocx: RunContext['feishuDocx'];
  wechatTask: string | null;
  hasBrowserLink: boolean;
  downloadRequested: boolean;
  browserDownload: ReturnType<typeof resolveBrowserAndSearchAllowlist>['browserDownload'];
  browserDownloadBlock: RunContext['browserDownloadBlock'];
  browserSearch: boolean;
  missingPermissions: MissingBotPermission[];
  skillCatalog: Awaited<ReturnType<typeof freezeAssignedSkillCatalog>>;
  skillProfile: boolean;
  executionProfile: 'compact-memory/skills/1' | 'compact-memory/1';
  frozenMcpTools: FrozenMcpTool[];
  frozenToolPolicies: ReturnType<typeof buildFrozenMcpToolPolicies>;
  emailReadScope: FrozenEmailReadScopeEntry[] | undefined;
  frozenMaxLookbackDays: number | undefined;
  frozenMaxMessages: number | undefined;
  emailWriteTargets: ActiveEmailWriteGrantOption[] | undefined;
  calendarWriteTarget: ActiveCalendarWriteGrantOption | undefined;
}

/** Resolves and freezes per-Run capability grants (browser/desktop/Feishu/skills/MCP/external connectors) under held locks. */
export async function freezeAdmissionGrants(
  client: PoolClient,
  opts: FreezeAdmissionGrantsInput,
): Promise<FrozenAdmissionGrants> {
  const {
    deps,
    ownerId,
    conversationId,
    runId,
    userMessageId,
    sessionId,
    text,
    input,
    effectiveInput,
    isImOrigin,
    serverOwned,
    hasOwnership,
    claimedAttachmentsCount,
    hasDocumentAttachments,
    selectedImageInput,
    suppliedFeishuUrl,
    hasTargetContinuation,
    reminderSourceKind,
    explicitBrowserUse,
    explicitDesktopUse,
    naturalDesktopRequested,
    allowedTools,
    allowedWorkspaces,
    botConfig,
    skill,
  } = opts;
  let allowlist: string[] = [...opts.initialAllowlist];

  const preliminaryWechatTask =
    serverOwned &&
    !explicitBrowserUse &&
    !explicitDesktopUse &&
    !input.news_edition_id &&
    !input.card_ref &&
    !effectiveInput.clarification_of_run_id &&
    !hasTargetContinuation &&
    reminderSourceKind !== 'clarification'
      ? readWechatResultTask(text)
      : null;
  const preliminaryDownloadRequested =
    serverOwned &&
    !explicitBrowserUse &&
    !explicitDesktopUse &&
    !suppliedFeishuUrl &&
    !input.files &&
    !input.attachment_ids?.length &&
    !input.workspace_ids &&
    !input.news_edition_id &&
    !input.card_ref &&
    !effectiveInput.clarification_of_run_id &&
    !hasTargetContinuation &&
    reminderSourceKind !== 'clarification' &&
    !skill &&
    preliminaryWechatTask === null &&
    requestsBrowserDownload(text);

  const browserConfigured = isImOrigin ? false : browserRunnerConfigured();
  const naturalBrowserMatch =
    isImOrigin || explicitDesktopUse
      ? null
      : resolveNaturalBrowserUse({
          text,
          hasExplicitBrowserUse: Boolean(explicitBrowserUse),
          hasFiles: Boolean(input.files),
          hasAttachments: claimedAttachmentsCount > 0,
          hasNewsEdition: Boolean(input.news_edition_id),
          hasCardRef: Boolean(input.card_ref),
          hasClarification: Boolean(effectiveInput.clarification_of_run_id),
          hasTargetContinuation,
          hasWorkspaceIds: Boolean(input.workspace_ids?.length),
          suppliedFeishuUrl,
          downloadRequested: preliminaryDownloadRequested,
          hasSkill: Boolean(skill),
          hasWechatTask: preliminaryWechatTask !== null,
          serverOwned,
          allowedTools,
        });
  // Naturally triggered interactive browsing only engages when the isolated runner is
  // configured and qualified; otherwise ordinary chat proceeds without a 503 failure.
  const browserUse =
    explicitBrowserUse ??
    (naturalBrowserMatch &&
    browserConfigured &&
    (await interactiveBrowserQualified({ ownerId, runId }))
      ? { url: naturalBrowserMatch.url }
      : undefined);

  const desktopNaturalCandidate =
    naturalDesktopRequested &&
    !browserUse &&
    !effectiveInput.clarification_of_run_id &&
    !hasTargetContinuation &&
    !suppliedFeishuUrl &&
    preliminaryWechatTask === null &&
    !preliminaryDownloadRequested;
  let naturalDesktopDeviceId: string | null = null;
  let desktopUnavailableReason: 'device_offline' | 'unsupported_modality' | undefined;
  if (desktopNaturalCandidate && allowedTools.has('desktop_use')) {
    if (selectedImageInput !== true) {
      desktopUnavailableReason = 'unsupported_modality';
    } else if (deps.desktopHub) {
      naturalDesktopDeviceId = await findOnlineDesktopDeviceId(client, ownerId, deps.desktopHub);
      if (!naturalDesktopDeviceId) desktopUnavailableReason = 'device_offline';
    } else {
      desktopUnavailableReason = 'device_offline';
    }
  }
  const desktopUse =
    explicitDesktopUse ??
    (naturalDesktopDeviceId ? { device_id: naturalDesktopDeviceId } : undefined);

  // Only an actual new user utterance can become learning evidence.
  if (
    !isImOrigin &&
    !suppliedFeishuUrl &&
    !input.files &&
    !input.attachment_ids?.length &&
    !input.news_edition_id &&
    !browserUse &&
    !desktopUse &&
    !input.card_ref &&
    !input.skill &&
    !effectiveInput.clarification_of_run_id
  ) {
    await enqueueLearningMessage(client, {
      ownerId,
      conversationId,
      messageId: userMessageId,
    });
  }

  const feishuUrl =
    !isImOrigin && !browserUse && !desktopUse && allowedTools.has('feishu_docx_read') && sessionId
      ? suppliedFeishuUrl
      : null;
  const feishuConfig = feishuUrl ? loadFeishuBotDocxConfiguration() : null;
  const feishuDocx =
    feishuConfig &&
    feishuUrl &&
    sessionId &&
    readFeishuBotObservationKey(feishuConfig) &&
    (await lockViewerAccess(client, ownerId, sessionId))
      ? await freezeFeishuBotDocxGrant(client, feishuConfig, { ownerId, sessionId }, feishuUrl)
      : null;
  const allowSandboxRun =
    !isImOrigin &&
    hasOwnership &&
    !feishuDocx &&
    allowedTools.has('sandbox_run') &&
    codeRunnerConfigured() &&
    storageEnabled();
  allowlist = narrowPrivateSourceAllowlist(allowlist, {
    hasFeishuDocx: Boolean(feishuDocx),
    hasFiles: Boolean(input.files),
    hasAttachments: claimedAttachmentsCount > 0,
    hasDocumentAttachments,
    allowSandboxRun,
  });

  const interactiveBrowser = Boolean(browserUse);
  const wechatTask = interactiveBrowser || desktopUse ? null : preliminaryWechatTask;
  const browserAndSearch = resolveBrowserAndSearchAllowlist(allowlist, {
    text,
    input: effectiveInput,
    ...(browserUse ? { browserUse } : {}),
    ...(desktopUse ? { desktopUse } : {}),
    serverOwned,
    suppliedFeishuUrl,
    hasFeishuDocx: Boolean(feishuDocx),
    hasTargetContinuation,
    reminderSourceKind,
    hasSkill: Boolean(skill),
    hasWechatTask: wechatTask !== null,
    allowedTools,
    botConfig,
  });
  allowlist = isImOrigin
    ? narrowImAllowlist(browserAndSearch.allowlist)
    : browserAndSearch.allowlist;
  const {
    hasBrowserLink,
    downloadRequested,
    browserDownload,
    browserDownloadBlock,
    browserSearch,
  } = browserAndSearch;

  const missingPermissions = detectMissingBotPermissions({
    text,
    hasFiles: Boolean(input.files),
    hasAttachments: claimedAttachmentsCount > 0,
    hasNewsEdition: Boolean(input.news_edition_id),
    hasCardRef: Boolean(input.card_ref),
    hasClarification: Boolean(effectiveInput.clarification_of_run_id),
    hasTargetContinuation,
    suppliedFeishuUrl,
    hasSkill: Boolean(skill),
    hasWechatTask: wechatTask !== null,
    downloadRequested,
    explicitBrowserUse: Boolean(explicitBrowserUse),
    effectiveBrowserUse: interactiveBrowser,
    allowedTools,
    allowedWorkspaces,
    browserEnabled: browserConfigured,
  });

  // Eligible ordinary turns discover skill metadata only. Parent skill locks
  // precede all MCP locks; no selection is restored from a later live revision.
  const skillCatalog =
    !isImOrigin &&
    !skill &&
    !suppliedFeishuUrl &&
    !feishuDocx &&
    !input.files &&
    !input.attachment_ids?.length &&
    !input.news_edition_id &&
    !input.card_ref &&
    !effectiveInput.clarification_of_run_id &&
    !hasTargetContinuation &&
    !interactiveBrowser &&
    !desktopUse &&
    !downloadRequested &&
    wechatTask === null
      ? await freezeAssignedSkillCatalog(client, ownerId, botConfig.skill_ids ?? [])
      : [];
  if (skillCatalog.length) allowlist = [...allowlist, 'load_skill'];
  const skillProfile = skillCatalog.length > 0 || Boolean(skill?.allowed_tools?.length);
  const executionProfile = skillProfile
    ? ('compact-memory/skills/1' as const)
    : ('compact-memory/1' as const);

  // Freeze eligible managed MCP bindings under the already-held Bot FOR SHARE lock
  // (locking mcp_servers in sorted id order).
  const mcpEligible =
    !isImOrigin &&
    !feishuDocx &&
    !input.files &&
    !input.attachment_ids?.length &&
    !interactiveBrowser &&
    !desktopUse &&
    !downloadRequested &&
    Boolean(botConfig.mcp_bindings?.length);
  let frozenMcpTools = mcpEligible
    ? await freezeBotMcpToolsForRun(client, ownerId, botConfig.mcp_bindings ?? [])
    : [];
  if (frozenMcpTools.length > 0) {
    allowlist = [...allowlist, ...frozenMcpTools.map((tool) => tool.model_name)];
  }

  // Dynamic PG grant gate for external action tools: freeze active read folders/revisions/caps and write targets.
  let emailReadScope: FrozenEmailReadScopeEntry[] | undefined;
  let frozenMaxLookbackDays: number | undefined;
  let frozenMaxMessages: number | undefined;
  let emailWriteTargets: ActiveEmailWriteGrantOption[] | undefined;
  let calendarWriteTarget: ActiveCalendarWriteGrantOption | undefined;
  if (!isImOrigin && !browserUse && !desktopUse && !downloadRequested) {
    const emailStanding = deps.emailConnector?.standing;
    if (emailStanding && allowedTools.has('email_search_read')) {
      const frozen = await emailStanding.freezeActiveReadScope(client, ownerId);
      if (frozen.length > 0) {
        emailReadScope = frozen;
        frozenMaxLookbackDays = Math.max(...frozen.map((entry) => entry.lookbackDays));
        frozenMaxMessages = Math.max(...frozen.map((entry) => entry.maxMessages));
        allowlist = [...allowlist, 'email_search_read'];
      }
    }
    if (allowedTools.has('propose_email_send')) {
      const targets = await listActiveEmailWriteGrants(client, ownerId);
      if (targets.length > 0) {
        emailWriteTargets = targets;
        allowlist = [...allowlist, 'propose_email_send'];
      }
    }
    if (allowedTools.has('propose_feishu_calendar_event')) {
      const target = await readActiveCalendarWriteGrant(client, ownerId);
      if (target) {
        calendarWriteTarget = target;
        allowlist = [...allowlist, 'propose_feishu_calendar_event'];
      }
    }
  }

  // Explicit skill restrictions apply to the completed static + MCP + external union.
  if (skill?.allowed_tools?.length) {
    const restriction = new Set(skill.allowed_tools);
    allowlist = allowlist.filter((tool) => restriction.has(tool));
    frozenMcpTools = frozenMcpTools.filter((tool) => restriction.has(tool.model_name));
  }
  const frozenToolPolicies = buildFrozenMcpToolPolicies(frozenMcpTools);

  return {
    allowlist,
    browserUse,
    desktopUse,
    desktopUnavailableReason,
    feishuDocx: feishuDocx ?? undefined,
    wechatTask,
    hasBrowserLink,
    downloadRequested,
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
  };
}
