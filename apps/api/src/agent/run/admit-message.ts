// Admission owns the complete transaction and execution bindings for new runs.
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { chatMessageLimit, encodeChatMessage } from '@along/contracts';
import { runWithDbOwner } from '../../db/rls-context.js';
import { withOwnerRead, withOwnerTransaction } from '../../db/transaction.js';
import { lockPersonalBot } from '../../features/bots/public.js';
import {
  CANCEL_INTENT,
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
  requireOwnerRunCapacity,
} from '../../features/conversations/public.js';
import { claimAttachmentObjects } from '../../features/storage/public.js';
import { isActiveOwner, readUserPreferences } from '../../features/identity/public.js';
import { freezeAccountMemoryForRun } from '../../features/memory/public.js';
import { lockOwner, resolveSelection } from '../../features/model-providers/public.js';
import { backgroundPauseGate, BackgroundPausedError } from '../../features/oversight/public.js';
import { readEdition } from '../../features/news-briefings/public.js';
import { suppliedFeishuDocxUrl } from '../../features/office-connectors/public.js';
import { freezeRunWechat } from '../../features/run-result-wechat/public.js';
import { lockAdmittedSkill } from '../../features/skills/public.js';
import { utcSecondIso } from '../../features/time/public.js';
import { resolveAvailableWorkspaceGrants } from '../../features/workspaces/public.js';
import { interactiveBrowserQualified } from '../../platform/browser-qualification.js';
import {
  ApplicationError,
  forbidden,
  notFound,
  stateConflict,
  validationError,
} from '../../platform/errors.js';
import { executeRuntimeCompact } from '../compact/runtime-compact.js';
import type { ConversationDeps, RunContext, StartResult } from '../execution/contracts.js';
import { withRunTransaction } from '../execution/driver/ownership.js';
import { buildHarnessStart, unavailable } from '../runtime/context.js';
import {
  isAccountMemoryAdvice,
  isBlockingReminderDirective,
  permitsMemoryContextTool,
} from '../runtime/memory-tool-scope.js';
import {
  appendDelegationAndMemoryTools,
  buildInitialAllowlist,
  hasExplicitPositiveReminderDirective,
  IM_MINIMAL_TOOL_ALLOWLIST,
  narrowImAllowlist,
} from './admission/allowlist.js';
import { buildAdmissionContexts } from './admission/build-context.js';
import { resolveAdmissionContinuation } from './admission/continuation.js';
import {
  hasDesktopControlIntent,
  shouldContinueDesktopConversation,
} from './admission/desktop-trigger.js';
import { freezeAdmissionGrants } from './admission/freeze-grants.js';
import {
  finalizeAdmissionReplay,
  prepareAdmissionPreflight,
  type AdmitChannelSource,
  type AdmitViewer,
} from './admission/preflight.js';
import { pgErrorOf } from './admission/request-hash.js';
import { findBlockingRun, handOffEvent, insertChatEvent } from './event-inbox.js';
import { initializeRun, policyForSelectedModel } from './initialize-run.js';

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

