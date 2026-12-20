import type { Pool, PoolClient } from 'pg';
import { withOwnerRead } from '../../../db/transaction.js';
import type { ThreadEvent } from '@along/stream-protocol';
import { assertAccountMemoryForRun, verifyAccountMemoryForRun } from '../../memory/public.js';
import { ApplicationError } from '../../../platform/errors.js';
import {
  feishuBotDocxGrantSchema,
  loadFeishuBotDocxConfiguration,
  matchFeishuBotDocxGrant,
  readFeishuBotObservationKey,
} from '../../office-connectors/public.js';

type DisclosureSource = 'account_memory' | 'feishu_docx';

/** Pending events remain internal until an authorized sink accepts them. */
export async function stagePrivateDisclosure(
  client: PoolClient,
  event: ThreadEvent,
  source: DisclosureSource,
) {
  await client.query(
    `INSERT INTO feishu_pending_disclosures (run_id,event_seq,is_terminal,source_kind)
     VALUES ($1,$2,$3,$4)`,
    [event.payload.run_id, event.seq, event.type !== 'message.delta', source],
  );
}

export async function releasePrivateDisclosure(client: PoolClient, event: ThreadEvent) {
  await client.query('DELETE FROM feishu_pending_disclosures WHERE run_id=$1 AND event_seq=$2', [
    event.payload.run_id,
    event.seq,
  ]);
}

export async function releasePrivateDisclosures(
  client: PoolClient,
  runId: string,
  seqs: readonly number[],
) {
  if (seqs.length === 0) return;
  await client.query(
    'DELETE FROM feishu_pending_disclosures WHERE run_id=$1 AND event_seq = ANY($2::bigint[])',
    [runId, seqs],
  );
}

export async function hasPendingAccountMemoryDisclosures(
  pool: Pool,
  ownerId: string,
  runId: string,
  seqs: readonly number[],
): Promise<boolean> {
  if (seqs.length === 0) return false;
  return !!(
    await withOwnerRead(pool, ownerId, (client) =>
      client.query(
        `SELECT 1 FROM feishu_pending_disclosures p
       JOIN agent_runs r ON r.id=p.run_id
       WHERE p.run_id=$1 AND p.event_seq = ANY($2::bigint[]) AND r.owner_id=$3
         AND p.source_kind='account_memory'
       LIMIT 1`,
        [runId, seqs, ownerId],
      ),
    )
  ).rowCount;
}

export interface LockedPrivateDisclosure {
  event_seq: number;
  grant: unknown;
  source_kind: DisclosureSource;
}

export async function lockPendingPrivateDisclosures(
  client: PoolClient,
  ownerId: string,
  runId: string,
  seqs: readonly number[],
): Promise<Map<number, LockedPrivateDisclosure>> {
  const result = new Map<number, LockedPrivateDisclosure>();
  if (seqs.length === 0) return result;
  const { rows } = await client.query<{
    event_seq: string;
    grant: unknown;
    source_kind: DisclosureSource;
  }>(
    `SELECT p.event_seq::text AS event_seq, r.frozen_context->'feishuDocx' AS grant, p.source_kind
     FROM feishu_pending_disclosures p JOIN agent_runs r ON r.id=p.run_id
     WHERE p.run_id=$1 AND p.event_seq = ANY($2::bigint[]) AND r.owner_id=$3
     ORDER BY p.event_seq ASC
     FOR UPDATE OF p`,
    [runId, seqs, ownerId],
  );
  for (const row of rows) {
    const seq = Number(row.event_seq);
    result.set(seq, { event_seq: seq, grant: row.grant, source_kind: row.source_kind });
  }
  return result;
}

