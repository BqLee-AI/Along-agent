import type { Pool, PoolClient } from 'pg';
import { withOwnerTransaction } from '../../db/transaction.js';
import { stateConflict } from '../../platform/errors.js';
import { createOfficeLearning } from '../office-connectors/public.js';
import type { AccountInferenceBinding } from '../model-providers/public.js';
import {
  eligibleLocalEvidence,
  localOffice,
  type LocalOffice,
  type RecallOffice,
} from './account-evidence.js';
import {
  assertCurrentMemoryRows,
  currentRows,
  memoryCandidates,
  resolveBotMemoryScope,
  verifyCurrentMemoryRows,
  type SharedMemoryScope,
} from './account-recall.js';
import {
  destinationOf,
  type AccountMemoryDisclosureScope,
  type AccountMemoryRef,
} from './account-store.js';
import {
  RUN_MEMORY_CATALOG_LIMIT,
  RUN_MEMORY_FREEZE_LIMIT,
  RUN_RECENT_BACKGROUND_LIMIT,
} from './budget.js';

type RunAddress = { ownerId: string; runId: string };
type FrozenMemory = {
  botId: string;
  binding: AccountInferenceBinding;
  bindingEpoch: string;
  refs: AccountMemoryRef[];
  /** Number of leading entries in `refs` that came from direct lexical matches; the remainder are recent background context. */
  matchedCount?: number;
  /** Compact local-only topic directory refs (category/title/scope only) for catalog-guided recall. */
  catalogRefs?: AccountMemoryRef[];
  /** Omitted in pre-Phase-2A rows; always fail-closed to 'private_readonly'. */
  disclosureScope?: AccountMemoryDisclosureScope;
};

const runSelectionLimit = RUN_MEMORY_FREEZE_LIMIT;

// Only pull recent general memories as fallback when the user is explicitly referencing
// themselves, their personal preferences, direct profile/priority questions, or stored
// memories; standalone technical nouns like "memory fragmentation", "Spring profile", or
// "PostgreSQL 查询计划" must NOT trigger spurious personal memory freezing or catalog attachment.
const PERSONAL_CONTEXT_HINT =
  /(?:共享记忆|长期记忆|记得我|记住我|认识我|知道我|你对我|对我|关于我|了解我|我的|我是|我在|我有|我之前|我最近|我平时|偏好|习惯|(?:今天|今日|本周|近期|手头)(?:的)?(?:最重要的?|最关键的?|核心的?)?(?:三件事|几件事|重点|优先级|事项|计划|安排)|\b(?:my|me|about me|remember me|know about me|my memory|my profile|my background)\b)/i;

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
  const personalHint = PERSONAL_CONTEXT_HINT.test(input.query);
  let recentRows: typeof matched.rows | null = null;
  if (combined.length > 0 || personalHint) {
    const recent = await memoryCandidates(
      client,
      input,
      undefined,
      office,
      scopeFilter ? { disclosureScope: scopeFilter } : undefined,
    );
    recentRows = recent.rows;
    if (combined.length < RUN_RECENT_BACKGROUND_LIMIT && personalHint) {
      const seen = new Set(combined.map((row) => row.id));
      for (const row of recentRows) {
        if (combined.length >= RUN_RECENT_BACKGROUND_LIMIT) break;
        if (!seen.has(row.id)) {
          seen.add(row.id);
          combined.push(row);
        }
      }
    }
  }
  if (!combined.length) return;
  const primarySlice = combined.slice(0, runSelectionLimit);
  const primaryIds = new Set(primarySlice.map((row) => row.id));
  // Build a compact, scope-filtered local-only topic catalog (no remote office calls)
  // so the model can see eligible topic titles even when phrasing has low lexical overlap.
  const catalogRefs = (recentRows ?? [])
    .filter(
      (row) =>
        !primaryIds.has(row.id) &&
        (!row.evidence.length ||
          row.evidence.some((source) => source.kind === 'chat' || source.kind === 'webpage')),
    )
    .slice(0, RUN_MEMORY_CATALOG_LIMIT)
    .map(({ id, revision }) => ({ id, revision }));
  const frozen: FrozenMemory = {
    botId: input.botId,
    binding: destinationOf(input.binding),
    bindingEpoch: matched.bindingEpoch,
    refs: primarySlice.map(({ id, revision }) => ({ id, revision })),
    matchedCount,
    ...(catalogRefs.length > 0 ? { catalogRefs } : {}),
    ...(scopeFilter ? { disclosureScope: scopeFilter } : {}),
  };
  await client.query(
    `UPDATE agent_runs SET memory_context = $3
      WHERE id = $1 AND owner_id = $2 AND memory_context IS NULL`,
    [input.runId, input.ownerId, frozen],
  );
}

