// Admission owns the complete transaction and execution bindings for new runs.
import { randomUUID } from 'node:crypto';
import { runWithDbOwner } from '../../db/rls-context.js';
import type { PoolClient } from 'pg';
import {
  CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT,
  chatMessageLimit,
  encodeChatMessage,
  TrustedExecutionContextSchema,
} from '@along/contracts';
import { assertWritableHistory } from '../../db/legacy-history.js';
import { withOwnerRead, withOwnerTransaction } from '../../db/transaction.js';
import { findOnlineDesktopDeviceId } from '../../features/desktop/public.js';
import { lockPersonalBot } from '../../features/bots/public.js';
import { ensureBotOpening } from '../../features/bots/opening.js';
import {
  AutoCompactPolicySchema,
  CANCEL_INTENT,
  createAutoCompactPolicy,
  deleteExpiredIdempotency,
  findIdempotency,
  getConversation,
  insertIdempotency,
  insertImConversation,
  insertMessage,
  insertMessageAttachments,
  isDocumentAttachmentKind,
  listRunEvents,
  materializeClaimedAttachments,
  prepareAttachmentsForAdmission,
  requireOwnerRunCapacity,
  requirePool,
  SendMessageBodySchema,
  type IdempotencyRow,
  type PreparedAttachment,
} from '../../features/conversations/public.js';
import { claimAttachmentObjects, storageEnabled } from '../../features/storage/public.js';
import {
  isActiveOwner,
  lockViewerAccess,
  readUserPreferences,
  type ViewerAuthKind,
} from '../../features/identity/public.js';
import { enqueueLearningMessage, freezeAccountMemoryForRun } from '../../features/memory/public.js';
import { lockOwner, resolveSelection } from '../../features/model-providers/public.js';
import { backgroundPauseGate, BackgroundPausedError } from '../../features/oversight/public.js';
import { readEdition } from '../../features/news-briefings/public.js';
import {
  freezeFeishuBotDocxGrant,
  loadFeishuBotDocxConfiguration,
  readActiveCalendarWriteGrant,
  readFeishuBotObservationKey,
  suppliedFeishuDocxUrl,
  type ActiveCalendarWriteGrantOption,
} from '../../features/office-connectors/public.js';
import {
  listActiveEmailWriteGrants,
  type ActiveEmailWriteGrantOption,
  type FrozenEmailReadScopeEntry,
} from '../../features/email-connectors/public.js';
import { freezeRunWechat } from '../../features/run-result-wechat/public.js';
import { freezeBotMcpToolsForRun } from '../../features/remote-mcp/public.js';
import { freezeAssignedSkillCatalog, lockAdmittedSkill } from '../../features/skills/public.js';
import { utcSecondIso } from '../../features/time/public.js';
import { resolveAvailableWorkspaceGrants } from '../../features/workspaces/public.js';
import { browserRunnerConfigured } from '../../platform/browser-runner-client.js';
import { interactiveBrowserQualified } from '../../platform/browser-qualification.js';
import {
  ApplicationError,
  forbidden,
  notFound,
  notReady,
  stateConflict,
  validationError,
} from '../../platform/errors.js';
import { executeRuntimeCompact } from '../compact/runtime-compact.js';
import type { ConversationDeps, RunContext, StartResult } from '../execution/contracts.js';
import { withRunTransaction, type RunOwnership } from '../execution/driver/ownership.js';
import { buildHarnessStart, unavailable } from '../runtime/context.js';
import { buildFrozenMcpToolPolicies } from '../tools/definitions.js';
import { codeRunnerConfigured } from '../../platform/code-runner-client.js';
import {
  isAccountMemoryAdvice,
  isBlockingReminderDirective,
  permitsMemoryContextTool,
} from '../runtime/memory-tool-scope.js';
import {
  appendDelegationAndMemoryTools,
  buildInitialAllowlist,
  hasExplicitPositiveReminderDirective,
  narrowImAllowlist,
  narrowPrivateSourceAllowlist,
  resolveBrowserAndSearchAllowlist,
  IM_MINIMAL_TOOL_ALLOWLIST,
} from './admission/allowlist.js';
import { resolveAdmissionContinuation } from './admission/continuation.js';
import { resolveNaturalBrowserUse } from './admission/browser-trigger.js';
import {
  hasDesktopControlIntent,
  shouldContinueDesktopConversation,
} from './admission/desktop-trigger.js';
import { detectMissingBotPermissions } from './admission/missing-permissions.js';
import { requestsBrowserDownload } from '../tools/browser-download-grant.js';
import { payloadHashOf, pgErrorOf, requestHashOf, textOf } from './admission/request-hash.js';
import {
  findBlockingRun,
  handOffEvent,
  insertChatEvent,
  readChatEventHash,
} from './event-inbox.js';
import { initializeRun, policyForSelectedModel } from './initialize-run.js';
import { readWechatResultTask } from './wechat-result-request.js';

export const DEFAULT_BROWSER_MAX_ITERATIONS = 40;
export const DEFAULT_VISUAL_RUN_MAX_TOKENS = 256_000;

/**
 * Resolves the step budget for `browser_use` / `desktop_use` Runs (default >= 40, overridable via
 * `HARNESS_BROWSER_MAX_ITERATIONS`), reusing `agent_runs.budget_max_iterations` with 0 migrations.
 */
export function resolveBrowserMaxIterations(
  defaultMaxIterations: number,
  environment: NodeJS.ProcessEnv = process.env,
): number {
  const configured = Number(environment.HARNESS_BROWSER_MAX_ITERATIONS);
  if (Number.isSafeInteger(configured) && configured >= 1) return configured;
  return Math.max(defaultMaxIterations, DEFAULT_BROWSER_MAX_ITERATIONS);
}

