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
  return text.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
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

/**
 * Shared live-office verification + final post-verification confirmation for ALL
 * account-store reads (relevant hits, cross-store ref backfills, and recent background).
 * Never holds DB locks across remote office checks, and rechecks botScope/bindingEpoch
 * plus current revisions & disclosure scope in the final transaction.
 */
async function verifyAndConfirmAccountRows(
  pool: Pool,
  input: Pick<UnifiedMemoryRecallInput, 'ownerId' | 'botScope' | 'disclosureScope'>,
  candidates: readonly ScoredAccountRow[],
  initialBindingEpoch: string | null,
  office: RecallOffice,
  maxSelect: number,
): Promise<{
  confirmed: Array<{ row: MemoryRow; idHits?: number; userScore?: number }>;
  incomplete: boolean;
  bindingMismatch: boolean;
}> {
  if (candidates.length === 0) {
    return { confirmed: [], incomplete: false, bindingMismatch: false };
  }
  let incomplete = false;
  const verify = evidenceVerifier(input.ownerId, office);
  const verified = new Map<string, MemoryRow['evidence']>();
  const selected: ScoredAccountRow[] = [];
  for (const row of candidates) {
    const local = row.evidence.filter((e) => e.kind === 'chat' || e.kind === 'webpage');
    const check =
      local.length || !row.evidence.length
        ? { sources: local, unavailable: [] }
        : await verify(row.evidence);
    if (check.unavailable.length) incomplete = true;
    if (!row.evidence.length || check.sources.length) {
      verified.set(row.id, check.sources);
      selected.push(row);
    }
    if (selected.length >= maxSelect) break;
  }
  if (selected.length === 0) {
    return { confirmed: [], incomplete, bindingMismatch: false };
  }
  return withOwnerTransaction(pool, input.ownerId, async (client) => {
    let settings;
    if (input.botScope) {
      const scopeCheck = await resolveBotMemoryScope(client, {
        ownerId: input.ownerId,
        botId: input.botScope.botId,
        binding: input.botScope.binding,
      });
      if (
        !scopeCheck.allowed ||
        (initialBindingEpoch !== null && scopeCheck.bindingEpoch !== initialBindingEpoch)
      ) {
        return { confirmed: [], incomplete, bindingMismatch: true };
      }
      settings = scopeCheck.settings;
    } else {
      if (!(await isActiveOwner(client, input.ownerId, { lock: 'share' }))) throw forbidden();
      settings = await readSettings(client, input.ownerId);
    }
    const current = await currentRows(client, input.ownerId, selected);
    const eligible = await eligibleLocalEvidence(
      client,
      input.ownerId,
      [...verified.values()].flat(),
      settings,
      office,
    );
    const confirmed = current.flatMap((row, idx) => {
      if (!row) return [];
      if (input.disclosureScope && row.disclosure_scope !== input.disclosureScope) return [];
      if (row.evidence.length && !verified.get(row.id)!.some((s) => eligible.has(s))) return [];
      const meta = selected[idx]!;
      return [{ row, idHits: meta.id_hits, userScore: meta.user_score }];
    });
    return { confirmed, incomplete, bindingMismatch: false };
  });
}

