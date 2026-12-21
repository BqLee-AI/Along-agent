import { httpStatusForError } from '@along/contracts';
import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withOwnerTransaction } from '../../db/transaction.js';
import {
  ApplicationError,
  forbidden,
  isUuid,
  notFound,
  notReady,
  stateConflict,
  validationError,
} from '../../platform/errors.js';
import {
  currentRevisionJoin as join,
  insertMemoryRevision,
  loadMemoryRevision as load,
  memoryRecord as record,
  memoryRevisionProjection as projection,
  type MemoryRevisionInput,
  type MemoryRevisionRow as Row,
} from './records/revisions.js';
import {
  createMemorySemantic,
  MemorySourceFailure,
  type MemoryIndexResult,
  type MemorySemanticConfig,
} from './recall/semantic.js';
import { validateMemoryRevisions, validateReadSource } from './recall/authorization.js';
import {
  extractLexicalQuery,
  normalizeTriggerHints,
  sqlTriggerHintMatches,
} from './recall/lexical.js';
import type {
  MemoryCategory,
  MemoryRecallResult,
  MemoryRecord,
  MemorySources,
} from './types.js';
export type { MemoryRecallResult } from './types.js';
import {
  changeSharedMemory,
  createSharedMemory,
  readSettings,
  resolveDefaultBinding,
  saveSettings,
  settingsView,
} from './account-store.js';
import { listAccountMemory, readAccountMemoryDetail } from './account-inspection.js';
import { isActiveOwner } from '../identity/public.js';

import type {
  AccountMemoryDetail,
  AccountMemoryPage,
  AccountMemorySaveSettings,
  AccountMemorySettings,
} from './account-model.js';
import type {
  AccountMemoryDisclosureScope,
  AccountMemoryRef,
  ManualMemorySource,
  MemoryFields,
  SharedMemoryViewer,
} from './account-store.js';
import { TOOL_RECALL_FALLBACK_LIMIT } from './budget.js';
import {
  readUnifiedMemoryCandidates,
  type ScoredNoteRecallResult,
  type UnifiedMemoryRecallInput,
  type UnifiedMemoryRecallResult,
} from './unified-recall.js';

interface AccountMemoryManagement {
  settings(ownerId: string): Promise<AccountMemorySettings>;
  saveSettings(ownerId: string, input: AccountMemorySaveSettings): Promise<AccountMemorySettings>;
  list(ownerId: string, cursor: string | null): Promise<AccountMemoryPage>;
  detail(ownerId: string, id: string): Promise<AccountMemoryDetail>;
  create(
    ownerId: string,
    key: string,
    fields: MemoryFields,
    options?: {
      source?: ManualMemorySource;
      viewer?: SharedMemoryViewer;
      disclosureScope?: AccountMemoryDisclosureScope;
      triggerHints?: readonly string[];
    },
  ): Promise<AccountMemoryRef>;
  change(
    ownerId: string,
    ref: AccountMemoryRef,
    fields: MemoryFields | null,
    options?: {
      disclosureScope?: AccountMemoryDisclosureScope;
      triggerHints?: readonly string[];
    },
  ): Promise<AccountMemoryRef>;
}

function createAccountMemoryManagement(pool: Pool): AccountMemoryManagement {
  return {
    settings: (ownerId: string) =>
      withOwnerTransaction(pool, ownerId, async (client) => {
        if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) throw forbidden();
        const current = await readSettings(client, ownerId);
        if (current) return settingsView(current);
        const fallback = await resolveDefaultBinding(client, ownerId);
        if (!fallback) return settingsView(null);
        return { revision: 0, chat: true, office: true, binding: fallback.binding };
      }),
    saveSettings: (ownerId, input) => saveSettings(pool, ownerId, input),
    list: (ownerId: string, cursor: string | null) => listAccountMemory(pool, ownerId, cursor),
    detail: (ownerId: string, id: string) => readAccountMemoryDetail(pool, ownerId, id),
    create: (ownerId, key, fields, options) =>
      createSharedMemory(pool, ownerId, key, fields, options),
    change: (ownerId, ref, fields, options) =>
      changeSharedMemory(pool, ownerId, ref, fields, options),
  };
}
export type { MemorySemanticConfig } from './recall/semantic.js';

