import { httpStatusForError } from '@along/contracts';
import type { Pool, PoolClient } from 'pg';
import { withOwnerTransaction } from '../../db/transaction.js';
import { ApplicationError, forbidden, isUuid, validationError } from '../../platform/errors.js';
import { isActiveOwner } from '../identity/public.js';
import { lockOwner, type AccountInferenceBinding } from '../model-providers/public.js';
import { createOfficeLearning } from '../office-connectors/public.js';
import {
  eligibleLocalEvidence,
  evidenceVerifier,
  type RecallOffice,
} from './account-evidence.js';
import { currentRows, memoryCandidates, resolveBotMemoryScope } from './account-recall.js';
import {
  currentRevision,
  readSettings,
  revisionProjection,
  type AccountMemoryDisclosureScope,
  type MemoryRow,
} from './account-store.js';
import { ACCOUNT_CANDIDATE_WINDOW, RUN_RECENT_BACKGROUND_LIMIT } from './budget.js';
import { validateReadSource } from './recall/authorization.js';
import {
  extractLexicalQuery,
  sqlTriggerHintMatches,
  triggerHintMatches,
} from './recall/lexical.js';
import {
  currentRevisionJoin,
  memoryRevisionProjection,
  type MemoryRevisionRow,
} from './records/revisions.js';
import type { MemoryRecallResult, MemorySources } from './types.js';

export type MemoryStoreKind = 'note' | 'account';
export type MemoryMatchKind = 'exact_id' | 'literal' | 'semantic' | 'recent_context';

export interface MemoryAuthorityRef {
  store: MemoryStoreKind;
  id: string;
  revision: number;
}

export interface UnifiedMemoryCandidate {
  /** Primary authoritative identity for this candidate. */
  ref: MemoryAuthorityRef;
  /** All authoritative refs represented after cross-store text deduplication. */
  refs: MemoryAuthorityRef[];
  matchKind: MemoryMatchKind;
  /** 0 = exact identifier, 1 = lexical/semantic match, 2 = recent background context. */
  rankTier: 0 | 1 | 2;
  score: number;
  title: string | null;
  scope: string | null;
  content: string;
  updatedAt: string;
  disclosureScope: AccountMemoryDisclosureScope;
  sourceSummary: {
    kind: 'manual' | 'explicit_chat' | 'compact' | 'learned_chat' | 'learned_office' | 'webpage';
    readable: boolean;
  };
}

export interface OmittedMemoryStore {
  store: MemoryStoreKind;
  reason: 'policy_blocked' | 'binding_mismatch' | 'unavailable';
}

export interface UnifiedMemoryRecallResult {
  items: UnifiedMemoryCandidate[];
  /** Explicitly separated recent background entries; never mixed into `items`. */
  recentBackground: UnifiedMemoryCandidate[];
  completeness: 'complete' | 'degraded' | 'incomplete';
  omittedStores: OmittedMemoryStore[];
}

export interface UnifiedMemoryRecallInput {
  ownerId: string;
  query: string;
  limit?: number;
  allowedStores?: readonly MemoryStoreKind[];
  /** When set, account-store candidates are filtered strictly to this disclosure scope. */
  disclosureScope?: AccountMemoryDisclosureScope;
  /** Optional Bot/model scope; when omitted, account reads run under owner management auth. */
  botScope?: { botId: string; binding: AccountInferenceBinding | null };
  /** Only populate `recentBackground` when explicitly requested by the caller. */
  includeRecentBackground?: boolean;
  signal?: AbortSignal;
  office?: RecallOffice;
}

export type ScoredNoteRecallItem = MemoryRecallResult['items'][number] & {
  idHits?: number;
  lexicalScore?: number;
};
export type ScoredNoteRecallResult = Omit<MemoryRecallResult, 'items'> & {
  items: ScoredNoteRecallItem[];
};
type ScoredAccountRow = MemoryRow & {
  id_hits?: number;
  user_score?: number;
  core_id_hits?: number;
  core_user_score?: number;
  totalEvidenceCount?: number;
};

// Single PostgreSQL-authoritative dedup normalization (locale-independent):
//   1. Unicode NFKC (PostgreSQL built-in UTF-8 table)
//   2. ASCII case folding (A-Z -> a-z)
//   3. Collapse explicit whitespace & BOM set (including U+FEFF, U+1680, U+2028, U+2029)
//   4. Trim leading/trailing ASCII space
// All discovery, backfill, recentBackground exclusion, and Phase 3 grouping keys are
// produced solely by this PostgreSQL expression so cross-runtime Unicode version drift
// between JS and PostgreSQL can never cause backfill misses.
const sqlNormalized = (expr: string) =>
  `btrim(regexp_replace(translate(normalize(${expr}, NFKC), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz'), E'[\\u0009\\u000a\\u000b\\u000c\\u000d \\u1680\\u2028\\u2029\\ufeff]+', ' ', 'g'), ' ')`;

async function normalizeTextsInPg(
  queryable: Pick<Pool | PoolClient, 'query'>,
  texts: readonly string[],
): Promise<Map<string, string>> {
  const unique = [...new Set(texts)];
  if (unique.length === 0) return new Map();
  const { rows } = await queryable.query<{ raw: string; norm: string }>(
    `SELECT t.raw, ${sqlNormalized('t.raw')} AS norm FROM unnest($1::text[]) AS t(raw)`,
    [unique],
  );
  return new Map(rows.map((r) => [r.raw, r.norm]));
}

