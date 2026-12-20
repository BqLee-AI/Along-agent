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
  effectiveBindingEpoch,
  qualifiedBot,
  readSettings,
  resolveDefaultBinding,
  revisionProjection,
  sameBinding,
  type AccountMemoryDisclosureScope,
  type AccountMemoryRef,
  type MemoryEvidence,
  type MemoryRow,
} from './account-store.js';
import {
  ACCOUNT_CANDIDATE_WINDOW,
  ACCOUNT_OVERVIEW_LIMIT,
  PUBLIC_MEMORY_RECALL_LIMIT,
} from './budget.js';
import { extractLexicalQuery } from './recall/lexical.js';

export type SharedMemoryScope = {
  ownerId: string;
  botId: string;
  binding: AccountInferenceBinding | null;
};
export type SharedMemoryStatus = 'available' | 'partial';
export type ExactMemoryScope = SharedMemoryScope & {
  refs: readonly AccountMemoryRef[];
  bindingEpoch?: string;
  requiredDisclosureScope?: AccountMemoryDisclosureScope;
};
export const selectionLimit = PUBLIC_MEMORY_RECALL_LIMIT;
const candidateLimit = ACCOUNT_CANDIDATE_WINDOW;
const overviewLimit = ACCOUNT_OVERVIEW_LIMIT;

export async function resolveBotMemoryScope(client: PoolClient, input: SharedMemoryScope) {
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
    effectiveBinding,
    bindingEpoch: effectiveBindingEpoch(input.ownerId, settings, effectiveBinding),
    allowed: destinationAllowed && (!input.binding || sameBinding(input.binding, effectiveBinding)),
  };
}

// Ignore obsolete consent epochs before ranking or limiting. Reserve independent candidate
// capacity for local facts (including explicit manual chat/webpage memories) so unreadable
// office evidence cannot consume that entire window.
// Candidate eligibility is determined strictly by the user's query (`id_hits > 0 OR user_score > 0`).
// Exact identifier matches (`id_hits`) form a strict primary ranking tier above ordinary terms.
// Bot role/introduction terms act only as a bounded tie-breaker (`<= 5` points) computed
// AFTER user-query filtering so persona prose neither invents relevance nor scans non-matching rows.
const candidatesSql = `WITH matched AS (
  SELECT ${revisionProjection}, scope.kind,
    CASE WHEN cardinality($3::text[]) > 0
      THEN coalesce((SELECT count(*)::integer FROM unnest($3::text[]) p
                     WHERE (r.title || ' ' || r.scope || ' ' || r.summary) ~* p), 0)
      ELSE 0 END AS id_hits,
    (
      CASE WHEN cardinality($4::text[]) > 0
        THEN coalesce((SELECT sum(CASE WHEN (r.title || ' ' || r.scope) ~* p THEN 80
                                       WHEN r.summary ~* p THEN 40 ELSE 0 END)
                       FROM unnest($4::text[]) p), 0)
        ELSE 0 END +
      CASE WHEN cardinality($5::text[]) > 0
        THEN coalesce((SELECT CASE WHEN count(*) FILTER (
                         WHERE strpos(lower(r.title || ' ' || r.scope || ' ' || r.summary), term) > 0
                       ) >= $10::int
                       THEN sum(CASE WHEN strpos(lower(r.title || ' ' || r.scope), term) > 0 THEN 30
                                     WHEN strpos(lower(r.summary), term) > 0 THEN 10 ELSE 0 END)
                       ELSE 0 END
                       FROM unnest($5::text[]) term), 0)
        ELSE 0 END
    )::integer AS base_score
  ${currentRevision}
  CROSS JOIN LATERAL (
    SELECT CASE WHEN jsonb_array_length(r.evidence)=0 THEN 0
                WHEN bool_or(e->>'kind' IN ('chat','webpage') AND e->>'epoch'='manual') THEN 0
                WHEN bool_or(e->>'kind'='chat' AND e->>'epoch'=$8) THEN 1
                WHEN bool_or(e->>'kind'='office' AND e->>'epoch'=$9) THEN 2 END AS kind
    FROM jsonb_array_elements(r.evidence) e
  ) scope
  WHERE m.owner_id=$1 AND NOT m.forgotten AND scope.kind IS NOT NULL
    AND ($12::text IS NULL OR r.disclosure_scope=$12)
),
scored AS (
  SELECT *,
    (
      base_score +
      CASE
        WHEN $6::text IS NOT NULL AND ($11::boolean IS FALSE OR id_hits > 0 OR base_score > 0) THEN
          CASE
            WHEN strpos(lower(title || ' ' || scope), $6) > 0 THEN 40
            WHEN strpos(lower(summary), $6) > 0 THEN 20
            ELSE 0
          END
        ELSE 0
      END
    )::integer AS user_score
  FROM matched
),
ranked AS (
  SELECT id,revision,category,title,summary,scope,disclosure_scope,evidence,created_at,id_hits,
    (user_score +
      CASE WHEN $2::boolean IS TRUE AND cardinality($7::text[]) > 0
        THEN least(5, coalesce((SELECT count(*) FROM unnest($7::text[]) b
                                WHERE strpos(lower(title || ' ' || scope || ' ' || summary), b) > 0), 0))::integer
        ELSE 0 END
    )::integer AS score,
    row_number() OVER (
      PARTITION BY kind
      ORDER BY id_hits DESC,
        (user_score +
          CASE WHEN $2::boolean IS TRUE AND cardinality($7::text[]) > 0
            THEN least(5, coalesce((SELECT count(*) FROM unnest($7::text[]) b
                                    WHERE strpos(lower(title || ' ' || scope || ' ' || summary), b) > 0), 0))::integer
            ELSE 0 END
        ) DESC, created_at DESC, id
    ) AS n
  FROM scored
  WHERE ($2::boolean IS FALSE OR id_hits > 0 OR user_score > 0)
) SELECT id,revision,category,title,summary,scope,disclosure_scope,evidence,created_at FROM ranked
  WHERE n <= ${candidateLimit} ORDER BY id_hits DESC, score DESC, created_at DESC, id`;