export interface RememberInput {
  conversationId: string;
  messageIds: string[];
  content: string;
  idempotencyKey: string;
  expiresAt?: string | null;
  triggerHints?: readonly string[];
}
export interface CompactInput extends RememberInput {
  summaryId: string;
}
export interface CorrectionInput {
  conversationId: string;
  messageIds: string[];
  content: string;
  expiresAt?: string | null;
  triggerHints?: readonly string[];
  expectedRevision: number;
}
interface ManualInput {
  category: MemoryCategory;
  content: string;
  triggerHints?: readonly string[];
}
export interface ManualCreateInput extends ManualInput {
  idempotencyKey: string;
}
export interface ManualCorrectionInput extends ManualInput {
  expectedRevision: number;
}
export interface MemoryService {
  account: AccountMemoryManagement;
  remember(ownerId: string, input: RememberInput): Promise<MemoryRecord>;
  rememberCompact(ownerId: string, input: CompactInput): Promise<MemoryRecord>;
  createManual(ownerId: string, input: ManualCreateInput): Promise<MemoryRecord>;
  /** The caller owns BEGIN/COMMIT and must not confirm a save before COMMIT succeeds. */
  rememberInTransaction(
    client: PoolClient,
    ownerId: string,
    input: RememberInput,
  ): Promise<MemoryRecord>;
  rememberCompactInTransaction(
    client: PoolClient,
    ownerId: string,
    input: CompactInput,
  ): Promise<MemoryRecord>;
  list(
    ownerId: string,
    input: { limit?: number; cursor?: string },
  ): Promise<{ items: MemoryRecord[]; nextCursor: string | null }>;
  recall(
    ownerId: string,
    input: { query: string; limit?: number },
    signal?: AbortSignal,
    allowUnfiltered?: boolean,
  ): Promise<MemoryRecallResult>;
  searchUnified(
    ownerId: string,
    input: Omit<UnifiedMemoryRecallInput, 'ownerId'>,
  ): Promise<UnifiedMemoryRecallResult>;
  validateRecallInTransaction(
    client: PoolClient,
    ownerId: string,
    items: { id: string; revision: number }[],
  ): Promise<void>;
  rebuildIndex(
    ownerId: string,
    input: { limit: number; cursor?: string },
  ): Promise<MemoryIndexResult>;
  get(ownerId: string, memoryId: string): Promise<MemoryRecord | null>;
  correct(ownerId: string, memoryId: string, input: CorrectionInput): Promise<MemoryRecord>;
  correctManual(
    ownerId: string,
    memoryId: string,
    input: ManualCorrectionInput,
  ): Promise<MemoryRecord>;
  stopRecall(ownerId: string, memoryId: string, expectedRevision: number): Promise<void>;
}
function validateOwner(ownerId: string): void {
  if (!isUuid(ownerId)) throw validationError('invalid owner');
}
function validateInput(input: {
  conversationId: string;
  messageIds: string[];
  content: string;
  expiresAt?: string | null;
}): void {
  if (
    !isUuid(input.conversationId) ||
    !Array.isArray(input.messageIds) ||
    input.messageIds.length < 1 ||
    input.messageIds.length > 128 ||
    input.messageIds.some((id) => !isUuid(id)) ||
    new Set(input.messageIds.map((id) => id.toLowerCase())).size !== input.messageIds.length ||
    typeof input.content !== 'string' ||
    !input.content.trim() ||
    input.content.length > 12000 ||
    (input.expiresAt != null &&
      (typeof input.expiresAt !== 'string' || !Number.isFinite(Date.parse(input.expiresAt))))
  ) {
    throw validationError('invalid memory input');
  }
}
function validateManualInput(input: ManualInput): void {
  if (
    (input.category !== 'project' &&
      input.category !== 'preference' &&
      input.category !== 'goal') ||
    typeof input.content !== 'string' ||
    !input.content.trim() ||
    input.content.length > 12000
  ) {
    throw validationError('invalid manual memory input');
  }
}
function manualRevision({ content, category, triggerHints }: ManualInput): MemoryRevisionInput {
  return {
    content,
    category,
    triggerHints: normalizeTriggerHints(triggerHints),
    sourceKind: 'manual',
    conversationId: null,
    messageIds: [],
    summaryId: null,
    expiresAt: null,
  };
}
function validateIdempotencyKey(key: string): void {
  if (typeof key !== 'string' || !key.trim() || key.length > 200)
    throw validationError('invalid memory request');
}
function validateRevision(revision: number): void {
  if (!Number.isSafeInteger(revision) || revision < 1) throw validationError('invalid revision');
}
function inaccessible(error: unknown): boolean {
  return (
    error instanceof ApplicationError &&
    (httpStatusForError(error.code) === 403 || httpStatusForError(error.code) === 404)
  );
}

