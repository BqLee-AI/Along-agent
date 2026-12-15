// Admission owns the complete transaction and execution bindings for new runs.
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT,
  chatMessageLimit,
  encodeChatMessage,
  TrustedExecutionContextSchema,
} from '@along/contracts';
import { findReminderDirective } from '@along/time-core';
import { assertWritableHistory } from '../../db/legacy-history.js';
import { withTransaction } from '../../db/transaction.js';
import { lockPersonalBot } from '../../features/bots/public.js';
import { ensureBotOpening } from '../../features/bots/opening.js';
import {
  AutoCompactPolicySchema,
  CANCEL_INTENT,
  createAutoCompactPolicy,
  deleteExpiredIdempotency,
  findIdempotency,
  freezeConversationTimezone,
  getConversation,
  insertIdempotency,
  insertMessage,
  insertMessagePageContext,
  listHarnessMessageRefs,
  listRunEvents,
  requirePool,
  SendMessageBodySchema,
  type IdempotencyRow,
} from '../../features/conversations/public.js';
import {
  isActiveOwner,
  lockViewerAccess,
  readUserPreferences,
  type ViewerAuthKind,
} from '../../features/identity/public.js';
import { enqueueLearningMessage, freezeAccountMemoryForRun } from '../../features/memory/public.js';
import { lockOwner, resolveSelection } from '../../features/model-providers/public.js';
import { readEdition } from '../../features/news-briefings/public.js';
import {
  freezeFeishuBotDocxGrant,
  loadFeishuBotDocxConfiguration,
  readFeishuBotObservationKey,
  suppliedFeishuDocxUrl,
} from '../../features/office-connectors/public.js';
import { freezeRunWechat } from '../../features/run-result-wechat/public.js';
import { lockAdmittedSkill } from '../../features/skills/public.js';
import { requireTimeContext, utcSecondIso } from '../../features/time/public.js';
import {
  getWorkspaceGrant,
  resolveWorkspaceGrants,
  validateWorkspaceGrant,
} from '../../features/workspaces/public.js';
import { interactiveBrowserQualified } from '../../platform/browser-qualification.js';
import {
  ApplicationError,
  forbidden,
  notFound,
  stateConflict,
  unauthorized,
  validationError,
} from '../../platform/errors.js';
import { executeRuntimeCompact } from '../compact/runtime-compact.js';
import type { ConversationDeps, RunContext, StartResult } from '../execution/contracts.js';
import { withRunTransaction, type RunOwnership } from '../execution/driver/ownership.js';
import { buildHarnessStart, unavailable } from '../runtime/context.js';
import { isAccountMemoryAdvice, permitsMemoryContextTool } from '../runtime/memory-tool-scope.js';
import {
  appendDelegationAndMemoryTools,
  buildInitialAllowlist,
  hasExplicitPositiveReminderDirective,
  narrowExtensionAllowlist,
  narrowPrivateSourceAllowlist,
  resolveBrowserAndSearchAllowlist,
  EXTENSION_MINIMAL_TOOL_ALLOWLIST,
  PAGE_CONTEXT_SAFE_TOOL_IDS,
} from './admission/allowlist.js';
import { resolveAdmissionContinuation } from './admission/continuation.js';
import { payloadHashOf, pgErrorOf, requestHashOf, textOf } from './admission/request-hash.js';
import {
  findBlockingRun,
  handOffEvent,
  insertChatEvent,
  readChatEventHash,
} from './event-inbox.js';
import { initializeRun, policyForSelectedModel } from './initialize-run.js';
import { readWechatResultTask } from './wechat-result-request.js';

export {
  hasExplicitPositiveReminderDirective,
  EXTENSION_MINIMAL_TOOL_ALLOWLIST,
  PAGE_CONTEXT_SAFE_TOOL_IDS,
  narrowExtensionAllowlist,
};