/**
 * Resolves the cumulative token budget for visual `browser_use` / `desktop_use` Runs
 * (default >= 256,000, overridable via `HARNESS_VISUAL_MAX_TOKENS`) so multi-step
 * screenshot loops do not exhaust the 64k text-chat default after ~8–10 observations.
 */
export function resolveVisualRunMaxTokens(
  defaultMaxTokens: number,
  environment: NodeJS.ProcessEnv = process.env,
): number {
  const configured = Number(environment.HARNESS_VISUAL_MAX_TOKENS);
  if (Number.isSafeInteger(configured) && configured >= 1) return configured;
  return Math.max(defaultMaxTokens, DEFAULT_VISUAL_RUN_MAX_TOKENS);
}

export { hasExplicitPositiveReminderDirective, IM_MINIMAL_TOOL_ALLOWLIST, narrowImAllowlist };

export interface AdmitChannelSource {
  channelKind: 'wechat_ilink';
  bindingId: string;
  authEnabledAt: string;
  inboundMessageId: string;
  expectedBotId: string;
  /** When true, inserts the conversation with input.conversation_id inside the tx and sets route atomically. */
  createConversationIfMissing?: boolean;
  /**
   * Shared finalizer executed inside all 3 branches (create, replay, 23505 recovery).
   * Must follow Layer-2 (channel_inbound_messages FOR UPDATE) -> Layer-3 (bindings -> auth).
   */
  finalize: (
    client: PoolClient,
    facts: {
      branch: 'create' | 'replay' | 'conflict_recovery';
      conversationId: string;
      runId: string;
      botId: string;
      replyDeliveryId: string;
      createdConversation: boolean;
    },
  ) => Promise<void>;
}