export function createMemoryService({
  pool,
  sources,
  semantic: semanticConfig,
}: {
  pool: Pool;
  sources: MemorySources;
  semantic?: MemorySemanticConfig;
}): MemoryService {
  const checkSource = (client: PoolClient, ownerId: string, row: Row) =>
    validateReadSource(client, sources, ownerId, row);

  async function replay(
    client: PoolClient,
    ownerId: string,
    key: string,
    hash: string,
  ): Promise<MemoryRecord | null> {
    // Serialize even when the key does not exist yet; collisions only serialize unrelated requests.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [
      ownerId.toLowerCase(),
      key,
    ]);
    const { rows } = await client.query<{ request_hash: string; memory_id: string }>(
      'SELECT request_hash, memory_id FROM r3_memory_requests WHERE owner_id=$1 AND idempotency_key=$2',
      [ownerId, key],
    );
    const existing = rows[0];
    if (!existing) return null;
    if (existing.request_hash !== hash) throw stateConflict('memory idempotency key reused');
    const row = await load(client, ownerId, existing.memory_id);
    if (!row) throw stateConflict('memory is no longer recallable');
    if (row.revision !== 1) throw stateConflict('memory has since been corrected');
    await checkSource(client, ownerId, row);
    return record(row);
  }

  async function insertMemory(
    client: PoolClient,
    ownerId: string,
    input: MemoryRevisionInput,
    request: { key: string; hash: string },
  ): Promise<MemoryRecord> {
    const id = randomUUID();
    await client.query(
      `INSERT INTO r3_memories(id,owner_id,current_revision,status) VALUES ($1,$2,1,'active')`,
      [id, ownerId],
    );
    await insertMemoryRevision(client, ownerId, id, 1, input);
    await client.query(
      'INSERT INTO r3_memory_requests(owner_id,idempotency_key,request_hash,memory_id) VALUES ($1,$2,$3,$4)',
      [ownerId, request.key, request.hash, id],
    );
    return record((await load(client, ownerId, id, 'stored'))!);
  }
  async function save(
    client: PoolClient,
    ownerId: string,
    input: RememberInput | CompactInput,
    kind: 'explicit' | 'compact',
  ): Promise<MemoryRecord> {
    validateOwner(ownerId);
    validateInput(input);
    validateIdempotencyKey(input.idempotencyKey);
    if (kind === 'compact' && (!('summaryId' in input) || !isUuid(input.summaryId)))
      throw validationError('invalid memory request');
    const summaryId = kind === 'compact' ? (input as CompactInput).summaryId : null;
    const triggerHints = normalizeTriggerHints(input.triggerHints);
    const hashTuple = [
      kind,
      input.conversationId,
      input.messageIds,
      input.content,
      input.expiresAt ?? null,
      summaryId,
      ...(triggerHints.length > 0 ? [triggerHints] : []),
    ];
    const hash = createHash('sha256').update(JSON.stringify(hashTuple)).digest('hex');
    const existing = await replay(client, ownerId, input.idempotencyKey, hash);
    if (existing) return existing;
    await sources.validate(client, {
      ownerId,
      conversationId: input.conversationId,
      messageIds: input.messageIds,
      purpose: kind,
      ...(summaryId ? { summaryId } : {}),
    });
    return insertMemory(
      client,
      ownerId,
      {
        ...input,
        triggerHints,
        sourceKind: kind,
        summaryId,
        expiresAt: input.expiresAt ?? null,
        category: null,
      },
      { key: input.idempotencyKey, hash },
    );
  }
  async function createManual(ownerId: string, input: ManualCreateInput): Promise<MemoryRecord> {
    validateOwner(ownerId);
    validateManualInput(input);
    validateIdempotencyKey(input.idempotencyKey);
    const triggerHints = normalizeTriggerHints(input.triggerHints);
    const hashTuple = [
      'manual',
      input.category,
      input.content,
      ...(triggerHints.length > 0 ? [triggerHints] : []),
    ];
    const hash = createHash('sha256').update(JSON.stringify(hashTuple)).digest('hex');
    return withOwnerTransaction(pool, ownerId, async (client) => {
      const existing = await replay(client, ownerId, input.idempotencyKey, hash);
      if (existing) return existing;
      return insertMemory(client, ownerId, manualRevision(input), {
        key: input.idempotencyKey,
        hash,
      });
    });
  }
  async function rememberInTransaction(
    client: PoolClient,
    ownerId: string,
    input: RememberInput,
  ): Promise<MemoryRecord> {
    return save(client, ownerId, input, 'explicit');
  }
  async function rememberCompactInTransaction(
    client: PoolClient,
    ownerId: string,
    input: CompactInput,
  ): Promise<MemoryRecord> {
    return save(client, ownerId, input, 'compact');
  }
  async function get(ownerId: string, memoryId: string): Promise<MemoryRecord | null> {
    validateOwner(ownerId);
    if (!isUuid(memoryId)) throw validationError('invalid memory id');
    return withOwnerTransaction(pool, ownerId, async (client) => {
      const row = await load(client, ownerId, memoryId);
      if (!row) return null;
      try {
        await checkSource(client, ownerId, row);
      } catch (error) {
        if (inaccessible(error)) return null;
        throw error;
      }
      return record(row);
    });
  }
  async function list(
    ownerId: string,
    input: { limit?: number; cursor?: string },
  ): Promise<{ items: MemoryRecord[]; nextCursor: string | null }> {
    validateOwner(ownerId);
    const limit = input.limit ?? 20;
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      (input.cursor !== undefined && !isUuid(input.cursor))
    ) {
      throw validationError('invalid memory pagination');
    }
    return withOwnerTransaction(pool, ownerId, async (client) => {
      const items: MemoryRecord[] = [];
      let after = input.cursor ?? null;
      for (;;) {
        const result: { rows: Row[] } = await client.query<Row>(
          `SELECT ${projection} ${join}
          WHERE m.owner_id=$1 AND m.status='active' AND (r.expires_at IS NULL OR r.expires_at > clock_timestamp())
          AND ($2::uuid IS NULL OR m.id > $2::uuid) ORDER BY m.id LIMIT 100 FOR UPDATE OF m`,
          [ownerId, after],
        );
        for (const row of result.rows) {
          try {
            await checkSource(client, ownerId, row);
          } catch (error) {
            if (inaccessible(error)) continue;
            throw error;
          }
          if (items.length === limit) return { items, nextCursor: items[items.length - 1]!.id };
          items.push(record(row));
        }
        if (result.rows.length < 100) return { items, nextCursor: null };
        after = result.rows[result.rows.length - 1]!.id;
      }
    });
  }
  async function recallInternal(
    ownerId: string,
    input: { query: string; limit?: number },
    signal?: AbortSignal,
    allowUnfiltered = true,
  ): Promise<ScoredNoteRecallResult> {
    validateOwner(ownerId);
    const limit = input.limit ?? 20;
    if (
      typeof input.query !== 'string' ||
      !input.query.trim() ||
      input.query.length > 500 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100
    )
      throw validationError('invalid memory query');
    const lexical = extractLexicalQuery(input.query);
    const hasLexicalCriteria =
      lexical.identifierPatterns.length > 0 ||
      lexical.shortTokenPatterns.length > 0 ||
      lexical.terms.length > 0 ||
      lexical.exactPhrase !== null ||
      lexical.normalizedQuery.length >= 2;

    type ScoredRow = Row & { id_hits: number; score: number };
    async function searchLiteralInClient(
      client: PoolClient,
    ): Promise<Array<MemoryRecord & { idHits: number; lexicalScore: number }>> {
      if (!hasLexicalCriteria) return [];
      const matched: Array<MemoryRecord & { idHits: number; lexicalScore: number }> = [];
      const seenIds = new Set<string>();
      const hasStructuredTerms =
        lexical.identifierPatterns.length > 0 ||
        lexical.shortTokenPatterns.length > 0 ||
        lexical.terms.length > 0;
      let offset = 0;
      for (;;) {
        // Gen-3 pure-PG scoring: exact identifier hits stay strict tier 0 (`id_hits DESC`).
        // Ordinary terms use per-owner smooth IDF (`ln((N+1)/(df+1)) + 1`) with separate
        // task-card (`trigger_hints`, 1.8x) and body (`content`, 1.0x) channels,
        // boundary-safe trigger-hint containment (+120), and an IDF coverage gate on long
        // queries (>=4 terms) so single stray high-DF words cannot pollute hard negatives.
        const result: { rows: ScoredRow[] } = await client.query<ScoredRow>(
          `WITH active_rows AS (
            SELECT ${projection},
                   m.updated_at AS sort_updated_at,
                   lower(array_to_string(r.trigger_hints, ' ')) AS card_text,
                   lower(r.content) AS body_text
            ${join}
            WHERE m.owner_id=$1 AND m.status='active'
              AND (r.expires_at IS NULL OR r.expires_at > clock_timestamp())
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
          scored AS (
            SELECT a.*,
              CASE WHEN cardinality($2::text[]) > 0
                THEN coalesce((
                  SELECT count(*)::integer FROM unnest($2::text[]) p
                  WHERE a.content ~* p OR a.card_text ~* p
                ), 0)
                ELSE 0 END AS id_hits,
              CASE WHEN cardinality($3::text[]) > 0
                THEN coalesce((
                  SELECT sum(CASE WHEN a.card_text ~* p THEN 80 WHEN a.content ~* p THEN 40 ELSE 0 END)::integer
                  FROM unnest($3::text[]) p
                ), 0)
                ELSE 0 END AS short_score,
              CASE WHEN cardinality(a.trigger_hints) > 0 AND $9::text <> ''
                THEN coalesce((
                  SELECT count(*)::integer * 120
                  FROM unnest(a.trigger_hints) h
                  WHERE ${sqlTriggerHintMatches('$9::text', 'h')}
                ), 0)
                ELSE 0 END AS hint_score,
              CASE WHEN cardinality($4::text[]) > 0
                THEN coalesce((
                  SELECT CASE
                    WHEN count(*) >= $7::int
                      AND (
                        cardinality($4::text[]) < 4
                        OR sum(ti.idf) >= (SELECT total_idf FROM query_idf) * 0.20
                        OR count(*) FILTER (WHERE strpos(a.card_text, ti.term) > 0) >= 2
                      )
                    THEN round(sum(
                      CASE WHEN strpos(a.card_text, ti.term) > 0 THEN ti.idf * 18.0 ELSE ti.idf * 10.0 END
                    ))::integer
                    ELSE 0 END
                  FROM term_idf ti
                  WHERE strpos(a.card_text, ti.term) > 0 OR strpos(a.body_text, ti.term) > 0
                ), 0)
                ELSE 0 END AS term_score
            FROM active_rows a
          ),
          ranked AS (
            SELECT *,
              (
                short_score + hint_score + term_score +
                CASE
                  WHEN $5::text IS NOT NULL
                       AND ($8::boolean IS FALSE OR id_hits > 0 OR short_score > 0 OR hint_score > 0 OR term_score > 0)
                       AND (strpos(card_text, $5) > 0 OR strpos(body_text, $5) > 0)
                    THEN CASE WHEN strpos(card_text, $5) > 0 THEN 40 ELSE 20 END
                  ELSE 0
                END
              )::integer AS score
            FROM scored
          )
          SELECT id,owner_id,status,revision,content,category,trigger_hints,source_kind,conversation_id,message_ids,summary_id,expires_at,created_at,updated_at,id_hits,score
          FROM ranked
          WHERE id_hits > 0 OR score > 0
          ORDER BY id_hits DESC, score DESC, sort_updated_at DESC, id ASC
          LIMIT 100 OFFSET $6`,
          [
            ownerId,
            lexical.identifierPatterns,
            lexical.shortTokenPatterns,
            lexical.terms,
            lexical.exactPhrase,
            offset,
            lexical.minTermMatches,
            hasStructuredTerms,
            lexical.normalizedQuery,
          ],
        );
        for (const row of result.rows) {
          if (seenIds.has(row.id)) continue;
          try {
            await checkSource(client, ownerId, row);
          } catch (error) {
            if (inaccessible(error)) continue;
            throw error;
          }
          seenIds.add(row.id);
          matched.push({ ...record(row), idHits: row.id_hits, lexicalScore: row.score });
          if (matched.length === limit) return matched;
        }
        if (result.rows.length < 100) break;
        offset += result.rows.length;
      }
      return matched;
    }

    async function loadRecentFallbackInClient(client: PoolClient): Promise<MemoryRecord[]> {
      const recent: MemoryRecord[] = [];
      const seenIds = new Set<string>();
      const fallbackLimit = Math.min(limit, TOOL_RECALL_FALLBACK_LIMIT);
      let offset = 0;
      while (recent.length < fallbackLimit) {
        const page = await client.query<Row>(
          `SELECT ${projection} ${join}
          WHERE m.owner_id=$1 AND m.status='active'
            AND (r.expires_at IS NULL OR r.expires_at > clock_timestamp())
          ORDER BY m.updated_at DESC, m.id LIMIT 100 OFFSET $2`,
          [ownerId, offset],
        );
        for (const row of page.rows) {
          if (seenIds.has(row.id)) continue;
          try {
            await checkSource(client, ownerId, row);
            seenIds.add(row.id);
            recent.push(record(row));
            if (recent.length === fallbackLimit) break;
          } catch (error) {
            if (!inaccessible(error)) throw error;
          }
        }
        if (page.rows.length < 100) break;
        offset += page.rows.length;
      }
      return recent;
    }

    // Keep candidate reading (which may take FOR SHARE on conversation/message sources) in a
    // separate transaction from final `validateRecallInTransaction` (which locks `r3_memories`
    // FOR UPDATE first, then checks sources), preserving the repo's cross-table lock order.
    const literal = await withOwnerTransaction(pool, ownerId, (client) =>
      searchLiteralInClient(client),
    );
    const items: ScoredNoteRecallResult['items'] = literal.map((item) => ({
      ...item,
      match: 'literal',
    }));
    let completeness: MemoryRecallResult['completeness'] = 'degraded';
    if (semanticConfig) {
      try {
        const semantic = createMemorySemantic({ pool, sources, config: semanticConfig, list });
        const indexed = await semantic.indexMissing(ownerId, signal);
        const found = await semantic.search(ownerId, input.query, limit, signal);
        const seen = new Set(items.map((item) => item.id));
        for (const item of found.items) {
          if (items.length >= limit) break;
          if (!seen.has(item.id)) {
            items.push({ ...item, match: 'semantic' });
            seen.add(item.id);
          }
        }
        // Index coverage alone is not a calibrated relevance/rejection policy.
        completeness = indexed ? 'incomplete' : 'degraded';
      } catch (error) {
        signal?.throwIfAborted();
        completeness = error instanceof MemorySourceFailure ? 'incomplete' : 'degraded';
      }
    }
    signal?.throwIfAborted();
    if (allowUnfiltered && items.length === 0 && completeness === 'degraded') {
      const recent = await withOwnerTransaction(pool, ownerId, (client) =>
        loadRecentFallbackInClient(client),
      );
      items.push(...recent.map((item) => ({ ...item, match: 'unfiltered' as const })));
    }
    await withOwnerTransaction(pool, ownerId, (client) =>
      validateRecallInTransaction(client, ownerId, items),
    );
    return { items, completeness, candidateOnly: true };
  }
  async function recall(
    ownerId: string,
    input: { query: string; limit?: number },
    signal?: AbortSignal,
    allowUnfiltered = true,
  ): Promise<MemoryRecallResult> {
    const res = await recallInternal(ownerId, input, signal, allowUnfiltered);
    return {
      ...res,
      items: res.items.map((item) => {
        const copy = { ...item };
        delete copy.idHits;
        delete copy.lexicalScore;
        return copy;
      }),
    };
  }
  /** Caller holds its delivery/accept transaction until commit; no network I/O. */
  async function validateRecallInTransaction(
    client: PoolClient,
    ownerId: string,
    items: { id: string; revision: number }[],
  ): Promise<void> {
    await validateMemoryRevisions(client, sources, ownerId, items);
  }
  async function rebuildIndex(
    ownerId: string,
    input: { limit: number; cursor?: string },
  ): Promise<MemoryIndexResult> {
    if (!semanticConfig) throw notReady('memory semantic indexing is not configured');
    return createMemorySemantic({ pool, sources, config: semanticConfig, list }).rebuild(
      ownerId,
      input,
    );
  }
  async function correct(
    ownerId: string,
    memoryId: string,
    input: CorrectionInput,
  ): Promise<MemoryRecord> {
    validateOwner(ownerId);
    validateInput(input);
    validateRevision(input.expectedRevision);
    if (!isUuid(memoryId)) throw validationError('invalid memory id');
    return withOwnerTransaction(pool, ownerId, async (client) => {
      const old = await load(client, ownerId, memoryId);
      if (!old) throw notFound('memory not found');
      if (old.source_kind === 'manual')
        throw stateConflict('manual memory requires manual correction');
      await checkSource(client, ownerId, old);
      if (old.revision !== input.expectedRevision) throw stateConflict('memory revision changed');
      await sources.validate(client, {
        ownerId,
        conversationId: input.conversationId,
        messageIds: input.messageIds,
        purpose: 'correction',
      });
      return reviseMemory(client, ownerId, memoryId, old.revision + 1, {
        ...input,
        sourceKind: 'explicit',
        summaryId: null,
        expiresAt: input.expiresAt === undefined ? old.expires_at : input.expiresAt,
        category: null,
      });
    });
  }
  async function correctManual(
    ownerId: string,
    memoryId: string,
    input: ManualCorrectionInput,
  ): Promise<MemoryRecord> {
    validateOwner(ownerId);
    validateManualInput(input);
    validateRevision(input.expectedRevision);
    if (!isUuid(memoryId)) throw validationError('invalid memory id');
    return withOwnerTransaction(pool, ownerId, async (client) => {
      const old = await load(client, ownerId, memoryId);
      if (!old) throw notFound('memory not found');
      if (old.source_kind !== 'manual') {
        await checkSource(client, ownerId, old);
        throw stateConflict('sourced memory requires source-backed correction');
      }
      if (old.revision !== input.expectedRevision) throw stateConflict('memory revision changed');
      return reviseMemory(client, ownerId, memoryId, old.revision + 1, manualRevision(input));
    });
  }
  async function reviseMemory(
    client: PoolClient,
    ownerId: string,
    memoryId: string,
    revision: number,
    input: MemoryRevisionInput,
  ): Promise<MemoryRecord> {
    await insertMemoryRevision(client, ownerId, memoryId, revision, input);
    await client.query(
      'UPDATE r3_memories SET current_revision=$3, updated_at=now() WHERE owner_id=$1 AND id=$2',
      [ownerId, memoryId, revision],
    );
    return record((await load(client, ownerId, memoryId, 'stored'))!);
  }
  async function stopRecall(
    ownerId: string,
    memoryId: string,
    expectedRevision: number,
  ): Promise<void> {
    validateOwner(ownerId);
    validateRevision(expectedRevision);
    if (!isUuid(memoryId)) throw validationError('invalid memory id');
    await withOwnerTransaction(pool, ownerId, async (client) => {
      const row = await load(client, ownerId, memoryId);
      if (!row) throw notFound('memory not found');
      if (row.revision !== expectedRevision) throw stateConflict('memory revision changed');
      await client.query(
        `UPDATE r3_memories SET status='stopped', updated_at=now() WHERE owner_id=$1 AND id=$2`,
        [ownerId, memoryId],
      );
    });
  }
  return {
    account: createAccountMemoryManagement(pool),
    remember: (ownerId: string, input: RememberInput) =>
      withOwnerTransaction(pool, ownerId, (client) =>
        rememberInTransaction(client, ownerId, input),
      ),
    rememberCompact: (ownerId: string, input: CompactInput) =>
      withOwnerTransaction(pool, ownerId, (client) =>
        rememberCompactInTransaction(client, ownerId, input),
      ),
    createManual,
    rememberInTransaction,
    rememberCompactInTransaction,
    list,
    recall,
    searchUnified: (ownerId: string, input: Omit<UnifiedMemoryRecallInput, 'ownerId'>) =>
      readUnifiedMemoryCandidates(
        pool,
        sources,
        (owner, req, signal) => recallInternal(owner, req, signal, false),
        { ...input, ownerId },
      ),
    validateRecallInTransaction,
    rebuildIndex,
    get,
    correct,
    correctManual,
    stopRecall,
  };
}