async function readFrozen(client: PoolClient, { ownerId, runId }: RunAddress) {
  const { rows } = await client.query<{ memory_context: FrozenMemory | null }>(
    'SELECT memory_context FROM agent_runs WHERE id=$1 AND owner_id=$2',
    [runId, ownerId],
  );
  return rows[0]?.memory_context ?? null;
}

export async function hasAccountMemoryForRun(
  client: PoolClient,
  { ownerId, runId }: RunAddress,
  scope?: AccountMemoryDisclosureScope,
) {
  const { rowCount } = await client.query(
    `SELECT 1 FROM agent_runs WHERE id=$1 AND owner_id=$2 AND memory_context IS NOT NULL
     AND ($3::text IS NULL OR COALESCE(memory_context->>'disclosureScope','private_readonly')=$3)`,
    [runId, ownerId, scope ?? null],
  );
  return rowCount === 1;
}

/**
 * Single fail-closed local-only validator for frozen `catalogRefs`, shared identically by
 * `readAccountMemoryForRun`, `verifyAccountMemoryForRun`, and `assertAccountMemoryScopeForRun`.
 * Never substitutes unverified `office` evidence when local `chat`/`webpage` support is revoked,
 * and throws `STATE_CONFLICT` if any frozen catalog ref was forgotten, revised, downgraded, or
 * lost local source eligibility.
 */
async function assertCurrentCatalogRows(
  client: PoolClient,
  ownerId: string,
  scope: {
    ownerId: string;
    botId: string;
    binding: AccountInferenceBinding;
    bindingEpoch?: string;
    requiredDisclosureScope?: AccountMemoryDisclosureScope;
  },
  catalogRefs: readonly AccountMemoryRef[],
  office: LocalOffice,
) {
  if (!catalogRefs.length) return { rows: [], hasOfficeEvidence: false };
  const { settings, bindingEpoch, allowed } = await resolveBotMemoryScope(client, scope);
  if (!allowed || (scope.bindingEpoch && scope.bindingEpoch !== bindingEpoch)) {
    throw stateConflict('shared memory destination changed');
  }
  const fetched = await currentRows(client, ownerId, catalogRefs);
  let hasOfficeEvidence = false;
  const localPrepared = fetched.map((row) => {
    if (!row) throw stateConflict('shared memory catalog revision unavailable');
    if (scope.requiredDisclosureScope && row.disclosure_scope !== scope.requiredDisclosureScope) {
      throw stateConflict('shared memory catalog disclosure scope changed');
    }
    hasOfficeEvidence ||= row.evidence.some((source) => source.kind === 'office');
    const localEvidence = row.evidence.filter(
      (source) => source.kind === 'chat' || source.kind === 'webpage',
    );
    if (row.evidence.length && !localEvidence.length) {
      throw stateConflict('shared memory catalog local source unavailable');
    }
    return { ...row, evidence: localEvidence };
  });
  const eligible = await eligibleLocalEvidence(
    client,
    ownerId,
    localPrepared.flatMap((row) => row.evidence),
    settings,
    office,
  );
  for (const row of localPrepared) {
    if (row.evidence.length && !row.evidence.some((source) => eligible.has(source))) {
      throw stateConflict('shared memory catalog local source unavailable');
    }
  }
  return { rows: localPrepared, hasOfficeEvidence };
}