const BUSINESS_MAX_ITERATIONS = 10;
const BUSINESS_MAX_TOKENS = 8000;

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
  viewer?: { extensionTokenId?: string | null; authKind?: ViewerAuthKind },
): Promise<StartResult> {
  const extensionTokenId = viewer?.extensionTokenId ?? null;
  const authKind = viewer?.authKind;
  const fromExtension = authKind === 'extension_token';
  const parsed = SendMessageBodySchema.safeParse(body);
  if (!parsed.success) throw validationError('invalid message body');
  const input = parsed.data;
  const execution = input.execution ?? 'business';
  const text = textOf(input);
  const requestContent = encodeChatMessage(text, input.files ?? []);
  const timezone = input.confirmed_timezone_id ?? input.confirmed_timezone ?? null;
  const key = idempotencyKeyHeader ?? input.idempotency_key ?? requestId;
  const requestHash = requestHashOf({
    conversationId: input.conversation_id,
    text: input.files ? requestContent : text,
    ...(input.files ? { hasFiles: true } : {}),
    timezone,
    fold: input.fold_choice,
    execution,
    ...(input.model_selection !== undefined ? { modelSelection: input.model_selection } : {}),
    ...(input.authorization_revision
      ? { authorizationRevision: input.authorization_revision }
      : {}),
    ...(input.workspace_id !== undefined ? { workspaceId: input.workspace_id } : {}),
    ...(input.workspace_ids !== undefined ? { workspaceIds: input.workspace_ids } : {}),
    ...(input.news_edition_id ? { newsEditionId: input.news_edition_id } : {}),
    ...(input.skill ? { skill: input.skill } : {}),
    ...(input.browser_use ? { browserUse: input.browser_use } : {}),
    ...(input.page_context ? { pageContext: input.page_context } : {}),
    ...(input.clarification_of_run_id
      ? { clarificationOfRunId: input.clarification_of_run_id }
      : {}),
  });
  const payloadHash = payloadHashOf(requestHash, input.card_ref);
  const pool = requirePool(deps);
  // Opening reads may need live source checks. Finish those before holding admission locks
  // so the first user reply sees the assistant message in its frozen conversation history.
  await ensureBotOpening(pool, ownerId, input.conversation_id, {
    office: deps.officeLearning,
    factory: deps.modelTransport,
    signal,
  });
  if (await deps.proactiveService?.isMatterConversation(ownerId, input.conversation_id))
    throw stateConflict('请在此事项会话中提交反馈。');
  const candidateRunId = randomUUID();
  const serverOwnedEligible =
    execution === 'harness' && input.authorization_revision === 'delegation/1' && !!deps.runDriver;
  let ownership: RunOwnership | undefined;
  if (serverOwnedEligible && !(await findIdempotency(pool, ownerId, key))) {
    try {
      ownership = await deps.runDriver!.acquire(candidateRunId);
    } catch (error) {
      // A duplicate may have committed while capacity was being acquired.
      if (!(await findIdempotency(pool, ownerId, key))) throw error;
    }
  }

  const replayOf = async (client: PoolClient, existing: IdempotencyRow) => {
    const eventHash = await readChatEventHash(client, ownerId, existing.run_id);
    if (eventHash === undefined ? existing.request_hash !== requestHash : eventHash !== payloadHash)
      throw stateConflict('idempotency key reused with a different body');
    return { conversationId: existing.conversation_id, runId: existing.run_id, context: null };
  };
  let started: { conversationId: string; runId: string; context: RunContext | null };
  try {
    started = await withRunTransaction(pool, ownership, async (client: PoolClient) => {
      if (fromExtension || extensionTokenId !== null) {
        if (!(await lockViewerAccess(client, ownerId, sessionId, extensionTokenId, authKind)))
          throw unauthorized();
      } else if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) {
        throw forbidden('owner authorization revoked');
      }
      // Serialize the owner/key before selection resolution so a concurrent
      // replay never observes a changed or deleted default before the winner.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        JSON.stringify([ownerId, key]),
      ]);
      const existing = await findIdempotency(client, ownerId, key);
      if (existing) return replayOf(client, existing);
      const conversation = await getConversation(client, input.conversation_id);
      if (!conversation) throw notFound('conversation not found');
      if (conversation.owner_id !== ownerId) {
        if (fromExtension) throw notFound('conversation not found');
        throw forbidden('conversation not found');
      }
      assertWritableHistory(conversation.read_only);
      if (serverOwnedEligible && !ownership)
        throw stateConflict('server-owned execution capacity unavailable');
      if (ownership) await ownership.assert(client, candidateRunId);
      if (execution === 'harness' && !deps.harness)
        throw new ApplicationError(503, 'HARNESS_UNAVAILABLE', '原生 Agent 暂不可用。');
      // Model selection and idle control admission share owner -> conversation
      // lock order; resolveSelection reuses this transaction-scoped lock.
      if (execution === 'harness') await lockOwner(client, ownerId);
      const bot = await lockPersonalBot(client, ownerId, conversation.bot_id);
      if (!bot) throw notFound('Bot not found');
      if (input.skill && !bot.config.skill_ids?.includes(input.skill.id))
        throw stateConflict('所选技能已取消分配，请重新选择。', { reason: 'SKILL_NOT_ASSIGNED' });
      const skill = input.skill ? await lockAdmittedSkill(client, ownerId, input.skill) : undefined;
      const allowedWorkspaces = new Set(bot.config.workspace_ids);
      const allowedTools = new Set(bot.config.tool_ids);
      const requestedWorkspaces = input.workspace_ids ?? [];
      if (
        (input.workspace_id && !allowedWorkspaces.has(input.workspace_id)) ||
        requestedWorkspaces.some((id) => !allowedWorkspaces.has(id))
      )
        throw forbidden('workspace outside Bot scope');
      const workspaceGrant =
        input.workspace_id !== undefined ? getWorkspaceGrant(ownerId, input.workspace_id) : null;
      const workspaceSummary = workspaceGrant
        ? validateWorkspaceGrant(ownerId, workspaceGrant)
        : null;
      const delegation = input.authorization_revision === 'delegation/1';
      // Extension-originated runs never implicitly inherit or freeze Bot workspace grants.
      let workspaceSet =
        delegation && !fromExtension
          ? resolveWorkspaceGrants(ownerId, input.workspace_ids)
          : { grants: [], summaries: [] };
      workspaceSet = {
        grants: workspaceSet.grants.filter((grant) => allowedWorkspaces.has(grant.workspace_id)),
        summaries: workspaceSet.summaries.filter((item) =>
          allowedWorkspaces.has(item.workspace_id),
        ),
      };
      let allowlist: readonly string[] = buildInitialAllowlist({
        execution,
        workspaceGrant,
        delegation,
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
        if (execution !== 'harness' || !delegation || input.files || input.clarification_of_run_id)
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
      const blocking = await findBlockingRun(
        client,
        ownerId,
        conversation.id,
        delegation ? 'delegated' : 'legacy-chat',
      );
      if (blocking) throw stateConflict(`conversation has a ${blocking} Run`);
      // A reused idempotency key gets a new durable source identity after expiry.
      const sourceKey = JSON.stringify([key, candidateRunId]);
      const eventId = await insertChatEvent(
        client,
        ownerId,
        conversation.id,
        sourceKey,
        payloadHash,
      );

      const preferences = delegation ? await readUserPreferences(client, ownerId) : null;
      let confirmedTimezone = delegation
        ? (timezone ?? preferences?.timezone_id ?? null)
        : (timezone ?? conversation.confirmed_timezone_id);
      if (!delegation && !conversation.confirmed_timezone_id && timezone) {
        await freezeConversationTimezone(client, conversation.id, timezone);
        confirmedTimezone = timezone;
      }

      const userMessageId = await insertMessage(client, {
        ownerId,
        conversationId: conversation.id,
        role: 'user',
        content,
        requestId,
        ...(skill ? { skill: { id: skill.id, revision: skill.revision, name: skill.name } } : {}),
      });
      if (input.page_context) {
        await insertMessagePageContext(client, {
          ownerId,
          conversationId: conversation.id,
          messageId: userMessageId,
          pageContext: input.page_context,
        });
      }

      const continuation = await resolveAdmissionContinuation(client, {
        ownerId,
        conversationId: conversation.id,
        userMessageId,
        text,
        receivedAtUtc,
        confirmedTimezone,
        input,
        execution,
        delegation,
        fromExtension,
        allowedWorkspaces,
        workspaceSet,
        allowlist,
        timeContext: deps.timeContext,
      });
      const { targetContinuation, reminderDate } = continuation;
      workspaceSet = continuation.workspaceSet;
      allowlist = appendDelegationAndMemoryTools(continuation.allowlist, {
        execution,
        delegation,
        allowedTools,
      });

      const suppliedFeishuUrl =
        delegation && execution === 'harness' && !input.files && !input.page_context
          ? suppliedFeishuDocxUrl(text)
          : null;
      // Only an actual new user utterance can become learning evidence. Structured
      // inputs may contain private attachments or material supplied by the application.
      if (
        delegation &&
        execution === 'harness' &&
        !suppliedFeishuUrl &&
        !input.files &&
        !input.page_context &&
        !input.news_edition_id &&
        !input.browser_use &&
        !input.card_ref &&
        !input.skill &&
        !input.clarification_of_run_id
      ) {
        await enqueueLearningMessage(client, {
          ownerId,
          conversationId: conversation.id,
          messageId: userMessageId,
        });
      }
      const feishuUrl =
        allowedTools.has('feishu_docx_read') && sessionId ? suppliedFeishuUrl : null;
      const feishuConfig = feishuUrl ? loadFeishuBotDocxConfiguration() : null;
      const feishuDocx =
        feishuConfig &&
        feishuUrl &&
        sessionId &&
        readFeishuBotObservationKey(feishuConfig) &&
        (await lockViewerAccess(client, ownerId, sessionId))
          ? await freezeFeishuBotDocxGrant(client, feishuConfig, { ownerId, sessionId }, feishuUrl)
          : null;
      allowlist = narrowPrivateSourceAllowlist(allowlist, {
        hasFeishuDocx: Boolean(feishuDocx),
        hasFiles: Boolean(input.files),
      });
      const explicitReminderIntent = Boolean(
        input.page_context &&
        (hasExplicitPositiveReminderDirective(text) ||
          (Boolean(input.clarification_of_run_id) && reminderDate.source.kind === 'clarification')),
      );
      if (fromExtension || input.page_context) {
        allowlist = narrowExtensionAllowlist(allowlist, {
          fromExtension,
          hasPageContext: Boolean(input.page_context),
          explicitReminderIntent,
        });
      }
      if (
        delegation &&
        input.clarification_of_run_id &&
        !targetContinuation &&
        reminderDate.source.kind !== 'clarification'
      )
        throw validationError(
          '无法确认这条补充对应哪个未完成的问题。请说明要处理的目标及其与前一请求的关系。',
        );
      // Resolve inherited reminders before the rules gate; a failure rolls back
      // admission without consuming the source or reserving the retry key.
      const reminderText = reminderDate.originalText ?? text;
      if (
        execution === 'business' &&
        findReminderDirective(reminderText) >= 0 &&
        !CANCEL_INTENT.test(reminderText)
      )
        requireTimeContext(deps.timeContext);
      confirmedTimezone = reminderDate.timezone ?? confirmedTimezone;
      const runId = candidateRunId;
      const attemptId = randomUUID();
      const mode =
        execution === 'harness'
          ? 'chat'
          : findReminderDirective(text) >= 0 || CANCEL_INTENT.test(text)
            ? 'task'
            : 'chat';
      const maxIterations =
        execution === 'harness' ? deps.harness!.maxIterations : BUSINESS_MAX_ITERATIONS;
      const maxTokens = execution === 'harness' ? deps.harness!.maxTokens : BUSINESS_MAX_TOKENS;
      const useR3Context = execution === 'harness' && !!ownership;
      const browserUse = input.browser_use;
      if (browserUse) {
        if (fromExtension)
          throw forbidden('interactive browser permission is not enabled for browser extension');
        if (!useR3Context) throw unavailable();
        if (!allowedTools.has('browser_use'))
          throw forbidden('interactive browser permission is not enabled for this Bot');
        if (!(await interactiveBrowserQualified())) throw unavailable();
      }
      const wechatTask =
        useR3Context &&
        delegation &&
        !browserUse &&
        !input.news_edition_id &&
        !input.card_ref &&
        !input.clarification_of_run_id &&
        !targetContinuation &&
        reminderDate.source.kind !== 'clarification'
          ? readWechatResultTask(text)
          : null;
      // Keep the submitted message/key intact. Only this Run's execution view
      // loses the delivery clause, and attached data remains in its envelope.
      const executionInputText =
        wechatTask === null ? content : encodeChatMessage(wechatTask, input.files ?? []);
      const browserAndSearch = resolveBrowserAndSearchAllowlist(allowlist, {
        text,
        input,
        useR3Context,
        delegation,
        fromExtension,
        explicitReminderIntent,
        suppliedFeishuUrl,
        hasFeishuDocx: Boolean(feishuDocx),
        hasTargetContinuation: Boolean(targetContinuation),
        reminderSourceKind: reminderDate.source.kind,
        hasSkill: Boolean(skill),
        hasWechatTask: wechatTask !== null,
        workspaceSet,
        allowedTools,
        botConfig: bot.config,
      });
      allowlist = browserAndSearch.allowlist;
      const {
        hasBrowserLink,
        downloadRequested,
        browserDownload,
        browserDownloadBlock,
        browserSearch,
      } = browserAndSearch;

      const configuredModel = bot.config.model_selection;
      const selected =
        execution === 'harness'
          ? await resolveSelection(client, ownerId, configuredModel ?? undefined)
          : null;
      const modelContextPolicy =
        selected && deps.harness
          ? policyForSelectedModel(deps.harness.contextPolicy, selected)
          : undefined;
      const compactCompletionCap = useR3Context
        ? Math.min(
            deps.harness!.compactCompletionCap ?? modelContextPolicy!.completion_cap,
            selected?.max_output_tokens ?? Infinity,
          )
        : undefined;
      if (
        input.model_selection &&
        (input.model_selection.provider_id !== selected?.provider_id ||
          input.model_selection.model_id !== selected?.model_id)
      )
        throw stateConflict('message model selection conflicts with Bot settings');
      const autoCompactPolicy = useR3Context
        ? deps.harness?.autoCompactPolicy
          ? AutoCompactPolicySchema.parse(deps.harness.autoCompactPolicy)
          : (createAutoCompactPolicy(
              modelContextPolicy!,
              deps.harness!.autoCompactPlanningTokens,
            ) ?? undefined)
        : undefined;
      const messageRefs =
        execution === 'harness' && !useR3Context
          ? await listHarnessMessageRefs(client, {
              ownerId,
              conversationId: conversation.id,
              userMessageId,
            })
          : undefined;
      const trustedExecutionContext = delegation
        ? TrustedExecutionContextSchema.parse({
            version: 1,
            authorization_revision: 'delegation/1',
            execution_lifecycle: ownership ? 'server-owned' : 'request-bound',
            ...(execution === 'harness' &&
            allowlist.includes('workspace_create') &&
            allowlist.includes('workspace_read')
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
          })
        : undefined;
      const frozenContext = {
        ...(wechatTask === null ? {} : { executionInputText }),
        personalBot: {
          id: bot.id,
          revision: bot.revision,
          role: bot.config.role,
          instructions: bot.config.instructions,
          ...(skill ? { skill } : {}),
        },
        ...(execution === 'harness'
          ? {
              execution_profile: useR3Context
                ? ('compact-memory/1' as const)
                : ('pause-memory/1' as const),
            }
          : {}),
        ...(autoCompactPolicy ? { autoCompactPolicy } : {}),
        ...(compactCompletionCap === undefined ? {} : { compactCompletionCap }),
        confirmedTimezone,
        anchorReceivedAtUtc: targetContinuation?.anchor ?? reminderDate.anchor,
        receivedAtUtc,
        foldChoice: input.fold_choice,
        rulesetId: deps.timeContext.ruleset_id,
        tzdbVersion: deps.timeContext.tzdb_version,
        aliasVersion: deps.timeContext.available ? deps.timeContext.aliases.version : null,
        reminderDateSource: reminderDate.source,
        ...(delegation && allowlist.includes('cancel_reminder')
          ? { cancellationScopeRevision: 'scope/1' as const }
          : {}),
        ...(messageRefs ? { messageRefs } : {}),
        ...(workspaceGrant ? { workspaceGrant, workspaceSummary } : {}),
        ...(delegation ? { workspaceGrants: workspaceSet.grants } : {}),
        ...(feishuDocx ? { feishuDocx } : {}),
        ...(browserSearch ? { publicWebSearchGrant: CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT } : {}),
        ...(browserDownload
          ? { browserDownload: { input_message_id: userMessageId, args: browserDownload } }
          : {}),
        ...(browserDownloadBlock ? { browserDownloadBlock } : {}),
        ...(browserUse ? { browserUse } : {}),
        ...(delegation &&
        (!targetContinuation || targetContinuation.createdArtifactReadAllowed) &&
        workspaceSet.grants.some((grant) => (grant.output_directories?.length ?? 0) > 0)
          ? { createdArtifactReadRevision: 'owner-created/1' as const }
          : {}),
        ...(delegation &&
        allowlist.includes('workspace_create') &&
        allowlist.includes('workspace_read')
          ? { createResolutionRevision: 'create-resolution/2' as const }
          : {}),
        ...(trustedExecutionContext
          ? {
              authorization_revision: 'delegation/1' as const,
              execution_lifecycle: ownership
                ? ('server-owned' as const)
                : ('request-bound' as const),
              trustedExecutionContext,
            }
          : {}),
      };
      const { r3Context, contextPolicy } = await initializeRun(
        client,
        {
          runId,
          ownerId,
          conversationId: conversation.id,
          mode,
          maxIterations,
          maxTokens,
          execution,
          allowlist,
          frozenContext,
          inputMessageId: userMessageId,
        },
        {
          attemptId,
          leaseToken: ownership?.token,
          selected: selected ?? undefined,
          modelContextPolicy,
          freezeChatHistory: useR3Context,
          ...(wechatTask === null ? {} : { executionInputText }),
        },
      );
      // Route from the accepted request, before consulting memory. A Bot-role
      // match must never suppress actionable grants. A read-only Bot already has
      // a compatible tool set. On a tool-capable Bot, require an advice-only
      // request. Search eligibility is a grant, not evidence of search intent.
      if (
        execution === 'harness' &&
        delegation &&
        selected &&
        sessionId !== null &&
        !suppliedFeishuUrl &&
        wechatTask === null &&
        !input.files &&
        !input.page_context &&
        !input.card_ref &&
        !input.news_edition_id &&
        !input.clarification_of_run_id &&
        !targetContinuation &&
        reminderDate.source.kind === 'new' &&
        !input.workspace_id &&
        !input.workspace_ids &&
        !skill &&
        !browserUse &&
        !hasBrowserLink &&
        !downloadRequested &&
        findReminderDirective(text) < 0 &&
        !CANCEL_INTENT.test(text) &&
        (allowlist.every(permitsMemoryContextTool) || isAccountMemoryAdvice(text))
      ) {
        await freezeAccountMemoryForRun(
          client,
          { ownerId, runId, botId: bot.id, query: text, binding: selected },
          deps.officeLearning,
        );
      }
      if (wechatTask !== null)
        await freezeRunWechat(client, { ownerId, runId, botName: bot.config.name });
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
        execution,
        ...(execution === 'harness'
          ? {
              executionProfile: useR3Context
                ? ('compact-memory/1' as const)
                : ('pause-memory/1' as const),
            }
          : {}),
        userMessageId,
        allowlist,
        personalBot: frozenContext.personalBot,
        ...(autoCompactPolicy ? { autoCompactPolicy } : {}),
        ...(compactCompletionCap === undefined ? {} : { compactCompletionCap }),
        ...(messageRefs ? { messageRefs } : {}),
        ...(r3Context
          ? {
              r3Context,
              messages: [
                ...r3Context.messages,
                {
                  message_id: userMessageId,
                  role: 'user' as const,
                  content: executionInputText,
                  ...(input.page_context ? { page_context: input.page_context } : {}),
                },
              ],
            }
          : {}),
        ...(contextPolicy ? { contextPolicy } : {}),
        ...(workspaceGrant ? { workspaceGrant } : {}),
        ...(delegation ? { workspaceGrants: workspaceSet.grants } : {}),
        ...(feishuDocx ? { feishuDocx } : {}),
        ...(browserDownloadBlock ? { browserDownloadBlock } : {}),
        ...(trustedExecutionContext
          ? { authorizationRevision: 'delegation/1' as const, trustedExecutionContext }
          : {}),
        timeContext: deps.timeContext,
      };
      if (r3Context) buildHarnessStart(runContext, null, [], null);
      return { conversationId: conversation.id, runId, context: runContext };
    });
  } catch (err) {
    if (ownership) {
      await deps.runDriver!.release(ownership);
      ownership = undefined;
    }
    const pgError = pgErrorOf(err);
    if (pgError?.code === '23505' && pgError.constraint === 'conversation_idempotency_pkey') {
      const existing = await withTransaction(pool, async (client) => {
        if (!(await isActiveOwner(client, ownerId, { lock: 'share' })))
          throw forbidden('owner authorization revoked');
        const binding = await findIdempotency(client, ownerId, key);
        return binding ? replayOf(client, binding) : null;
      });
      if (!existing) throw err;
      started = existing;
    } else {
      throw err;
    }
  }

  if (!started.context) {
    if (ownership) await deps.runDriver!.release(ownership);
    const replay = await listRunEvents(pool, ownerId, started.runId);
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
