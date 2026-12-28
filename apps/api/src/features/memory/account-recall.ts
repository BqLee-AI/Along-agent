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
import {
  LEXICAL_SCORING,
  sqlExactPhraseBonus,
  sqlIdfTermScore,
  sqlShortTokenScore,
  sqlSmoothIdfCtes,
  sqlTriggerHintScore,
} from './recall/scoring.js';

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
// Gen-3 pure-PG scoring computes per-owner smooth IDF over active rows, splits task-card
// (`title + scope + trigger_hints`, 1.8x) from body (`summary`, 1.0x), rewards exact trigger-hint
// matches (+120), and enforces an IDF coverage floor on long queries (>=4 terms) to reject
// single stray background words. Bot role/introduction terms act only as a bounded tie-breaker
// (`<= 5` points) computed AFTER user-query filtering.
// We also compute hint-free `core_id_hits` / `core_user_score` (`title + scope + summary` only)
// in the same query so that whenever ANY source on a mixed-source revision has been revoked,
// reads immediately stop trusting `trigger_hints` while still allowing valid core facts to recall.
const candidatesSql = `WITH active_rows AS (
  SELECT ${revisionProjection}, scope.kind,
    to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_us,
    lower(r.title || ' ' || r.scope || ' ' || array_to_string(r.trigger_hints, ' ')) AS card_text,
    lower(r.title || ' ' || r.scope) AS core_card_text,
    lower(r.summary) AS body_text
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
${sqlSmoothIdfCtes('$5')},
matched AS (
  SELECT a.*,
    CASE WHEN cardinality($3::text[]) > 0
      THEN coalesce((
        SELECT count(*)::integer FROM unnest($3::text[]) p
        WHERE (a.title || ' ' || a.scope || ' ' || array_to_string(a.trigger_hints, ' ') || ' ' || a.summary) ~* p
      ), 0)
      ELSE 0 END AS id_hits,
    CASE WHEN cardinality($3::text[]) > 0
      THEN coalesce((
        SELECT count(*)::integer FROM unnest($3::text[]) p
        WHERE (a.title || ' ' || a.scope || ' ' || a.summary) ~* p
      ), 0)
      ELSE 0 END AS core_id_hits,
    (
      ${sqlShortTokenScore({ shortParam: '$4', cardExpr: 'a.card_text', bodyExpr: 'a.summary' })} +
      ${sqlTriggerHintScore({ queryParam: '$13', hintsExpr: 'a.trigger_hints' })} +
      ${sqlIdfTermScore({ termsParam: '$5', minMatchesParam: '$10', cardExpr: 'a.card_text', bodyExpr: 'a.body_text', disableCoverageGateParam: '$14' })}
    )::integer AS base_score,
    (
      ${sqlShortTokenScore({ shortParam: '$4', cardExpr: 'a.core_card_text', bodyExpr: 'a.summary' })} +
      ${sqlIdfTermScore({ termsParam: '$5', minMatchesParam: '$10', cardExpr: 'a.core_card_text', bodyExpr: 'a.body_text', disableCoverageGateParam: '$14' })}
    )::integer AS core_base_score
  FROM active_rows a
),
scored AS (
  SELECT *,
    (
      base_score +
      ${sqlExactPhraseBonus({
        phraseParam: '$6',
        hasStructuredParam: '$11',
        idHitsExpr: 'id_hits',
        baseScoreExpr: 'base_score',
        cardExpr: 'card_text',
        bodyExpr: 'body_text',
      })}
    )::integer AS user_score,
    (
      core_base_score +
      ${sqlExactPhraseBonus({
        phraseParam: '$6',
        hasStructuredParam: '$11',
        idHitsExpr: 'core_id_hits',
        baseScoreExpr: 'core_base_score',
        cardExpr: 'core_card_text',
        bodyExpr: 'body_text',
      })}
    )::integer AS core_user_score
  FROM matched
),
ranked AS (
  SELECT id,revision,category,title,summary,scope,disclosure_scope,trigger_hints,evidence,created_at,created_at_us,
    id_hits,user_score,core_id_hits,core_user_score,
    CASE WHEN $2::boolean IS TRUE AND cardinality($7::text[]) > 0
      THEN least(${LEXICAL_SCORING.botTiebreakCap}, coalesce((SELECT count(*) FROM unnest($7::text[]) b
                              WHERE strpos(card_text || ' ' || body_text, b) > 0), 0))::integer
      ELSE 0 END AS bot_tiebreak,
    CASE WHEN $2::boolean IS TRUE AND cardinality($7::text[]) > 0
      THEN least(${LEXICAL_SCORING.botTiebreakCap}, coalesce((SELECT count(*) FROM unnest($7::text[]) b
                              WHERE strpos(core_card_text || ' ' || body_text, b) > 0), 0))::integer
      ELSE 0 END AS core_bot_tiebreak,
    (user_score +
      CASE WHEN $2::boolean IS TRUE AND cardinality($7::text[]) > 0
        THEN least(${LEXICAL_SCORING.botTiebreakCap}, coalesce((SELECT count(*) FROM unnest($7::text[]) b
                                WHERE strpos(card_text || ' ' || body_text, b) > 0), 0))::integer
        ELSE 0 END
    )::integer AS score,
    row_number() OVER (
      PARTITION BY kind
      ORDER BY id_hits DESC,
        (user_score +
          CASE WHEN $2::boolean IS TRUE AND cardinality($7::text[]) > 0
            THEN least(${LEXICAL_SCORING.botTiebreakCap}, coalesce((SELECT count(*) FROM unnest($7::text[]) b
                                    WHERE strpos(card_text || ' ' || body_text, b) > 0), 0))::integer
            ELSE 0 END
        ) DESC, created_at DESC, id
    ) AS n
  FROM scored
  WHERE ($2::boolean IS FALSE OR id_hits > 0 OR user_score > 0)
) SELECT id,revision,category,title,summary,scope,disclosure_scope,trigger_hints,evidence,created_at,created_at_us,
         id_hits,user_score,core_id_hits,core_user_score,bot_tiebreak,core_bot_tiebreak FROM ranked
  WHERE n <= ${candidateLimit} ORDER BY id_hits DESC, score DESC, created_at DESC, id`;

