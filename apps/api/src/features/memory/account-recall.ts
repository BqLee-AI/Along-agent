import type { Pool, PoolClient } from 'pg';
import { withOwnerTransaction } from '../../db/transaction.js';
import { ApplicationError, forbidden, notReady, stateConflict } from '../../platform/errors.js';
import { isActiveOwner } from '../identity/public.js';
import {
  lockOwner,
  resolveSelection,
  type AccountInferenceBinding,
} from '../model-providers/public.js';
import { createOfficeLearning } from '../office-connectors/public.js';
import {
  eligibleLocalEvidence,
  evidenceVerifier,
  localOffice,
  type LocalOffice,
  type RecallOffice,
} from './account-evidence.js';
import {
  currentRevision,
  qualifiedBot,
  readSettings,
  resolveDefaultBinding,
  revisionProjection,
  sameBinding,
  type AccountMemoryRef,
  type MemoryEvidence,
  type MemoryRow,
} from './account-store.js';

export type SharedMemoryScope = {
  ownerId: string;
  botId: string;
  binding: AccountInferenceBinding | null;
};
export type SharedMemoryStatus = 'available' | 'partial';
export type ExactMemoryScope = SharedMemoryScope & {
  refs: readonly AccountMemoryRef[];
  bindingEpoch?: string;
};
export const selectionLimit = 4;
const candidateLimit = 24;
const overviewLimit = 20;

async function botScope(client: PoolClient, input: SharedMemoryScope) {
  if (!(await isActiveOwner(client, input.ownerId, { lock: 'share' }))) throw forbidden();
  await lockOwner(client, input.ownerId);
  let destinationAllowed = true;
  if (input.binding) {
    try {
      const selected = await resolveSelection(client, input.ownerId, input.binding);
      destinationAllowed = sameBinding(selected, input.binding);
    } catch (error) {
      if (
        !(error instanceof ApplicationError) ||
        !['FORBIDDEN', 'NOT_FOUND', 'STATE_CONFLICT'].includes(error.errorCode)
      )
        throw error;
      destinationAllowed = false;
    }
  }
  const bot = await qualifiedBot(client, input.ownerId, input.botId);
  const settings = await readSettings(client, input.ownerId);
  const effectiveBinding = settings
    ? settings.binding
    : ((await resolveDefaultBinding(client, input.ownerId))?.binding ?? null);
  return {
    bot,
    settings,
    allowed: destinationAllowed && (!input.binding || sameBinding(input.binding, effectiveBinding)),
  };
}

function terms(value: string) {
  const result = new Set<string>();
  for (const term of value
    .slice(0, 1200)
    .normalize('NFKC')
    .toLowerCase()
    .match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+|[\p{L}\p{N}_-]+/gu) ?? []) {
    if (/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+$/u.test(term)) {
      const characters = Array.from(term);
      for (let i = 1; i < characters.length; i++) result.add(characters[i - 1]! + characters[i]!);
    } else if (term.length > 2) result.add(term);
  }
  return [...result].slice(0, 40);
}

// Ignore obsolete consent epochs before ranking or limiting. Reserve independent candidate
// capacity for local facts (including explicit manual chat/webpage memories) so unreadable
// office evidence cannot consume that entire window.
const candidatesSql = `WITH ranked AS (
  SELECT ${revisionProjection}, rank.score,
    row_number() OVER (PARTITION BY scope.kind ORDER BY rank.score DESC,r.created_at DESC,m.id) AS n
  ${currentRevision}
  CROSS JOIN LATERAL (
    SELECT CASE WHEN jsonb_array_length(r.evidence)=0 THEN 0
                WHEN bool_or(e->>'kind' IN ('chat','webpage') AND e->>'epoch'='manual') THEN 0
                WHEN bool_or(e->>'kind'='chat' AND e->>'epoch'=$3) THEN 1
                WHEN bool_or(e->>'kind'='office' AND e->>'epoch'=$4) THEN 2 END AS kind
    FROM jsonb_array_elements(r.evidence) e
  ) scope
  CROSS JOIN LATERAL (
    SELECT coalesce(sum(CASE WHEN strpos(lower(r.title || ' ' || r.scope),term)>0 THEN 3
                        WHEN strpos(lower(r.summary),term)>0 THEN 1 ELSE 0 END),0)::integer AS score
    FROM unnest($2::text[]) term
  ) rank
  WHERE m.owner_id=$1 AND NOT m.forgotten AND scope.kind IS NOT NULL AND ($2 IS NULL OR rank.score>0)
) SELECT id,revision,category,title,summary,scope,evidence,created_at FROM ranked
  WHERE n <= ${candidateLimit} ORDER BY score DESC,created_at DESC,id`;

