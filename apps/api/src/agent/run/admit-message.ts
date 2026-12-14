// Admission owns the complete transaction and execution bindings for new runs.
import {
  listReminderClarifications,
  readReminderTimeErrors,
} from '../tools/reminders/reminder-source.js';
import { interactiveBrowserQualified } from '../../platform/browser-qualification.js';
import { browserLinks } from '../tools/browser-links.js';
import { browserDownloadGrant, requestsBrowserDownload } from '../tools/browser-download-grant.js';
import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { assertWritableHistory } from '../../db/legacy-history.js';
import {
  CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT,
  chatMessageLimit,
  encodeChatMessage,
  TrustedExecutionContextSchema,
  type ExecutionKind,
  type PageContext,
  type SkillSelection,
} from '@along/contracts';
import type { ConversationDeps, RunContext, StartResult } from '../execution/contracts.js';
import { buildHarnessStart, unavailable } from '../execution/attempt/context.js';
import {
  isAccountMemoryAdvice,
  permitsMemoryContextTool,
} from '../execution/attempt/memory-tool-scope.js';
import {
  AutoCompactPolicySchema,
  createAutoCompactPolicy,
  SendMessageBodySchema,
  type SendMessageBody,
  type IdempotencyRow,
  deleteExpiredIdempotency,
  findIdempotency,
  freezeConversationTimezone,
  getConversation,
  insertIdempotency,
  insertMessage,
  insertMessagePageContext,
  listHarnessMessageRefs,
  listRunEvents,
  acceptReminderDate,
  CANCEL_INTENT,
  requirePool,
} from '../../features/conversations/public.js';
import { enqueueLearningMessage, freezeAccountMemoryForRun } from '../../features/memory/public.js';
import { executeRuntimeCompact } from '../compact/runtime-compact.js';
import {
  BUSINESS_TOOL_IDS,
  HARNESS_BASE_TOOL_IDS,
  R3_MEMORY_TOOL_IDS,
  R3_MEMORY_SOURCE_TOOL_ID,
  DELEGATION_TOOL_IDS,
  FOLLOWUP_TOOL_IDS,
  DELEGATION_WORKSPACE_READ_TOOL_IDS,
  DELEGATION_WORKSPACE_WRITE_TOOL_IDS,
  DELEGATION_WORKSPACE_CREATE_TOOL_IDS,
  TOOL_IDS,
} from '../tools/contracts.js';
import {
  getWorkspaceGrant,
  resolveWorkspaceGrants,
  validateWorkspaceGrant,
} from '../../features/workspaces/public.js';
import { findReminderDirective } from '@along/time-core';
import { requireTimeContext, utcSecondIso } from '../../features/time/public.js';
import { withTransaction } from '../../db/transaction.js';
import {
  forbidden,
  notFound,
  stateConflict,
  unauthorized,
  validationError,
  ApplicationError,
} from '../../platform/errors.js';
import { insertRoutingPolicy } from '../routing/routing-checkpoints.js';
import { routingRuntimeOf } from '../routing/runtime-policy.js';
import { acceptTargetContinuation } from './continuation/target.js';
import {
  isActiveOwner,
  lockViewerAccess,
  readUserPreferences,
  type ViewerAuthKind,
} from '../../features/identity/public.js';
import { withRunTransaction, type RunOwnership } from '../execution/driver/ownership.js';
import { resolveSelection, lockOwner } from '../../features/model-providers/public.js';
import {
  freezeFeishuBotDocxGrant,
  loadFeishuBotDocxConfiguration,
  readFeishuBotObservationKey,
  suppliedFeishuDocxUrl,
} from '../../features/office-connectors/public.js';
import { botScopeAllows, lockPersonalBot } from '../../features/bots/public.js';
import { ensureBotOpening } from '../../features/bots/opening.js';
import { readEdition } from '../../features/news-briefings/public.js';
import { lockAdmittedSkill } from '../../features/skills/public.js';
import { freezeRunWechat } from '../../features/run-result-wechat/public.js';
import { readWechatResultTask } from './wechat-result-request.js';
import { webSearchBackend } from '../tools/web-search-client.js';
import {
  findBlockingRun,
  handOffEvent,
  insertChatEvent,
  readChatEventHash,
} from './event-inbox.js';
import { initializeRun, policyForSelectedModel } from './initialize-run.js';