export type ScoredAccountCandidateRow = MemoryRow & {
  /** Microsecond-precision UTC timestamp string preserving PostgreSQL `timestamptz` order. */
  created_at_us: string;
  id_hits: number;
  user_score: number;
  core_id_hits: number;
  core_user_score: number;
  bot_tiebreak: number;
  core_bot_tiebreak: number;
  /** Total evidence count persisted on this revision before local/remote revocation filtering. */
  totalEvidenceCount: number;
};

export type PartialScoredAccountRow = MemoryRow & {
  created_at_us?: string;
  id_hits?: number;
  user_score?: number;
  core_id_hits?: number;
  core_user_score?: number;
  bot_tiebreak?: number;
  core_bot_tiebreak?: number;
  totalEvidenceCount?: number;
};

export function compareCreatedAtDesc(
  a: { created_at: Date; created_at_us?: string },
  b: { created_at: Date; created_at_us?: string },
): number {
  if (a.created_at_us && b.created_at_us) {
    if (b.created_at_us !== a.created_at_us) return b.created_at_us > a.created_at_us ? 1 : -1;
    return 0;
  }
  return b.created_at.getTime() - a.created_at.getTime();
}

function compareScoredAccountCandidates(
  a: Pick<
    ScoredAccountCandidateRow,
    'id_hits' | 'user_score' | 'bot_tiebreak' | 'created_at' | 'created_at_us' | 'id'
  >,
  b: Pick<
    ScoredAccountCandidateRow,
    'id_hits' | 'user_score' | 'bot_tiebreak' | 'created_at' | 'created_at_us' | 'id'
  >,
): number {
  return (
    b.id_hits - a.id_hits ||
    b.user_score + b.bot_tiebreak - (a.user_score + a.bot_tiebreak) ||
    compareCreatedAtDesc(a, b) ||
    a.id.localeCompare(b.id)
  );
}

/**
 * Shared Account Store SQL retrieval + local evidence filtering + immediate partial-revocation
 * hint downgrade used by both Bot-scope (`memoryCandidates`) and Owner-scope (`ownerAccountCandidates`).
 */
