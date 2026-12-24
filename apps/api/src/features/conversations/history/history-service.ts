import type { Pool } from 'pg';
import { requirePool } from '../run/run-input.js';
import {
  ConversationListQuerySchema,
  ConversationMessagesQuerySchema,
  ConversationRunsQuerySchema,
  type ConversationListPage,
  type ConversationMessagePage,
  type ConversationRunPage,
} from '@along/contracts';
import {
  decodeCursor,
  encodeCursor,
  forbidden,
  notFound,
  unauthorized,
  validationError,
} from '../../../platform/errors.js';
import type { ConversationDeps } from '../contracts.js';
import { getConversation, type ConversationRow } from '../run/messages.js';
import { HistoryCursorSchema, type HistoryCursor } from '../schemas.js';
import { checkRunExternalDisclosure } from '../run/private-disclosure.js';
import {
  listConversationHistory,
  listMessageHistory,
  listRunHistory,
  listRunResearchReceipts,
  listRunToolUsage,
  type HistoryBoundary,
} from './history-repository.js';
import { isActiveOwner, readViewerAccess, type ViewerAuthKind } from '../../identity/public.js';
import { withOwnerRead, withOwnerTransaction } from '../../../db/transaction.js';
import { getRunSelections } from '../../model-providers/public.js';
import { requirePersonalBot } from '../../bots/public.js';
import { listRunWechatStatuses } from '../../run-result-wechat/public.js';
import { listAttachmentsByMessageIds, toAttachmentView } from '../attachments/repository.js';

async function requireEligibleHistoryOwner(pool: Pool, ownerId: string): Promise<void> {
  await withOwnerRead(pool, ownerId, async (client) => {
    if (!(await isActiveOwner(client, ownerId))) throw forbidden('owner authorization revoked');
  });
}

export type HistoryQuery = Record<string, string | string[] | undefined>;

export async function requireHistoryConversation(
  pool: Pool,
  ownerId: string,
  conversationId: string,
  hideForeignExistence = false,
): Promise<ConversationRow> {
  await requireEligibleHistoryOwner(pool, ownerId);
  const parent = await withOwnerRead(pool, ownerId, (client) =>
    getConversation(client, conversationId),
  );
  if (!parent) throw notFound('conversation not found');
  if (parent.owner_id !== ownerId) {
    if (hideForeignExistence) throw notFound('conversation not found');
    throw forbidden('conversation not found');
  }
  return parent;
}

export async function getConversationBot(
  deps: Pick<ConversationDeps, 'pool'>,
  ownerId: string,
  conversationId: string,
  hideForeignExistence = false,
): Promise<{ bot_id: string }> {
  const conversation = await requireHistoryConversation(
    requirePool(deps),
    ownerId,
    conversationId,
    hideForeignExistence,
  );
  return { bot_id: conversation.bot_id };
}

function cursorOf(
  raw: string | undefined,
  kind: HistoryCursor['kind'],
  owner: string,
  parent = '',
): HistoryCursor | null {
  if (raw === undefined) return null;
  // Buffer's base64 decoder is permissive. Require canonical base64url before
  // decoding so malformed encodings cannot silently acquire a valid meaning.
  if (!/^[A-Za-z0-9_-]+$/.test(raw) || Buffer.from(raw, 'base64url').toString('base64url') !== raw)
    throw validationError('invalid history cursor');
  const parsed = HistoryCursorSchema.safeParse(decodeCursor(raw));
  if (
    !parsed.success ||
    parsed.data.kind !== kind ||
    parsed.data.owner.toLowerCase() !== owner.toLowerCase() ||
    parsed.data.parent.toLowerCase() !== parent.toLowerCase()
  )
    throw validationError('invalid history cursor');
  return parsed.data;
}

function nextCursor(
  kind: HistoryCursor['kind'],
  owner: string,
  parent: string,
  boundary: HistoryBoundary | undefined,
  lastAt: string | undefined,
  lastId: string | undefined,
  hasMore: boolean,
): string | null {
  if (!hasMore || !boundary || !lastAt || !lastId) return null;
  return encodeCursor({
    v: '1',
    kind,
    owner,
    parent,
    upper_at: boundary.upper_at,
    upper_id: boundary.upper_id,
    last_at: lastAt,
    last_id: lastId,
  });
}

function titleOf(content: string | null, conversationId: string): string {
  const line = content
    ?.split(/\r\n|\r|\n/)
    .find((part) => part.trim().length > 0)
    ?.trim();
  if (!line) return `会话 ${conversationId.slice(0, 8)}`;
  let title = '';
  let length = 0;
  for (const point of line) {
    if (length === 40) return `${title}…`;
    title += point;
    length += 1;
  }
  return title;
}