export async function evaluateLockedPrivateDisclosure(
  client: PoolClient,
  ownerId: string,
  sessionId: string | null | undefined,
  runId: string,
  pending: LockedPrivateDisclosure | undefined,
  memoryVerified: boolean,
  memo?: { accountMemory?: boolean; feishuDocx?: boolean },
): Promise<'public' | 'allowed' | 'withhold'> {
  if (!pending) return 'public';
  if (!sessionId) return 'withhold';
  if (pending.source_kind === 'account_memory') {
    if (!memoryVerified) return 'withhold';
    if (memo?.accountMemory !== undefined) return memo.accountMemory ? 'allowed' : 'withhold';
    try {
      const ok = await assertAccountMemoryForRun(client, { ownerId, runId });
      if (memo) memo.accountMemory = ok;
      return ok ? 'allowed' : 'withhold';
    } catch (error) {
      if (error instanceof ApplicationError) {
        if (memo) memo.accountMemory = false;
        return 'withhold';
      }
      throw error;
    }
  }
  if (pending.source_kind !== 'feishu_docx') return 'withhold';
  if (memo?.feishuDocx !== undefined) return memo.feishuDocx ? 'allowed' : 'withhold';
  const grant = feishuBotDocxGrantSchema.safeParse(pending.grant);
  const config = loadFeishuBotDocxConfiguration();
  const ok = !!(
    grant.success &&
    config &&
    readFeishuBotObservationKey(config) &&
    (await matchFeishuBotDocxGrant(client, config, { ownerId, sessionId }, grant.data))
  );
  if (memo) memo.feishuDocx = ok;
  return ok ? 'allowed' : 'withhold';
}

export async function hasPendingPrivateTerminal(client: PoolClient, runId: string) {
  return !!(
    await client.query(
      'SELECT 1 FROM feishu_pending_disclosures WHERE run_id=$1 AND is_terminal LIMIT 1',
      [runId],
    )
  ).rowCount;
}

export class PrivateDisclosureUnavailable extends ApplicationError {
  constructor(error: ApplicationError) {
    super(error.code, error.errorCode, error.message, error.details);
  }
}

/** Live source checks run outside the local handoff transaction. */
export async function verifyAccountMemoryDisclosure(pool: Pool, ownerId: string, runId: string) {
  try {
    return await verifyAccountMemoryForRun(pool, { ownerId, runId });
  } catch (error) {
    if (!(error instanceof ApplicationError)) throw error;
    // Leave the stream cursor before this event when the source cannot be checked yet.
    if (error.errorCode === 'NOT_READY') throw new PrivateDisclosureUnavailable(error);
    return false;
  }
}

export async function lockPendingPrivateDisclosure(
  client: PoolClient,
  ownerId: string,
  event: ThreadEvent,
) {
  const { rows } = await client.query<{ grant: unknown; source_kind: DisclosureSource }>(
    `SELECT r.frozen_context->'feishuDocx' AS grant,p.source_kind
     FROM feishu_pending_disclosures p JOIN agent_runs r ON r.id=p.run_id
     WHERE p.run_id=$1 AND p.event_seq=$2 AND r.owner_id=$3 FOR UPDATE OF p`,
    [event.payload.run_id, event.seq, ownerId],
  );
  return rows[0];
}

/** The pending row orders first delivery across inline and subscription sinks. */
export async function privateDisclosureAccess(
  client: PoolClient,
  ownerId: string,
  sessionId: string | null | undefined,
  event: ThreadEvent,
  memoryVerified: boolean,
): Promise<'public' | 'allowed' | 'withhold'> {
  const pending = await lockPendingPrivateDisclosure(client, ownerId, event);
  if (!pending) return 'public';
  if (!sessionId) return 'withhold';
  // The shared pending ledger tracks first delivery, not source authority. A memory
  // projection and the legacy Docx grant have mutually exclusive admission paths.
  if (pending.source_kind === 'account_memory') {
    if (!memoryVerified) return 'withhold';
    try {
      return (await assertAccountMemoryForRun(client, { ownerId, runId: event.payload.run_id }))
        ? 'allowed'
        : 'withhold';
    } catch (error) {
      if (error instanceof ApplicationError) return 'withhold';
      throw error;
    }
  }
  if (pending.source_kind !== 'feishu_docx') return 'withhold';
  const grant = feishuBotDocxGrantSchema.safeParse(pending.grant);
  const config = loadFeishuBotDocxConfiguration();
  return grant.success &&
    config &&
    readFeishuBotObservationKey(config) &&
    (await matchFeishuBotDocxGrant(client, config, { ownerId, sessionId }, grant.data))
    ? 'allowed'
    : 'withhold';
}