async function queryAccountMemoryCandidates(
  client: PoolClient,
  params: {
    ownerId: string;
    settings: Awaited<ReturnType<typeof readSettings>>;
    query: string | undefined;
    botLexTerms?: readonly string[];
    disclosureScope?: AccountMemoryDisclosureScope;
    /**
     * `'question'` (default) enforces Gen-3 multi-term / IDF coverage floors for natural-language
     * user queries. `'topic_bag'` is used by `readSharedMemory()` callers (`bots/opening.ts` and
     * `proactive-service/tick.ts`) that pass concatenated multi-topic keyword bags where any
     * single matching topic term is relevant while still ranking by dynamic IDF and card weights.
     */
    matchMode?: 'question' | 'topic_bag';
    office: LocalOffice;
  },
): Promise<ScoredAccountCandidateRow[]> {
  const hasQuery = params.query !== undefined;
  const isTopicBag = params.matchMode === 'topic_bag';
  const userLex = hasQuery ? extractLexicalQuery(params.query!) : null;
  const hasStructuredTerms =
    (userLex?.identifierPatterns.length ?? 0) > 0 ||
    (userLex?.shortTokenPatterns.length ?? 0) > 0 ||
    (userLex?.terms.length ?? 0) > 0;
  const { rows } = await client.query<Omit<ScoredAccountCandidateRow, 'totalEvidenceCount'>>(
    candidatesSql,
    [
      params.ownerId,
      hasQuery,
      userLex?.identifierPatterns ?? [],
      userLex?.shortTokenPatterns ?? [],
      userLex?.terms ?? [],
      userLex?.exactPhrase ?? null,
      params.botLexTerms ?? [],
      params.settings?.chat_epoch ?? null,
      params.settings?.office_epoch ?? null,
      isTopicBag ? 1 : (userLex?.minTermMatches ?? 1),
      hasStructuredTerms,
      params.disclosureScope ?? null,
      userLex?.normalizedQuery ?? '',
      isTopicBag,
    ],
  );
  const eligible = await eligibleLocalEvidence(
    client,
    params.ownerId,
    rows.flatMap((row) => row.evidence),
    params.settings,
    params.office,
  );
  let downgraded = false;
  const filtered: ScoredAccountCandidateRow[] = [];
  for (const row of rows) {
    const totalEvidenceCount = row.evidence.length;
    if (!totalEvidenceCount) {
      filtered.push({ ...row, totalEvidenceCount: 0 });
      continue;
    }
    const evidence = row.evidence.filter((source) => eligible.has(source));
    if (!evidence.length) continue;
    if (evidence.length < totalEvidenceCount) {
      // At least one supporting source on this revision was revoked locally; stop trusting
      // `trigger_hints` immediately while keeping valid facts that still match core fields.
      downgraded = true;
      if (hasQuery && row.core_id_hits <= 0 && row.core_user_score <= 0) continue;
      filtered.push({
        ...row,
        evidence,
        trigger_hints: [],
        id_hits: row.core_id_hits,
        user_score: row.core_user_score,
        bot_tiebreak: row.core_bot_tiebreak,
        totalEvidenceCount,
      });
      continue;
    }
    filtered.push({ ...row, evidence, totalEvidenceCount });
  }
  if (downgraded && hasQuery) {
    filtered.sort(compareScoredAccountCandidates);
  }
  return filtered;
}

export async function memoryCandidates(
  client: PoolClient,
  input: SharedMemoryScope,
  query: string | undefined,
  office: LocalOffice,
  options?: {
    disclosureScope?: AccountMemoryDisclosureScope;
    matchMode?: 'question' | 'topic_bag';
  },
): Promise<{ rows: ScoredAccountCandidateRow[]; bindingEpoch: string | null }> {
  const { bot, settings, bindingEpoch, allowed } = await resolveBotMemoryScope(client, input);
  if (!allowed) return { rows: [], bindingEpoch: null };
  const botLexTerms =
    query !== undefined
      ? extractLexicalQuery(`${bot.config.role} ${bot.config.introduction} ${bot.config.name}`, {
          maxTerms: 20,
        }).terms
      : [];
  const rows = await queryAccountMemoryCandidates(client, {
    ownerId: input.ownerId,
    settings,
    query,
    botLexTerms,
    disclosureScope: options?.disclosureScope,
    matchMode: options?.matchMode,
    office,
  });
  return { rows, bindingEpoch };
}

export async function ownerAccountCandidates(
  client: PoolClient,
  input: {
    ownerId: string;
    query: string;
    disclosureScope?: AccountMemoryDisclosureScope;
  },
  office: LocalOffice,
): Promise<ScoredAccountCandidateRow[]> {
  const settings = await readSettings(client, input.ownerId);
  return queryAccountMemoryCandidates(client, {
    ownerId: input.ownerId,
    settings,
    query: input.query,
    disclosureScope: input.disclosureScope,
    office,
  });
}

