// Owner-visible conversation facts; reading never starts an execution.
import type { ConversationDeps } from '../contracts.js';
import { withOwnerRead } from '../../../db/transaction.js';
import type { ThreadEvent } from '@along/stream-protocol';
import { requirePool } from '../run/run-input.js';
import { ConversationEventsQuerySchema } from '../schemas.js';
import { forbidden, notFound, validationError } from '../../../platform/errors.js';
import { getConversation } from '../run/messages.js';
import { listConversationEvents } from '../run/checkpoints.js';
import { checkRunExternalDisclosure } from '../run/private-disclosure.js';
import { requireHistoryRun } from './history-repository.js';

export interface ConversationDetail {
  conversation_id: string;
  status: string;
  read_only?: true;
  confirmed_timezone_id: string | null;
  anchor_received_at_utc: string | null;
  events: ThreadEvent[];
  next_after_seq: number | null;
}

export async function getConversationDetail(
  deps: ConversationDeps,
  ownerId: string,
  conversationId: string,
  query: Record<string, string | string[] | undefined>,
  hideForeignExistence = false,
  sessionId?: string | null,
): Promise<ConversationDetail> {
  const pool = requirePool(deps);
  const parsed = ConversationEventsQuerySchema.safeParse(query);
  if (!parsed.success) throw validationError('invalid events query');
  const conversation = await withOwnerRead(pool, ownerId, (client) =>
    getConversation(client, conversationId),
  );
  if (!conversation) throw notFound('conversation not found');
  if (conversation.owner_id !== ownerId) {
    if (hideForeignExistence) throw notFound('conversation not found');
    throw forbidden('conversation not found');
  }
  if (
    parsed.data.run_id &&
    !(await withOwnerRead(pool, ownerId, (client) =>
      requireHistoryRun(client, ownerId, conversationId, parsed.data.run_id!),
    ))
  ) {
    throw notFound('Run not found');
  }
  const rawEvents = await withOwnerRead(pool, ownerId, (client) =>
    listConversationEvents(client, {
      ownerId,
      conversationId,
      afterSeq: parsed.data.after_seq ?? null,
      limit: parsed.data.limit,
      runId: parsed.data.run_id,
    }),
  );
  // Continuously re-verify `email_read` on historical events even after
  // `feishu_pending_disclosures` was cleared on first SSE delivery (P0-04).
  // For `feishu_docx`, preserve the existing contract: undelivered events remain gated
  // by `feishu_pending_disclosures`, already-delivered `message.delta`/`thread.completed`
  // stay visible, and only external action proposal cards are stripped when revoked.
  const isContentEvent = (event: ThreadEvent) =>
    event.type === 'message.delta' ||
    event.type === 'thread.completed' ||
    event.type === 'card.proposed';
  const isExternalActionProposalCard = (event: ThreadEvent) =>
    event.type === 'card.proposed' &&
    event.payload.schema_version === 'external_action_proposal/v1';
  const contentRunIds = [
    ...new Set(rawEvents.filter(isContentEvent).map((event) => event.payload.run_id)),
  ];
  const revokedEmailRunIds = new Set<string>();
  const revokedFeishuRunIds = new Set<string>();
  for (const runId of contentRunIds) {
    const { emailOk, feishuOk } = await checkRunExternalDisclosure(pool, ownerId, runId, {
      sessionId,
      checkFeishu: true,
    });
    if (!emailOk) revokedEmailRunIds.add(runId);
    if (!feishuOk) revokedFeishuRunIds.add(runId);
  }
  const events = rawEvents.filter((event) => {
    const runId = event.payload.run_id;
    if (isContentEvent(event) && revokedEmailRunIds.has(runId)) return false;
    if (isExternalActionProposalCard(event) && revokedFeishuRunIds.has(runId)) return false;
    return true;
  });
  const last = rawEvents.at(-1);
  return {
    conversation_id: conversation.id,
    status: conversation.status,
    ...(conversation.read_only ? { read_only: true } : {}),
    confirmed_timezone_id: conversation.confirmed_timezone_id,
    anchor_received_at_utc: conversation.anchor_received_at_utc?.toISOString() ?? null,
    events,
    next_after_seq: last ? last.seq : null,
  };
}