const ownerAccountSearchSql = `WITH active_rows AS (
  SELECT ${revisionProjection}, scope.kind,
    lower(r.title || ' ' || r.scope || ' ' || array_to_string(r.trigger_hints, ' ')) AS card_text,
    lower(r.title || ' ' || r.scope) AS core_card_text,
    lower(r.summary) AS body_text
  ${currentRevision}
  CROSS JOIN LATERAL (
    SELECT CASE WHEN jsonb_array_length(r.evidence)=0 THEN 0
                WHEN bool_or(e->>'kind' IN ('chat','webpage') AND e->>'epoch'='manual') THEN 0
                WHEN bool_or(e->>'kind'='chat' AND e->>'epoch'=$6) THEN 1
                WHEN bool_or(e->>'kind'='office' AND e->>'epoch'=$7) THEN 2 END AS kind
    FROM jsonb_array_elements(r.evidence) e
  ) scope
  WHERE m.owner_id=$1 AND NOT m.forgotten AND scope.kind IS NOT NULL
    AND ($8::text IS NULL OR r.disclosure_scope=$8)
),
corpus AS (
  SELECT count(*)::double precision AS total_docs FROM active_rows
),
term_idf AS (
  SELECT t AS term,
    ln((corpus.total_docs + 1.0) / (
      coalesce((
        SELECT count(*)::double precision FROM active_rows a
        WHERE strpos(a.card_text, t) > 0 OR strpos(a.body_text, t) > 0
      ), 0.0) + 1.0
    )) + 1.0 AS idf
  FROM unnest($4::text[]) AS t
  CROSS JOIN corpus
),
query_idf AS (
  SELECT coalesce(sum(idf), 0.0) AS total_idf FROM term_idf
),
matched AS (
  SELECT a.*,
    CASE WHEN cardinality($2::text[]) > 0
      THEN coalesce((
        SELECT count(*)::integer FROM unnest($2::text[]) p
        WHERE (a.title || ' ' || a.scope || ' ' || array_to_string(a.trigger_hints, ' ') || ' ' || a.summary) ~* p
      ), 0)
      ELSE 0 END AS id_hits,
    CASE WHEN cardinality($2::text[]) > 0
      THEN coalesce((
        SELECT count(*)::integer FROM unnest($2::text[]) p
        WHERE (a.title || ' ' || a.scope || ' ' || a.summary) ~* p
      ), 0)
      ELSE 0 END AS core_id_hits,
    (
      CASE WHEN cardinality($3::text[]) > 0
        THEN coalesce((
          SELECT sum(CASE WHEN a.card_text ~* p THEN 80 WHEN a.summary ~* p THEN 40 ELSE 0 END)
          FROM unnest($3::text[]) p
        ), 0)
        ELSE 0 END +
      CASE WHEN cardinality(a.trigger_hints) > 0 AND $11::text <> ''
        THEN coalesce((
          SELECT count(*)::integer * 120
          FROM unnest(a.trigger_hints) h
          WHERE ${sqlTriggerHintMatches('$11::text', 'h')}
        ), 0)
        ELSE 0 END +
      CASE WHEN cardinality($4::text[]) > 0
        THEN coalesce((
          SELECT CASE
            WHEN count(*) >= $9::int
              AND (
                cardinality($4::text[]) < 4
                OR sum(ti.idf) >= (SELECT total_idf FROM query_idf) * 0.20
                OR count(*) FILTER (WHERE strpos(a.card_text, ti.term) > 0) >= 2
              )
            THEN round(sum(
              CASE WHEN strpos(a.card_text, ti.term) > 0 THEN ti.idf * 18.0 ELSE ti.idf * 10.0 END
            ))
            ELSE 0 END
          FROM term_idf ti
          WHERE strpos(a.card_text, ti.term) > 0 OR strpos(a.body_text, ti.term) > 0
        ), 0)
        ELSE 0 END
    )::integer AS base_score,
    (
      CASE WHEN cardinality($3::text[]) > 0
        THEN coalesce((
          SELECT sum(CASE WHEN a.core_card_text ~* p THEN 80 WHEN a.summary ~* p THEN 40 ELSE 0 END)
          FROM unnest($3::text[]) p
        ), 0)
        ELSE 0 END +
      CASE WHEN cardinality($4::text[]) > 0
        THEN coalesce((
          SELECT CASE
            WHEN count(*) >= $9::int
              AND (
                cardinality($4::text[]) < 4
                OR sum(ti.idf) >= (SELECT total_idf FROM query_idf) * 0.20
                OR count(*) FILTER (WHERE strpos(a.core_card_text, ti.term) > 0) >= 2
              )
            THEN round(sum(
              CASE WHEN strpos(a.core_card_text, ti.term) > 0 THEN ti.idf * 18.0 ELSE ti.idf * 10.0 END
            ))
            ELSE 0 END
          FROM term_idf ti
          WHERE strpos(a.core_card_text, ti.term) > 0 OR strpos(a.body_text, ti.term) > 0
        ), 0)
        ELSE 0 END
    )::integer AS core_base_score
  FROM active_rows a
),
scored AS (
  SELECT *,
    (
      base_score +
      CASE
        WHEN $5::text IS NOT NULL AND ($10::boolean IS FALSE OR id_hits > 0 OR base_score > 0) THEN
          CASE
            WHEN strpos(card_text, $5) > 0 THEN 40
            WHEN strpos(body_text, $5) > 0 THEN 20
            ELSE 0
          END
        ELSE 0
      END
    )::integer AS user_score,
    (
      core_base_score +
      CASE
        WHEN $5::text IS NOT NULL AND ($10::boolean IS FALSE OR core_id_hits > 0 OR core_base_score > 0) THEN
          CASE
            WHEN strpos(core_card_text, $5) > 0 THEN 40
            WHEN strpos(body_text, $5) > 0 THEN 20
            ELSE 0
          END
        ELSE 0
      END
    )::integer AS core_user_score
  FROM matched
),
ranked AS (
  SELECT id,revision,category,title,summary,scope,disclosure_scope,trigger_hints,evidence,created_at,
    id_hits,user_score,core_id_hits,core_user_score,
    row_number() OVER (PARTITION BY kind ORDER BY id_hits DESC, user_score DESC, created_at DESC, id) AS n
  FROM scored
  WHERE id_hits > 0 OR user_score > 0
)
SELECT id,revision,category,title,summary,scope,disclosure_scope,trigger_hints,evidence,created_at,
       id_hits,user_score,core_id_hits,core_user_score
FROM ranked
WHERE n <= ${ACCOUNT_CANDIDATE_WINDOW}
ORDER BY id_hits DESC, user_score DESC, created_at DESC, id`;

function accountSourceKind(
  row: MemoryRow,
): UnifiedMemoryCandidate['sourceSummary']['kind'] {
  if (!row.evidence.length) return 'manual';
  if (row.evidence.some((e) => e.kind === 'chat' && e.epoch === 'manual')) return 'explicit_chat';
  if (row.evidence.some((e) => e.kind === 'webpage')) return 'webpage';
  if (row.evidence.some((e) => e.kind === 'chat')) return 'learned_chat';
  return 'learned_office';
}