/**
 * Shared remote office evidence verification with exact branch-and-bound early stopping and
 * partial-revocation core-score downgrading. Used by both `readShared()` and `unified-recall.ts`
 * so both paths enforce identical revocation and ranking guarantees.
 */
export async function verifyAccountCandidates<T extends PartialScoredAccountRow>(opts: {
  rows: readonly T[];
  maxSelect: number;
  enforceCoreOnPartialRevocation: boolean;
  /** Sort input by `compare` before scanning when upstream ordering differs (e.g., Unified Bot-scope). */
  presortInput?: boolean;
  /** Slice returned array to `maxSelect` when downgraded; keep false when caller performs final tx revalidation before slicing. */
  truncateToMaxSelect?: boolean;
  verifyOffice: ReturnType<typeof evidenceVerifier>;
  compare: (a: T, b: T) => number;
  cacheKey: (row: T) => string;
  verifiedCache: Map<string, MemoryEvidence[]>;
}): Promise<{ passed: T[]; hadUnavailable: boolean; anyDowngraded: boolean }> {
  const ordered =
    opts.enforceCoreOnPartialRevocation && opts.presortInput
      ? [...opts.rows].sort(opts.compare)
      : opts.rows;
  const passed: T[] = [];
  let hadUnavailable = false;
  let anyDowngraded = false;

  const downgradeRow = (row: T): T => ({
    ...row,
    trigger_hints: [],
    id_hits: row.core_id_hits,
    user_score: row.core_user_score,
    ...(row.core_bot_tiebreak !== undefined ? { bot_tiebreak: row.core_bot_tiebreak } : {}),
  });

  for (let i = 0; i < ordered.length; i++) {
    const row = ordered[i]!;
    const key = opts.cacheKey(row);
    const totalCount = row.totalEvidenceCount ?? row.evidence.length;
    const cached = opts.verifiedCache.get(key);
    let survivingSources: MemoryEvidence[] | null = null;
    if (cached !== undefined) {
      survivingSources = cached;
    } else {
      const local = row.evidence.filter((e) => e.kind === 'chat' || e.kind === 'webpage');
      const check =
        local.length || !row.evidence.length
          ? { sources: local, unavailable: [] }
          : await opts.verifyOffice(row.evidence);
      if (check.unavailable.length) hadUnavailable = true;
      if (!row.evidence.length || check.sources.length) {
        survivingSources = check.sources;
      }
    }

    if (survivingSources !== null) {
      if (
        opts.enforceCoreOnPartialRevocation &&
        totalCount > 0 &&
        survivingSources.length < totalCount
      ) {
        if ((row.core_id_hits ?? 0) <= 0 && (row.core_user_score ?? 0) <= 0) {
          continue;
        }
        anyDowngraded = true;
        opts.verifiedCache.set(key, survivingSources);
        passed.push(downgradeRow(row));
      } else {
        opts.verifiedCache.set(key, survivingSources);
        passed.push(row);
      }
    }

    if (passed.length >= opts.maxSelect) {
      if (!opts.enforceCoreOnPartialRevocation || !anyDowngraded) break;
      const nextRow = ordered[i + 1];
      if (!nextRow) break;
      const topSoFar = [...passed].sort(opts.compare);
      if (opts.compare(topSoFar[opts.maxSelect - 1]!, nextRow) <= 0) break;
    }
  }

  if (opts.enforceCoreOnPartialRevocation && anyDowngraded) {
    passed.sort(opts.compare);
    return {
      passed: opts.truncateToMaxSelect ? passed.slice(0, opts.maxSelect) : passed,
      hadUnavailable,
      anyDowngraded,
    };
  }
  return { passed, hadUnavailable, anyDowngraded };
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
    memoryCandidates(
      client,
      input,
      query,
      office,
      query !== undefined ? { matchMode: 'topic_bag' } : undefined,
    ),
  );
  const verify = evidenceVerifier(input.ownerId, office);
  const verified: Verified = new Map();
  const limit = query === undefined ? overviewLimit : selectionLimit;
  const {
    passed: selected,
    hadUnavailable,
    anyDowngraded: remoteDowngraded,
  } = await verifyAccountCandidates({
    rows,
    maxSelect: limit,
    enforceCoreOnPartialRevocation: query !== undefined,
    verifyOffice: verify,
    compare: compareScoredAccountCandidates,
    cacheKey: (row) => row.id,
    verifiedCache: verified,
  });
  const status: SharedMemoryStatus = hadUnavailable ? 'partial' : 'available';
  if (!selected.length) return { rows: [], status };
  const selectedById = new Map(selected.map((row) => [row.id, row]));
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
    let finalDowngraded = false;
    const survivingEntries: Array<{ row: CurrentMemoryRow; rank: ScoredAccountCandidateRow }> = [];
    for (const row of current) {
      if (!row) continue;
      const candidate = selectedById.get(row.id)!;
      if (!row.evidence.length) {
        survivingEntries.push({ row, rank: candidate });
        continue;
      }
      const surviving = verified.get(row.id)!.filter((source) => eligible.has(source));
      if (!surviving.length) continue;
      if (query !== undefined && surviving.length < row.evidence.length) {
        if (candidate.core_id_hits <= 0 && candidate.core_user_score <= 0) {
          continue;
        }
        finalDowngraded = true;
        survivingEntries.push({
          row,
          rank: {
            ...candidate,
            trigger_hints: [],
            id_hits: candidate.core_id_hits,
            user_score: candidate.core_user_score,
            bot_tiebreak: candidate.core_bot_tiebreak,
          },
        });
        continue;
      }
      survivingEntries.push({ row, rank: candidate });
    }
    if (query !== undefined && (remoteDowngraded || finalDowngraded)) {
      survivingEntries.sort((a, b) => compareScoredAccountCandidates(a.rank, b.rank));
    }
    return {
      rows: survivingEntries.slice(0, limit).map(({ row }) => row),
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
  let hasOfficeEvidence = false;
  const current = rows.map((row, index) => {
    if (!row) throw stateConflict('shared memory revision unavailable');
    if (input.requiredDisclosureScope && row.disclosure_scope !== input.requiredDisclosureScope)
      throw stateConflict('shared memory disclosure scope changed');
    if (!row.evidence.length) return row;
    // Preserve original provenance even when only a subset of sources remains eligible.
    hasOfficeEvidence ||= row.evidence.some((source) => source.kind === 'office');
    const sources = evidence[index]!.filter((source) => eligible.has(source));
    if (!sources.length) throw stateConflict('shared memory source unavailable');
    return { ...row, evidence: sources };
  });
  return { rows: current, hasOfficeEvidence };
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
    ? withOwnerTransaction(
        pool,
        input.ownerId,
        async (client) => (await assertCurrentMemoryRows(client, input, office, verified)).rows,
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
  const { rows } = await withOwnerTransaction(pool, input.ownerId, (client) =>
    assertCurrentMemoryRows(client, input, office),
  );
  await verifyCurrentMemoryRows(pool, input, rows, office);
}

export type MemoryStoreKind = 'account';
export type MemoryMatchKind = 'exact_id' | 'literal' | 'semantic' | 'recent_context';

export interface MemoryAuthorityRef {
  store: MemoryStoreKind;
  id: string;
  revision: number;
}

export interface UnifiedMemoryCandidate {
  ref: MemoryAuthorityRef;
  refs: MemoryAuthorityRef[];
  matchKind: MemoryMatchKind;
  rankTier: 0 | 1 | 2;
  score: number;
  title: string | null;
  scope: string | null;
  content: string;
  updatedAt: string;
  disclosureScope: AccountMemoryDisclosureScope;
  sourceSummary: {
    kind: 'manual' | 'learned_chat' | 'learned_office' | 'webpage';
    readable: boolean;
  };
}

export interface OmittedMemoryStore {
  store: MemoryStoreKind;
  reason: 'policy_blocked' | 'binding_mismatch' | 'unavailable';
}

export interface UnifiedMemoryRecallResult {
  items: UnifiedMemoryCandidate[];
  recentBackground: UnifiedMemoryCandidate[];
  completeness: 'complete' | 'degraded' | 'incomplete';
  omittedStores: OmittedMemoryStore[];
}

export interface UnifiedMemoryRecallInput {
  ownerId: string;
  query: string;
  limit?: number;
  allowedStores?: readonly ('note' | 'account')[];
  disclosureScope?: AccountMemoryDisclosureScope;
  botScope?: Omit<SharedMemoryScope, 'ownerId'>;
  includeRecentBackground?: boolean;
  office?: RecallOffice;
}

function accountSourceSummary(row: MemoryRow): UnifiedMemoryCandidate['sourceSummary'] {
  if (!row.evidence.length) return { kind: 'manual', readable: true };
  if (row.evidence.some((e) => e.kind === 'office'))
    return { kind: 'learned_office', readable: true };
  if (row.evidence.some((e) => e.kind === 'webpage')) return { kind: 'webpage', readable: true };
  return { kind: 'learned_chat', readable: true };
}

function toUnifiedAccountCandidate(
  row: ScoredAccountCandidateRow,
  isBackground = false,
): UnifiedMemoryCandidate {
  const ref: MemoryAuthorityRef = { store: 'account', id: row.id, revision: row.revision };
  const isExact = !isBackground && row.id_hits > 0;
  return {
    ref,
    refs: [ref],
    matchKind: isBackground ? 'recent_context' : isExact ? 'exact_id' : 'literal',
    rankTier: isBackground ? 2 : isExact ? 0 : 1,
    score: isBackground ? 0 : row.user_score + row.id_hits * 1000,
    title: row.title,
    scope: row.scope,
    content: row.summary,
    updatedAt: row.created_at_us,
    disclosureScope: row.disclosure_scope,
    sourceSummary: accountSourceSummary(row),
  };
}

function compareUnifiedAccountCandidates(
  a: ScoredAccountCandidateRow,
  b: ScoredAccountCandidateRow,
): number {
  const tierA = a.id_hits > 0 ? 0 : 1;
  const tierB = b.id_hits > 0 ? 0 : 1;
  if (tierA !== tierB) return tierA - tierB;
  const scoreA = a.user_score + a.id_hits * 1000;
  const scoreB = b.user_score + b.id_hits * 1000;
  if (scoreB !== scoreA) return scoreB - scoreA;
  if (b.created_at_us !== a.created_at_us) {
    return b.created_at_us.localeCompare(a.created_at_us);
  }
  return a.id.localeCompare(b.id);
}

export async function searchAccountMemories(
  pool: Pool,
  input: UnifiedMemoryRecallInput,
): Promise<UnifiedMemoryRecallResult> {
  const query = input.query.trim();
  const limit = Math.max(1, Math.min(input.limit ?? 20, 50));
  if (input.allowedStores && !input.allowedStores.includes('account')) {
    return {
      items: [],
      recentBackground: [],
      completeness: 'complete',
      omittedStores: [{ store: 'account', reason: 'policy_blocked' }],
    };
  }
  const office = input.office ?? createOfficeLearning(pool);
  const initial = await withOwnerTransaction(pool, input.ownerId, async (client) => {
    if (!(await isActiveOwner(client, input.ownerId, { lock: 'share' }))) throw forbidden();
    if (input.botScope) {
      const res = await memoryCandidates(
        client,
        { ownerId: input.ownerId, ...input.botScope },
        query,
        office,
        { disclosureScope: input.disclosureScope },
      );
      return {
        rows: res.rows,
        omitted: res.bindingEpoch === null ? ('binding_mismatch' as const) : null,
      };
    }
    const rows = await ownerAccountCandidates(
      client,
      { ownerId: input.ownerId, query, disclosureScope: input.disclosureScope },
      office,
    );
    return { rows, omitted: null };
  });
  if (initial.omitted) {
    return {
      items: [],
      recentBackground: [],
      completeness: 'incomplete',
      omittedStores: [{ store: 'account', reason: initial.omitted }],
    };
  }
  const verifiedCache = new Map<string, MemoryEvidence[]>();
  const { passed, hadUnavailable } = await verifyAccountCandidates({
    rows: [...initial.rows].sort(compareUnifiedAccountCandidates),
    maxSelect: limit,
    enforceCoreOnPartialRevocation: true,
    truncateToMaxSelect: true,
    verifyOffice: evidenceVerifier(input.ownerId, office),
    compare: compareUnifiedAccountCandidates,
    cacheKey: (row) => `${row.id}:${row.revision}`,
    verifiedCache,
  });
  return {
    items: passed.slice(0, limit).map((row) => toUnifiedAccountCandidate(row, false)),
    recentBackground: [],
    completeness: hadUnavailable ? 'degraded' : 'complete',
    omittedStores: [],
  };
}
