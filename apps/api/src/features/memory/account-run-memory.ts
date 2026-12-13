import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../../db/transaction.js';
import { createOfficeLearning } from '../office-connectors/public.js';
import type { AccountInferenceBinding } from '../model-providers/public.js';
import { localOffice, type LocalOffice } from './account-evidence.js';
import {
  assertCurrentMemoryRows,
  memoryCandidates,
  selectionLimit,
  verifyCurrentMemoryRows,
  type SharedMemoryScope,
} from './account-recall.js';
import { destinationOf, type AccountMemoryRef } from './account-store.js';

type RunAddress = { ownerId: string; runId: string };
type FrozenMemory = {
  botId: string;
  binding: AccountInferenceBinding;
  bindingEpoch: string;
  refs: AccountMemoryRef[];
};

export async function freezeAccountMemoryForRun(
  client: PoolClient,
  input: RunAddress & SharedMemoryScope & { query: string },
  office: LocalOffice = localOffice,
) {
  if (!input.binding) return;
  const { rows, bindingEpoch } = await memoryCandidates(client, input, input.query, office);
  if (!bindingEpoch || !rows.length) return;
  const frozen: FrozenMemory = {
    botId: input.botId,
    binding: destinationOf(input.binding),
    bindingEpoch,
    refs: rows.slice(0, selectionLimit).map(({ id, revision }) => ({ id, revision })),
  };
  await client.query(
    `INSERT INTO account_memory_run_context(run_id,owner_id,refs) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,
    [input.runId, input.ownerId, frozen],
  );
}

async function readFrozen(client: PoolClient, { ownerId, runId }: RunAddress) {
  const { rows } = await client.query<{ refs: FrozenMemory }>(
    'SELECT refs FROM account_memory_run_context WHERE run_id=$1 AND owner_id=$2',
    [runId, ownerId],
  );
  return rows[0]?.refs ?? null;
}

export async function hasAccountMemoryForRun(client: PoolClient, { ownerId, runId }: RunAddress) {
  const { rowCount } = await client.query(
    'SELECT 1 FROM account_memory_run_context WHERE run_id=$1 AND owner_id=$2',
    [runId, ownerId],
  );
  return rowCount === 1;
}

export async function assertAccountMemoryForRun(
  client: PoolClient,
  address: RunAddress,
  office: LocalOffice = localOffice,
) {
  const frozen = await readFrozen(client, address);
  if (!frozen) return false;
  await assertCurrentMemoryRows(client, { ownerId: address.ownerId, ...frozen }, office);
  return true;
}

async function verifiedRunRows(
  pool: Pool,
  address: RunAddress,
  office = createOfficeLearning(pool),
) {
  const snapshot = await withTransaction(pool, async (client) => {
    const frozen = await readFrozen(client, address);
    if (!frozen) return null;
    const scope = { ownerId: address.ownerId, ...frozen };
    return { scope, rows: await assertCurrentMemoryRows(client, scope, office) };
  });
  if (!snapshot) return null;
  const rows = await verifyCurrentMemoryRows(pool, snapshot.scope, snapshot.rows, office);
  return { rows, refs: snapshot.scope.refs };
}

/** Used before first delivery; the caller repeats the local checks under its handoff locks. */
export async function verifyAccountMemoryForRun(pool: Pool, address: RunAddress) {
  return (await verifiedRunRows(pool, address)) !== null;
}

export async function readAccountMemoryForRun(
  pool: Pool,
  address: RunAddress,
  office = createOfficeLearning(pool),
) {
  const verified = await verifiedRunRows(pool, address, office);
  if (!verified) return null;
  const { rows, refs } = verified;
  return {
    text: JSON.stringify(
      rows.map(({ category, title, summary, scope }) => ({ category, title, summary, scope })),
    ),
    refs,
  };
}