export async function memoryCandidates(
  client: PoolClient,
  input: SharedMemoryScope,
  query: string | undefined,
  office: LocalOffice,
  options?: { disclosureScope?: AccountMemoryDisclosureScope },
) {
  const { bot, settings, bindingEpoch, allowed } = await resolveBotMemoryScope(client, input);
  if (!allowed) return { rows: [], bindingEpoch: null };
  const hasQuery = query !== undefined;
  const userLex = hasQuery ? extractLexicalQuery(query) : null;
  const botLex = hasQuery
    ? extractLexicalQuery(`${bot.config.role} ${bot.config.introduction} ${bot.config.name}`, {
        maxTerms: 20,
      })
    : null;
  const hasStructuredTerms =
    (userLex?.identifierPatterns.length ?? 0) > 0 ||
    (userLex?.shortTokenPatterns.length ?? 0) > 0 ||
    (userLex?.terms.length ?? 0) > 0;
  const { rows } = await client.query<MemoryRow>(candidatesSql, [
    input.ownerId,
    hasQuery,
    userLex?.identifierPatterns ?? [],
    userLex?.shortTokenPatterns ?? [],
    userLex?.terms ?? [],
    userLex?.exactPhrase ?? null,
    botLex?.terms ?? [],
    settings?.chat_epoch ?? null,
    settings?.office_epoch ?? null,
    userLex?.minTermMatches ?? 1,
    hasStructuredTerms,
    options?.disclosureScope ?? null,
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
    bindingEpoch,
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
    const { settings, allowed } = await resolveBotMemoryScope(client, input);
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
  const { settings, bindingEpoch, allowed } = await resolveBotMemoryScope(client, input);
  if (!allowed || (input.bindingEpoch && input.bindingEpoch !== bindingEpoch))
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
    if (
      input.requiredDisclosureScope &&
      row.disclosure_scope !== input.requiredDisclosureScope
    )
      throw stateConflict('shared memory disclosure scope changed');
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
