import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { stateConflict } from '../../../platform/errors.js';
import { isActiveOwner } from '../../identity/public.js';
import { lockRun } from '../run/repository.js';
import { isServerOwnedLifecycle } from '../run/execution-profile.js';
import type { CompactBinding } from './compact-eligibility.js';

export async function insertCompactPause(
  client: PoolClient,
  { pauseId, ownerId, conversationId, runId, attemptId }: CompactBinding,
  purpose: 'manual_compact' | 'automatic_compact',
  key?: string,
): Promise<boolean> {
  const inserted = await client.query(
    `INSERT INTO harness_pauses(id,owner_id,conversation_id,run_id,attempt_id,idempotency_key,reason,purpose,resume_source,state)
     VALUES($1,$2,$3,$4,$5,$6,'runtime',$7,'runtime','pending')
     ${key === undefined ? '' : 'ON CONFLICT (owner_id,idempotency_key) DO NOTHING'}`,
    [pauseId, ownerId, conversationId, runId, attemptId, key ?? randomUUID(), purpose],
  );
  if (!inserted.rowCount) return false;
  await client.query(
    `INSERT INTO conversation_compactions(owner_id,conversation_id,kind,run_id,attempt_id,pause_id,status,payload)
     VALUES($2,$3,'operation',$4,$5,$1,'pending',
       '{"call_started":false,"usage_recorded":false,"usage_tokens":null,"error_code":null,"candidate_status":"pending","candidate_error_code":null,"candidate_saved_count":0,"candidate_failed_count":0}'::jsonb)`,
    [pauseId, ownerId, conversationId, runId, attemptId],
  );
  return true;
}

/** All functions use a caller-owned short transaction. No model I/O is allowed
 * while holding these locks. Cancellation takes the same attempt -> Run -> pause
 * -> operation locks. The guard must recheck current grants and lifecycle. */
export async function assertCompactEligibility(
  client: PoolClient,
  binding: CompactBinding,
  guard: (client: PoolClient) => Promise<void>,
): Promise<void> {
  const locked = await lockRun(client, binding, false, false);
  if (
    locked.run.status !== 'paused' ||
    locked.attempt.status !== 'done' ||
    !(await isActiveOwner(client, binding.ownerId, { lock: 'share' }))
  )
    throw stateConflict('compact Run is not eligible');
  if (isServerOwnedLifecycle(locked.run.frozen_context?.execution_lifecycle)) {
    if (!binding.ownership) throw stateConflict('Run ownership required');
    await binding.ownership.assert(client, binding.runId, binding.attemptId);
  }
  const pause = await client.query(
    `SELECT 1 FROM harness_pauses WHERE id=$1 AND owner_id=$2 AND conversation_id=$3
     AND run_id=$4 AND attempt_id=$5 AND state='paused' AND reason='runtime'
     AND purpose IN ('manual_compact','automatic_compact') AND resume_source='runtime' FOR UPDATE`,
    [binding.pauseId, binding.ownerId, binding.conversationId, binding.runId, binding.attemptId],
  );
  if (!pause.rowCount) throw stateConflict('compact pause unavailable');
  await guard(client);
}

/** Reserve exactly one iteration before external model I/O. A crash after this
 * commit leaves a conservatively charged call with unknown token usage. The guard
 * must validate the frozen budget, capacity and model binding for this call. */
export async function beginCompactCall(
  client: PoolClient,
  binding: CompactBinding,
  freezeId: string,
  guard: (client: PoolClient) => Promise<void>,
): Promise<void> {
  await assertCompactEligibility(client, binding, guard);
  const result = await client.query(
    `UPDATE conversation_compactions o
        SET status='running', freeze_id=$6,
            payload = o.payload || '{"call_started":true}'::jsonb,
            updated_at=now()
      WHERE o.kind='operation' AND o.pause_id=$1 AND o.owner_id=$2 AND o.conversation_id=$3
        AND o.run_id=$4 AND o.attempt_id=$5
        AND o.status='pending' AND NOT COALESCE((o.payload->>'call_started')::boolean, false)
        AND EXISTS (SELECT 1 FROM conversation_compactions f
          WHERE f.id=$6 AND f.kind='freeze' AND f.pause_id=o.pause_id
            AND f.owner_id=o.owner_id AND f.conversation_id=o.conversation_id
            AND f.run_id=o.run_id AND f.attempt_id=o.attempt_id)`,
    [
      binding.pauseId,
      binding.ownerId,
      binding.conversationId,
      binding.runId,
      binding.attemptId,
      freezeId,
    ],
  );
  if (!result.rowCount) throw stateConflict('compact call already started or freeze unavailable');
}

