import {
  HarnessR3ContextSchema,
  HarnessR3SnapshotSchema,
  type HarnessR3Context,
  type HarnessR3Snapshot,
} from '../../../platform/harness-contracts';
import type { PoolClient } from 'pg';
import { ApplicationError, stateConflict } from '../../../platform/errors.js';
import { canonicalJson } from '../../../platform/canonical-json.js';
import { assertCompactEligibility } from './compact-operations.js';
import type { CompactBinding } from './compact-eligibility.js';
import { validateCompactSources } from './compact-sources.js';
import { decodeRunSnapshot } from '../run/snapshot-storage.js';
import { readR3Context, readR3ControlContext } from './r3-context.js';

type SnapshotBinding = {
  ownerId: string;
  conversationId: string;
  runId: string;
  userMessageId: string | null;
};

const routingIdentity = (value: unknown) =>
  canonicalJson(value, 'routing identity requires finite JSON');

function chargeCompactUsage(
  before: HarnessR3Snapshot['usage'],
  receipt: { call_started: boolean; usage_tokens: string | null },
): HarnessR3Snapshot['usage'] {
  const charged = receipt.usage_tokens === null ? null : Number(receipt.usage_tokens);
  if (charged !== null && (!Number.isSafeInteger(charged) || charged < 0))
    throw stateConflict('invalid compact usage');
  if (!receipt.call_started) return before;
  return {
    iterations: before.iterations + 1,
    tokens: before.tokens === null || charged === null ? null : before.tokens + charged,
  };
}

/** Validate a v4 snapshot against the original admission and immutable source
 * facts; schema validation alone cannot authorize a claimed context. */
export async function validateR3SnapshotContext(
  client: PoolClient,
  binding: SnapshotBinding,
  snapshot: HarnessR3Snapshot,
  options?: { inspectOnly?: true },
): Promise<HarnessR3Context> {
  const admission =
    binding.userMessageId === null
      ? await readR3ControlContext(client, binding)
      : await readR3Context(client, { ...binding, userMessageId: binding.userMessageId });
  await validateContextAgainstAdmission(client, binding, snapshot, admission, options);
  return admission;
}

