import type { Pool, PoolClient } from 'pg';
import { withOwnerTransaction } from '../../db/transaction.js';
import { createOfficeLearning } from '../office-connectors/public.js';
import type { AccountInferenceBinding } from '../model-providers/public.js';
import { localOffice, type LocalOffice } from './account-evidence.js';
import {
  assertCurrentMemoryRows,
  memoryCandidates,
  verifyCurrentMemoryRows,
  type SharedMemoryScope,
} from './account-recall.js';
import {
  destinationOf,
  type AccountMemoryDisclosureScope,
  type AccountMemoryRef,
} from './account-store.js';
import { RUN_MEMORY_FREEZE_LIMIT, RUN_RECENT_BACKGROUND_LIMIT } from './budget.js';

type RunAddress = { ownerId: string; runId: string };
type FrozenMemory = {
  botId: string;
  binding: AccountInferenceBinding;
  bindingEpoch: string;
  refs: AccountMemoryRef[];
  /** Number of leading entries in `refs` that came from direct lexical matches; the remainder are recent background context. */
  matchedCount?: number;
  /** Omitted in pre-Phase-2A rows; always fail-closed to 'private_readonly'. */
  disclosureScope?: AccountMemoryDisclosureScope;
};

const runSelectionLimit = RUN_MEMORY_FREEZE_LIMIT;

// Only pull recent general memories as fallback when the user is actually referencing
// themselves, their context, or stored memories; unrelated knowledge questions should
// not drag in irrelevant personal notes or trigger extra remote source verification.
const PERSONAL_CONTEXT_HINT =
  /(?:共享记忆|长期记忆|记忆|记得我|记住我|你对我|对我|关于我|认识|了解我|我的|我是|我在|我有|我之前|我最近|偏好|习惯|背景|职责|资料|项目|安排|计划|\b(?:my|me|about me|remember|memory|profile|background)\b)/i;

export async function freezeAccountMemoryForRun(
  client: PoolClient,
  input: RunAddress &
    SharedMemoryScope & {
      query: string;
      disclosureScope?: AccountMemoryDisclosureScope;
    },
  office: LocalOffice = localOffice,
) {
  if (!input.binding) return;
  const scopeFilter = input.disclosureScope;
  const matched = await memoryCandidates(
    client,
    input,
    input.query,
    office,
    scopeFilter ? { disclosureScope: scopeFilter } : undefined,
  );
  if (!matched.bindingEpoch) return;
  const combined = [...matched.rows];
  const matchedCount = Math.min(combined.length, runSelectionLimit);
  if (combined.length < RUN_RECENT_BACKGROUND_LIMIT && PERSONAL_CONTEXT_HINT.test(input.query)) {
    const recent = await memoryCandidates(
      client,
      input,
      undefined,
      office,
      scopeFilter ? { disclosureScope: scopeFilter } : undefined,
    );
    const seen = new Set(combined.map((row) => row.id));
    for (const row of recent.rows) {
      if (combined.length >= RUN_RECENT_BACKGROUND_LIMIT) break;
      if (!seen.has(row.id)) {
        seen.add(row.id);
        combined.push(row);
      }
    }
  }
  if (!combined.length) return;
  const frozen: FrozenMemory = {
    botId: input.botId,
    binding: destinationOf(input.binding),
    bindingEpoch: matched.bindingEpoch,
    refs: combined.slice(0, runSelectionLimit).map(({ id, revision }) => ({ id, revision })),
    matchedCount,
    ...(scopeFilter ? { disclosureScope: scopeFilter } : {}),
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

export async function assertAccountMemoryScopeForRun(
  client: PoolClient,
  address: RunAddress,
  office: LocalOffice = localOffice,
): Promise<AccountMemoryDisclosureScope | null> {
  const frozen = await readFrozen(client, address);
  if (!frozen) return null;
  const disclosureScope: AccountMemoryDisclosureScope =
    frozen.disclosureScope ?? 'private_readonly';
  await assertCurrentMemoryRows(
    client,
    {
      ownerId: address.ownerId,
      ...frozen,
      ...(disclosureScope === 'work_preference'
        ? { requiredDisclosureScope: 'work_preference' as const }
        : {}),
    },
    office,
  );
  return disclosureScope;
}

export async function assertAccountMemoryForRun(
  client: PoolClient,
  address: RunAddress,
  office: LocalOffice = localOffice,
) {
  return (await assertAccountMemoryScopeForRun(client, address, office)) !== null;
}

async function verifiedRunRows(
  pool: Pool,
  address: RunAddress,
  office = createOfficeLearning(pool),
) {
  const snapshot = await withOwnerTransaction(pool, address.ownerId, async (client) => {
    const frozen = await readFrozen(client, address);
    if (!frozen) return null;
    const disclosureScope: AccountMemoryDisclosureScope =
      frozen.disclosureScope ?? 'private_readonly';
    const scope = {
      ownerId: address.ownerId,
      ...frozen,
      ...(disclosureScope === 'work_preference'
        ? { requiredDisclosureScope: 'work_preference' as const }
        : {}),
    };
    return {
      scope,
      disclosureScope,
      matchedCount: frozen.matchedCount ?? frozen.refs.length,
      rows: await assertCurrentMemoryRows(client, scope, office),
    };
  });
  if (!snapshot) return null;
  const rows = await verifyCurrentMemoryRows(pool, snapshot.scope, snapshot.rows, office);
  return {
    rows,
    refs: snapshot.scope.refs,
    matchedCount: snapshot.matchedCount,
    disclosureScope: snapshot.disclosureScope,
  };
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
  const { rows, refs, matchedCount, disclosureScope } = verified;
  const project = (list: typeof rows) =>
    JSON.stringify(
      list.map(({ category, title, summary, scope }) => ({ category, title, summary, scope })),
    );
  const matchedRows = rows.slice(0, matchedCount);
  const backgroundRows = rows.slice(matchedCount);
  return {
    text: project(matchedRows),
    backgroundText: backgroundRows.length > 0 ? project(backgroundRows) : null,
    refs,
    disclosureScope,
  };
}