// Runs before any SSE byte is written, so validation/idempotency failures can
// still use the JSON envelope.
export async function startConversationRun(
  deps: ConversationDeps,
  ownerId: string,
  requestId: string,
  body: unknown,
  idempotencyKeyHeader: string | null,
  sessionId: string | null = null,
  signal?: AbortSignal,
  viewer?: {
    authKind?: ViewerAuthKind;
    /** Optional IM admission origin so WeChat-admitted Runs merge into im_run_reply (#401). */
    channelOrigin?: {
      authKind: string;
      channelKind?: string;
      bindingId?: string;
      authEnabledAt?: string;
      inboundMessageId?: string;
    };
    channelSource?: AdmitChannelSource;
  },
): Promise<StartResult> {
  const channelSource = viewer?.channelSource;
  const isImOrigin =
    Boolean(channelSource) ||
    (viewer?.channelOrigin?.authKind === 'channel_im' &&
      viewer?.channelOrigin?.channelKind === 'wechat_ilink');
  if (channelSource && !deps.runDriver) {
    throw notReady('IM inbound requires server-owned Run driver');
  }
  const parsed = SendMessageBodySchema.safeParse(body);
  if (!parsed.success) throw validationError('invalid message body');
  const input = parsed.data;
  const text = textOf(input);
  const requestContent = encodeChatMessage(text, input.files ?? []);
  const timezone = input.confirmed_timezone_id ?? input.confirmed_timezone ?? null;
  const key = idempotencyKeyHeader ?? input.idempotency_key ?? requestId;
  const requestHash = requestHashOf({
    conversationId: input.conversation_id,
    text: input.files ? requestContent : text,
    ...(input.files ? { hasFiles: true } : {}),
    ...(input.attachment_ids ? { attachmentIds: input.attachment_ids } : {}),
    timezone,
    fold: input.fold_choice,
    ...(input.model_selection !== undefined ? { modelSelection: input.model_selection } : {}),
    ...(input.workspace_ids !== undefined ? { workspaceIds: input.workspace_ids } : {}),
    ...(input.news_edition_id ? { newsEditionId: input.news_edition_id } : {}),
    ...(input.skill ? { skill: input.skill } : {}),
    ...(input.browser_use ? { browserUse: input.browser_use } : {}),
    ...(input.desktop_use ? { desktopUse: input.desktop_use } : {}),
    ...(input.clarification_of_run_id
      ? { clarificationOfRunId: input.clarification_of_run_id }
      : {}),
  });
  const payloadHash = payloadHashOf(requestHash, input.card_ref);
  const pool = requirePool(deps);
  if (input.attachment_ids?.length) {
    if (isImOrigin) {
      throw forbidden('this channel cannot submit binary attachments');
    }
    if (!storageEnabled()) {
      throw notReady('object storage unavailable');
    }
  }
  if (
    isImOrigin &&
    (input.files ||
      input.workspace_ids ||
      input.browser_use ||
      input.desktop_use ||
      input.skill ||
      input.news_edition_id)
  ) {
    throw forbidden('unsupported input fields for IM channel');
  }
  // Opening reads may need live source checks. Finish those before holding admission locks
  // so the first user reply sees the assistant message in its frozen conversation history.
  if (!(isImOrigin && channelSource?.createConversationIfMissing)) {
    await ensureBotOpening(pool, ownerId, input.conversation_id, {
      office: deps.officeLearning,
      factory: deps.modelTransport,
      signal,
    });
  }
  if (await deps.proactiveService?.isMatterConversation(ownerId, input.conversation_id))
    throw stateConflict('请在此事项会话中提交反馈。');
  const existingBeforePrepare = await withOwnerRead(pool, ownerId, (client) =>
    findIdempotency(client, ownerId, key),
  );
  // Pre-validate image headers & parse office documents outside DB write locks so S3 IO
  // and bounded parsing never hold conversation/owner/bot locks during admission.
  let preparedAttachments = new Map<string, PreparedAttachment>();
  if (input.attachment_ids?.length && !existingBeforePrepare) {
    preparedAttachments = await prepareAttachmentsForAdmission(pool, ownerId, input.attachment_ids);
  }
  const candidateRunId = randomUUID();
  const serverOwnedEligible = !!deps.runDriver;
  let ownership: RunOwnership | undefined;
  if (serverOwnedEligible && !existingBeforePrepare) {
    try {
      ownership = await runWithDbOwner(ownerId, () => deps.runDriver!.acquire(candidateRunId));
    } catch (error) {
      // A duplicate may have committed while capacity was being acquired.
      // Check replay, busy conversation and owner quota before reporting driver exhaustion.
      if (
        !(error instanceof ApplicationError && error.errorCode === 'STATE_CONFLICT') &&
        !(await withOwnerRead(pool, ownerId, (client) => findIdempotency(client, ownerId, key)))
      )
        throw error;
    }
  }

  const finalizeReplay = async (
    client: PoolClient,
    existing: IdempotencyRow,
    branch: 'replay' | 'conflict_recovery',
  ) => {
    const eventHash = await readChatEventHash(client, ownerId, existing.run_id);
    if (eventHash === undefined ? existing.request_hash !== requestHash : eventHash !== payloadHash)
      throw stateConflict('idempotency key reused with a different body');
    if (channelSource) {
      const { deliveryId } = await freezeRunWechat(client, {
        ownerId,
        runId: existing.run_id,
        botName: '',
        channelOrigin: {
          authKind: 'channel_im',
          channelKind: channelSource.channelKind,
          bindingId: channelSource.bindingId,
          authEnabledAt: channelSource.authEnabledAt,
          inboundMessageId: channelSource.inboundMessageId,
        },
      });
      if (!deliveryId) throw stateConflict('IM reply delivery missing on replay');
      await channelSource.finalize(client, {
        branch,
        conversationId: existing.conversation_id,
        runId: existing.run_id,
        botId: channelSource.expectedBotId,
        replyDeliveryId: deliveryId,
        createdConversation: false,
      });
    }
    return { conversationId: existing.conversation_id, runId: existing.run_id, context: null };
  };
  let started: { conversationId: string; runId: string; context: RunContext | null };
  try {
    started = await runWithDbOwner(ownerId, () =>
      withRunTransaction(pool, ownership, async (client: PoolClient) => {
        if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) {
          throw forbidden('owner authorization revoked');
        }
        // Serialize the owner/key before selection resolution so a concurrent
        // replay never observes a changed or deleted default before the winner.
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
          JSON.stringify([ownerId, key]),
        ]);
        const existing = await findIdempotency(client, ownerId, key);
        if (existing) return finalizeReplay(client, existing, 'replay');
        // Model selection and idle control admission share owner -> conversation
        // lock order; resolveSelection reuses this transaction-scoped lock.
        await lockOwner(client, ownerId);
        if (isImOrigin && (await backgroundPauseGate.isBackgroundPaused(client, ownerId))) {
          throw new BackgroundPausedError();
        }
        let createdConversation = false;
        let conversation = await getConversation(client, input.conversation_id);
        if (!conversation && channelSource?.createConversationIfMissing) {
          const targetBot = await lockPersonalBot(client, ownerId, channelSource.expectedBotId);
          if (!targetBot) throw notFound('Bot not found');
          assertWritableHistory(Boolean(targetBot.read_only));
          await insertImConversation(client, {
            id: input.conversation_id,
            ownerId,
            botId: targetBot.id,
          });
          createdConversation = true;
          conversation = await getConversation(client, input.conversation_id);
        }
        if (!conversation) throw notFound('conversation not found');
        if (conversation.owner_id !== ownerId) {
          throw forbidden('conversation not found');
        }
        assertWritableHistory(conversation.read_only);
        if (ownership) await ownership.assert(client, candidateRunId);
        if (!deps.harness)
          throw new ApplicationError(503, 'HARNESS_UNAVAILABLE', '原生 Agent 暂不可用。');
        const bot = await lockPersonalBot(client, ownerId, conversation.bot_id);
        if (!bot) throw notFound('Bot not found');
        if (channelSource && bot.id !== channelSource.expectedBotId) {
          throw stateConflict('IM default Bot changed during admission');
        }
        if (input.skill && !bot.config.skill_ids?.includes(input.skill.id))
          throw stateConflict('所选技能已取消分配，请重新选择。', { reason: 'SKILL_NOT_ASSIGNED' });
        const admittedSkill = input.skill
          ? await lockAdmittedSkill(client, ownerId, input.skill)
          : undefined;
        // Retain the legacy frozen explicit shape unless a real restriction requires the new profile.
        const skill = admittedSkill
          ? {
              id: admittedSkill.id,
              revision: admittedSkill.revision,
              name: admittedSkill.name,
              body: admittedSkill.body,
              ...(admittedSkill.allowed_tools?.length
                ? { allowed_tools: admittedSkill.allowed_tools }
                : {}),
            }
          : undefined;
        const allowedWorkspaces = new Set(bot.config.workspace_ids);
        const allowedTools = new Set(bot.config.tool_ids);
        const requestedWorkspaces = input.workspace_ids ?? [];
        if (requestedWorkspaces.some((id) => !allowedWorkspaces.has(id)))
          throw forbidden('workspace outside Bot scope');
        // IM-originated runs never implicitly inherit Bot workspace grants.
        let workspaceSet = !isImOrigin
          ? await resolveAvailableWorkspaceGrants(client, ownerId, input.workspace_ids)
          : { grants: [], summaries: [] };
        workspaceSet = {
          grants: workspaceSet.grants.filter((grant) => allowedWorkspaces.has(grant.workspace_id)),
          summaries: workspaceSet.summaries.filter((item) =>
            allowedWorkspaces.has(item.workspace_id),
          ),
        };
        let allowlist: readonly string[] = buildInitialAllowlist({
          workspaceSet,
          allowedTools,
        });

        const acceptedClock = (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now'))
          .rows[0]?.now;
        if (!acceptedClock) throw new Error('database clock unavailable');
        const receivedAtUtc = utcSecondIso(acceptedClock);
        const locked = await client.query<{ status: string }>(
          `SELECT status FROM conversations WHERE id=$1 FOR UPDATE`,
          [conversation.id],
        );
        if (locked.rows[0]?.status !== 'open') throw stateConflict('conversation closed');
        let content = requestContent;
        if (input.news_edition_id) {
          if (input.files || input.clarification_of_run_id)
            throw validationError('news edition requires a new standalone Agent conversation');
          const existingMessages = await client.query(
            'SELECT 1 FROM messages WHERE conversation_id=$1 LIMIT 1',
            [conversation.id],
          );
          if (existingMessages.rowCount) throw stateConflict('news discussion has already started');
          const edition = await readEdition(client, ownerId, input.news_edition_id);
          content = encodeChatMessage(text, [
            {
              name: `新闻简报 ${edition.local_date}.json`,
              text: JSON.stringify({
                date: edition.local_date,
                coverage: edition.coverage,
                items: edition.items,
              }),
            },
          ]);
          if (content.length > chatMessageLimit)
            throw validationError('message and news edition exceed size limit');
        }
        await client.query(
          `UPDATE conversations SET anchor_received_at_utc=$2, title=$3
         WHERE id=$1 AND anchor_received_at_utc IS NULL`,
          [conversation.id, receivedAtUtc, text.slice(0, 40)],
        );
        const blocking = await findBlockingRun(client, ownerId, conversation.id, 'delegated');
        if (blocking) throw stateConflict(`conversation has a ${blocking} Run`);
        await requireOwnerRunCapacity(client, ownerId);
        if (serverOwnedEligible && !ownership)
          throw stateConflict('server-owned execution capacity unavailable');
        // A reused idempotency key gets a new durable source identity after expiry.
        const sourceKey = JSON.stringify([key, candidateRunId]);
        const eventId = await insertChatEvent(
          client,
          ownerId,
          conversation.id,
          sourceKey,
          payloadHash,
        );

        const configuredModel = bot.config.model_selection;
        const selected = await resolveSelection(client, ownerId, configuredModel ?? undefined);
        const modelContextPolicy = policyForSelectedModel(deps.harness.contextPolicy, selected);
        const compactCompletionCap = Math.min(
          deps.harness.compactCompletionCap ?? modelContextPolicy.completion_cap,
          selected.max_output_tokens ?? Infinity,
        );
        if (
          input.model_selection &&
          (input.model_selection.provider_id !== selected.provider_id ||
            input.model_selection.model_id !== selected.model_id)
        )
          throw stateConflict('message model selection conflicts with Bot settings');

        const claimedAttachments = input.attachment_ids?.length
          ? materializeClaimedAttachments(
              await claimAttachmentObjects(client, ownerId, input.attachment_ids),
              preparedAttachments,
            )
          : [];
        const hasImageAttachments = claimedAttachments.some((item) => item.kind === 'image');
        const hasDocumentAttachments = claimedAttachments.some((item) =>
          isDocumentAttachmentKind(item.kind),
        );
        if (hasImageAttachments && selected.image_input !== true) {
          // Reject before creating any message, Run, or model dispatch — never drop images silently.
          throw new ApplicationError(
            422,
            'UNSUPPORTED_MODALITY',
            '当前绑定模型不支持图片输入，请切换支持视觉输入的模型后重试。',
          );
        }
        if (input.desktop_use) {
          if (!allowedTools.has('desktop_use'))
            throw forbidden('desktop control permission is not enabled for this Bot', {
              reason: 'BOT_TOOL_PERMISSION_REQUIRED',
              missing_permissions: [{ tool_id: 'desktop_use', label: '本机桌面操控' }],
            });
          if (selected.image_input !== true) {
            throw new ApplicationError(
              422,
              'UNSUPPORTED_MODALITY',
              '当前绑定模型不支持图片输入（image_input != true），无法启动本机桌面任务。',
            );
          }
        }

        const preferences = await readUserPreferences(client, ownerId);
        let confirmedTimezone = timezone ?? preferences?.timezone_id ?? null;

        const userMessageId = await insertMessage(client, {
          ownerId,
          conversationId: conversation.id,
          role: 'user',
          content,
          requestId,
          ...(skill ? { skill: { id: skill.id, revision: skill.revision, name: skill.name } } : {}),
        });
        if (claimedAttachments.length) {
          await insertMessageAttachments(client, {
            ownerId,
            conversationId: conversation.id,
            messageId: userMessageId,
            attachments: claimedAttachments,
          });
        }

        if (isImOrigin && input.clarification_of_run_id && channelSource) {
          // Locked Contract #4: IM clarification continuation may only reference a safe
          // IM-originated Run from the exact same binding and auth generation.
          const { rowCount: safeSource } = await client.query(
            `SELECT 1 FROM agent_runs r
              WHERE r.owner_id=$1 AND r.conversation_id=$2 AND r.id=$3
                AND r.execution='harness'
                AND r.frozen_context->'channelOrigin'->>'authKind'='channel_im'
                AND r.frozen_context->'channelOrigin'->>'channelKind'=$4
                AND r.frozen_context->'channelOrigin'->>'bindingId'=$5
                AND r.frozen_context->'channelOrigin'->>'authEnabledAt'=$6
                AND NOT EXISTS (SELECT 1 FROM feishu_pending_disclosures p WHERE p.run_id=r.id)
                AND NOT EXISTS (SELECT 1 FROM run_artifacts ra WHERE ra.owner_id=r.owner_id AND ra.conversation_id=r.conversation_id AND ra.run_id=r.id)
                AND NOT EXISTS (SELECT 1 FROM messages restricted WHERE restricted.owner_id=r.owner_id AND restricted.conversation_id=r.conversation_id AND restricted.source_run_id=r.id)`,
            [
              ownerId,
              conversation.id,
              input.clarification_of_run_id,
              channelSource.channelKind,
              channelSource.bindingId,
              channelSource.authEnabledAt,
            ],
          );
          if (!safeSource) {
            throw forbidden('clarification source is outside IM authorization scope');
          }
        }
        const serverOwned = !!ownership;
        const explicitBrowserUse = input.browser_use;
        const explicitDesktopUse = input.desktop_use;
        const desktopTurnBaseEligible =
          !explicitDesktopUse &&
          !explicitBrowserUse &&
          !isImOrigin &&
          serverOwned &&
          !input.files &&
          claimedAttachments.length === 0 &&
          !input.news_edition_id &&
          !input.card_ref &&
          !skill &&
          !input.workspace_ids?.length;
        const hasExplicitFoldChoice = Boolean(input.fold_choice && input.fold_choice !== 'none');
        const explicitDesktopIntent =
          desktopTurnBaseEligible &&
          hasDesktopControlIntent(text, { allowPublicUrl: !allowedTools.has('browser_use') });
        let continuedDesktopConversation = false;
        if (
          desktopTurnBaseEligible &&
          !explicitDesktopIntent &&
          allowedTools.has('desktop_use') &&
          !hasExplicitFoldChoice &&
          !input.confirmed_timezone_id &&
          !input.confirmed_timezone &&
          shouldContinueDesktopConversation(text)
        ) {
          const { rows: prevRuns } = await client.query<{ used_desktop: boolean }>(
            `SELECT (tools_allowlist ? 'desktop_use') AS used_desktop
               FROM agent_runs
              WHERE owner_id = $1 AND conversation_id = $2
              ORDER BY created_at DESC, id DESC
              LIMIT 1`,
            [ownerId, conversation.id],
          );
          continuedDesktopConversation = prevRuns[0]?.used_desktop === true;
        }
        const naturalDesktopRequested = explicitDesktopIntent || continuedDesktopConversation;
        // When the user explicitly requests desktop control or continues an active desktop
        // conversation, do not let a stale auto-attached `clarification_of_run_id` hijack the turn.
        const desktopTopicSwitch =
          Boolean(input.clarification_of_run_id) &&
          naturalDesktopRequested &&
          !hasExplicitFoldChoice &&
          !input.confirmed_timezone_id &&
          !input.confirmed_timezone;
        const effectiveInput = desktopTopicSwitch
          ? { ...input, clarification_of_run_id: undefined }
          : input;
        const continuation = await resolveAdmissionContinuation(client, {
          ownerId,
          conversationId: conversation.id,
          userMessageId,
          text,
          receivedAtUtc,
          confirmedTimezone,
          input: effectiveInput,
          excludeWorkspace: isImOrigin,
          allowedWorkspaces: isImOrigin ? new Set<string>() : allowedWorkspaces,
          workspaceSet,
          allowlist,
          timeContext: deps.timeContext,
        });
        const { targetContinuation, reminderDate } = continuation;
        workspaceSet = continuation.workspaceSet;
        allowlist = appendDelegationAndMemoryTools(continuation.allowlist, {
          allowedTools,
        });

        const suppliedFeishuUrl =
          !input.files && !input.attachment_ids?.length ? suppliedFeishuDocxUrl(text) : null;
        if (
          effectiveInput.clarification_of_run_id &&
          !targetContinuation &&
          reminderDate.source.kind !== 'clarification'
        )
          throw validationError(
            '无法确认这条补充对应哪个未完成的问题。请说明要处理的目标及其与前一请求的关系。',
          );
        confirmedTimezone = reminderDate.timezone ?? confirmedTimezone;
        const runId = candidateRunId;
        const attemptId = randomUUID();
        if (explicitDesktopUse && !serverOwned) throw unavailable();
        if (explicitBrowserUse) {
          if (!serverOwned) throw unavailable();
          if (!allowedTools.has('browser_use'))
            throw forbidden('interactive browser permission is not enabled for this Bot', {
              reason: 'BOT_TOOL_PERMISSION_REQUIRED',
              missing_permissions: [{ tool_id: 'browser_use', label: '交互式操作网页' }],
            });
          if (!(await interactiveBrowserQualified({ ownerId, runId }))) throw unavailable();
        }
        const preliminaryWechatTask =
          serverOwned &&
          !explicitBrowserUse &&
          !explicitDesktopUse &&
          !input.news_edition_id &&
          !input.card_ref &&
          !effectiveInput.clarification_of_run_id &&
          !targetContinuation &&
          reminderDate.source.kind !== 'clarification'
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
          !targetContinuation &&
          reminderDate.source.kind !== 'clarification' &&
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
                hasAttachments: claimedAttachments.length > 0,
                hasNewsEdition: Boolean(input.news_edition_id),
                hasCardRef: Boolean(input.card_ref),
                hasClarification: Boolean(effectiveInput.clarification_of_run_id),
                hasTargetContinuation: Boolean(targetContinuation),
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
        const effectiveBrowserUse =
          explicitBrowserUse ??
          (naturalBrowserMatch &&
          browserConfigured &&
          (await interactiveBrowserQualified({ ownerId, runId }))
            ? { url: naturalBrowserMatch.url }
            : undefined);
        // Naturally attach the owner's online Windows desktop companion when the Bot has
        // `desktop_use` enabled, the bound model supports image input, and the user requests
        // or continues local desktop control. When enabled on the Bot but blocked by modality
        // or offline companion, record a structured diagnostic so the model tells the truth.
        const desktopNaturalCandidate =
          naturalDesktopRequested &&
          !effectiveBrowserUse &&
          !effectiveInput.clarification_of_run_id &&
          !targetContinuation &&
          !suppliedFeishuUrl &&
          preliminaryWechatTask === null &&
          !preliminaryDownloadRequested;
        let naturalDesktopDeviceId: string | null = null;
        let desktopUnavailableReason: 'device_offline' | 'unsupported_modality' | undefined;
        if (desktopNaturalCandidate && allowedTools.has('desktop_use')) {
          if (selected.image_input !== true) {
            desktopUnavailableReason = 'unsupported_modality';
          } else if (deps.desktopHub) {
            naturalDesktopDeviceId = await findOnlineDesktopDeviceId(
              client,
              ownerId,
              deps.desktopHub,
            );
            if (!naturalDesktopDeviceId) {
              desktopUnavailableReason = 'device_offline';
            }
          } else {
            desktopUnavailableReason = 'device_offline';
          }
        }
        const desktopUse =
          explicitDesktopUse ??
          (naturalDesktopDeviceId ? { device_id: naturalDesktopDeviceId } : undefined);
        // Only an actual new user utterance can become learning evidence. Structured
        // inputs, binary attachments, and interactive browser runs may contain private or untrusted material.
        if (
          !isImOrigin &&
          !suppliedFeishuUrl &&
          !input.files &&
          !input.attachment_ids?.length &&
          !input.news_edition_id &&
          !effectiveBrowserUse &&
          !desktopUse &&
          !input.card_ref &&
          !input.skill &&
          !effectiveInput.clarification_of_run_id
        ) {
          await enqueueLearningMessage(client, {
            ownerId,
            conversationId: conversation.id,
            messageId: userMessageId,
          });
        }
        const feishuUrl =
          !isImOrigin &&
          !effectiveBrowserUse &&
          !desktopUse &&
          allowedTools.has('feishu_docx_read') &&
          sessionId
            ? suppliedFeishuUrl
            : null;
        const feishuConfig = feishuUrl ? loadFeishuBotDocxConfiguration() : null;
        const feishuDocx =
          feishuConfig &&
          feishuUrl &&
          sessionId &&
          readFeishuBotObservationKey(feishuConfig) &&
          (await lockViewerAccess(client, ownerId, sessionId))
            ? await freezeFeishuBotDocxGrant(
                client,
                feishuConfig,
                { ownerId, sessionId },
                feishuUrl,
              )
            : null;
        const allowSandboxRun =
          !isImOrigin &&
          Boolean(ownership) &&
          !feishuDocx &&
          allowedTools.has('sandbox_run') &&
          codeRunnerConfigured() &&
          storageEnabled();
        allowlist = narrowPrivateSourceAllowlist(allowlist, {
          hasFeishuDocx: Boolean(feishuDocx),
          hasFiles: Boolean(input.files),
          hasAttachments: claimedAttachments.length > 0,
          hasDocumentAttachments,
          allowSandboxRun,
        });
        const browserUse = effectiveBrowserUse;
        const interactiveBrowser = Boolean(browserUse);
        const maxIterations =
          interactiveBrowser || desktopUse
            ? resolveBrowserMaxIterations(deps.harness.maxIterations)
            : deps.harness.maxIterations;
        const maxTokens =
          interactiveBrowser || desktopUse
            ? resolveVisualRunMaxTokens(deps.harness.maxTokens)
            : deps.harness.maxTokens;
        const wechatTask = interactiveBrowser || desktopUse ? null : preliminaryWechatTask;
        // Keep the submitted message/key intact. Only this Run's execution view
        // loses the delivery clause, and attached data remains in its envelope.
        const executionInputText =
          wechatTask === null ? content : encodeChatMessage(wechatTask, input.files ?? []);
        const browserAndSearch = resolveBrowserAndSearchAllowlist(allowlist, {
          text,
          input: effectiveInput,
          ...(browserUse ? { browserUse } : {}),
          ...(desktopUse ? { desktopUse } : {}),
          serverOwned,
          suppliedFeishuUrl,
          hasFeishuDocx: Boolean(feishuDocx),
          hasTargetContinuation: Boolean(targetContinuation),
          reminderSourceKind: reminderDate.source.kind,
          hasSkill: Boolean(skill),
          hasWechatTask: wechatTask !== null,
          allowedTools,
          botConfig: bot.config,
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
          hasAttachments: claimedAttachments.length > 0,
          hasNewsEdition: Boolean(input.news_edition_id),
          hasCardRef: Boolean(input.card_ref),
          hasClarification: Boolean(effectiveInput.clarification_of_run_id),
          hasTargetContinuation: Boolean(targetContinuation),
          suppliedFeishuUrl,
          hasSkill: Boolean(skill),
          hasWechatTask: wechatTask !== null,
          downloadRequested,
          explicitBrowserUse: Boolean(explicitBrowserUse),
          effectiveBrowserUse: Boolean(browserUse),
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
          !targetContinuation &&
          !interactiveBrowser &&
          !desktopUse &&
          !downloadRequested &&
          wechatTask === null
            ? await freezeAssignedSkillCatalog(client, ownerId, bot.config.skill_ids ?? [])
            : [];
        if (skillCatalog.length) allowlist = [...allowlist, 'load_skill'];
        const skillProfile = skillCatalog.length > 0 || Boolean(skill?.allowed_tools?.length);
        const executionProfile = skillProfile
          ? ('compact-memory/skills/1' as const)
          : ('compact-memory/1' as const);

        // Freeze eligible managed MCP bindings under the already-held Bot FOR SHARE lock
        // (locking mcp_servers in sorted id order). Hard-exclude IM,
        // feishuDocx, attached files/binary attachments, browser_use, and browser_download runs.
        const mcpEligible =
          !isImOrigin &&
          !feishuDocx &&
          !input.files &&
          !input.attachment_ids?.length &&
          !interactiveBrowser &&
          !desktopUse &&
          !downloadRequested &&
          Boolean(bot.config.mcp_bindings?.length);
        let frozenMcpTools = mcpEligible
          ? await freezeBotMcpToolsForRun(client, ownerId, bot.config.mcp_bindings ?? [])
          : [];
        if (frozenMcpTools.length > 0) {
          allowlist = [...allowlist, ...frozenMcpTools.map((tool) => tool.model_name)];
        }
        // Dynamic PG grant gate for external action tools: zero bytes added to Runs
        // without matching active grants, Bot tool_ids, and !isImOrigin/!browser_use.
        // Freeze exact active read folders/revisions/caps and write targets (P0-02, P1-03).
        // Placed before explicit skill narrowing and insertRun so it freezes accurately.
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
        // Freeze descriptors/policies from the identical narrowed dynamic basis.
        if (skill?.allowed_tools?.length) {
          const restriction = new Set(skill.allowed_tools);
          allowlist = allowlist.filter((tool) => restriction.has(tool));
          frozenMcpTools = frozenMcpTools.filter((tool) => restriction.has(tool.model_name));
        }
        const frozenToolPolicies = buildFrozenMcpToolPolicies(frozenMcpTools);
        // Decouple R3 context freezing (enabled for all ordinary runs) from auto-compact
        // execution eligibility (strictly gated on server-owned driver supervision so
        // request-bound runs never enter an unrecoverable runtime paused state).
        const autoCompactPolicy = serverOwned
          ? deps.harness.autoCompactPolicy
            ? AutoCompactPolicySchema.parse(deps.harness.autoCompactPolicy)
            : (createAutoCompactPolicy(
                modelContextPolicy,
                deps.harness.autoCompactPlanningTokens,
              ) ?? undefined)
          : undefined;
        const trustedExecutionContext = TrustedExecutionContextSchema.parse({
          version: 1,
          authorization_revision: 'delegation/1',
          execution_lifecycle: serverOwned ? 'server-owned' : 'request-bound',
          ...(allowlist.includes('workspace_create') && allowlist.includes('workspace_read')
            ? { create_resolution_revision: 'create-resolution/2' as const }
            : {}),
          input_message_id: userMessageId,
          received_at_utc: receivedAtUtc,
          request_anchor_utc: targetContinuation?.anchor ?? reminderDate.anchor,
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
          ...(desktopUnavailableReason
            ? { desktop_unavailable_reason: desktopUnavailableReason }
            : {}),
        });
        const frozenContext = {
          ...(wechatTask === null ? {} : { executionInputText }),
          personalBot: {
            id: bot.id,
            revision: bot.revision,
            role: bot.config.role,
            instructions: bot.config.instructions,
            ...(skill ? { skill } : {}),
          },
          execution_profile: executionProfile,
          ...(skillCatalog.length ? { skillCatalog } : {}),
          ...(autoCompactPolicy ? { autoCompactPolicy } : {}),
          compactCompletionCap,
          confirmedTimezone,
          anchorReceivedAtUtc: targetContinuation?.anchor ?? reminderDate.anchor,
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
          modelImageInput: selected.image_input,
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
          ...(emailWriteTargets && allowlist.includes('propose_email_send')
            ? { emailWriteTargets }
            : {}),
          ...(calendarWriteTarget && allowlist.includes('propose_feishu_calendar_event')
            ? { calendarWriteTarget }
            : {}),
        };
        const { r3Context, contextPolicy } = await initializeRun(
          client,
          {
            runId,
            ownerId,
            conversationId: conversation.id,
            mode: 'chat',
            maxIterations,
            maxTokens,
            execution: 'harness',
            allowlist,
            frozenContext,
            inputMessageId: userMessageId,
          },
          {
            attemptId,
            leaseToken: ownership?.token,
            selected,
            modelContextPolicy,
            ...(channelSource
              ? {
                  freezeImHistory: {
                    channelKind: channelSource.channelKind,
                    bindingId: channelSource.bindingId,
                    authEnabledAt: channelSource.authEnabledAt,
                  },
                }
              : { freezeChatHistory: true }),
            ...(wechatTask === null ? {} : { executionInputText }),
          },
        );
        // Route from the accepted request, before consulting memory. A Bot-role
        // match must never suppress actionable grants. A read-only Bot already has
        // a compatible tool set. On a tool-capable Bot, full private account memory
        // requires an advice-only request; actionable tool tasks may consult ONLY
        // user-confirmed `work_preference` entries so business tools stay available
        // while `private_readonly` facts remain isolated from external tool channels.
        if (
          sessionId !== null &&
          !suppliedFeishuUrl &&
          wechatTask === null &&
          !input.files &&
          !input.attachment_ids?.length &&
          !input.card_ref &&
          !input.news_edition_id &&
          !effectiveInput.clarification_of_run_id &&
          !targetContinuation &&
          reminderDate.source.kind === 'new' &&
          !input.workspace_ids &&
          !skill &&
          !interactiveBrowser &&
          !desktopUse &&
          !hasBrowserLink &&
          !downloadRequested &&
          !isBlockingReminderDirective(text) &&
          !CANCEL_INTENT.test(text)
        ) {
          if (
            allowlist.every((tool) => tool === 'load_skill' || permitsMemoryContextTool(tool)) ||
            isAccountMemoryAdvice(text)
          ) {
            await freezeAccountMemoryForRun(
              client,
              { ownerId, runId, botId: bot.id, query: text, binding: selected },
              deps.officeLearning,
            );
          } else {
            await freezeAccountMemoryForRun(
              client,
              {
                ownerId,
                runId,
                botId: bot.id,
                query: text,
                binding: selected,
                disclosureScope: 'work_preference',
              },
              deps.officeLearning,
            );
          }
        }
        if (channelSource) {
          // Always enqueue the single canonical im_run_reply:<run_id>:wechat_ilink delivery
          // for IM-admitted Runs (merging any "查完发我微信" clause) and execute the final
          // Layer-2 -> Layer-3 authorization, Bot, and route fence before commit.
          const { deliveryId } = await freezeRunWechat(client, {
            ownerId,
            runId,
            botName: bot.config.name,
            channelOrigin: {
              authKind: 'channel_im',
              channelKind: channelSource.channelKind,
              bindingId: channelSource.bindingId,
              authEnabledAt: channelSource.authEnabledAt,
              inboundMessageId: channelSource.inboundMessageId,
            },
          });
          if (!deliveryId) throw stateConflict('IM reply delivery missing');
          await channelSource.finalize(client, {
            branch: 'create',
            conversationId: conversation.id,
            runId,
            botId: bot.id,
            replyDeliveryId: deliveryId,
            createdConversation,
          });
        } else if (wechatTask !== null) {
          await freezeRunWechat(client, {
            ownerId,
            runId,
            botName: bot.config.name,
            ...(viewer?.channelOrigin ? { channelOrigin: viewer.channelOrigin } : {}),
          });
        }
        await deleteExpiredIdempotency(client, ownerId, key);
        await insertIdempotency(client, {
          ownerId,
          idempotencyKey: key,
          requestHash,
          conversationId: conversation.id,
          runId,
          userMessageId,
        });
        await handOffEvent(client, eventId, runId);
        const runContext: RunContext = {
          ownerId,
          conversationId: conversation.id,
          runId,
          attemptId,
          requestId,
          ...(ownership ? { ownership } : {}),
          inputText: executionInputText,
          ...(reminderDate.originalText ? { reminderInputText: reminderDate.originalText } : {}),
          ...(reminderDate.source.kind === 'unresolved' ? { reminderNeedsRestatement: true } : {}),
          confirmedTimezone,
          anchorReceivedAtUtc: targetContinuation?.anchor ?? reminderDate.anchor,
          receivedAtUtc,
          foldChoice: input.fold_choice,
          maxIterations,
          maxTokens,
          execution: 'harness',
          executionProfile,
          ...(skillCatalog.length ? { skillCatalog } : {}),
          userMessageId,
          allowlist,
          personalBot: frozenContext.personalBot,
          ...(autoCompactPolicy ? { autoCompactPolicy } : {}),
          compactCompletionCap,
          r3Context: r3Context!,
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
          modelImageInput: selected.image_input,
          ...(desktopUse ? { desktopUse } : {}),
        };
        buildHarnessStart(runContext, null, [], null);
        return { conversationId: conversation.id, runId, context: runContext };
      }),
    );
  } catch (err) {
    if (ownership) {
      await deps.runDriver!.release(ownership);
      ownership = undefined;
    }
    const pgError = pgErrorOf(err);
    if (pgError?.code === '23505' && pgError.constraint === 'conversation_idempotency_pkey') {
      const existing = await withOwnerTransaction(pool, ownerId, async (client) => {
        if (!(await isActiveOwner(client, ownerId, { lock: 'share' })))
          throw forbidden('owner authorization revoked');
        const binding = await findIdempotency(client, ownerId, key);
        return binding ? finalizeReplay(client, binding, 'conflict_recovery') : null;
      });
      if (!existing) throw err;
      started = existing;
    } else {
      throw err;
    }
  }

  if (!started.context) {
    if (ownership) await deps.runDriver!.release(ownership);
    const replay = await withOwnerRead(pool, ownerId, (client) =>
      listRunEvents(client, ownerId, started.runId),
    );
    return {
      conversationId: started.conversationId,
      runId: started.runId,
      replay,
      context: null,
    };
  }
  if (ownership) {
    try {
      deps.runDriver!.start(deps, started.context, executeRuntimeCompact);
    } catch (error) {
      await deps.runDriver!.release(ownership);
      throw error;
    }
    return {
      conversationId: started.conversationId,
      runId: started.runId,
      replay: null,
      context: null,
      serverOwned: true,
      afterSeq: null,
    };
  }
  return {
    conversationId: started.conversationId,
    runId: started.runId,
    replay: null,
    context: started.context,
  };
}