async function lockCompactAccounting(client: PoolClient, binding: CompactBinding): Promise<void> {
  const { attemptId, ownerId, runId, conversationId, pauseId } = binding;
  const attempt = await client.query(
    'SELECT 1 FROM run_attempts WHERE id=$1 AND owner_id=$2 AND run_id=$3 FOR UPDATE',
    [attemptId, ownerId, runId],
  );
  const run = await client.query(
    'SELECT 1 FROM agent_runs WHERE id=$1 AND owner_id=$2 AND conversation_id=$3 FOR UPDATE',
    [runId, ownerId, conversationId],
  );
  if (!attempt.rowCount || !run.rowCount)
    throw stateConflict('compact accounting binding unavailable');
  await client.query('SELECT 1 FROM harness_pauses WHERE id=$1 FOR UPDATE', [pauseId]);
}

/** Account for a reserved call even after cancellation or loss of eligibility.
 * Lock the original attempt and Run, but do not require it still be latest: a
 * late provider result must never be silently dropped. Null is unknown, not zero. */
export async function recordCompactUsage(
  client: PoolClient,
  binding: CompactBinding,
  tokens: number | null,
): Promise<void> {
  if (tokens !== null && (!Number.isSafeInteger(tokens) || tokens < 0))
    throw stateConflict('invalid compact usage');
  await lockCompactAccounting(client, binding);
  const operation = (
    await client.query<{
      call_started: boolean;
      usage_recorded: boolean;
      usage_tokens: string | null;
    }>(
      `SELECT COALESCE((payload->>'call_started')::boolean,false) AS call_started,
              COALESCE((payload->>'usage_recorded')::boolean,false) AS usage_recorded,
              payload->>'usage_tokens' AS usage_tokens
         FROM conversation_compactions
        WHERE kind='operation' AND pause_id=$1 AND owner_id=$2 AND conversation_id=$3 AND run_id=$4 AND attempt_id=$5
        FOR UPDATE`,
      [binding.pauseId, binding.ownerId, binding.conversationId, binding.runId, binding.attemptId],
    )
  ).rows[0];
  if (!operation?.call_started) throw stateConflict('compact call was not reserved');
  if (operation.usage_recorded) {
    if (operation.usage_tokens !== (tokens === null ? null : String(tokens)))
      throw stateConflict('compact usage already recorded differently');
    return;
  }
  await client.query(
    `UPDATE conversation_compactions
        SET payload = payload || jsonb_build_object('usage_recorded', true, 'usage_tokens', $2::bigint),
            updated_at=now()
      WHERE kind='operation' AND pause_id=$1`,
    [binding.pauseId, tokens],
  );
}

/** Record failure even if authorization was revoked, without replacing cancellation. */
export async function failCompact(
  client: PoolClient,
  binding: CompactBinding,
  code: string,
): Promise<void> {
  if (!code || code.length > 128) throw stateConflict('invalid compact failure');
  await lockCompactAccounting(client, binding);
  const result = await client.query(
    `UPDATE conversation_compactions
        SET status='failed',
            payload = payload || jsonb_build_object('error_code', $6::text),
            updated_at=now()
      WHERE kind='operation' AND pause_id=$1 AND owner_id=$2 AND conversation_id=$3 AND run_id=$4 AND attempt_id=$5
        AND status IN ('pending','running')
        AND (NOT COALESCE((payload->>'call_started')::boolean,false)
             OR COALESCE((payload->>'usage_recorded')::boolean,false))`,
    [
      binding.pauseId,
      binding.ownerId,
      binding.conversationId,
      binding.runId,
      binding.attemptId,
      code,
    ],
  );
  if (!result.rowCount) throw stateConflict('compact operation cannot fail');
}

/** Called in the same transaction as publishCompact; its CAS and source checks
 * must complete before this state change, and rollback includes both writes. */