export async function memoryCandidates(
  client: PoolClient,
  input: SharedMemoryScope,
  query: string | undefined,
  office: LocalOffice,
) {
  const { bot, settings, allowed } = await botScope(client, input);
  if (!allowed) return { rows: [], bindingEpoch: null };
  const { rows } = await client.query<MemoryRow>(candidatesSql, [
    input.ownerId,
    query === undefined
      ? null
      : terms(`${query} ${bot.config.role} ${bot.config.introduction} ${bot.config.name}`),
    settings?.chat_epoch ?? null,
    settings?.office_epoch ?? null,
  ]);
  const eligible = await eligibleLocalEvidence(
    client,
    input.ownerId,
    rows.flatMap((row) => row.evidence),
    settings,
    office,
  );
  return {
    rows: rows.flatMap((row) => {
      if (!row.evidence.length) return [row];
      const evidence = row.evidence.filter((source) => eligible.has(source));
      return evidence.length ? [{ ...row, evidence }] : [];
    }),
    bindingEpoch: settings?.binding_epoch ?? (allowed && input.binding ? 'default' : null),
  };
}

type CurrentMemoryRow = MemoryRow & { revision_at: string };

export async function currentRows(
  client: PoolClient,
  ownerId: string,
  refs: readonly AccountMemoryRef[],
) {
  if (!refs.length) return [];
  const { rows } = await client.query<CurrentMemoryRow>(
    `SELECT ${revisionProjection},r.created_at::text AS revision_at ${currentRevision}
     WHERE m.owner_id=$1 AND NOT m.forgotten AND m.id=ANY($2::uuid[])
     ORDER BY m.id FOR SHARE OF m`,
    [ownerId, refs.map(({ id }) => id)],
  );
  const byId = new Map(rows.map((row) => [row.id, row]));
  return refs.map((ref) => {
    const row = byId.get(ref.id);
    return row?.revision === ref.revision ? row : undefined;
  });
}

type Verified = Map<string, MemoryEvidence[]>;

async function readShared(
  pool: Pool,
  input: SharedMemoryScope,
  query: string | undefined,
  office: RecallOffice,
) {
  const { rows } = await withOwnerTransaction(pool, input.ownerId, (client) =>
    memoryCandidates(client, input, query, office),
  );
  let status: SharedMemoryStatus = 'available';
  const verify = evidenceVerifier(input.ownerId, office);
  const verified: Verified = new Map();
  const selected: MemoryRow[] = [];
  const limit = query === undefined ? overviewLimit : selectionLimit;
  for (const row of rows) {
    const local = row.evidence.filter(
      (source) => source.kind === 'chat' || source.kind === 'webpage',
    );
    const check =
      local.length || !row.evidence.length
        ? { sources: local, unavailable: [] }
        : await verify(row.evidence);
    if (check.unavailable.length) status = 'partial';
    if (!row.evidence.length || check.sources.length) {
      verified.set(row.id, check.sources);
      selected.push(row);
    }
    if (selected.length === limit) break;
  }
  if (!selected.length) return { rows: [], status };
  return withOwnerTransaction(pool, input.ownerId, async (client) => {
    const { settings, allowed } = await botScope(client, input);
    if (!allowed) return { rows: [], status };
    const current = await currentRows(client, input.ownerId, selected);
    const eligible = await eligibleLocalEvidence(
      client,
      input.ownerId,
      [...verified.values()].flat(),
      settings,
      office,
    );
    return {
      rows: current.filter(
        (row): row is CurrentMemoryRow =>
          !!row &&
          (!row.evidence.length || verified.get(row.id)!.some((source) => eligible.has(source))),
      ),
      status,
    };
  });
}