async function validateContextAgainstAdmission(
  client: PoolClient,
  binding: SnapshotBinding,
  snapshot: HarnessR3Snapshot,
  admission: HarnessR3Context,
  options?: { inspectOnly?: true },
): Promise<void> {
  const initial = admission.summary
    ? { id: admission.summary.id, revision: admission.summary.revision }
    : null;
  if (
    routingIdentity(snapshot.original_manifest) !== routingIdentity(admission.manifest) ||
    routingIdentity(snapshot.original_summary) !== routingIdentity(initial) ||
    routingIdentity(snapshot.context.input) !== routingIdentity(admission.input)
  )
    throw stateConflict('snapshot admission binding conflict');
  const messages = snapshot.context.messages;
  const rows = (
    await client.query<{ id: string; role: string; content: string }>(
      `SELECT m.id,m.role,m.content FROM unnest($3::uuid[]) WITH ORDINALITY ids(id,n)
     JOIN messages m ON m.id=ids.id AND m.owner_id=$1 AND m.conversation_id=$2
     WHERE m.role IN ('user','assistant') AND m.source_run_id IS NULL ORDER BY ids.n${options?.inspectOnly ? '' : ' FOR SHARE OF m'}`,
      [binding.ownerId, binding.conversationId, messages.map((message) => message.message_id)],
    )
  ).rows;
  if (
    rows.length !== messages.length ||
    rows.some(
      (row, i) =>
        row.id !== messages[i]!.message_id ||
        row.role !== messages[i]!.role ||
        row.content !== messages[i]!.content,
    )
  )
    throw stateConflict('snapshot original message conflict');
  const summary = snapshot.context.summary;
  if (summary) {
    const stored = (
      await client.query<{ text: string; revision: string; run_id: string }>(
        `SELECT payload->>'summary_text' AS text, revision::text, run_id
           FROM conversation_compactions
          WHERE id=$1 AND owner_id=$2 AND conversation_id=$3 AND kind='summary'`,
        [summary.id, binding.ownerId, binding.conversationId],
      )
    ).rows[0];
    if (
      !stored ||
      stored.text !== summary.text ||
      stored.revision !== summary.revision ||
      (summary.id !== admission.summary?.id && stored.run_id !== binding.runId)
    )
      throw stateConflict('snapshot summary binding conflict');
    if (summary.id !== admission.summary?.id) {
      const chain = (
        await client.query<{
          id: string;
          previous_summary_id: string | null;
          run_id: string;
          published: boolean;
        }>(
          `WITH RECURSIVE chain AS (
           SELECT s.id,s.previous_summary_id,s.run_id,ARRAY[s.id] AS visited,1 AS depth
           FROM conversation_compactions s
           WHERE s.id=$1 AND s.owner_id=$2 AND s.conversation_id=$3 AND s.kind='summary'
           UNION ALL
           SELECT s.id,s.previous_summary_id,s.run_id,c.visited||s.id,c.depth+1
           FROM chain c JOIN conversation_compactions s ON s.id=c.previous_summary_id AND s.kind='summary'
           WHERE s.owner_id=$2 AND s.conversation_id=$3 AND s.id IS DISTINCT FROM $4::uuid
             AND NOT s.id=ANY(c.visited) AND c.depth<4096
         ) SELECT c.id,c.previous_summary_id,c.run_id,
           EXISTS(SELECT 1 FROM conversation_compactions o WHERE o.kind='operation' AND o.summary_id=c.id AND o.status='published'
             AND o.owner_id=$2 AND o.conversation_id=$3 AND o.run_id=$5) AS published
           FROM chain c ORDER BY c.depth`,
          [
            summary.id,
            binding.ownerId,
            binding.conversationId,
            admission.summary?.id ?? null,
            binding.runId,
          ],
        )
      ).rows;
      if (
        !chain.length ||
        chain.some((link) => link.run_id !== binding.runId || !link.published) ||
        chain[chain.length - 1]!.previous_summary_id !== (admission.summary?.id ?? null)
      )
        throw stateConflict('snapshot summary chain conflict');
    }
    const ids =
      (
        await client.query<{ covered_message_ids: string[] }>(
          "SELECT covered_message_ids FROM conversation_compactions WHERE id=$1 AND kind='summary'",
          [summary.id],
        )
      ).rows[0]?.covered_message_ids ?? [];
    if (
      ids.length !== summary.message_ids.length ||
      ids.some((id, i) => id !== summary.message_ids[i])
    )
      throw stateConflict('snapshot summary coverage conflict');
    await validateCompactSources(client, {
      ownerId: binding.ownerId,
      conversationId: binding.conversationId,
      summaryId: summary.id,
      messageIds: ids,
    });
  } else if (admission.summary) {
    throw stateConflict('snapshot omits original summary');
  }
}

/** Verify the immutable continuation receipt again when the successor opens;
 * it must differ from the pause only by the ledger's exact cumulative usage. */
