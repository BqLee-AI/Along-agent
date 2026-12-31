import { type R3HistoryAttachment, type R3InputAttachment } from '@along/contracts';
import type { PoolClient } from 'pg';
import {
  HARNESS_MAX_FRAME_BYTES,
  type HarnessR3Snapshot,
} from '../../../platform/harness-contracts';
import { canonicalJson } from '../../../platform/canonical-json.js';
import { ApplicationError, notFound, stateConflict } from '../../../platform/errors.js';
import {
  listAttachmentsByMessageIds,
  toR3HistoryAttachment,
  toR3InputAttachment,
} from '../attachments/repository.js';
import { readConversationCompactState } from './summary-store.js';

const MAX_MANIFEST_MESSAGES = 4096;
const MAX_SOURCE_BYTES = 64 * 1024 * 1024;

type Message = {
  message_id: string;
  role: 'user' | 'assistant';
  content: string;
  attachments?: R3HistoryAttachment[];
};

export interface R3Context {
  manifest: { message_ids: string[] };
  summary: { id: string; revision: string; text: string; message_ids: string[] } | null;
  messages: Message[];
  input: {
    type: 'user';
    message_id: string;
    content: string;
    attachments?: R3InputAttachment[];
  };
}

export interface R3ContextBinding {
  ownerId: string;
  conversationId: string;
  runId: string;
  userMessageId: string;
}

function capacity(): never {
  throw new ApplicationError(
    422,
    'HARNESS_CONTEXT_LIMIT',
    'conversation context exceeds safe capacity',
  );
}

async function storeRunR3Context(
  client: PoolClient,
  ownerId: string,
  runId: string,
  context: R3Context,
): Promise<R3Context> {
  const json = JSON.stringify(context);
  if (Buffer.byteLength(json, 'utf8') > HARNESS_MAX_FRAME_BYTES) capacity();
  const storedSize = (
    await client.query<{ bytes: number }>('SELECT octet_length($1::jsonb::text) AS bytes', [json])
  ).rows[0];
  if (!storedSize || storedSize.bytes > HARNESS_MAX_FRAME_BYTES) capacity();
  await client.query(
    `UPDATE agent_runs SET r3_context = $1::jsonb WHERE id = $2 AND owner_id = $3`,
    [json, runId, ownerId],
  );
  return context;
}

/** Persist an isolated single-message R3 context for a scheduled followup Run. */
export async function freezeSingleMessageR3Context(
  client: PoolClient,
  binding: R3ContextBinding,
): Promise<R3Context> {
  const { ownerId, conversationId, runId, userMessageId } = binding;
  const open = await client.query(
    `SELECT 1 FROM conversations WHERE id=$1 AND owner_id=$2 AND status='open'`,
    [conversationId, ownerId],
  );
  if (!open.rowCount) throw notFound('conversation unavailable');
  const run = await client.query(
    `SELECT 1 FROM agent_runs WHERE id=$1 AND owner_id=$2 AND conversation_id=$3 AND input_message_id=$4::uuid`,
    [runId, ownerId, conversationId, userMessageId],
  );
  if (!run.rowCount) throw stateConflict('R3 Run binding unavailable');
  const row = (
    await client.query<{ message_id: string; content: string; bytes: number }>(
      `SELECT m.id AS message_id, m.content, octet_length(m.content) AS bytes
         FROM messages m
        WHERE m.id=$1 AND m.owner_id=$2 AND m.conversation_id=$3
          AND m.role='user' AND m.source_run_id IS NULL`,
      [userMessageId, ownerId, conversationId],
    )
  ).rows[0];
  if (!row) throw stateConflict('R3 message binding unavailable');
  if (row.bytes > HARNESS_MAX_FRAME_BYTES) capacity();
  return storeRunR3Context(client, ownerId, runId, {
    manifest: { message_ids: [] },
    summary: null,
    messages: [],
    input: { type: 'user', message_id: row.message_id, content: row.content },
  });
}