export {
  hasExplicitPositiveReminderDirective,
  IM_MINIMAL_TOOL_ALLOWLIST,
  narrowImAllowlist,
  type AdmitChannelSource,
};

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
  viewer?: AdmitViewer,
): Promise<StartResult> {
  const preflight = await prepareAdmissionPreflight({
    deps,
    ownerId,
    requestId,
    body,
    idempotencyKeyHeader,
    signal,
    viewer,
  });
  const {
    pool,
    input,
    text,
    requestContent,
    timezone,
    key,
    requestHash,
    payloadHash,
    channelSource,
    isImOrigin,
    preparedAttachments,
    candidateRunId,
    serverOwnedEligible,
  } = preflight;
  let ownership = preflight.ownership;

  const finalizeReplay = (
    client: PoolClient,
    existing: Awaited<ReturnType<typeof findIdempotency>> & {},
    branch: 'replay' | 'conflict_recovery',
  ) =>
    finalizeAdmissionReplay(client, {
      ownerId,
      requestHash,
      payloadHash,
      channelSource,
      existing,
      branch,
    });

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
          await insertImConversation(client, {
            id: input.conversation_id,
            ownerId,
            botId: targetBot.id,
          });
          createdConversation = true;
          conversation = await getConversation(client, input.conversation_id);
        }
        if (!conversation) throw notFound('conversation not found');
        if (conversation.owner_id !== ownerId) throw forbidden('conversation not found');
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
        if ((input.workspace_ids ?? []).some((id) => !allowedWorkspaces.has(id)))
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
        let allowlist: readonly string[] = buildInitialAllowlist({ workspaceSet, allowedTools });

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

        const selected = await resolveSelection(
          client,
          ownerId,
          bot.config.model_selection ?? undefined,
        );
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
          if (!safeSource)
            throw forbidden('clarification source is outside IM authorization scope');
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
        allowlist = appendDelegationAndMemoryTools(continuation.allowlist, { allowedTools });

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

        const grants = await freezeAdmissionGrants(client, {
          deps,
          ownerId,
          conversationId: conversation.id,
          runId,
          userMessageId,
          sessionId,
          text,
          input,
          effectiveInput,
          isImOrigin,
          serverOwned,
          hasOwnership: Boolean(ownership),
          claimedAttachmentsCount: claimedAttachments.length,
          hasDocumentAttachments,
          selectedImageInput: selected.image_input,
          suppliedFeishuUrl,
          hasTargetContinuation: Boolean(targetContinuation),
          reminderSourceKind: reminderDate.source.kind,
          explicitBrowserUse,
          explicitDesktopUse,
          naturalDesktopRequested,
          allowedTools,
          allowedWorkspaces,
          botConfig: bot.config,
          skill,
          initialAllowlist: allowlist,
        });
        allowlist = grants.allowlist;

        const interactiveVisual = Boolean(grants.browserUse || grants.desktopUse);
        const maxIterations = interactiveVisual
          ? resolveBrowserMaxIterations(deps.harness.maxIterations)
          : deps.harness.maxIterations;
        const maxTokens = interactiveVisual
          ? resolveVisualRunMaxTokens(deps.harness.maxTokens)
          : deps.harness.maxTokens;
        // Keep the submitted message/key intact. Only this Run's execution view
        // loses the delivery clause, and attached data remains in its envelope.
        const executionInputText =
          grants.wechatTask === null
            ? content
            : encodeChatMessage(grants.wechatTask, input.files ?? []);

        const { frozenContext, buildRunContext } = buildAdmissionContexts({
          deps,
          ownerId,
          conversationId: conversation.id,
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
          selectedImageInput: selected.image_input,
          hasDocumentAttachments,
          bot,
          skill,
          workspaceSet,
          targetContinuation,
          reminderDate,
          grants,
          channelSource,
        });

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
            ...(grants.wechatTask === null ? {} : { executionInputText }),
          },
        );

        // Route from the accepted request, before consulting memory.
        if (
          sessionId !== null &&
          !suppliedFeishuUrl &&
          grants.wechatTask === null &&
          !input.files &&
          !input.attachment_ids?.length &&
          !input.card_ref &&
          !input.news_edition_id &&
          !effectiveInput.clarification_of_run_id &&
          !targetContinuation &&
          reminderDate.source.kind === 'new' &&
          !input.workspace_ids &&
          !skill &&
          !grants.browserUse &&
          !grants.desktopUse &&
          !grants.hasBrowserLink &&
          !grants.downloadRequested &&
          !isBlockingReminderDirective(text) &&
          !CANCEL_INTENT.test(text)
        ) {
          const fullMemory =
            allowlist.every((tool) => tool === 'load_skill' || permitsMemoryContextTool(tool)) ||
            isAccountMemoryAdvice(text);
          await freezeAccountMemoryForRun(
            client,
            {
              ownerId,
              runId,
              botId: bot.id,
              query: text,
              binding: selected,
              ...(fullMemory ? {} : { disclosureScope: 'work_preference' as const }),
            },
            deps.officeLearning,
          );
        }

        if (channelSource) {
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
        } else if (grants.wechatTask !== null) {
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

        const runContext = buildRunContext(r3Context!, contextPolicy);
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