export async function getConversationList(
  deps: Pick<ConversationDeps, 'pool'>,
  ownerId: string,
  query: HistoryQuery,
  botId?: string,
): Promise<ConversationListPage> {
  const parsed = ConversationListQuerySchema.safeParse(query);
  if (!parsed.success) throw validationError('invalid conversations query');
  const { limit, cursor: raw } = parsed.data;
  const cursor = cursorOf(raw, 'conversations', ownerId, botId);
  const pool = requirePool(deps);
  await requireEligibleHistoryOwner(pool, ownerId);
  const rows = await withOwnerRead(pool, ownerId, async (client) => {
    if (botId) await requirePersonalBot(client, ownerId, botId);
    return listConversationHistory(client, { ownerId, botId, cursor, limit });
  });
  const items = rows.slice(0, limit).map((row) => ({
    conversation_id: row.conversation_id,
    status: row.status,
    title: titleOf(row.title_content, row.conversation_id),
    title_message_id: row.title_message_id,
    created_at: row.created_at,
    last_activity_at: row.last_activity_at,
  }));
  const last = items.at(-1);
  return {
    items,
    next_cursor: nextCursor(
      'conversations',
      ownerId,
      botId ?? '',
      rows[0],
      last?.created_at,
      last?.conversation_id,
      rows.length > limit,
    ),
  };
}

export async function getConversationMessages(
  deps: Pick<ConversationDeps, 'pool'>,
  ownerId: string,
  conversationId: string,
  query: HistoryQuery,
  hideForeignExistence = false,
): Promise<ConversationMessagePage> {
  const parsed = ConversationMessagesQuerySchema.safeParse(query);
  if (!parsed.success) throw validationError('invalid messages query');
  const pool = requirePool(deps);
  await requireHistoryConversation(pool, ownerId, conversationId, hideForeignExistence);
  const { limit, cursor: raw } = parsed.data;
  const cursor = cursorOf(raw, 'messages', ownerId, conversationId);
  const { rows, attachmentsByMessage, sourceRunIds } = await withOwnerRead(
    pool,
    ownerId,
    async (client) => {
      const pageRows = await listMessageHistory(client, { ownerId, conversationId, cursor, limit });
      const messageIds = pageRows.slice(0, limit).map((row) => row.message_id);
      const grouped = await listAttachmentsByMessageIds(
        client,
        ownerId,
        conversationId,
        messageIds,
      );
      const runIds = [
        ...new Set(
          pageRows
            .slice(0, limit)
            .map((row) => row.source_run_id)
            .filter((id): id is string => Boolean(id)),
        ),
      ];
      return { rows: pageRows, attachmentsByMessage: grouped, sourceRunIds: runIds };
    },
  );
  const maskedRunIds = new Set<string>();
  for (const sRunId of sourceRunIds) {
    const { emailOk } = await checkRunExternalDisclosure(pool, ownerId, sRunId);
    if (!emailOk) maskedRunIds.add(sRunId);
  }
  const items = rows.slice(0, limit).map((row) => {
    const attachments = attachmentsByMessage.get(row.message_id);
    const redacted = Boolean(row.source_run_id && maskedRunIds.has(row.source_run_id));
    return {
      message_id: row.message_id,
      role: row.role,
      content: redacted ? '相关外部来源授权已变更或撤销，此消息正文已隐藏。' : row.content,
      created_at: row.created_at,
      ...(row.source_run_id ? { source_run_id: row.source_run_id } : {}),
      ...(row.reply_run_id ? { reply_run_id: row.reply_run_id } : {}),
      ...(row.skill ? { skill: row.skill } : {}),
      ...(row.page_context ? { page_context: row.page_context } : {}),
      ...(attachments?.length ? { attachments: attachments.map(toAttachmentView) } : {}),
    };
  });
  const last = items.at(-1);
  return {
    items,
    next_cursor: nextCursor(
      'messages',
      ownerId,
      conversationId,
      rows[0],
      last?.created_at,
      last?.message_id,
      rows.length > limit,
    ),
  };
}