const BUSINESS_MAX_ITERATIONS = 10;
const BUSINESS_MAX_TOKENS = 8000;

function pgErrorOf(err: unknown): { code?: string; constraint?: string } | null {
  if (!err || typeof err !== 'object') return null;
  const code = 'code' in err ? err.code : undefined;
  const constraint = 'constraint' in err ? err.constraint : undefined;
  return {
    code: typeof code === 'string' ? code : undefined,
    constraint: typeof constraint === 'string' ? constraint : undefined,
  };
}

function requestHashOf(input: {
  conversationId: string | undefined;
  text: string;
  hasFiles?: boolean;
  timezone: string | null;
  fold: string;
  execution: ExecutionKind;
  workspaceId?: string;
  workspaceIds?: string[];
  clarificationOfRunId?: string;
  authorizationRevision?: 'delegation/1';
  modelSelection?: { provider_id: string; model_id: string };
  newsEditionId?: string;
  skill?: SkillSelection;
  browserUse?: { url: string };
  pageContext?: PageContext;
}): string {
  const material: unknown[] = [
    input.conversationId ?? null,
    input.text,
    input.timezone,
    input.fold,
  ];
  if (input.hasFiles) material.push({ files: true });
  if (input.pageContext)
    material.push({
      page_context: [
        input.pageContext.mode,
        input.pageContext.title,
        input.pageContext.url,
        input.pageContext.content,
        input.pageContext.truncated,
      ],
    });
  if (input.workspaceId !== undefined) material.push(input.workspaceId);
  if (input.workspaceIds !== undefined) material.push([...input.workspaceIds].sort());
  if (input.clarificationOfRunId !== undefined) material.push(input.clarificationOfRunId);
  if (input.newsEditionId) material.push({ news_edition_id: input.newsEditionId });
  if (input.skill) material.push({ skill: [input.skill.id, input.skill.revision] });
  if (input.browserUse) material.push({ browser_use: input.browserUse.url });
  if (input.authorizationRevision) material.push(input.authorizationRevision);
  if (input.modelSelection !== undefined)
    material.push({
      model_selection: [input.modelSelection.provider_id, input.modelSelection.model_id],
    });
  const canonical = JSON.stringify(material);
  return createHash('sha256')
    .update(
      input.workspaceIds !== undefined
        ? 'harness/workspace-set/v1\0'
        : input.workspaceId !== undefined
          ? 'harness/workspace/v2\0'
          : input.execution === 'harness'
            ? 'harness/v1\0'
            : '',
    )
    .update(canonical, 'utf8')
    .digest('hex');
}

function textOf(body: SendMessageBody): string {
  if (!body.raw_text) throw validationError('raw_text is required');
  return body.raw_text;
}

const QUOTED_SPAN_RE =
  /“[^”\n]*”|「[^」\n]*」|『[^』\n]*』|《[^》\n]*》|"[^"\n]*"|'[^'\n]*'|`[^`\n]*`/gu;
