import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { encodeChatMessage } from '@along/contracts';
import { runWithDbOwner } from '../../../db/rls-context.js';
import { withOwnerRead } from '../../../db/transaction.js';
import { ensureBotOpening } from '../../../features/bots/opening.js';
import {
  findIdempotency,
  prepareAttachmentsForAdmission,
  requirePool,
  SendMessageBodySchema,
  type IdempotencyRow,
  type PreparedAttachment,
  type SendMessageBody,
} from '../../../features/conversations/public.js';
import { freezeRunWechat } from '../../../features/run-result-wechat/public.js';
import { storageEnabled } from '../../../features/storage/public.js';
import type { ViewerAuthKind } from '../../../features/identity/public.js';
import {
  ApplicationError,
  forbidden,
  notReady,
  stateConflict,
  validationError,
} from '../../../platform/errors.js';
import type { ConversationDeps } from '../../execution/contracts.js';
import type { RunOwnership } from '../../execution/driver/ownership.js';
import { readChatEventHash } from '../event-inbox.js';
import { payloadHashOf, requestHashOf, textOf } from './request-hash.js';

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

export interface AdmitViewer {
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
}

export interface AdmissionPreflight {
  pool: Pool;
  input: SendMessageBody;
  text: string;
  requestContent: string;
  timezone: string | null;
  key: string;
  requestHash: string;
  payloadHash: string;
  channelSource: AdmitChannelSource | undefined;
  isImOrigin: boolean;
  preparedAttachments: Map<string, PreparedAttachment>;
  candidateRunId: string;
  serverOwnedEligible: boolean;
  ownership: RunOwnership | undefined;
}

/** Validates request body, enforces IM/attachment gates, prepares attachments, and acquires Run capacity outside DB locks. */
export async function prepareAdmissionPreflight(options: {
  deps: ConversationDeps;
  ownerId: string;
  requestId: string;
  body: unknown;
  idempotencyKeyHeader: string | null;
  signal?: AbortSignal;
  viewer?: AdmitViewer;
}): Promise<AdmissionPreflight> {
  const { deps, ownerId, requestId, body, idempotencyKeyHeader, signal, viewer } = options;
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
    if (isImOrigin) throw forbidden('this channel cannot submit binary attachments');
    if (!storageEnabled()) throw notReady('object storage unavailable');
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
  if (await deps.proactiveService?.isMatterConversation(ownerId, input.conversation_id)) {
    throw stateConflict('请在此事项会话中提交反馈。');
  }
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
  return {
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
    ownership,
  };
}

/** Verifies idempotency body match and runs IM channel finalization on replay / 23505 recovery. */
export async function finalizeAdmissionReplay(
  client: PoolClient,
  options: {
    ownerId: string;
    requestHash: string;
    payloadHash: string;
    channelSource: AdmitChannelSource | undefined;
    existing: IdempotencyRow;
    branch: 'replay' | 'conflict_recovery';
  },
): Promise<{ conversationId: string; runId: string; context: null }> {
  const { ownerId, requestHash, payloadHash, channelSource, existing, branch } = options;
  const eventHash = await readChatEventHash(client, ownerId, existing.run_id);
  if (eventHash === undefined ? existing.request_hash !== requestHash : eventHash !== payloadHash) {
    throw stateConflict('idempotency key reused with a different body');
  }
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
}