export async function getConversationRuns(
  deps: Pick<ConversationDeps, 'pool'>,
  ownerId: string,
  conversationId: string,
  query: HistoryQuery,
  sessionId: string | null = null,
  extensionTokenId: string | null = null,
  authKind?: ViewerAuthKind,
  hideForeignExistence = false,
): Promise<ConversationRunPage> {
  const parsed = ConversationRunsQuerySchema.safeParse(query);
  if (!parsed.success) throw validationError('invalid runs query');
  const pool = requirePool(deps);
  await requireHistoryConversation(pool, ownerId, conversationId, hideForeignExistence);
  const { limit, cursor: raw, run_id: runId } = parsed.data;
  const cursor = cursorOf(raw, 'runs', ownerId, conversationId);
  // Authorize and read report metadata in one snapshot, including on read-only connections.
  const { rows, toolUsage } = await withOwnerTransaction(
    pool,
    ownerId,
    async (client) => {
      if (!(await readViewerAccess(client, ownerId, sessionId, extensionTokenId, authKind)))
        throw unauthorized();
      const rows = await listRunHistory(client, { ownerId, conversationId, cursor, limit, runId });
      const toolUsage =
        parsed.data.format === 'tools-v1'
          ? await listRunToolUsage(
              client,
              ownerId,
              conversationId,
              rows.slice(0, limit).map((row) => row.run_id),
            )
          : undefined;
      return { rows, toolUsage };
    },
    'repeatable read read only',
  );
  if (runId && rows.length === 0) throw notFound('Run not found');
  const page = rows.slice(0, limit);
  const runIds = page.map((row) => row.run_id);
  // Continuously re-verify revocable external sources (`email_read`, `feishu_docx`) before
  // projecting `external_action_proposal` receipts in `tools-v1` so revoked runs never leak
  // approval IDs, action kinds, hashes, or expiry timestamps back to the UI (P1-5).
  let filteredToolUsage = toolUsage;
  if (toolUsage && toolUsage.size > 0) {
    const proposalRunIds = [...toolUsage.entries()]
      .filter(([, list]) => list.some((item) => item.kind === 'external_action_proposal'))
      .map(([id]) => id);
    if (proposalRunIds.length > 0) {
      const revokedProposalRuns = new Set<string>();
      for (const pRunId of proposalRunIds) {
        const { emailOk, feishuOk } = await checkRunExternalDisclosure(pool, ownerId, pRunId, {
          sessionId,
          checkFeishu: true,
        });
        if (!emailOk || !feishuOk) revokedProposalRuns.add(pRunId);
      }
      if (revokedProposalRuns.size > 0) {
        filteredToolUsage = new Map();
        for (const [id, list] of toolUsage.entries()) {
          if (!revokedProposalRuns.has(id)) {
            filteredToolUsage.set(id, list);
            continue;
          }
          const kept = list.filter((item) => item.kind !== 'external_action_proposal');
          if (kept.length > 0) filteredToolUsage.set(id, kept);
        }
      }
    }
  }
  const [selections, wechat, research] = await Promise.all([
    withOwnerRead(pool, ownerId, (client) => getRunSelections(client, ownerId, runIds)),
    // New negotiated formats retain earlier WeChat and research projections.
    parsed.data.format ? listRunWechatStatuses(pool, ownerId, runIds) : undefined,
    parsed.data.format === 'research-v1' || parsed.data.format === 'tools-v1'
      ? withOwnerRead(pool, ownerId, (client) =>
          listRunResearchReceipts(client, ownerId, conversationId, runIds),
        )
      : undefined,
  ]);
  const items = page.map((row) => ({
    run_id: row.run_id,
    conversation_id: row.conversation_id,
    execution: row.execution,
    status: row.status,
    model_selection:
      selections.get(row.run_id) ??
      (row.execution === 'business'
        ? { state: 'not_applicable' as const }
        : { state: 'legacy_unavailable' as const }),
    created_at: row.created_at,
    ended_at: row.ended_at,
    original: row.original,
    ...(wechat?.has(row.run_id) ? { wechat_delivery: wechat.get(row.run_id)! } : {}),
    ...(row.browser_report ? { browser_report: row.browser_report } : {}),
    ...(row.browser_use ? { browser_use: true as const } : {}),
    ...(row.local_browser_lease_id ? { local_browser_lease_id: row.local_browser_lease_id } : {}),
    ...(research?.has(row.run_id) ? { public_web_research: research.get(row.run_id)! } : {}),
    ...(filteredToolUsage?.has(row.run_id)
      ? { tool_usage: filteredToolUsage.get(row.run_id)! }
      : {}),
  }));
  const last = items.at(-1);
  return {
    items,
    next_cursor: nextCursor(
      'runs',
      ownerId,
      conversationId,
      rows[0],
      last?.created_at,
      last?.run_id,
      rows.length > limit,
    ),
  };
}