/**
 * Controlled cross-store read orchestration (Phase 2A):
 * Each store enforces its own owner, revision, expiry, binding, and source-authorization
 * checks independently BEFORE candidates are merged and deduplicated for presentation.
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
  const candidates: UnifiedMemoryCandidate[] = [];
  let completeness: UnifiedMemoryRecallResult['completeness'] = 'complete';
  const fetchLimit = Math.min(Math.max(limit * 2, limit + 4), ACCOUNT_CANDIDATE_WINDOW);

  // 1. Explicit/note memory store (`r3_memories*`) — strictly relevant hits only (`allowUnfiltered=false`).
  if (requestedStores.has('note')) {
    const noteResult = await recallNotes(input.ownerId, { query, limit: fetchLimit }, input.signal);
    if (noteResult.completeness === 'incomplete') completeness = 'incomplete';
    else if (noteResult.completeness === 'degraded' && completeness === 'complete')
      completeness = 'degraded';

    for (const item of noteResult.items) {
      const { idHits, score } = scoreContentLocally(item.content, query);
      const matchKind: MemoryMatchKind =
        idHits > 0 ? 'exact_id' : item.match === 'semantic' ? 'semantic' : 'literal';
      const ref: MemoryAuthorityRef = { store: 'note', id: item.id, revision: item.revision };
      candidates.push({
        ref,
        refs: [ref],
        matchKind,
        rankTier: idHits > 0 ? 0 : 1,
        score: idHits > 0 ? 1000 * idHits + score : Math.max(score, 1),
        title: null,
        scope: item.category,
        content: item.content,
        updatedAt: item.updatedAt,
        disclosureScope: 'private_readonly',
        sourceSummary: {
          kind:
            item.sourceKind === 'manual'
              ? 'manual'
              : item.sourceKind === 'compact'
                ? 'compact'
                : 'explicit_chat',
          readable: true,
        },
      });
    }
  } else {
    omittedStores.push({ store: 'note', reason: 'policy_blocked' });
  }

  // 2. Account shared memory store (`account_memory_*`) — enforces active owner, consent epochs,
  //    optional Bot/binding destination, disclosure scope, and live office evidence verification.
  const office = input.office ?? createOfficeLearning(pool);
  let accountBindingEpoch: string | null = null;
  let accountOmitted = !requestedStores.has('account');

  if (requestedStores.has('account')) {
    const lex = extractLexicalQuery(query);
    const hasStructured =
      lex.identifierPatterns.length > 0 || lex.shortTokenPatterns.length > 0 || lex.terms.length > 0;
    const preVerified = await withOwnerTransaction(pool, input.ownerId, async (client) => {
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
          return {
            blocked: 'binding_mismatch' as const,
            bindingEpoch: null,
            rows: [] as ScoredAccountRow[],
          };
        }
        return { blocked: null, bindingEpoch: res.bindingEpoch, rows: res.rows as ScoredAccountRow[] };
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
        bindingEpoch: null,
        rows: rows.flatMap((row) => {
          if (!row.evidence.length) return [row];
          const evidence = row.evidence.filter((source) => eligible.has(source));
          return evidence.length ? [{ ...row, evidence }] : [];
        }),
      };
    });

    accountBindingEpoch = preVerified.bindingEpoch;
    if (preVerified.blocked) {
      accountOmitted = true;
      omittedStores.push({ store: 'account', reason: preVerified.blocked });
    } else if (preVerified.rows.length > 0) {
      const verified = await verifyAndConfirmAccountRows(
        pool,
        input,
        preVerified.rows,
        accountBindingEpoch,
        office,
        fetchLimit,
      );
      if (verified.incomplete) completeness = 'incomplete';
      if (verified.bindingMismatch) {
        accountOmitted = true;
        omittedStores.push({ store: 'account', reason: 'binding_mismatch' });
      } else {
        for (const { row, idHits, userScore } of verified.confirmed) {
          const fallbackScore = scoreContentLocally(
            `${row.title} ${row.scope} ${row.summary}`,
            query,
          );
          const effectiveIdHits = idHits ?? fallbackScore.idHits;
          const effectiveScore = userScore ?? fallbackScore.score;
          const ref: MemoryAuthorityRef = {
            store: 'account',
            id: row.id,
            revision: row.revision,
          };
          candidates.push({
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
            sourceSummary: {
              kind: accountSourceKind(row),
              readable: true,
            },
          });
        }
      }
    }
  } else {
    omittedStores.push({ store: 'account', reason: 'policy_blocked' });
  }

  // Sort strictly by rankTier ASC (0=exact_id < 1=literal/semantic), score DESC, updatedAt DESC.
  candidates.sort((a, b) => {
    if (a.rankTier !== b.rankTier) return a.rankTier - b.rankTier;
    if (a.score !== b.score) return b.score - a.score;
    return b.updatedAt.localeCompare(a.updatedAt);
  });

  // Deduplicate identical display content across stores while preserving every authoritative ref.
  let deduped: UnifiedMemoryCandidate[] = [];
  const byContent = new Map<string, UnifiedMemoryCandidate>();
  for (const item of candidates) {
    const key = normalizeDedupKey(item.content);
    const existing = byContent.get(key);
    if (existing) {
      if (
        !existing.refs.some(
          (r) =>
            r.store === item.ref.store && r.id === item.ref.id && r.revision === item.ref.revision,
        )
      ) {
        existing.refs.push(item.ref);
      }
      continue;
    }
    if (deduped.length >= limit) continue;
    byContent.set(key, item);
    deduped.push(item);
  }

  // 2b. Exact cross-store authoritative ref backfill (P1-1):
  //     Even if a duplicate in the other store fell outside the per-store candidate window,
  //     backfill its verified authoritative ref for every already-selected display item.
  if (deduped.length > 0) {
    const needNoteKeys = requestedStores.has('note')
      ? [...byContent.entries()]
          .filter(([, item]) => !item.refs.some((r) => r.store === 'note'))
          .map(([key]) => key)
      : [];
    if (needNoteKeys.length > 0) {
      const noteBackfill = await withOwnerTransaction(pool, input.ownerId, async (client) => {
        const { rows } = await client.query<MemoryRevisionRow>(
          `SELECT ${memoryRevisionProjection} ${currentRevisionJoin}
           WHERE m.owner_id=$1 AND m.status='active'
             AND (r.expires_at IS NULL OR r.expires_at > clock_timestamp())
             AND regexp_replace(lower(btrim(normalize(r.content, NFKC))), '\\s+', ' ', 'g') = ANY($2::text[])
           ORDER BY m.updated_at DESC, m.id`,
          [input.ownerId, needNoteKeys],
        );
        const authorized: Array<{ key: string; ref: MemoryAuthorityRef }> = [];
        for (const row of rows) {
          try {
            await validateReadSource(client, sources, input.ownerId, row);
            authorized.push({
              key: normalizeDedupKey(row.content),
              ref: { store: 'note', id: row.id, revision: row.revision },
            });
          } catch (error) {
            if (!isInaccessible(error)) throw error;
          }
        }
        return authorized;
      });
      for (const { key, ref } of noteBackfill) {
        const existing = byContent.get(key);
        if (
          existing &&
          !existing.refs.some(
            (r) => r.store === ref.store && r.id === ref.id && r.revision === ref.revision,
          )
        ) {
          existing.refs.push(ref);
        }
      }
    }

    const needAccountKeys =
      requestedStores.has('account') && !accountOmitted
        ? [...byContent.entries()]
            .filter(([, item]) => !item.refs.some((r) => r.store === 'account'))
            .map(([key]) => key)
        : [];
    if (needAccountKeys.length > 0) {
      const preAccountBackfill = await withOwnerTransaction(pool, input.ownerId, async (client) => {
        let settings;
        let epoch = accountBindingEpoch;
        if (input.botScope) {
          const scopeCheck = await resolveBotMemoryScope(client, {
            ownerId: input.ownerId,
            botId: input.botScope.botId,
            binding: input.botScope.binding,
          });
          if (
            !scopeCheck.allowed ||
            (epoch !== null && scopeCheck.bindingEpoch !== epoch)
          ) {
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
             AND regexp_replace(lower(btrim(normalize(r.summary, NFKC))), '\\s+', ' ', 'g') = ANY($3::text[])
           ORDER BY r.created_at DESC, m.id`,
          [input.ownerId, input.disclosureScope ?? null, needAccountKeys],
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
      if (preAccountBackfill.mismatch) {
        accountOmitted = true;
        if (!omittedStores.some((s) => s.store === 'account')) {
          omittedStores.push({ store: 'account', reason: 'binding_mismatch' });
        }
      } else if (preAccountBackfill.rows.length > 0) {
        const verifiedBackfill = await verifyAndConfirmAccountRows(
          pool,
          input,
          preAccountBackfill.rows,
          preAccountBackfill.epoch,
          office,
          preAccountBackfill.rows.length,
        );
        if (verifiedBackfill.incomplete) completeness = 'incomplete';
        if (verifiedBackfill.bindingMismatch) {
          accountOmitted = true;
          if (!omittedStores.some((s) => s.store === 'account')) {
            omittedStores.push({ store: 'account', reason: 'binding_mismatch' });
          }
        } else {
          for (const { row } of verifiedBackfill.confirmed) {
            const key = normalizeDedupKey(row.summary);
            const existing = byContent.get(key);
            const ref: MemoryAuthorityRef = {
              store: 'account',
              id: row.id,
              revision: row.revision,
            };
            if (
              existing &&
              !existing.refs.some(
                (r) => r.store === ref.store && r.id === ref.id && r.revision === ref.revision,
              )
            ) {
              existing.refs.push(ref);
            }
          }
        }
      }
    }
  }

  // 2c. Post-remote final revalidation of all `'note'` refs (NEW-P1-2):
  //     Because account office verification may execute after initial note recall, recheck
  //     that every surviving note ref is still active, current, unexpired, and source-readable.
  const allNoteRefs = deduped.flatMap((item) => item.refs.filter((r) => r.store === 'note'));
  if (allNoteRefs.length > 0) {
    const validNoteKeys = await withOwnerTransaction(pool, input.ownerId, async (client) => {
      const uniqueIds = [...new Set(allNoteRefs.map((r) => r.id.toLowerCase()))].sort();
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
      const valid = new Set<string>();
      for (const ref of allNoteRefs) {
        const row = byId.get(ref.id.toLowerCase());
        if (!row || row.status !== 'active' || !row.unexpired || row.revision !== ref.revision)
          continue;
        try {
          await validateReadSource(client, sources, input.ownerId, row);
          valid.add(`${ref.id.toLowerCase()}:${ref.revision}`);
        } catch (error) {
          if (!isInaccessible(error)) throw error;
        }
      }
      return valid;
    });

    const filtered: UnifiedMemoryCandidate[] = [];
    for (const item of deduped) {
      const remainingRefs = item.refs.filter(
        (r) => r.store !== 'note' || validNoteKeys.has(`${r.id.toLowerCase()}:${r.revision}`),
      );
      if (remainingRefs.length === 0) {
        completeness = 'incomplete';
        continue;
      }
      if (remainingRefs.length !== item.refs.length) {
        item.refs = remainingRefs;
        item.ref = remainingRefs[0]!;
      }
      filtered.push(item);
    }
    deduped = filtered;
  }

  // 3. Optional recent background (strictly separated from `items`, never masqueraded as a match).
  //    Uses the exact same live office verification + final confirmation pipeline as `items` (NEW-P1-1).
  const recentBackground: UnifiedMemoryCandidate[] = [];
  if (input.includeRecentBackground && deduped.length < RUN_RECENT_BACKGROUND_LIMIT) {
    const seenKeys = new Set(deduped.map((item) => normalizeDedupKey(item.content)));
    const remaining = RUN_RECENT_BACKGROUND_LIMIT - deduped.length;
    const bgFetchLimit = Math.min(remaining + seenKeys.size + 8, ACCOUNT_CANDIDATE_WINDOW);
    if (requestedStores.has('account') && !accountOmitted) {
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
        if (!omittedStores.some((s) => s.store === 'account')) {
          omittedStores.push({ store: 'account', reason: 'binding_mismatch' });
        }
      } else {
        const distinctPreBg = preBg.rows.filter((r) => !seenKeys.has(normalizeDedupKey(r.summary)));
        const verifiedBg = await verifyAndConfirmAccountRows(
          pool,
          input,
          distinctPreBg,
          preBg.epoch,
          office,
          remaining,
        );
        if (verifiedBg.incomplete) completeness = 'incomplete';
        if (verifiedBg.bindingMismatch) {
          if (!omittedStores.some((s) => s.store === 'account')) {
            omittedStores.push({ store: 'account', reason: 'binding_mismatch' });
          }
        } else {
          for (const { row } of verifiedBg.confirmed) {
            const key = normalizeDedupKey(row.summary);
            if (seenKeys.has(key)) continue;
            seenKeys.add(key);
            const ref: MemoryAuthorityRef = {
              store: 'account',
              id: row.id,
              revision: row.revision,
            };
            recentBackground.push({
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
            });
            if (recentBackground.length >= remaining) break;
          }
        }
      }
    }
  }

  return {
    items: deduped,
    recentBackground,
    completeness,
    omittedStores,
  };
}