export async function markCompactPublished(
  client: PoolClient,
  binding: CompactBinding,
  freezeId: string,
  summaryId: string,
  guard: (client: PoolClient) => Promise<void>,
): Promise<void> {
  await assertCompactEligibility(client, binding, guard);
  const result = await client.query(
    `UPDATE conversation_compactions o SET status='published', summary_id=$7, updated_at=now()
      WHERE o.kind='operation' AND o.pause_id=$1 AND o.owner_id=$2 AND o.conversation_id=$3
        AND o.run_id=$4 AND o.attempt_id=$5 AND o.freeze_id=$6 AND o.status='running'
        AND COALESCE((o.payload->>'call_started')::boolean,false)
        AND COALESCE((o.payload->>'usage_recorded')::boolean,false)
        AND EXISTS (SELECT 1 FROM conversation_compactions s
          WHERE s.id=$7 AND s.kind='summary' AND s.freeze_id=o.freeze_id
            AND s.owner_id=o.owner_id AND s.conversation_id=o.conversation_id)`,
    [
      binding.pauseId,
      binding.ownerId,
      binding.conversationId,
      binding.runId,
      binding.attemptId,
      freezeId,
      summaryId,
    ],
  );
  if (!result.rowCount) throw stateConflict('compact operation cannot publish');
}

/** Candidate writes and this receipt belong to the same transaction; source
 * validation and every actual memory insert must have completed first. */
export async function finishCompactCandidates(
  client: PoolClient,
  binding: CompactBinding,
  summaryId: string,
  result: { saved: number; failed: number; errorCode?: string },
  guard: (client: PoolClient) => Promise<void>,
): Promise<void> {
  if (
    !Number.isSafeInteger(result.saved) ||
    result.saved < 0 ||
    !Number.isSafeInteger(result.failed) ||
    result.failed < 0 ||
    (result.failed > 0 && (!result.errorCode || result.errorCode.length > 128)) ||
    (result.failed === 0 && result.errorCode !== undefined)
  )
    throw stateConflict('invalid compact candidate receipt');
  await assertCompactEligibility(client, binding, guard);
  const updated = await client.query(
    `UPDATE conversation_compactions
        SET payload = payload || jsonb_build_object(
              'candidate_status', $7::text,
              'candidate_error_code', $8::text,
              'candidate_saved_count', $9::int,
              'candidate_failed_count', $10::int
            ),
            updated_at=now()
      WHERE kind='operation' AND pause_id=$1 AND owner_id=$2 AND conversation_id=$3 AND run_id=$4
        AND attempt_id=$5 AND summary_id=$6 AND status='published'
        AND (payload->>'candidate_status')='pending'`,
    [
      binding.pauseId,
      binding.ownerId,
      binding.conversationId,
      binding.runId,
      binding.attemptId,
      summaryId,
      result.failed ? 'failed' : 'saved',
      result.errorCode ?? null,
      result.saved,
      result.failed,
    ],
  );
  if (!updated.rowCount) throw stateConflict('compact candidate receipt unavailable');
}

/** A candidate transaction may fail after summary publication. Persist that
 * failure without requiring still-active authorization; cancellation wins. */
export async function failCompactCandidates(
  client: PoolClient,
  binding: CompactBinding,
  summaryId: string,
  code: string,
): Promise<boolean> {
  if (!code || code.length > 128) throw stateConflict('invalid compact candidate failure');
  await lockCompactAccounting(client, binding);
  const result = await client.query(
    `UPDATE conversation_compactions
        SET payload = payload || jsonb_build_object(
              'candidate_status', 'failed',
              'candidate_error_code', $7::text,
              'candidate_failed_count', 1
            ),
            updated_at=now()
      WHERE kind='operation' AND pause_id=$1 AND owner_id=$2 AND conversation_id=$3 AND run_id=$4
        AND attempt_id=$5 AND summary_id=$6 AND status='published'
        AND (payload->>'candidate_status')='pending'`,
    [
      binding.pauseId,
      binding.ownerId,
      binding.conversationId,
      binding.runId,
      binding.attemptId,
      summaryId,
      code,
    ],
  );
  return !!result.rowCount;
}