/** Freeze the conversation's latest summary + uncovered history onto the Run row. */
export async function freezeR3Context(
  client: PoolClient,
  binding: R3ContextBinding & { executionInputText?: string },
  onRestrictedCount?: (count: number) => void,
): Promise<R3Context> {
  const { ownerId, conversationId, runId, userMessageId, executionInputText } = binding;
  const locked = await client.query(
    `SELECT 1 FROM conversations WHERE id=$1 AND owner_id=$2 AND status='open' FOR UPDATE`,
    [conversationId, ownerId],
  );
  if (!locked.rowCount) throw notFound('conversation unavailable');
  const run = await client.query(
    `SELECT 1 FROM agent_runs WHERE id=$1 AND owner_id=$2 AND conversation_id=$3 AND input_message_id=$4::uuid`,
    [runId, ownerId, conversationId, userMessageId],
  );
  if (!run.rowCount) throw stateConflict('R3 Run binding unavailable');

  const sizes = (
    await client.query<{ count: string; bytes: string; max_bytes: number; restricted: string }>(
      // Include isolated rows only for diagnostics; their content never enters the capacity meter.
      `SELECT count(*) FILTER (WHERE source_run_id IS NULL)::text AS count,
              coalesce(sum(octet_length(content)) FILTER (WHERE source_run_id IS NULL), 0)::text AS bytes,
              coalesce(max(octet_length(content)) FILTER (WHERE source_run_id IS NULL), 0) AS max_bytes,
              count(*) FILTER (WHERE source_run_id IS NOT NULL)::text AS restricted
         FROM messages
        WHERE owner_id=$1 AND conversation_id=$2 AND role IN ('user','assistant')
          AND ($3::boolean OR source_run_id IS NULL)`,
      [ownerId, conversationId, !!onRestrictedCount],
    )
  ).rows[0];
  if (
    !sizes ||
    Number(sizes.count) > MAX_MANIFEST_MESSAGES + 1 ||
    Number(sizes.bytes) > MAX_SOURCE_BYTES ||
    sizes.max_bytes > HARNESS_MAX_FRAME_BYTES
  )
    capacity();

  onRestrictedCount?.(Number(sizes.restricted));
  const { summary, uncovered } = await readConversationCompactState(
    client,
    ownerId,
    conversationId,
  );
  const inputRow = uncovered.find((m) => m.id === userMessageId);
  if (!inputRow || inputRow.role !== 'user') throw stateConflict('R3 message binding unavailable');

  const historyRows = uncovered.filter((m) => m.id !== userMessageId);
  const summaryIds = summary?.messageIds ?? [];
  const allIds = [...summaryIds, ...historyRows.map((m) => m.id)];
  if (allIds.length > MAX_MANIFEST_MESSAGES) capacity();

  const attachmentsByMessage = await listAttachmentsByMessageIds(client, ownerId, conversationId, [
    ...historyRows.map((m) => m.id),
    userMessageId,
  ]);

  const messages: Message[] = historyRows.map((row) => {
    const historyAttachments = attachmentsByMessage.get(row.id);
    return {
      message_id: row.id,
      role: row.role,
      content: row.content,
      ...(historyAttachments?.length
        ? { attachments: historyAttachments.map(toR3HistoryAttachment) }
        : {}),
    };
  });
  const inputAttachments = attachmentsByMessage.get(inputRow.id);

  return storeRunR3Context(client, ownerId, runId, {
    manifest: { message_ids: allIds },
    summary: summary
      ? {
          id: summary.id,
          revision: summary.revision,
          text: summary.text,
          message_ids: summary.messageIds,
        }
      : null,
    messages,
    input: {
      type: 'user',
      message_id: inputRow.id,
      content: executionInputText ?? inputRow.content,
      ...(inputAttachments?.length
        ? { attachments: inputAttachments.map(toR3InputAttachment) }
        : {}),
    },
  });
}

