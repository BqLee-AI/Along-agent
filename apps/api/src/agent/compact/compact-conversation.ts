import { randomUUID } from 'node:crypto';
import type { ConversationDeps } from '../execution/contracts.js';
import { withOwnerTransaction } from '../../db/transaction.js';
import {
  readConversationCompactState,
  readLatestSummary,
  requirePool,
  saveConversationSummary,
} from '../../features/conversations/public.js';
import { isActiveOwner } from '../../features/identity/public.js';
import {
  credentialKey,
  decryptCredential,
  lockOwner,
  resolveSelection,
} from '../../features/model-providers/public.js';
import { ApplicationError, forbidden, notFound, stateConflict } from '../../platform/errors.js';
import { compactPrefixEnd } from './compact-prefix.js';

export type CompactConversationResult =
  | { status: 'no_content'; summary_id: null; revision: null; covered_count: 0 }
  | { status: 'published'; summary_id: string; revision: number; covered_count: number };

const COMPACT_SYSTEM_PROMPT = [
  'You are summarizing an ongoing conversation so future turns keep full factual continuity with minimal token usage.',
  'Preserve concrete facts, user corrections and preferences, decisions, exact IDs, dates, file paths, open tasks, and unresolved requests.',
  'Distinguish assistant guesses from confirmed facts. Do not invent details. Return plain concise summary text only.',
].join(' ');

export async function compactConversation(
  deps: ConversationDeps,
  ownerId: string,
  conversationId: string,
  signal?: AbortSignal,
): Promise<CompactConversationResult> {
  const pool = requirePool(deps);

  // Step 1: Select the uncovered prefix before resolving the default model.
  const prepared = await withOwnerTransaction(pool, ownerId, async (client) => {
    if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) {
      throw forbidden('owner authorization revoked');
    }
    await lockOwner(client, ownerId);
    const conv = (
      await client.query<{ status: string }>(
        `SELECT status FROM conversations WHERE id = $1 AND owner_id = $2 FOR SHARE`,
        [conversationId, ownerId],
      )
    ).rows[0];
    if (!conv || conv.status !== 'open') throw notFound('conversation unavailable');

    const active = await client.query(
      `SELECT 1 FROM agent_runs
        WHERE owner_id = $1 AND conversation_id = $2
          AND status IN ('running', 'paused', 'suspended_approval')
        LIMIT 1`,
      [ownerId, conversationId],
    );
    if (active.rowCount) throw stateConflict('conversation has an active Run');

    const { summary, uncovered } = await readConversationCompactState(
      client,
      ownerId,
      conversationId,
    );
    const prefixEnd = compactPrefixEnd(uncovered);
    if (!prefixEnd) return { kind: 'no_content' as const };

    const modelTransport = deps.modelTransport;
    if (!modelTransport) {
      throw new ApplicationError(503, 'HARNESS_UNAVAILABLE', '模型服务暂不可用。');
    }

    // This query result is local to preparation; drop the retained tail without copying the prefix.
    uncovered.length = prefixEnd;
    const selection = await resolveSelection(client, ownerId);
    const providerRow = (
      await client.query<{
        base_url: string;
        credential_ciphertext: string | null;
      }>(
        `SELECT base_url, credential_ciphertext
           FROM model_provider_versions
          WHERE owner_id = $1 AND id = $2 AND provider_id = $3 AND revoked_at IS NULL`,
        [ownerId, selection.version_id, selection.provider_id],
      )
    ).rows[0];
    if (!providerRow) throw new ApplicationError(503, 'HARNESS_UNAVAILABLE', '模型配置不可用。');
    const apiKey = providerRow.credential_ciphertext
      ? decryptCredential(
          credentialKey(),
          ownerId,
          selection.provider_id,
          providerRow.credential_ciphertext,
        )
      : null;

    return {
      kind: 'compact' as const,
      summary,
      prefix: uncovered,
      modelTransport,
      modelConfig: {
        base_url: providerRow.base_url,
        api_key: apiKey,
        model_id: selection.model_id,
      },
    };
  });

  if (prepared.kind === 'no_content') {
    return { status: 'no_content', summary_id: null, revision: null, covered_count: 0 };
  }

  // Step 2: Single tool-free model call outside DB transactions.
  const transcriptLines: string[] = [];
  if (prepared.summary) {
    transcriptLines.push(`Previous summary:\n${prepared.summary.text}`);
  }
  transcriptLines.push(
    'New messages to fold into the summary:\n' +
      prepared.prefix.map((m) => `${m.role}: ${m.content}`).join('\n'),
  );

  const transport = await prepared.modelTransport(prepared.modelConfig, {
    runId: randomUUID(),
    attemptId: randomUUID(),
    operation: 'compact',
  });

  const controller = new AbortController();
  const effectiveSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(60_000)])
    : AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]);

  let summaryText = '';
  for await (const step of transport.model(
    {
      type: 'model',
      messages: [
        { role: 'system', content: COMPACT_SYSTEM_PROMPT },
        { role: 'user', content: transcriptLines.join('\n\n') },
      ],
      remaining_tokens: null,
      max_output_tokens: 1500,
    },
    [],
    effectiveSignal,
  )) {
    if (step.type === 'failed') {
      throw new ApplicationError(502, step.error.code || 'COMPACT_FAILED', '上下文压缩失败。');
    }
    if (step.type === 'complete' && typeof step.reply.message.content === 'string') {
      summaryText = step.reply.message.content.trim();
    }
  }
  if (!summaryText) {
    throw new ApplicationError(502, 'COMPACT_INVALID_RESPONSE', '模型未返回有效的压缩摘要。');
  }

  // Step 3: Commit summary under conversation lock, verifying no concurrent summary superseded us.
  const coveredMessageIds = prepared.summary?.messageIds.slice() ?? [];
  for (const message of prepared.prefix) coveredMessageIds.push(message.id);

  const saved = await withOwnerTransaction(pool, ownerId, async (client) => {
    if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) {
      throw forbidden('owner authorization revoked');
    }
    const conv = (
      await client.query<{ status: string }>(
        `SELECT status FROM conversations WHERE id = $1 AND owner_id = $2 FOR UPDATE`,
        [conversationId, ownerId],
      )
    ).rows[0];
    if (!conv || conv.status !== 'open') throw notFound('conversation unavailable');

    const active = await client.query(
      `SELECT 1 FROM agent_runs
        WHERE owner_id = $1 AND conversation_id = $2
          AND status IN ('running', 'paused', 'suspended_approval')
        LIMIT 1`,
      [ownerId, conversationId],
    );
    if (active.rowCount) throw stateConflict('conversation has an active Run');

    const latest = await readLatestSummary(client, ownerId, conversationId);
    if ((latest?.id ?? null) !== (prepared.summary?.id ?? null)) {
      throw stateConflict('conversation summary was concurrently updated');
    }

    return saveConversationSummary(client, {
      ownerId,
      conversationId,
      summaryText,
      coveredMessageIds,
    });
  });

  return {
    status: 'published',
    summary_id: saved.id,
    revision: saved.revision,
    covered_count: coveredMessageIds.length,
  };
}