export async function readConsumedCompactContinuation(
  client: PoolClient,
  binding: {
    ownerId: string;
    conversationId: string;
    runId: string;
    attemptId: string;
    userMessageId: string | null;
  },
): Promise<{ snapshot: HarnessR3Snapshot; context: HarnessR3Context }> {
  const row = (
    await client.query<{
      pause_id: string;
      pause_attempt_id: string;
      pause_snapshot: unknown;
      snapshot: unknown;
      context: unknown;
      status: string;
      purpose: string;
      call_started: boolean;
      usage_recorded: boolean;
      usage_tokens: string | null;
      summary_id: string | null;
    }>(
      `SELECT p.id AS pause_id,p.attempt_id AS pause_attempt_id,p.snapshot AS pause_snapshot,
             p.purpose,
             o.payload->'continuation_snapshot' AS snapshot,
             o.payload->'continuation_context' AS context,
             o.status,
             COALESCE((o.payload->>'call_started')::boolean,false) AS call_started,
             COALESCE((o.payload->>'usage_recorded')::boolean,false) AS usage_recorded,
             o.payload->>'usage_tokens' AS usage_tokens,
             o.summary_id
      FROM idempotency_keys r JOIN harness_pauses p ON p.id=(r.payload->>'pause_id')::uuid
      JOIN conversation_compactions o ON o.kind='operation' AND o.pause_id=p.id
        AND o.continuation_attempt_id=(r.payload->>'attempt_id')::uuid
      WHERE r.scope='harness_pause_resume' AND (r.payload->>'attempt_id')=$1::text AND r.owner_id=$2
        AND (r.payload->>'run_id')=($3::uuid)::text AND (r.payload->>'source')='runtime'
        AND p.owner_id=$2 AND p.conversation_id=$4 AND p.run_id=$3 AND p.state='consumed'`,
      [binding.attemptId, binding.ownerId, binding.runId, binding.conversationId],
    )
  ).rows[0];
  if (
    !row ||
    !['published', 'failed'].includes(row.status) ||
    (row.purpose === 'automatic_compact' && row.status === 'failed') ||
    (binding.userMessageId === null && row.status !== 'published') ||
    (row.call_started && !row.usage_recorded)
  )
    throw stateConflict('compact continuation receipt unavailable');
  const pauseBinding = { ...binding, id: row.pause_id };
  const original = HarnessR3SnapshotSchema.parse(
    await decodeRunSnapshot(
      client,
      {
        ...pauseBinding,
        kind: 'pause',
        attemptId: row.pause_attempt_id,
      },
      row.pause_snapshot,
    ),
  );
  const snapshot = HarnessR3SnapshotSchema.parse(
    await decodeRunSnapshot(
      client,
      {
        ...pauseBinding,
        kind: 'compact-snapshot',
      },
      row.snapshot,
    ),
  );
  const context = HarnessR3ContextSchema.parse(
    await decodeRunSnapshot(
      client,
      {
        ...pauseBinding,
        kind: 'compact-context',
      },
      row.context,
    ),
  );
  const expected = { ...original, usage: chargeCompactUsage(original.usage, row) };
  if (
    routingIdentity(snapshot) !== routingIdentity(expected) ||
    (row.status === 'published'
      ? context.summary?.id !== row.summary_id
      : routingIdentity(context) !== routingIdentity(original.context))
  )
    throw stateConflict('compact continuation receipt conflict');
  const admission = await validateR3SnapshotContext(client, binding, snapshot);
  if (row.status === 'published')
    await validateContextAgainstAdmission(client, binding, { ...snapshot, context }, admission);
  return { snapshot, context };
}

/** Reconstruct a continuation only from the locked pause, immutable admission
 * and published facts. Caller owns the transaction and must recheck lifecycle,
 * grants and final request capacity in guard before consuming the pause. */