function refKey(ref: MemoryAuthorityRef): string {
  return `${ref.store}:${ref.id.toLowerCase()}:${ref.revision}`;
}

function isInaccessible(error: unknown): boolean {
  return (
    error instanceof ApplicationError &&
    (httpStatusForError(error.code) === 403 || httpStatusForError(error.code) === 404)
  );
}

function scoreContentLocally(
  content: string,
  query: string,
  cardExtras?: { cardText?: string; triggerHints?: readonly string[] },
): { idHits: number; score: number } {
  const lex = extractLexicalQuery(query);
  const card = (cardExtras?.cardText ?? '').toLowerCase();
  const body = content.toLowerCase();
  const full = card ? `${card} ${body}` : body;
  let idHits = 0;
  for (const p of lex.identifierPatterns) {
    if (new RegExp(p, 'i').test(full)) idHits++;
  }
  let base = 0;
  for (const p of lex.shortTokenPatterns) {
    const re = new RegExp(p, 'i');
    if (card && re.test(card)) base += 80;
    else if (re.test(content)) base += 40;
  }
  if (cardExtras?.triggerHints?.length && lex.normalizedQuery) {
    for (const h of cardExtras.triggerHints) {
      if (triggerHintMatches(lex.normalizedQuery, h)) base += 120;
    }
  }
  let termHits = 0;
  let termPoints = 0;
  for (const t of lex.terms) {
    if (card && card.includes(t)) {
      termHits++;
      termPoints += 50;
    } else if (body.includes(t)) {
      termHits++;
      termPoints += 20;
    }
  }
  if (termHits >= lex.minTermMatches) base += termPoints;
  const hasStructured =
    lex.identifierPatterns.length > 0 || lex.shortTokenPatterns.length > 0 || lex.terms.length > 0;
  if (
    lex.exactPhrase &&
    (!hasStructured || idHits > 0 || base > 0) &&
    (card.includes(lex.exactPhrase) || body.includes(lex.exactPhrase))
  ) {
    base += card.includes(lex.exactPhrase) ? 40 : 20;
  }
  return { idHits, score: base };
}

function projectAccountCandidate(
  row: MemoryRow,
  query: string,
  meta?: { idHits?: number; userScore?: number; background?: boolean },
): UnifiedMemoryCandidate {
  const ref: MemoryAuthorityRef = { store: 'account', id: row.id, revision: row.revision };
  if (meta?.background) {
    return {
      ref,
      refs: [ref],
      matchKind: 'recent_context',
      rankTier: 2,
      score: 0,
      title: row.title,
      scope: row.scope || null,
      content: row.summary,
      updatedAt: row.created_at.toISOString(),
      disclosureScope: row.disclosure_scope,
      sourceSummary: { kind: accountSourceKind(row), readable: true },
    };
  }
  const cardText = [row.title, row.scope, ...(row.trigger_hints ?? [])].filter(Boolean).join(' ');
  const fallback = scoreContentLocally(row.summary, query, {
    cardText,
    triggerHints: row.trigger_hints,
  });
  const effectiveIdHits = meta?.idHits ?? fallback.idHits;
  const effectiveScore = meta?.userScore ?? fallback.score;
  return {
    ref,
    refs: [ref],
    matchKind: effectiveIdHits > 0 ? 'exact_id' : 'literal',
    rankTier: effectiveIdHits > 0 ? 0 : 1,
    score:
      effectiveIdHits > 0
        ? 1000 * effectiveIdHits + effectiveScore
        : Math.max(effectiveScore, 1),
    title: row.title,
    scope: row.scope || null,
    content: row.summary,
    updatedAt: row.created_at.toISOString(),
    disclosureScope: row.disclosure_scope,
    sourceSummary: { kind: accountSourceKind(row), readable: true },
  };
}

function projectNoteCandidate(
  row: {
    id: string;
    revision: number;
    content: string;
    category: string | null;
    triggerHints?: readonly string[];
    sourceKind: 'explicit' | 'compact' | 'manual';
    updatedAt: string;
    match?: 'literal' | 'semantic' | 'unfiltered';
    idHits?: number;
    lexicalScore?: number;
  },
  query: string,
): UnifiedMemoryCandidate {
  const cardText = (row.triggerHints ?? []).join(' ');
  const fallback =
    row.idHits === undefined || row.lexicalScore === undefined
      ? scoreContentLocally(row.content, query, {
          cardText,
          triggerHints: row.triggerHints,
        })
      : null;
  const idHits = row.idHits ?? fallback!.idHits;
  const score = row.lexicalScore ?? fallback!.score;
  const matchKind: MemoryMatchKind =
    idHits > 0 ? 'exact_id' : row.match === 'semantic' ? 'semantic' : 'literal';
  const ref: MemoryAuthorityRef = { store: 'note', id: row.id, revision: row.revision };
  return {
    ref,
    refs: [ref],
    matchKind,
    rankTier: idHits > 0 ? 0 : 1,
    score: idHits > 0 ? 1000 * idHits + score : Math.max(score, 1),
    title: null,
    scope: row.category,
    content: row.content,
    updatedAt: row.updatedAt,
    disclosureScope: 'private_readonly',
    sourceSummary: {
      kind:
        row.sourceKind === 'manual'
          ? 'manual'
          : row.sourceKind === 'compact'
            ? 'compact'
            : 'explicit_chat',
      readable: true,
    },
  };
}

function compareCandidates(a: UnifiedMemoryCandidate, b: UnifiedMemoryCandidate): number {
  if (a.rankTier !== b.rankTier) return a.rankTier - b.rankTier;
  if (a.score !== b.score) return b.score - a.score;
  return b.updatedAt.localeCompare(a.updatedAt);
}

type PooledCandidate = {
  candidate: UnifiedMemoryCandidate;
  /** True only for direct store query hits; false for dedup-key authoritative ref backfill. */
  directHit: boolean;
  /** PostgreSQL-computed dedup key (single normalization authority across all phases). */
  dedupKey: string;
};

type PooledBackground = {
  candidate: UnifiedMemoryCandidate;
  dedupKey: string;
};