// Negation or prohibition appearing BEFORE the reminder verb (e.g. "禁止在十分钟后提醒我喝水").
const LEADING_NEGATION_RE =
  /(?:不要|不用|不必|不需要|别|切勿|千万别|勿|无需|不再|不想|不能|不准|禁止|严禁|停止|取消|删掉|算了|免得)|(?:don't|do\s+not|never|no\s+need\s+to|stop|forbid|cancel)\b/iu;
// Meta-verbs appearing BEFORE the reminder verb indicate analysis/quotation of a phrase,
// whereas verbs appearing AFTER the reminder verb (e.g. "十分钟后提醒我总结这篇网页") are reminder content.
const LEADING_META_RE =
  /(?:解释|说明|总结|摘要|概括|翻译|分析|评估|举例|引用|演示|测试|什么是|为什么|啥意思|什么意思|写着|提到|原文)/u;
// Trailing refusal or cancellation directed at the reminder action itself
// (e.g. "十分钟后提醒我这件事就不必了", "明天提醒我算了").
const TRAILING_REFUSAL_RE =
  /(?:(?:(?:这|那)?(?:件事|事|个提醒|条提醒|提醒|安排))?(?:就|先|还是|都|也)?(?:不必|不用|不需要|不要|算了|免了|作罢|别设|不设|停掉|放弃)(?:了|吧|啦)?|(?:(?:这|那)?(?:件事|事|个提醒|条提醒|提醒|安排))(?:就|先|还是|都|也)?取消(?:了|吧|啦)?)\s*$/u;
const TRAILING_META_RE = /(?:是什么|什么|啥)意思(?:啊|呢|吗)?\s*$/u;

/**
 * Strict positive reminder intent check used when untrusted webpage context is attached.
 * Splits each clause at the reminder directive verb so leading prohibitions/meta-verbs and
 * trailing refusals are rejected, while legitimate reminder subjects (such as "总结这篇网页")
 * after the directive remain allowed.
 */
export function hasExplicitPositiveReminderDirective(text: string): boolean {
  const withoutBlockquotes = text
    .split(/\r?\n/u)
    .filter((line) => !/^\s*>/u.test(line))
    .join('\n');
  const unquoted = withoutBlockquotes.replace(QUOTED_SPAN_RE, ' ');
  const clauses = unquoted
    .split(/[。！？!?;；\n,，]+/u)
    .map((part) => part.trim())
    .filter(Boolean);
  return clauses.some((clause) => {
    const directiveIndex = findReminderDirective(clause);
    if (directiveIndex < 0) return false;
    const prefix = clause.slice(0, directiveIndex);
    const rest = clause.slice(directiveIndex);
    if (LEADING_NEGATION_RE.test(prefix) || LEADING_META_RE.test(prefix)) return false;
    if (TRAILING_REFUSAL_RE.test(rest) || TRAILING_META_RE.test(rest)) return false;
    if (/别再提醒/u.test(clause)) return false;
    return true;
  });
}

// Default-deny minimal tool whitelist for browser-extension-originated runs.
// Applied as a final pass after all tool-selection branches so neither workspace tools,
// private connectors, interactive browser/download grants, nor future branches can bypass it.
export const EXTENSION_MINIMAL_TOOL_ALLOWLIST: ReadonlySet<string> = new Set<string>([
  'get_user_prefs',
  'set_user_timezone',
  'create_reminder',
  'cancel_reminder',
  'propose_task',
  'request_cancel_task',
  'list_tasks',
  'get_task',
  'list_followups',
  'read_brief_cards',
  'read_run_observation',
  ...R3_MEMORY_TOOL_IDS,
  R3_MEMORY_SOURCE_TOOL_ID,
  'learn_docs_search',
  'browser_search_public_web',
  'browser_research_public_web',
]);

export const PAGE_CONTEXT_SAFE_TOOL_IDS: ReadonlySet<string> = new Set<string>([
  'list_tasks',
  'get_task',
  'read_brief_cards',
  'get_user_prefs',
  'read_run_observation',
]);

export function narrowExtensionAllowlist(
  allowlist: readonly string[],
  options: {
    fromExtension: boolean;
    hasPageContext: boolean;
    explicitReminderIntent: boolean;
  },
): string[] {
  let next = [...allowlist];
  if (options.fromExtension) {
    next = next.filter((tool) => EXTENSION_MINIMAL_TOOL_ALLOWLIST.has(tool));
  }
  if (options.hasPageContext) {
    next = next.filter(
      (tool) =>
        PAGE_CONTEXT_SAFE_TOOL_IDS.has(tool) ||
        (options.explicitReminderIntent && tool === 'create_reminder'),
    );
  }
  return next;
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
  // Card binding affects routing eligibility but was absent from the legacy ledger.
  const payloadHash =
    input.card_ref === undefined
      ? requestHash
      : createHash('sha256')
          .update(JSON.stringify([requestHash, input.card_ref]))
          .digest('hex');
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
      let allowlist: readonly string[] =
        execution === 'harness'
          ? workspaceGrant
            ? TOOL_IDS
            : delegation
              ? [
                  ...DELEGATION_TOOL_IDS,
                  ...(workspaceSet.grants.length ? DELEGATION_WORKSPACE_READ_TOOL_IDS : []),
                  ...(workspaceSet.summaries.some((summary) => summary.writable_paths.length)
                    ? DELEGATION_WORKSPACE_WRITE_TOOL_IDS
                    : []),
                  ...(workspaceSet.grants.some((grant) => grant.output_directories?.length)
                    ? DELEGATION_WORKSPACE_CREATE_TOOL_IDS
                    : []),
                ]
              : HARNESS_BASE_TOOL_IDS
          : BUSINESS_TOOL_IDS;

      allowlist = allowlist.filter((tool) => allowedTools.has(tool));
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
      let targetContinuation =
        delegation &&
        execution === 'harness' &&
        input.clarification_of_run_id &&
        (allowlist as readonly string[]).includes('get_task') &&
        (allowlist as readonly string[]).includes('cancel_reminder')
          ? ((await acceptTargetContinuation(client, {
              ownerId,
              conversationId: conversation.id,
              inputMessageId: userMessageId,
              sourceRunId: input.clarification_of_run_id,
              timeContext: deps.timeContext,
            })) ??
            (await acceptTargetContinuation(client, {
              ownerId,
              conversationId: conversation.id,
              inputMessageId: userMessageId,
              sourceRunId: input.clarification_of_run_id,
              timeContext: deps.timeContext,
              kind: 'destination',
            })))
          : null;
      const reminderDate = await acceptReminderDate(
        client,
        {
          ownerId,
          conversationId: conversation.id,
          inputMessageId: userMessageId,
          text,
          receivedAtUtc,
          foldChoice: input.fold_choice,
          confirmedTimezone,
          directCreation:
            delegation && (allowlist as readonly string[]).includes('create_reminder'),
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
        (allowlist as readonly string[]).includes('get_task') &&
        (allowlist as readonly string[]).includes('cancel_reminder')
      ) {
        const sourceInput = {
          ownerId,
          conversationId: conversation.id,
          inputMessageId: userMessageId,
          sourceRunId: reminderDate.source.sourceRunId,
          sourceInvocationId: reminderDate.source.sourceInvocationId,
          timeContext: deps.timeContext,
        };
        targetContinuation =
          (await acceptTargetContinuation(client, { ...sourceInput, kind: 'time' })) ??
          (await acceptTargetContinuation(client, { ...sourceInput, kind: 'timezone' }));
      }
      if (targetContinuation?.workspaceGrants && !fromExtension) {
        const priorIds = new Set(
          targetContinuation.workspaceGrants.map((grant) => grant.workspace_id),
        );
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
        allowlist = [
          ...DELEGATION_TOOL_IDS,
          ...(workspaceSet.grants.length ? DELEGATION_WORKSPACE_READ_TOOL_IDS : []),
          ...(workspaceSet.summaries.some((summary) => summary.writable_paths.length)
            ? DELEGATION_WORKSPACE_WRITE_TOOL_IDS
            : []),
          ...(workspaceSet.grants.some((grant) => grant.output_directories?.length)
            ? DELEGATION_WORKSPACE_CREATE_TOOL_IDS
            : []),
        ];
      }
      allowlist = allowlist.filter((tool) => allowedTools.has(tool));
      if (execution === 'harness' && delegation) {
        allowlist = [
          ...allowlist,
          ...FOLLOWUP_TOOL_IDS.filter(
            (tool) =>
              allowedTools.has(tool) &&
              (tool !== 'register_followup' || allowlist.includes('workspace_read')),
          ),
        ];
      }
      if (execution === 'harness')
        allowlist = [...allowlist, ...R3_MEMORY_TOOL_IDS.filter((tool) => allowedTools.has(tool))];
      if (delegation && execution === 'harness' && allowedTools.has('learn_docs_search'))
        allowlist = [...allowlist, 'learn_docs_search'];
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
      if (feishuDocx || input.files) {
        // Private source text may inform the reply without granting tools new authority.
        const privateReadTools: Partial<Record<string, true>> = {
          list_tasks: true,
          get_task: true,
          list_followups: true,
          read_brief_cards: true,
          get_user_prefs: true,
          read_run_observation: true,
        };
        allowlist = [
          ...allowlist.filter((tool) => privateReadTools[tool] === true),
          ...(feishuDocx ? ['feishu_docx_read'] : []),
        ];
      }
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
      if (useR3Context && allowedTools.has(R3_MEMORY_SOURCE_TOOL_ID))
        allowlist = [...allowlist, R3_MEMORY_SOURCE_TOOL_ID];
      const hasBrowserLink =
        !browserUse &&
        !input.page_context &&
        useR3Context &&
        delegation &&
        !browserLinks(text).next().done;
      const downloadRequested =
        !fromExtension &&
        useR3Context &&
        delegation &&
        !browserUse &&
        !suppliedFeishuUrl &&
        !input.files &&
        !input.page_context &&
        !input.workspace_id &&
        !input.workspace_ids &&
        !input.news_edition_id &&
        !input.card_ref &&
        !input.clarification_of_run_id &&
        !targetContinuation &&
        reminderDate.source.kind !== 'clarification' &&
        !skill &&
        wechatTask === null &&
        requestsBrowserDownload(text);
      const downloadArgs = downloadRequested ? browserDownloadGrant(text) : null;
      const browserDownloadBlock: RunContext['browserDownloadBlock'] = !downloadRequested
        ? undefined
        : !downloadArgs
          ? 'request'
          : !process.env.BROWSER_RUNNER_SOCKET
            ? 'disabled'
            : !allowedTools.has('browser_download_public_csv')
              ? 'permission'
              : undefined;
      const browserDownload = browserDownloadBlock ? null : downloadArgs;
      if (downloadRequested) allowlist = browserDownload ? ['browser_download_public_csv'] : [];
      const browserRead =
        !fromExtension &&
        hasBrowserLink &&
        !downloadRequested &&
        !feishuDocx &&
        !input.files &&
        !!process.env.BROWSER_RUNNER_SOCKET &&
        allowedTools.has('browser_read_public_page');
      // An untrusted page may inform the answer, but this Run cannot use its
      // contents to drive other capabilities.
      if (browserRead) allowlist = ['browser_read_public_page'];
      const searchBackend = webSearchBackend();
      const browserSearch =
        useR3Context &&
        delegation &&
        !browserUse &&
        !downloadRequested &&
        !hasBrowserLink &&
        !suppliedFeishuUrl &&
        !input.files &&
        !input.page_context &&
        !input.workspace_id &&
        !input.workspace_ids &&
        workspaceSet.grants.length === 0 &&
        !input.news_edition_id &&
        !input.card_ref &&
        !input.clarification_of_run_id &&
        !targetContinuation &&
        reminderDate.source.kind !== 'clarification' &&
        !skill &&
        botScopeAllows(bot.config, 'browser_search_public_web') &&
        searchBackend !== null &&
        /\S/u.test(text);
      if (browserSearch)
        allowlist = [
          ...allowlist,
          searchBackend.kind === 'deepseek'
            ? 'browser_research_public_web'
            : 'browser_search_public_web',
        ];
      // Untrusted interactive pages cannot drive other Bot capabilities in this Run.
      if (browserUse) allowlist = ['browser_use'];
      // Final authoritative narrowing pass after all tool-selection branches so neither
      // browser download/read/use grants nor future branches can bypass extension or page_context bounds.
      if (fromExtension || input.page_context) {
        allowlist = narrowExtensionAllowlist(allowlist, {
          fromExtension,
          hasPageContext: Boolean(input.page_context),
          explicitReminderIntent,
        });
      }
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
            (allowlist as readonly string[]).includes('workspace_create') &&
            (allowlist as readonly string[]).includes('workspace_read')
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
        ...(delegation && (allowlist as readonly string[]).includes('cancel_reminder')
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
        (allowlist as readonly string[]).includes('workspace_create') &&
        (allowlist as readonly string[]).includes('workspace_read')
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
      const routingPolicy =
        execution === 'harness' &&
        !feishuDocx &&
        !skill &&
        !browserRead &&
        !browserSearch &&
        !browserUse &&
        !downloadRequested
          ? routingRuntimeOf(deps).policy()
          : null;
      if (routingPolicy)
        await insertRoutingPolicy(
          client,
          { ownerId, runId, attemptId, userMessageId },
          routingPolicy,
        );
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
      if (r3Context)
        buildHarnessStart(
          runContext,
          null,
          [],
          null,
          routingPolicy,
          !feishuDocx &&
            !trustedExecutionContext?.continuation &&
            !r3Context.summary &&
            routingPolicy?.mode !== 'off'
            ? 'fresh_first_step'
            : 'disabled',
        );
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