export async function readCompactContinuation(
  client: PoolClient,
  binding: CompactBinding,
  userMessageId: string | null,
  budget: { maxIterations: number; maxTokens: number },
  guard: (client: PoolClient) => Promise<void>,
): Promise<{ snapshot: HarnessR3Snapshot; context: HarnessR3Context }> {
  await assertCompactEligibility(client, binding, guard);
  const row = (
    await client.query<{
      snapshot: unknown;
      status: string;
      purpose: string;
      summary_id: string | null;
      call_started: boolean;
      usage_recorded: boolean;
      usage_tokens: string | null;
      candidate_status: string;
    }>(
      `SELECT p.snapshot,p.purpose,o.status,o.summary_id,
              COALESCE((o.payload->>'call_started')::boolean,false) AS call_started,
              COALESCE((o.payload->>'usage_recorded')::boolean,false) AS usage_recorded,
              o.payload->>'usage_tokens' AS usage_tokens,
              o.payload->>'candidate_status' AS candidate_status
       FROM harness_pauses p JOIN conversation_compactions o ON o.kind='operation' AND o.pause_id=p.id
       WHERE p.id=$1 AND p.owner_id=$2 AND p.conversation_id=$3 AND p.run_id=$4 AND p.attempt_id=$5
       FOR UPDATE OF o`,
      [binding.pauseId, binding.ownerId, binding.conversationId, binding.runId, binding.attemptId],
    )
  ).rows[0];
  if (
    !row ||
    !['published', 'failed'].includes(row.status) ||
    (userMessageId === null && row.status !== 'published') ||
    // A failed automatic operation has no measured proof that the original
    // candidate still meets every continuation gate. Never silently fall back.
    (row.purpose === 'automatic_compact' && row.status === 'failed') ||
    (row.call_started && !row.usage_recorded) ||
    (row.status === 'published' && !['saved', 'failed'].includes(row.candidate_status))
  )
    throw stateConflict('compact operation is not ready to continue');
  const snapshot = HarnessR3SnapshotSchema.parse(
    await decodeRunSnapshot(
      client,
      {
        ...binding,
        kind: 'pause',
        id: binding.pauseId,
      },
      row.snapshot,
    ),
  );
  if (snapshot.waiting) throw stateConflict('compact cannot consume approval waiting');
  const admission = await validateR3SnapshotContext(
    client,
    { ...binding, userMessageId },
    snapshot,
  );
  const usage = chargeCompactUsage(snapshot.usage, row);
  const { iterations, tokens } = usage;
  if (!Number.isSafeInteger(iterations) || (tokens !== null && !Number.isSafeInteger(tokens)))
    throw stateConflict('compact cumulative usage overflow');
  if (iterations >= budget.maxIterations || (tokens !== null && tokens >= budget.maxTokens))
    throw new ApplicationError(429, 'BUDGET_EXCEEDED', '原运行预算已用完，不能继续。');
  let context = snapshot.context;
  if (row.status === 'published') {
    if (!row.summary_id) throw stateConflict('published compact summary missing');
    const summary = (
      await client.query<{
        id: string;
        revision: string;
        text: string;
        covered_message_ids: string[];
      }>(
        `SELECT id, revision::text, payload->>'summary_text' AS text, covered_message_ids
           FROM conversation_compactions
          WHERE id=$1 AND owner_id=$2 AND conversation_id=$3 AND kind='summary'
            AND freeze_id=(SELECT freeze_id FROM conversation_compactions WHERE kind='operation' AND pause_id=$4)`,
        [row.summary_id, binding.ownerId, binding.conversationId, binding.pauseId],
      )
    ).rows[0];
    if (!summary) throw stateConflict('published compact summary unavailable');
    const ids = summary.covered_message_ids ?? [];
    await validateCompactSources(client, {
      ownerId: binding.ownerId,
      conversationId: binding.conversationId,
      summaryId: summary.id,
      messageIds: ids,
    });
    const coverage = new Set(ids);
    const expected = admission.manifest.message_ids.filter((id) => coverage.has(id));
    if (
      expected.length !== ids.length ||
      expected.some((id, i) => id !== ids[i]) ||
      snapshot.context.summary?.message_ids.some((id) => !coverage.has(id))
    )
      throw stateConflict('compact continuation coverage conflict');
    context = HarnessR3ContextSchema.parse({
      ...snapshot.context,
      summary: { id: summary.id, revision: summary.revision, text: summary.text, message_ids: ids },
      messages: snapshot.context.messages.filter((message) => !coverage.has(message.message_id)),
    });
  }
  return {
    snapshot: HarnessR3SnapshotSchema.parse({ ...snapshot, usage }),
    context,
  };
}