/**
 * Controlled cross-store read orchestration (Phase 2A):
 *
 * Strictly executes in three ordered phases so NO remote office check ever runs after
 * final authorization confirmation and NO revocation window exists between stores:
 *   1. Discovery & remote office verification across allowed stores (all discovered
 *      direct-hit groups without premature limit truncation, PostgreSQL-authoritative
 *      dedup key computation, full-key authoritative ref backfill, and optional recent
 *      background).
 *   2. Single-transaction atomic local revalidation following the repo's canonical lock
 *      order: `accounts (FOR SHARE)` -> `lockOwner` (botScope only, matching `resume-run`
 *      and `runtime-compact`) -> `r3_memories (FOR SHARE, sorted)` ->
 *      `account_memory_settings` / `account_memories (FOR SHARE, sorted)`.
 *   3. Projection rebuild strictly from post-revalidation surviving direct-hit groups
 *      (revoked hits never promote backfill-only candidates), followed by global re-sort
 *      and final `limit` truncation.
 */
export async function readUnifiedMemoryCandidates(
  pool: Pool,
  sources: MemorySources,
  recallNotes: (
    ownerId: string,
    input: { query: string; limit?: number },
    signal?: AbortSignal,
  ) => Promise<ScoredNoteRecallResult>,
  input: UnifiedMemoryRecallInput,
): Promise<UnifiedMemoryRecallResult> {
  if (!isUuid(input.ownerId)) throw validationError('invalid owner');
  const query = input.query.trim();
  const limit = input.limit ?? 10;
  // Cap public search limit at `ACCOUNT_CANDIDATE_WINDOW` so we never claim `complete`
  // when the account store's per-bucket candidate window cannot supply the requested count.
  if (
    !query ||
    query.length > 500 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > ACCOUNT_CANDIDATE_WINDOW
  ) {
    throw validationError('invalid unified memory search');
  }

  const requestedStores = new Set<MemoryStoreKind>(input.allowedStores ?? ['account', 'note']);
  const omittedStores: OmittedMemoryStore[] = [];
  let completeness: UnifiedMemoryRecallResult['completeness'] = 'complete';
  const fetchLimit = Math.min(Math.max(limit * 2, limit + 4), ACCOUNT_CANDIDATE_WINDOW);

  const office = input.office ?? createOfficeLearning(pool);
  const verifyOffice = evidenceVerifier(input.ownerId, office);
  const verifiedAccountEvidence = new Map<string, MemoryRow['evidence']>();
  const accountDirectCoreScores = new Map<string, { coreIdHits: number; coreUserScore: number }>();

  const candidatePoolMap = new Map<string, PooledCandidate>();
  const addToPool = (
    candidate: UnifiedMemoryCandidate,
    directHit: boolean,
    dedupKey: string,
  ) => {
    const key = refKey(candidate.ref);
    const existing = candidatePoolMap.get(key);
    if (existing) {
      if (!existing.directHit && directHit) {
        candidatePoolMap.set(key, { candidate, directHit: true, dedupKey });
      }
      return;
    }
    candidatePoolMap.set(key, { candidate, directHit, dedupKey });
  };

  let accountBindingEpoch: string | null = null;
  const accountPolicyBlocked = !requestedStores.has('account');
  let accountBindingRevoked = false;
  const isAccountOmitted = () => accountPolicyBlocked || accountBindingRevoked;
  const markAccountOmitted = (reason: OmittedMemoryStore['reason']) => {
    if (reason === 'binding_mismatch') accountBindingRevoked = true;
    if (!omittedStores.some((s) => s.store === 'account')) {
      omittedStores.push({ store: 'account', reason });
    }
  };

  const compareAccountRows = (a: ScoredAccountRow, b: ScoredAccountRow) =>
    (b.id_hits ?? 0) - (a.id_hits ?? 0) ||
    (b.user_score ?? 0) - (a.user_score ?? 0) ||
    b.created_at.getTime() - a.created_at.getTime() ||
    a.id.localeCompare(b.id);

  async function runRemoteOfficeChecks<T extends ScoredAccountRow>(
    rows: readonly T[],
    maxSelect: number,
    options?: { enforceCoreOnPartialRevocation?: boolean },
  ): Promise<T[]> {
    // Ensure direct-hit input order strictly matches `compareAccountRows` (without
    // Bot-scope `bot_tiebreak` skew from `memoryCandidates`) so every subsequent row
    // is a true upper bound under Unified ranking for branch-and-bound early stopping.
    const ordered = options?.enforceCoreOnPartialRevocation
      ? [...rows].sort(compareAccountRows)
      : rows;
    const passed: T[] = [];
    let anyDowngraded = false;
    for (let i = 0; i < ordered.length; i++) {
      const row = ordered[i]!;
      const key = refKey({ store: 'account', id: row.id, revision: row.revision });
      const totalCount = row.totalEvidenceCount ?? row.evidence.length;
      const cached = verifiedAccountEvidence.get(key);
      if (cached !== undefined) {
        if (
          options?.enforceCoreOnPartialRevocation &&
          totalCount > 0 &&
          cached.length < totalCount
        ) {
          if ((row.core_id_hits ?? 0) <= 0 && (row.core_user_score ?? 0) <= 0) {
            continue;
          }
          anyDowngraded = true;
          passed.push({
            ...row,
            trigger_hints: [],
            id_hits: row.core_id_hits,
            user_score: row.core_user_score,
          });
        } else {
          passed.push(row);
        }
      } else {
        const local = row.evidence.filter((e) => e.kind === 'chat' || e.kind === 'webpage');
        const check =
          local.length || !row.evidence.length
            ? { sources: local, unavailable: [] }
            : await verifyOffice(row.evidence);
        if (check.unavailable.length) completeness = 'incomplete';
        if (!row.evidence.length || check.sources.length) {
          if (
            options?.enforceCoreOnPartialRevocation &&
            totalCount > 0 &&
            check.sources.length < totalCount
          ) {
            // Verified source subset is smaller than the revision's full evidence list:
            // stop trusting `trigger_hints` immediately while keeping valid core matches.
            if ((row.core_id_hits ?? 0) <= 0 && (row.core_user_score ?? 0) <= 0) {
              continue;
            }
            anyDowngraded = true;
            verifiedAccountEvidence.set(key, check.sources);
            passed.push({
              ...row,
              trigger_hints: [],
              id_hits: row.core_id_hits,
              user_score: row.core_user_score,
            });
          } else {
            verifiedAccountEvidence.set(key, check.sources);
            passed.push(row);
          }
        }
      }
      if (passed.length >= maxSelect) {
        if (!options?.enforceCoreOnPartialRevocation || !anyDowngraded) break;
        const nextRow = ordered[i + 1];
        if (!nextRow) break;
        const topSoFar = [...passed].sort(compareAccountRows);
        if (compareAccountRows(topSoFar[maxSelect - 1]!, nextRow) <= 0) break;
      }
    }
    if (options?.enforceCoreOnPartialRevocation && anyDowngraded) {
      passed.sort(compareAccountRows);
      return passed.slice(0, maxSelect);
    }
    return passed;
  }

  // -------------------------------------------------------------------------
  // Phase 1a: Initial candidate discovery (note + account) — all direct hits
  // -------------------------------------------------------------------------
  const initialDirect: UnifiedMemoryCandidate[] = [];
  if (requestedStores.has('note')) {
    const noteResult = await recallNotes(input.ownerId, { query, limit: fetchLimit }, input.signal);
    if (noteResult.completeness === 'incomplete') completeness = 'incomplete';
    else if (noteResult.completeness === 'degraded' && completeness === 'complete')
      completeness = 'degraded';
    for (const item of noteResult.items) {
      initialDirect.push(projectNoteCandidate(item, query));
    }
  } else {
    omittedStores.push({ store: 'note', reason: 'policy_blocked' });
  }

  if (requestedStores.has('account')) {
    const lex = extractLexicalQuery(query);
    const hasStructured =
      lex.identifierPatterns.length > 0 || lex.shortTokenPatterns.length > 0 || lex.terms.length > 0;
    const preAccount = await withOwnerTransaction(pool, input.ownerId, async (client) => {
      if (!(await isActiveOwner(client, input.ownerId, { lock: 'share' }))) throw forbidden();
      if (input.botScope) {
        const res = await memoryCandidates(
          client,
          {
            ownerId: input.ownerId,
            botId: input.botScope.botId,
            binding: input.botScope.binding,
          },
          query,
          office,
          input.disclosureScope ? { disclosureScope: input.disclosureScope } : undefined,
        );
        if (!res.bindingEpoch) {
          return { blocked: 'binding_mismatch' as const, epoch: null, rows: [] as ScoredAccountRow[] };
        }
        return { blocked: null, epoch: res.bindingEpoch, rows: res.rows as ScoredAccountRow[] };
      }
      const settings = await readSettings(client, input.ownerId);
      const { rows } = await client.query<
        MemoryRow & {
          id_hits: number;
          user_score: number;
          core_id_hits: number;
          core_user_score: number;
        }
      >(ownerAccountSearchSql, [
        input.ownerId,
        lex.identifierPatterns,
        lex.shortTokenPatterns,
        lex.terms,
        lex.exactPhrase,
        settings?.chat_epoch ?? null,
        settings?.office_epoch ?? null,
        input.disclosureScope ?? null,
        lex.minTermMatches,
        hasStructured,
        lex.normalizedQuery,
      ]);
      const eligible = await eligibleLocalEvidence(
        client,
        input.ownerId,
        rows.flatMap((row) => row.evidence),
        settings,
        office,
      );
      let downgraded = false;
      const filtered: ScoredAccountRow[] = [];
      for (const row of rows) {
        const totalEvidenceCount = row.evidence.length;
        if (!totalEvidenceCount) {
          filtered.push({ ...row, totalEvidenceCount: 0 });
          continue;
        }
        const evidence = row.evidence.filter((source) => eligible.has(source));
        if (!evidence.length) continue;
        if (evidence.length < totalEvidenceCount) {
          downgraded = true;
          if (row.core_id_hits <= 0 && row.core_user_score <= 0) continue;
          filtered.push({
            ...row,
            evidence,
            trigger_hints: [],
            id_hits: row.core_id_hits,
            user_score: row.core_user_score,
            totalEvidenceCount,
          });
          continue;
        }
        filtered.push({ ...row, evidence, totalEvidenceCount });
      }
      if (downgraded) {
        filtered.sort(
          (a, b) =>
            (b.id_hits ?? 0) - (a.id_hits ?? 0) ||
            (b.user_score ?? 0) - (a.user_score ?? 0) ||
            b.created_at.getTime() - a.created_at.getTime() ||
            a.id.localeCompare(b.id),
        );
      }
      return {
        blocked: null,
        epoch: null,
        rows: filtered,
      };
    });

    accountBindingEpoch = preAccount.epoch;
    if (preAccount.blocked) {
      markAccountOmitted(preAccount.blocked);
    } else if (preAccount.rows.length > 0) {
      const checked = await runRemoteOfficeChecks(preAccount.rows, fetchLimit, {
        enforceCoreOnPartialRevocation: true,
      });
      for (const row of checked) {
        const key = refKey({ store: 'account', id: row.id, revision: row.revision });
        accountDirectCoreScores.set(key, {
          coreIdHits: row.core_id_hits ?? 0,
          coreUserScore: row.core_user_score ?? 0,
        });
        initialDirect.push(
          projectAccountCandidate(row, query, { idHits: row.id_hits, userScore: row.user_score }),
        );
      }
    }
  } else {
    markAccountOmitted('policy_blocked');
  }

  // Compute all Phase 1a dedup keys strictly via PostgreSQL so discovery, SQL backfill,
  // recentBackground exclusion, and Phase 3 grouping share a single Unicode authority.
  const initialDedupKeys = await normalizeTextsInPg(
    pool,
    initialDirect.map((c) => c.content),
  );
  for (const candidate of initialDirect) {
    addToPool(candidate, true, initialDedupKeys.get(candidate.content)!);
  }

  // Keep ALL discovered direct-hit normalized keys through Phase 2 so revoking a top
  // candidate never prematurely drops valid lower-ranked candidates before `limit` slicing.
  const discoveredEntries = [...candidatePoolMap.values()].sort((a, b) =>
    compareCandidates(a.candidate, b.candidate),
  );
  const discoveredKeys: string[] = [];
  const discoveredKeySet = new Set<string>();
  for (const entry of discoveredEntries) {
    if (discoveredKeySet.has(entry.dedupKey)) continue;
    discoveredKeySet.add(entry.dedupKey);
    discoveredKeys.push(entry.dedupKey);
  }

  // -------------------------------------------------------------------------
  // Phase 1b: Exhaustive authoritative ref backfill for ALL `discoveredKeys`
  //           across EVERY allowed store (not only stores absent from initial set),
  //           marked `directHit: false` so a revoked hit never promotes an unrelated
  //           backfill candidate into a query match.
  // -------------------------------------------------------------------------
  if (discoveredKeys.length > 0) {
    if (requestedStores.has('note')) {
      const noteMatches = await withOwnerTransaction(pool, input.ownerId, async (client) => {
        const { rows } = await client.query<MemoryRevisionRow & { dedup_key: string }>(
          `SELECT ${memoryRevisionProjection}, ${sqlNormalized('r.content')} AS dedup_key
           ${currentRevisionJoin}
           WHERE m.owner_id=$1 AND m.status='active'
             AND (r.expires_at IS NULL OR r.expires_at > clock_timestamp())
             AND ${sqlNormalized('r.content')} = ANY($2::text[])
           ORDER BY m.updated_at DESC, m.id`,
          [input.ownerId, discoveredKeys],
        );
        const authorized: Array<MemoryRevisionRow & { dedup_key: string }> = [];
        for (const row of rows) {
          try {
            await validateReadSource(client, sources, input.ownerId, row);
            authorized.push(row);
          } catch (error) {
            if (!isInaccessible(error)) throw error;
          }
        }
        return authorized;
      });
      for (const row of noteMatches) {
        addToPool(
          projectNoteCandidate(
            {
              id: row.id,
              revision: row.revision,
              content: row.content,
              category: row.category,
              triggerHints: row.trigger_hints,
              sourceKind: row.source_kind,
              updatedAt: row.updated_at.toISOString(),
            },
            query,
          ),
          false,
          row.dedup_key,
        );
      }
    }

    if (requestedStores.has('account') && !isAccountOmitted()) {
      const preBackfill = await withOwnerTransaction(pool, input.ownerId, async (client) => {
        let settings;
        let epoch = accountBindingEpoch;
        if (input.botScope) {
          const scopeCheck = await resolveBotMemoryScope(client, {
            ownerId: input.ownerId,
            botId: input.botScope.botId,
            binding: input.botScope.binding,
          });
          if (!scopeCheck.allowed || (epoch !== null && scopeCheck.bindingEpoch !== epoch)) {
            return {
              mismatch: true,
              epoch,
              rows: [] as Array<MemoryRow & { dedup_key: string }>,
            };
          }
          settings = scopeCheck.settings;
          epoch = scopeCheck.bindingEpoch;
        } else {
          if (!(await isActiveOwner(client, input.ownerId, { lock: 'share' }))) throw forbidden();
          settings = await readSettings(client, input.ownerId);
        }
        const { rows } = await client.query<MemoryRow & { dedup_key: string }>(
          `SELECT ${revisionProjection}, ${sqlNormalized('r.summary')} AS dedup_key
           ${currentRevision}
           WHERE m.owner_id=$1 AND NOT m.forgotten
             AND ($2::text IS NULL OR r.disclosure_scope=$2)
             AND ${sqlNormalized('r.summary')} = ANY($3::text[])
           ORDER BY r.created_at DESC, m.id`,
          [input.ownerId, input.disclosureScope ?? null, discoveredKeys],
        );
        const eligible = await eligibleLocalEvidence(
          client,
          input.ownerId,
          rows.flatMap((r) => r.evidence),
          settings,
          office,
        );
        return {
          mismatch: false,
          epoch,
          rows: rows.flatMap((row) => {
            if (!row.evidence.length) return [row];
            const evidence = row.evidence.filter((s) => eligible.has(s));
            return evidence.length ? [{ ...row, evidence }] : [];
          }),
        };
      });

      if (preBackfill.mismatch) {
        markAccountOmitted('binding_mismatch');
      } else {
        if (accountBindingEpoch === null) accountBindingEpoch = preBackfill.epoch;
        const checked = await runRemoteOfficeChecks(preBackfill.rows, preBackfill.rows.length);
        for (const row of checked) {
          addToPool(projectAccountCandidate(row, query), false, row.dedup_key);
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Phase 1c: Optional recent background discovery + remote office checks
  //           (runs BEFORE Phase 2 final revalidation so no remote call follows Phase 2)
  // -------------------------------------------------------------------------
  const bgPool: PooledBackground[] = [];
  if (
    input.includeRecentBackground &&
    Math.min(discoveredKeys.length, limit) < RUN_RECENT_BACKGROUND_LIMIT &&
    requestedStores.has('account') &&
    !isAccountOmitted()
  ) {
    const bgFetchLimit = Math.min(
      RUN_RECENT_BACKGROUND_LIMIT + discoveredKeySet.size + 8,
      ACCOUNT_CANDIDATE_WINDOW,
    );
    const preBg = await withOwnerTransaction(pool, input.ownerId, async (client) => {
      if (!(await isActiveOwner(client, input.ownerId, { lock: 'share' }))) {
        return {
          mismatch: false,
          epoch: accountBindingEpoch,
          rows: [] as Array<MemoryRow & { dedup_key: string }>,
        };
      }
      if (input.botScope) {
        const res = await memoryCandidates(
          client,
          {
            ownerId: input.ownerId,
            botId: input.botScope.botId,
            binding: input.botScope.binding,
          },
          undefined,
          office,
          input.disclosureScope ? { disclosureScope: input.disclosureScope } : undefined,
        );
        if (
          !res.bindingEpoch ||
          (accountBindingEpoch !== null && res.bindingEpoch !== accountBindingEpoch)
        ) {
          return {
            mismatch: true,
            epoch: res.bindingEpoch,
            rows: [] as Array<MemoryRow & { dedup_key: string }>,
          };
        }
        const sliced = res.rows.slice(0, bgFetchLimit);
        const bgKeys = await normalizeTextsInPg(
          client,
          sliced.map((r) => r.summary),
        );
        return {
          mismatch: false,
          epoch: res.bindingEpoch,
          rows: sliced.map((r) => ({ ...r, dedup_key: bgKeys.get(r.summary)! })),
        };
      }
      const settings = await readSettings(client, input.ownerId);
      const { rows } = await client.query<MemoryRow & { dedup_key: string }>(
        `SELECT ${revisionProjection}, ${sqlNormalized('r.summary')} AS dedup_key
         ${currentRevision}
         WHERE m.owner_id=$1 AND NOT m.forgotten
           AND ($2::text IS NULL OR r.disclosure_scope=$2)
         ORDER BY r.created_at DESC, m.id LIMIT $3`,
        [input.ownerId, input.disclosureScope ?? null, bgFetchLimit],
      );
      const eligible = await eligibleLocalEvidence(
        client,
        input.ownerId,
        rows.flatMap((r) => r.evidence),
        settings,
        office,
      );
      return {
        mismatch: false,
        epoch: null,
        rows: rows.flatMap((r) => {
          if (!r.evidence.length) return [r];
          const evidence = r.evidence.filter((e) => eligible.has(e));
          return evidence.length ? [{ ...r, evidence }] : [];
        }),
      };
    });

    if (preBg.mismatch) {
      markAccountOmitted('binding_mismatch');
    } else {
      if (accountBindingEpoch === null) accountBindingEpoch = preBg.epoch;
      const distinctPreBg = preBg.rows.filter((r) => !discoveredKeySet.has(r.dedup_key));
      const checkedBg = await runRemoteOfficeChecks(distinctPreBg, RUN_RECENT_BACKGROUND_LIMIT);
      for (const row of checkedBg) {
        bgPool.push({
          candidate: projectAccountCandidate(row, query, { background: true }),
          dedupKey: row.dedup_key,
        });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Phase 2: Single-transaction atomic local revalidation (ZERO remote I/O after
  //          this point!). Locks are acquired in canonical deadlock-free order:
  //            accounts (FOR SHARE)
  //            -> lockOwner (botScope only, matching `resume-run` & `runtime-compact`)
  //            -> r3_memories (FOR SHARE, sorted)
  //            -> account_memory_settings / account_memories (FOR SHARE, sorted).
  //          Holding all locks in ONE transaction closes the revocation window while
  //          waiting on note locks and prevents lock-order inversion deadlocks.
  // -------------------------------------------------------------------------
  const validAccountRefs = new Set<string>();
  const downgradedAccountScores = new Map<string, { coreIdHits: number; coreUserScore: number }>();
  const validNoteRefs = new Set<string>();
  const allPooledCandidates = [...candidatePoolMap.values()];
  const allAccountRefs = [
    ...allPooledCandidates
      .filter((e) => e.candidate.ref.store === 'account')
      .map((e) => e.candidate),
    ...bgPool.map((b) => b.candidate),
  ];
  const allNoteCandidates = allPooledCandidates
    .filter((e) => e.candidate.ref.store === 'note')
    .map((e) => e.candidate);

  const checkAccount = !isAccountOmitted() && allAccountRefs.length > 0;
  const checkNotes = allNoteCandidates.length > 0;

  if (checkAccount || checkNotes) {
    const uniqueAccRefs: Array<{ id: string; revision: number; key: string }> = [];
    if (checkAccount) {
      const seenAcc = new Set<string>();
      for (const c of allAccountRefs) {
        const k = refKey(c.ref);
        if (seenAcc.has(k)) continue;
        seenAcc.add(k);
        uniqueAccRefs.push({ id: c.ref.id, revision: c.ref.revision, key: k });
      }
    }
    const uniqueNoteIds = checkNotes
      ? [...new Set(allNoteCandidates.map((c) => c.ref.id.toLowerCase()))].sort()
      : [];

    const finalLocal = await withOwnerTransaction(pool, input.ownerId, async (client) => {
      if (!(await isActiveOwner(client, input.ownerId, { lock: 'share' }))) throw forbidden();

      // When `botScope` is active, acquire `lockOwner` BEFORE `r3_memories` to match the
      // canonical lock order used by `resume-run.ts` and `runtime-compact.ts` (which take
      // `lockOwner` -> `validateMemoryRevisions` `FOR UPDATE`), eliminating deadlock cycles.
      if (input.botScope && uniqueAccRefs.length > 0) {
        await lockOwner(client, input.ownerId);
      }

      // Acquire note identity locks BEFORE account row/settings evaluation so any account
      // forget, disclosure downgrade, or binding change committed before/during lock wait
      // is strictly observed in the same transaction.
      if (uniqueNoteIds.length > 0) {
        await client.query(
          `SELECT id FROM r3_memories WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR SHARE`,
          [input.ownerId, uniqueNoteIds],
        );
      }

      let bindingMismatch = false;
      const validAcc: string[] = [];
      const downgradedAcc: Array<{ key: string; coreIdHits: number; coreUserScore: number }> = [];
      if (uniqueAccRefs.length > 0) {
        let settings;
        if (input.botScope) {
          const scopeCheck = await resolveBotMemoryScope(client, {
            ownerId: input.ownerId,
            botId: input.botScope.botId,
            binding: input.botScope.binding,
          });
          if (
            !scopeCheck.allowed ||
            (accountBindingEpoch !== null && scopeCheck.bindingEpoch !== accountBindingEpoch)
          ) {
            bindingMismatch = true;
          } else {
            settings = scopeCheck.settings;
          }
        } else {
          settings = await readSettings(client, input.ownerId, 'share');
        }
        if (!bindingMismatch) {
          const current = await currentRows(client, input.ownerId, uniqueAccRefs);
          const allVerifiedEvidence = uniqueAccRefs.flatMap(
            (u) => verifiedAccountEvidence.get(u.key) ?? [],
          );
          const eligible = await eligibleLocalEvidence(
            client,
            input.ownerId,
            allVerifiedEvidence,
            settings ?? null,
            office,
          );
          for (let i = 0; i < uniqueAccRefs.length; i++) {
            const row = current[i];
            const meta = uniqueAccRefs[i]!;
            if (!row) continue;
            if (input.disclosureScope && row.disclosure_scope !== input.disclosureScope) continue;
            const verifiedSources = verifiedAccountEvidence.get(meta.key) ?? [];
            const surviving = verifiedSources.filter((s) => eligible.has(s));
            if (row.evidence.length && !surviving.length) continue;
            // If any source on this revision was revoked before or during Phase 2, stop
            // honoring hint-only matches immediately and downgrade surviving direct hits to
            // their hint-free core scores.
            if (row.evidence.length > 0 && surviving.length < row.evidence.length) {
              const core = accountDirectCoreScores.get(meta.key);
              if (core) {
                if (core.coreIdHits <= 0 && core.coreUserScore <= 0) continue;
                downgradedAcc.push({
                  key: meta.key,
                  coreIdHits: core.coreIdHits,
                  coreUserScore: core.coreUserScore,
                });
              }
            }
            validAcc.push(meta.key);
          }
        }
      }

      const validNotes: string[] = [];
      if (uniqueNoteIds.length > 0) {
        const { rows } = await client.query<
          MemoryRevisionRow & { status: string; unexpired: boolean }
        >(
          `SELECT ${memoryRevisionProjection},
                  (r.expires_at IS NULL OR r.expires_at > clock_timestamp()) AS unexpired
           ${currentRevisionJoin}
           WHERE m.owner_id=$1 AND m.id=ANY($2::uuid[])
           ORDER BY m.id`,
          [input.ownerId, uniqueNoteIds],
        );
        const byId = new Map(rows.map((row) => [row.id.toLowerCase(), row]));
        for (const c of allNoteCandidates) {
          const row = byId.get(c.ref.id.toLowerCase());
          if (!row || row.status !== 'active' || !row.unexpired || row.revision !== c.ref.revision)
            continue;
          try {
            await validateReadSource(client, sources, input.ownerId, row);
            validNotes.push(refKey(c.ref));
          } catch (error) {
            if (!isInaccessible(error)) throw error;
          }
        }
      }

      return { bindingMismatch, validAcc, downgradedAcc, validNotes };
    });

    if (finalLocal.bindingMismatch) {
      markAccountOmitted('binding_mismatch');
    } else {
      for (const k of finalLocal.validAcc) validAccountRefs.add(k);
      for (const d of finalLocal.downgradedAcc) {
        downgradedAccountScores.set(d.key, {
          coreIdHits: d.coreIdHits,
          coreUserScore: d.coreUserScore,
        });
      }
    }
    for (const k of finalLocal.validNotes) validNoteRefs.add(k);
  }

  // Apply any concurrent Phase-2 partial-revocation core-score downgrades before Phase 3 sorting.
  if (downgradedAccountScores.size > 0) {
    for (const entry of allPooledCandidates) {
      if (!entry.directHit || entry.candidate.ref.store !== 'account') continue;
      const core = downgradedAccountScores.get(refKey(entry.candidate.ref));
      if (!core) continue;
      entry.candidate = {
        ...entry.candidate,
        matchKind: core.coreIdHits > 0 ? 'exact_id' : 'literal',
        rankTier: core.coreIdHits > 0 ? 0 : 1,
        score:
          core.coreIdHits > 0
            ? 1000 * core.coreIdHits + core.coreUserScore
            : Math.max(core.coreUserScore, 1),
      };
    }
  }

  // -------------------------------------------------------------------------
  // Phase 3: Rebuild display projections strictly from post-revalidation surviving
  //          direct-hit candidates, re-sort globally, and apply `limit` last.
  // -------------------------------------------------------------------------
  const isSurviving = (c: UnifiedMemoryCandidate): boolean => {
    const k = refKey(c.ref);
    if (c.ref.store === 'account') return !isAccountOmitted() && validAccountRefs.has(k);
    return validNoteRefs.has(k);
  };

  const groupsByKey = new Map<string, PooledCandidate[]>();
  for (const entry of allPooledCandidates) {
    const list = groupsByKey.get(entry.dedupKey);
    if (list) list.push(entry);
    else groupsByKey.set(entry.dedupKey, [entry]);
  }

  const finalItems: UnifiedMemoryCandidate[] = [];
  for (const key of discoveredKeys) {
    const group = groupsByKey.get(key) ?? [];
    const surviving = group.filter((e) => isSurviving(e.candidate));
    const survivingDirect = surviving
      .filter((e) => e.directHit)
      .sort((a, b) => compareCandidates(a.candidate, b.candidate));
    if (survivingDirect.length === 0) {
      // Only mark `incomplete` when a direct-hit candidate from an allowed, non-omitted
      // store disappeared during revalidation (never suppress note loss when account is
      // policy-blocked via `allowedStores: ['note']`).
      const lostAllowedDirectHit = group.some(
        (e) => e.directHit && (e.candidate.ref.store === 'note' || !isAccountOmitted()),
      );
      if (lostAllowedDirectHit) completeness = 'incomplete';
      continue;
    }
    const primary = survivingDirect[0]!.candidate;
    const refs: MemoryAuthorityRef[] = [primary.ref];
    const seen = new Set<string>([refKey(primary.ref)]);
    const orderedSurviving = [...surviving].sort(
      (a, b) =>
        Number(b.directHit) - Number(a.directHit) || compareCandidates(a.candidate, b.candidate),
    );
    for (const entry of orderedSurviving) {
      const k = refKey(entry.candidate.ref);
      if (seen.has(k)) continue;
      seen.add(k);
      refs.push(entry.candidate.ref);
    }
    finalItems.push({
      ...primary,
      refs,
    });
  }

  finalItems.sort(compareCandidates);
  const truncatedItems = finalItems.slice(0, limit);

  const finalBg: UnifiedMemoryCandidate[] = [];
  const maxBg = Math.max(0, RUN_RECENT_BACKGROUND_LIMIT - truncatedItems.length);
  const bgSeenKeys = new Set(
    truncatedItems.map((i) => candidatePoolMap.get(refKey(i.ref))!.dedupKey),
  );
  for (const bg of bgPool) {
    if (finalBg.length >= maxBg) break;
    if (!isSurviving(bg.candidate)) continue;
    if (bgSeenKeys.has(bg.dedupKey)) continue;
    bgSeenKeys.add(bg.dedupKey);
    finalBg.push(bg.candidate);
  }

  return {
    items: truncatedItems,
    recentBackground: finalBg,
    completeness,
    omittedStores,
  };
}