export async function readSharedMemoryOverview(
  pool: Pool,
  input: SharedMemoryScope,
  office: RecallOffice = createOfficeLearning(pool),
) {
  const { rows, status } = await readShared(pool, input, undefined, office);
  return {
    status,
    topics: rows.map(({ id, revision, category, title }) => ({ id, revision, category, title })),
    revisionTimes: rows.map(({ revision_at }) => revision_at),
  };
}

export async function readSharedMemory(
  pool: Pool,
  input: SharedMemoryScope & { query: string },
  office: RecallOffice = createOfficeLearning(pool),
) {
  const { rows, status } = await readShared(pool, input, input.query, office);
  return {
    status,
    entries: rows.map(({ id, revision, category, title, summary, scope }) => ({
      id,
      revision,
      category,
      title,
      summary,
      scope,
    })),
    revisionTimes: rows.map(({ revision_at }) => revision_at),
  };
}

export async function assertCurrentMemoryRows(
  client: PoolClient,
  input: ExactMemoryScope,
  office: LocalOffice,
  verified?: Verified,
) {
  const { settings, allowed } = await botScope(client, input);
  if (!allowed || (input.bindingEpoch && input.bindingEpoch !== settings?.binding_epoch))
    throw stateConflict('shared memory destination changed');
  const rows = await currentRows(client, input.ownerId, input.refs);
  const evidence = rows.map((row) =>
    row ? (verified ? (verified.get(row.id) ?? []) : row.evidence) : [],
  );
  const eligible = await eligibleLocalEvidence(
    client,
    input.ownerId,
    evidence.flat(),
    settings,
    office,
  );
  return rows.map((row, index) => {
    if (!row) throw stateConflict('shared memory revision unavailable');
    if (!row.evidence.length) return row;
    const sources = evidence[index]!.filter((source) => eligible.has(source));
    if (!sources.length) throw stateConflict('shared memory source unavailable');
    return { ...row, evidence: sources };
  });
}

export async function assertSharedMemory(
  client: PoolClient,
  input: ExactMemoryScope,
  office: LocalOffice = localOffice,
) {
  if (input.refs.length) await assertCurrentMemoryRows(client, input, office);
}

export async function verifyCurrentMemoryRows(
  pool: Pool,
  input: ExactMemoryScope,
  snapshot: MemoryRow[],
  office: RecallOffice,
) {
  const verified: Verified = new Map();
  const verify = evidenceVerifier(input.ownerId, office);
  let checkedOffice = false;
  for (const row of snapshot) {
    if (!row.evidence.length) continue;
    const local = row.evidence.filter(
      (source) => source.kind === 'chat' || source.kind === 'webpage',
    );
    if (local.length) {
      verified.set(row.id, local);
      continue;
    }
    checkedOffice = true;
    const { sources, unavailable } = await verify(row.evidence);
    if (!sources.length) {
      if (unavailable.length)
        throw notReady('shared memory source verification temporarily unavailable');
      throw stateConflict('shared memory source unavailable');
    }
    verified.set(row.id, sources);
  }
  return checkedOffice
    ? withOwnerTransaction(pool, input.ownerId, (client) =>
        assertCurrentMemoryRows(client, input, office, verified),
      )
    : snapshot;
}

/** Verify exact references. NOT_READY means the source could not be checked; other
 * authorization errors mean the requested use is no longer currently eligible. */
export async function verifySharedMemory(
  pool: Pool,
  input: ExactMemoryScope,
  office: RecallOffice = createOfficeLearning(pool),
) {
  if (!input.refs.length) return;
  const snapshot = await withOwnerTransaction(pool, input.ownerId, (client) =>
    assertCurrentMemoryRows(client, input, office),
  );
  await verifyCurrentMemoryRows(pool, input, snapshot, office);
}
