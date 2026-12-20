import { httpStatusForError } from '@along/contracts';
import type { Pool } from 'pg';
import { withOwnerTransaction } from '../../db/transaction.js';
import { ApplicationError, forbidden, isUuid, validationError } from '../../platform/errors.js';
import { isActiveOwner } from '../identity/public.js';
import type { AccountInferenceBinding } from '../model-providers/public.js';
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
import { extractLexicalQuery } from './recall/lexical.js';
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

type ScoredAccountRow = MemoryRow & { id_hits?: number; user_score?: number };

// SQL normalization equivalent to `normalizeDedupKey`: NFKC -> lower -> collapse all
// whitespace (including \r, \n, \t) to single ASCII space -> btrim ASCII space.
const sqlNormalized = (expr: string) =>
  `btrim(regexp_replace(lower(normalize(${expr}, NFKC)), '\\s+', ' ', 'g'))`;

const ownerAccountSearchSql = `WITH matched AS (
  SELECT ${revisionProjection}, scope.kind,
    CASE WHEN cardinality($2::text[]) > 0
      THEN coalesce((SELECT count(*)::integer FROM unnest($2::text[]) p
                     WHERE (r.title || ' ' || r.scope || ' ' || r.summary) ~* p), 0)
      ELSE 0 END AS id_hits,
    (
      CASE WHEN cardinality($3::text[]) > 0
        THEN coalesce((SELECT sum(CASE WHEN (r.title || ' ' || r.scope) ~* p THEN 80
                                       WHEN r.summary ~* p THEN 40 ELSE 0 END)
                       FROM unnest($3::text[]) p), 0)
        ELSE 0 END +
      CASE WHEN cardinality($4::text[]) > 0
        THEN coalesce((SELECT CASE WHEN count(*) FILTER (
                         WHERE strpos(lower(r.title || ' ' || r.scope || ' ' || r.summary), term) > 0
                       ) >= $9::int
                       THEN sum(CASE WHEN strpos(lower(r.title || ' ' || r.scope), term) > 0 THEN 30
                                     WHEN strpos(lower(r.summary), term) > 0 THEN 10 ELSE 0 END)
                       ELSE 0 END
                       FROM unnest($4::text[]) term), 0)
        ELSE 0 END
    )::integer AS base_score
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
scored AS (
  SELECT *,
    (
      base_score +
      CASE
        WHEN $5::text IS NOT NULL AND ($10::boolean IS FALSE OR id_hits > 0 OR base_score > 0) THEN
          CASE
            WHEN strpos(lower(title || ' ' || scope), $5) > 0 THEN 40
            WHEN strpos(lower(summary), $5) > 0 THEN 20
            ELSE 0
          END
        ELSE 0
      END
    )::integer AS user_score
  FROM matched
),
ranked AS (
  SELECT id,revision,category,title,summary,scope,disclosure_scope,evidence,created_at,id_hits,user_score,
    row_number() OVER (PARTITION BY kind ORDER BY id_hits DESC, user_score DESC, created_at DESC, id) AS n
  FROM scored
  WHERE id_hits > 0 OR user_score > 0
)
SELECT id,revision,category,title,summary,scope,disclosure_scope,evidence,created_at,id_hits,user_score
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

function normalizeDedupKey(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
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

function scoreContentLocally(content: string, query: string): { idHits: number; score: number } {
  const lex = extractLexicalQuery(query);
  const lower = content.toLowerCase();
  let idHits = 0;
  for (const p of lex.identifierPatterns) {
    if (new RegExp(p, 'i').test(content)) idHits++;
  }
  let base = 0;
  for (const p of lex.shortTokenPatterns) {
    if (new RegExp(p, 'i').test(content)) base += 60;
  }
  let termHits = 0;
  for (const t of lex.terms) {
    if (lower.includes(t)) termHits++;
  }
  if (termHits >= lex.minTermMatches) base += termHits * 20;
  const hasStructured =
    lex.identifierPatterns.length > 0 || lex.shortTokenPatterns.length > 0 || lex.terms.length > 0;
  if (
    lex.exactPhrase &&
    (!hasStructured || idHits > 0 || base > 0) &&
    lower.includes(lex.exactPhrase)
  )
    base += 40;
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
  const fallback = scoreContentLocally(`${row.title} ${row.scope} ${row.summary}`, query);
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
    sourceKind: 'explicit' | 'compact' | 'manual';
    updatedAt: string;
    match?: 'literal' | 'semantic' | 'unfiltered';
  },
  query: string,
): UnifiedMemoryCandidate {
  const { idHits, score } = scoreContentLocally(row.content, query);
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

/**
 * Controlled cross-store read orchestration (Phase 2A):
 *
 * Strictly executes in three ordered phases so NO remote office check ever runs after
 * final authorization confirmation:
 *   1. Discovery & remote office verification across allowed stores (items, full-key
 *      authoritative ref backfill, and optional recent background).
 *   2. Final local revalidation of ALL surviving account refs (including botScope and
 *      initialBindingEpoch) and ALL surviving note refs (locked FOR SHARE, active,
 *      unexpired, and source-readable). Binding mismatch purges all account candidates.
 *   3. Projection rebuild strictly from post-revalidation surviving candidates, ensuring
 *      display fields always come from a verified surviving primary ref and `refs` holds
 *      every surviving authoritative `(store, id, revision)` triple.
 */
export async function readUnifiedMemoryCandidates(
  pool: Pool,
  sources: MemorySources,
  recallNotes: (
    ownerId: string,
    input: { query: string; limit?: number },
    signal?: AbortSignal,
  ) => Promise<MemoryRecallResult>,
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
  const accountRowsByRef = new Map<string, MemoryRow>();

  const candidatePool: UnifiedMemoryCandidate[] = [];
  const seenCandidateRefs = new Set<string>();
  const addToPool = (candidate: UnifiedMemoryCandidate) => {
    const key = refKey(candidate.ref);
    if (seenCandidateRefs.has(key)) return;
    seenCandidateRefs.add(key);
    candidatePool.push(candidate);
  };

  let accountBindingEpoch: string | null = null;
  let accountOmitted = !requestedStores.has('account');
  const markAccountOmitted = (reason: OmittedMemoryStore['reason']) => {
    accountOmitted = true;
    if (!omittedStores.some((s) => s.store === 'account')) {
      omittedStores.push({ store: 'account', reason });
    }
  };

  async function runRemoteOfficeChecks(
    rows: readonly ScoredAccountRow[],
    maxSelect: number,
  ): Promise<ScoredAccountRow[]> {
    const passed: ScoredAccountRow[] = [];
    for (const row of rows) {
      const local = row.evidence.filter((e) => e.kind === 'chat' || e.kind === 'webpage');
      const check =
        local.length || !row.evidence.length
          ? { sources: local, unavailable: [] }
          : await verifyOffice(row.evidence);
      if (check.unavailable.length) completeness = 'incomplete';
      if (!row.evidence.length || check.sources.length) {
        const key = refKey({ store: 'account', id: row.id, revision: row.revision });
        verifiedAccountEvidence.set(key, check.sources);
        accountRowsByRef.set(key, row);
        passed.push(row);
      }
      if (passed.length >= maxSelect) break;
    }
    return passed;
  }

  // -------------------------------------------------------------------------
  // Phase 1a: Initial candidate discovery (note + account)
  // -------------------------------------------------------------------------
  if (requestedStores.has('note')) {
    const noteResult = await recallNotes(input.ownerId, { query, limit: fetchLimit }, input.signal);
    if (noteResult.completeness === 'incomplete') completeness = 'incomplete';
    else if (noteResult.completeness === 'degraded' && completeness === 'complete')
      completeness = 'degraded';
    for (const item of noteResult.items) {
      addToPool(projectNoteCandidate(item, query));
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
      const { rows } = await client.query<MemoryRow & { id_hits: number; user_score: number }>(
        ownerAccountSearchSql,
        [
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
        ],
      );
      const eligible = await eligibleLocalEvidence(
        client,
        input.ownerId,
        rows.flatMap((row) => row.evidence),
        settings,
        office,
      );
      return {
        blocked: null,
        epoch: null,
        rows: rows.flatMap((row) => {
          if (!row.evidence.length) return [row];
          const evidence = row.evidence.filter((source) => eligible.has(source));
          return evidence.length ? [{ ...row, evidence }] : [];
        }),
      };
    });

    accountBindingEpoch = preAccount.epoch;
    if (preAccount.blocked) {
      markAccountOmitted(preAccount.blocked);
    } else if (preAccount.rows.length > 0) {
      const checked = await runRemoteOfficeChecks(preAccount.rows, fetchLimit);
      for (const row of checked) {
        addToPool(
          projectAccountCandidate(row, query, { idHits: row.id_hits, userScore: row.user_score }),
        );
      }
    }
  } else {
    markAccountOmitted('policy_blocked');
  }

  // Pick up to `limit` distinct normalized display keys by rank order.
  candidatePool.sort(compareCandidates);
  const selectedKeys: string[] = [];
  const selectedKeySet = new Set<string>();
  for (const item of candidatePool) {
    const key = normalizeDedupKey(item.content);
    if (selectedKeySet.has(key)) continue;
    selectedKeySet.add(key);
    selectedKeys.push(key);
    if (selectedKeys.length >= limit) break;
  }

  // -------------------------------------------------------------------------
  // Phase 1b: Exhaustive authoritative ref backfill for ALL `selectedKeys`
  //           across EVERY allowed store (not only stores absent from initial set),
  //           using identical NFKC + whitespace normalization in SQL and JS.
  // -------------------------------------------------------------------------
  if (selectedKeys.length > 0) {
    if (requestedStores.has('note')) {
      const noteMatches = await withOwnerTransaction(pool, input.ownerId, async (client) => {
        const { rows } = await client.query<MemoryRevisionRow>(
          `SELECT ${memoryRevisionProjection} ${currentRevisionJoin}
           WHERE m.owner_id=$1 AND m.status='active'
             AND (r.expires_at IS NULL OR r.expires_at > clock_timestamp())
             AND ${sqlNormalized('r.content')} = ANY($2::text[])
           ORDER BY m.updated_at DESC, m.id`,
          [input.ownerId, selectedKeys],
        );
        const authorized: MemoryRevisionRow[] = [];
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
              sourceKind: row.source_kind,
              updatedAt: row.updated_at.toISOString(),
            },
            query,
          ),
        );
      }
    }

    if (requestedStores.has('account') && !accountOmitted) {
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
            return { mismatch: true, epoch, rows: [] as MemoryRow[] };
          }
          settings = scopeCheck.settings;
          epoch = scopeCheck.bindingEpoch;
        } else {
          if (!(await isActiveOwner(client, input.ownerId, { lock: 'share' }))) throw forbidden();
          settings = await readSettings(client, input.ownerId);
        }
        const { rows } = await client.query<MemoryRow>(
          `SELECT ${revisionProjection} ${currentRevision}
           WHERE m.owner_id=$1 AND NOT m.forgotten
             AND ($2::text IS NULL OR r.disclosure_scope=$2)
             AND ${sqlNormalized('r.summary')} = ANY($3::text[])
           ORDER BY r.created_at DESC, m.id`,
          [input.ownerId, input.disclosureScope ?? null, selectedKeys],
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
          addToPool(projectAccountCandidate(row, query));
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Phase 1c: Optional recent background discovery + remote office checks
  //           (runs BEFORE Phase 2 final revalidation so no remote call follows Phase 2)
  // -------------------------------------------------------------------------
  const bgPool: UnifiedMemoryCandidate[] = [];
  if (
    input.includeRecentBackground &&
    selectedKeys.length < RUN_RECENT_BACKGROUND_LIMIT &&
    requestedStores.has('account') &&
    !accountOmitted
  ) {
    const remaining = RUN_RECENT_BACKGROUND_LIMIT - selectedKeys.length;
    const bgFetchLimit = Math.min(remaining + selectedKeySet.size + 8, ACCOUNT_CANDIDATE_WINDOW);
    const preBg = await withOwnerTransaction(pool, input.ownerId, async (client) => {
      if (!(await isActiveOwner(client, input.ownerId, { lock: 'share' }))) {
        return { mismatch: false, epoch: accountBindingEpoch, rows: [] as MemoryRow[] };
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
          return { mismatch: true, epoch: res.bindingEpoch, rows: [] as MemoryRow[] };
        }
        return { mismatch: false, epoch: res.bindingEpoch, rows: res.rows.slice(0, bgFetchLimit) };
      }
      const settings = await readSettings(client, input.ownerId);
      const { rows } = await client.query<MemoryRow>(
        `SELECT ${revisionProjection} ${currentRevision}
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
      const distinctPreBg = preBg.rows.filter((r) => !selectedKeySet.has(normalizeDedupKey(r.summary)));
      const checkedBg = await runRemoteOfficeChecks(distinctPreBg, remaining);
      for (const row of checkedBg) {
        bgPool.push(projectAccountCandidate(row, query, { background: true }));
      }
    }
  }

  // -------------------------------------------------------------------------
  // Phase 2: Final post-remote local revalidation (ZERO remote I/O after this point!)
  //          Validates ALL surviving account refs + botScope/bindingEpoch AND ALL
  //          surviving note refs. Any binding_mismatch purges ALL account items/refs.
  // -------------------------------------------------------------------------
  const validAccountRefs = new Set<string>();
  const allAccountRefs = [
    ...candidatePool.filter((c) => c.ref.store === 'account' && selectedKeySet.has(normalizeDedupKey(c.content))),
    ...bgPool,
  ];
  if (!accountOmitted && allAccountRefs.length > 0) {
    const uniqueRefs: Array<{ id: string; revision: number; key: string }> = [];
    const seenAcc = new Set<string>();
    for (const c of allAccountRefs) {
      const k = refKey(c.ref);
      if (seenAcc.has(k)) continue;
      seenAcc.add(k);
      uniqueRefs.push({ id: c.ref.id, revision: c.ref.revision, key: k });
    }
    const finalAcc = await withOwnerTransaction(pool, input.ownerId, async (client) => {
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
          return { bindingMismatch: true, validKeys: [] as string[] };
        }
        settings = scopeCheck.settings;
      } else {
        if (!(await isActiveOwner(client, input.ownerId, { lock: 'share' }))) throw forbidden();
        settings = await readSettings(client, input.ownerId);
      }
      const current = await currentRows(client, input.ownerId, uniqueRefs);
      const allVerifiedEvidence = uniqueRefs.flatMap(
        (u) => verifiedAccountEvidence.get(u.key) ?? [],
      );
      const eligible = await eligibleLocalEvidence(
        client,
        input.ownerId,
        allVerifiedEvidence,
        settings,
        office,
      );
      const validKeys: string[] = [];
      for (let i = 0; i < uniqueRefs.length; i++) {
        const row = current[i];
        const meta = uniqueRefs[i]!;
        if (!row) continue;
        if (input.disclosureScope && row.disclosure_scope !== input.disclosureScope) continue;
        const verifiedSources = verifiedAccountEvidence.get(meta.key) ?? [];
        if (row.evidence.length && !verifiedSources.some((s) => eligible.has(s))) continue;
        validKeys.push(meta.key);
      }
      return { bindingMismatch: false, validKeys };
    });
    if (finalAcc.bindingMismatch) {
      markAccountOmitted('binding_mismatch');
    } else {
      for (const k of finalAcc.validKeys) validAccountRefs.add(k);
    }
  }

  const validNoteRefs = new Set<string>();
  const allNoteCandidates = candidatePool.filter(
    (c) => c.ref.store === 'note' && selectedKeySet.has(normalizeDedupKey(c.content)),
  );
  if (allNoteCandidates.length > 0) {
    const confirmedNotes = await withOwnerTransaction(pool, input.ownerId, async (client) => {
      const uniqueIds = [...new Set(allNoteCandidates.map((c) => c.ref.id.toLowerCase()))].sort();
      await client.query(
        `SELECT id FROM r3_memories WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR SHARE`,
        [input.ownerId, uniqueIds],
      );
      const { rows } = await client.query<
        MemoryRevisionRow & { status: string; unexpired: boolean }
      >(
        `SELECT ${memoryRevisionProjection},
                (r.expires_at IS NULL OR r.expires_at > clock_timestamp()) AS unexpired
         ${currentRevisionJoin}
         WHERE m.owner_id=$1 AND m.id=ANY($2::uuid[])
         ORDER BY m.id`,
        [input.ownerId, uniqueIds],
      );
      const byId = new Map(rows.map((row) => [row.id.toLowerCase(), row]));
      const valid: string[] = [];
      for (const c of allNoteCandidates) {
        const row = byId.get(c.ref.id.toLowerCase());
        if (!row || row.status !== 'active' || !row.unexpired || row.revision !== c.ref.revision)
          continue;
        try {
          await validateReadSource(client, sources, input.ownerId, row);
          valid.push(refKey(c.ref));
        } catch (error) {
          if (!isInaccessible(error)) throw error;
        }
      }
      return valid;
    });
    for (const k of confirmedNotes) validNoteRefs.add(k);
  }

  // -------------------------------------------------------------------------
  // Phase 3: Rebuild display projections strictly from post-revalidation surviving
  //          candidates so primary ref loss always refreshes all projection fields
  //          and `binding_mismatch` never leaves stale account content in `items`.
  // -------------------------------------------------------------------------
  const isSurviving = (c: UnifiedMemoryCandidate): boolean => {
    const k = refKey(c.ref);
    if (c.ref.store === 'account') return !accountOmitted && validAccountRefs.has(k);
    return validNoteRefs.has(k);
  };

  const finalItems: UnifiedMemoryCandidate[] = [];
  for (const key of selectedKeys) {
    const group = candidatePool.filter((c) => normalizeDedupKey(c.content) === key);
    const surviving = group.filter(isSurviving).sort(compareCandidates);
    if (surviving.length === 0) {
      if (group.length > 0 && !accountOmitted) completeness = 'incomplete';
      continue;
    }
    const primary = surviving[0]!;
    const refs: MemoryAuthorityRef[] = [];
    const seen = new Set<string>();
    for (const c of surviving) {
      const k = refKey(c.ref);
      if (seen.has(k)) continue;
      seen.add(k);
      refs.push(c.ref);
    }
    finalItems.push({
      ...primary,
      refs,
    });
  }

  const finalBg: UnifiedMemoryCandidate[] = [];
  const bgSeenKeys = new Set(finalItems.map((i) => normalizeDedupKey(i.content)));
  for (const bg of bgPool) {
    if (!isSurviving(bg)) continue;
    const key = normalizeDedupKey(bg.content);
    if (bgSeenKeys.has(key)) continue;
    bgSeenKeys.add(key);
    finalBg.push(bg);
  }

  return {
    items: finalItems,
    recentBackground: finalBg,
    completeness,
    omittedStores,
  };
}