export interface AccountMemoryRunScope {
  readonly disclosureScope: AccountMemoryDisclosureScope;
  readonly hasOfficeEvidence: boolean;
}

/** Minimal source projection after locked revalidation of every frozen reference. */
export async function assertAccountMemoryScopeForRun(
  client: PoolClient,
  address: RunAddress & { requiredMemoryScope?: AccountMemoryDisclosureScope },
  office: LocalOffice = localOffice,
): Promise<AccountMemoryRunScope | null> {
  const frozen = await readFrozen(client, address);
  // Loss of the frozen projection is not equivalent to a Run that never had one.
  if (
    address.requiredMemoryScope &&
    (!frozen || (frozen.disclosureScope ?? 'private_readonly') !== address.requiredMemoryScope)
  )
    throw stateConflict('shared memory disclosure scope changed');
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
  const primary = await assertCurrentMemoryRows(client, scope, office);
  const catalog = await assertCurrentCatalogRows(
    client,
    address.ownerId,
    scope,
    frozen.catalogRefs ?? [],
    office,
  );
  return {
    disclosureScope,
    hasOfficeEvidence: primary.hasOfficeEvidence || catalog.hasOfficeEvidence,
  };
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
  office: RecallOffice = createOfficeLearning(pool),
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
    const { rows: primaryRows } = await assertCurrentMemoryRows(client, scope, office);
    const needsRemoteOffice = primaryRows.some(
      (row) =>
        row.evidence.length > 0 &&
        !row.evidence.some((source) => source.kind === 'chat' || source.kind === 'webpage'),
    );
    const catalogRefs = frozen.catalogRefs ?? [];
    const catalogRows =
      !needsRemoteOffice && catalogRefs.length
        ? (await assertCurrentCatalogRows(client, address.ownerId, scope, catalogRefs, office)).rows
        : [];
    return {
      scope,
      disclosureScope,
      matchedCount: frozen.matchedCount ?? frozen.refs.length,
      rows: primaryRows,
      catalogRefs,
      catalogRows,
      needsRemoteOffice,
    };
  });
  if (!snapshot) return null;
  const rows = await verifyCurrentMemoryRows(pool, snapshot.scope, snapshot.rows, office);
  // If remote office checks ran, revalidate both primary rows and catalog rows in one final
  // local transaction afterwards so no post-remote forget/downgrade/local-source revocation
  // can leak into catalogText.
  const catalogRows =
    snapshot.needsRemoteOffice && snapshot.catalogRefs.length > 0
      ? await withOwnerTransaction(pool, address.ownerId, async (client) => {
          await assertCurrentMemoryRows(client, snapshot.scope, office);
          return (
            await assertCurrentCatalogRows(
              client,
              address.ownerId,
              snapshot.scope,
              snapshot.catalogRefs,
              office,
            )
          ).rows;
        })
      : snapshot.catalogRows;
  return {
    rows,
    catalogRows,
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
  office: RecallOffice = createOfficeLearning(pool),
) {
  const verified = await verifiedRunRows(pool, address, office);
  if (!verified) return null;
  const { rows, catalogRows, refs, matchedCount, disclosureScope } = verified;
  const project = (list: typeof rows) =>
    JSON.stringify(
      list.map(({ category, title, summary, scope }) => ({ category, title, summary, scope })),
    );
  const matchedRows = rows.slice(0, matchedCount);
  const backgroundRows = rows.slice(matchedCount);
  const catalogText =
    catalogRows.length > 0
      ? JSON.stringify(
          catalogRows.map(({ category, title, scope }) => ({ category, title, scope })),
        )
      : null;
  return {
    text: project(matchedRows),
    backgroundText: backgroundRows.length > 0 ? project(backgroundRows) : null,
    catalogText,
    refs,
    disclosureScope,
  };
}