/** Persist an IM-isolated R3 context excluding Web turns, summaries, attachments, and private tools. */
export async function freezeImR3Context(
  client: PoolClient,
  binding: R3ContextBinding & {
    channelKind: string;
    bindingId: string;
    authEnabledAt: string;
    executionInputText?: string;
  },
): Promise<R3Context> {
  const { ownerId, conversationId, runId, userMessageId, channelKind, bindingId, authEnabledAt } =
    binding;
  const locked = await client.query(
    `SELECT 1 FROM conversations WHERE id=$1 AND owner_id=$2 AND status='open' FOR UPDATE`,
    [conversationId, ownerId],
  );
  if (!locked.rowCount) throw notFound('conversation unavailable');
  const run = await client.query(
    `SELECT 1 FROM agent_runs WHERE id=$1 AND owner_id=$2 AND conversation_id=$3 AND input_message_id=$4::uuid`,
    [runId, ownerId, conversationId, userMessageId],
  );
  if (!run.rowCount) throw stateConflict('R3 Run binding unavailable');

  const inputRow = (
    await client.query<{ message_id: string; content: string; bytes: number }>(
      `SELECT m.id AS message_id, m.content, octet_length(m.content) AS bytes
         FROM messages m
        WHERE m.id=$1 AND m.owner_id=$2 AND m.conversation_id=$3
          AND m.role='user' AND m.source_run_id IS NULL`,
      [userMessageId, ownerId, conversationId],
    )
  ).rows[0];
  if (!inputRow) throw stateConflict('R3 message binding unavailable');
  if (inputRow.bytes > HARNESS_MAX_FRAME_BYTES) capacity();

  const historyRows = (
    await client.query<{ message_id: string; role: 'user' | 'assistant'; content: string }>(
      `WITH safe_runs AS (
         SELECT r.id, r.input_message_id
           FROM agent_runs r
          WHERE r.owner_id = $1
            AND r.conversation_id = $2
            AND r.id <> $4
            AND r.execution = 'harness'
            AND r.frozen_context->'channelOrigin'->>'authKind' = 'channel_im'
            AND r.frozen_context->'channelOrigin'->>'channelKind' = $5
            AND r.frozen_context->'channelOrigin'->>'bindingId' = $6
            AND r.frozen_context->'channelOrigin'->>'authEnabledAt' = $7
            AND NOT EXISTS (SELECT 1 FROM feishu_pending_disclosures p WHERE p.run_id = r.id)
            AND NOT EXISTS (
              SELECT 1 FROM run_artifacts ra
               WHERE ra.owner_id = r.owner_id AND ra.conversation_id = r.conversation_id AND ra.run_id = r.id
            )
            AND NOT EXISTS (
              SELECT 1 FROM messages restricted
               WHERE restricted.owner_id = r.owner_id AND restricted.conversation_id = r.conversation_id AND restricted.source_run_id = r.id
            )
            AND NOT EXISTS (
              SELECT 1 FROM tool_invocations i
               WHERE i.owner_id = r.owner_id AND i.conversation_id = r.conversation_id AND i.run_id = r.id
                 AND i.state = 'completed'
                 AND (i.tool_id = 'sandbox_run'
                   OR (i.outcome_kind = 'success'
                     AND (i.tool_id = 'feishu_docx_read'
                       OR starts_with(i.tool_id, 'workspace_')
                       OR starts_with(i.tool_id, 'mcp__')
                       OR i.tool_id IN ('remember_memory', 'recall_memories', 'read_memory_source', 'read_brief_cards', 'read_run_observation', 'browser_use', 'browser_read_public_page', 'browser_download_public_csv', 'load_skill', 'read_attachment_slice'))))
            )
       ),
       eligible_messages AS (
         SELECT m.id AS message_id, m.role, m.content, m.created_at, m.reply_run_id
           FROM messages m
          WHERE m.owner_id = $1
            AND m.conversation_id = $2
            AND m.id <> $3
            AND m.role IN ('user', 'assistant')
            AND m.source_run_id IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM message_attachments ma
               WHERE ma.owner_id = m.owner_id AND ma.conversation_id = m.conversation_id AND ma.message_id = m.id
            )
       )
       SELECT matched.message_id, matched.role, matched.content
         FROM (
           SELECT m.message_id, m.role, m.content, m.created_at
             FROM eligible_messages m
             JOIN safe_runs r ON m.role = 'user' AND r.input_message_id = m.message_id
           UNION ALL
           SELECT m.message_id, m.role, m.content, m.created_at
             FROM eligible_messages m
             JOIN safe_runs r ON m.role = 'assistant' AND m.reply_run_id = r.id
         ) matched
        ORDER BY matched.created_at DESC, matched.message_id DESC
        LIMIT $8`,
      [
        ownerId,
        conversationId,
        userMessageId,
        runId,
        channelKind,
        bindingId,
        authEnabledAt,
        MAX_MANIFEST_MESSAGES,
      ],
    )
  ).rows;

  const messages: Message[] = [];
  let runningBytes = inputRow.bytes;
  for (const row of historyRows) {
    const bytes = Buffer.byteLength(row.content, 'utf8') + 128;
    if (runningBytes + bytes > HARNESS_MAX_FRAME_BYTES - 8192) break;
    runningBytes += bytes;
    messages.unshift({ message_id: row.message_id, role: row.role, content: row.content });
  }

  return storeRunR3Context(client, ownerId, runId, {
    manifest: { message_ids: messages.map((m) => m.message_id) },
    summary: null,
    messages,
    input: {
      type: 'user',
      message_id: inputRow.message_id,
      content: binding.executionInputText ?? inputRow.content,
    },
  });
}

/** Resolve the immutable admission context stored on agent_runs. */
export async function readR3Context(
  client: PoolClient,
  binding: R3ContextBinding,
): Promise<R3Context> {
  const row = (
    await client.query<{ r3_context: R3Context | null }>(
      `SELECT r.r3_context
         FROM agent_runs r
         JOIN conversations c ON c.id = r.conversation_id AND c.owner_id = r.owner_id
        WHERE r.owner_id = $1 AND r.conversation_id = $2 AND r.id = $3 AND r.input_message_id = $4`,
      [binding.ownerId, binding.conversationId, binding.runId, binding.userMessageId],
    )
  ).rows[0];
  if (!row?.r3_context) throw notFound('R3 context unavailable');
  return row.r3_context;
}

export async function validateR3SnapshotContext(
  client: PoolClient,
  binding: {
    ownerId: string;
    conversationId: string;
    runId: string;
    userMessageId: string | null;
  },
  snapshot: Pick<HarnessR3Snapshot, 'context'>,
  admittedThisStage?: Pick<HarnessR3Snapshot['context'], 'manifest' | 'input'>,
): Promise<void> {
  if (!binding.userMessageId) throw stateConflict('R3 user message required');
  const admission =
    admittedThisStage ??
    (await readR3Context(client, {
      ownerId: binding.ownerId,
      conversationId: binding.conversationId,
      runId: binding.runId,
      userMessageId: binding.userMessageId,
    }));
  if (
    canonicalJson(snapshot.context.manifest, 'invalid snapshot manifest') !==
      canonicalJson(admission.manifest, 'invalid admission manifest') ||
    canonicalJson(snapshot.context.input, 'invalid snapshot input') !==
      canonicalJson(admission.input, 'invalid admission input')
  ) {
    throw stateConflict('R3 snapshot context mismatch');
  }
}
