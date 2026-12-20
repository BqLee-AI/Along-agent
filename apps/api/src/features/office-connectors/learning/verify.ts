import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { withOwnerRead, withOwnerTransaction } from '../../../db/transaction.js';
import { activeOwnerIds, lockViewerAccess, readViewerAccess } from '../../identity/public.js';
import { ApplicationError, upstreamBackoffCode } from '../../../platform/errors.js';
import { BackgroundPausedError } from '../../oversight/public.js';
import { documentAtPath } from './document-path.js';
import { readOwnerFeishuAppId } from '../feishu/connections/bot.js';
import { digest, FeishuError, loadConfig, type FeishuConfig, type Purpose } from './feishu.js';
import { LocalAccessChanged, type LearningGrants } from './grant-store.js';
import { retireDocumentPermission } from './retire-permission.js';
import {
  calendarWindow,
  eventVersion,
  paragraphsFit,
  type EvidenceEligibility,
  type EvidenceRef,
  type LearningSources,
  type OfficeEvidence,
  type OfficeKind,
} from './sources.js';
import { maxDirectoryDepth, requireRoot, type StoredEvidence } from './sync.js';

export interface LearningEvidenceAccess {
  readSourceStamp(ownerId: string, kind?: OfficeKind): Promise<string>;
  verifyLocalSourceStamps(
    client: PoolClient,
    ownerId: string,
    expected: Partial<Record<OfficeKind, string>>,
  ): Promise<boolean>;
  /** Rejects an unverifiable snapshot so consumers can retry the same source stamp. */
  listEvidence(
    ownerId: string,
    kind?: OfficeKind,
    beforeRequest?: () => Promise<void>,
  ): Promise<OfficeEvidence[]>;
  /** Reads one exact reference, or rejects if live eligibility cannot be determined. */
  readEvidence(
    ownerId: string,
    ref: EvidenceRef,
    beforeRequest?: () => Promise<void>,
  ): Promise<OfficeEvidence | null>;
  verifyEvidence(
    ownerId: string,
    ref: EvidenceRef,
    signal?: AbortSignal,
    beforeRequest?: () => Promise<void>,
    purpose?: 'standing' | 'memory',
  ): Promise<EvidenceEligibility>;
  /** Create an operation-scoped verifier that coalesces duplicate directory listings within one read. */
  createVerificationSession?(options?: {
    readOnly?: boolean;
  }): Pick<LearningEvidenceAccess, 'verifyEvidence'>;
  /** Verifies live permissions without rotating or mutating the grant. */
  verifyEvidenceReadOnly?(
    ownerId: string,
    ref: EvidenceRef,
    signal?: AbortSignal,
  ): Promise<EvidenceEligibility>;
  eligibleLocalEvidence?<T extends EvidenceRef>(
    client: PoolClient,
    ownerId: string,
    refs: readonly T[],
  ): Promise<T[]>;
  verifyLocalEvidence(
    client: PoolClient,
    ownerId: string,
    refs: readonly EvidenceRef[],
  ): Promise<boolean>;
}

// Preserve PostgreSQL precision for admission against the exact resume cutoff.
const projection = `e.remote_id,e.source_id,e.version,e.permission_version,e.grant_revision,e.title,e.url,e.modified_at,
  to_char(e.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS observed_at,
  e.paragraphs,e.event,e.path,r.id AS root_id,r.remote_id AS root_remote_id,r.kind`;
const eligible = `FROM office_learning_evidence e JOIN office_learning_roots r ON r.id=e.root_id
  JOIN office_learning_grants g USING (owner_id,purpose)
  WHERE r.owner_id=$1 AND g.status='connected' AND g.revision=e.grant_revision
    AND g.refresh_expires_at>clock_timestamp() AND r.status<>'permission_denied' AND e.status='read'`;

function toEvidence(row: StoredEvidence): OfficeEvidence {
  return {
    kind: row.kind === 'calendar' ? 'calendar' : 'document',
    sourceId: row.source_id,
    version: row.version,
    permissionVersion: row.permission_version,
    title: row.title,
    url: row.url,
    observedAt: row.observed_at,
    modifiedAt: row.modified_at?.toISOString() ?? null,
    paragraphs: row.paragraphs,
    ...(row.event ? { event: row.event } : {}),
  };
}

/** Rechecks exact references inside an existing transaction; never calls Feishu. */
export async function verifyLocalOfficeEvidence(
  client: PoolClient,
  ownerId: string,
  refs: readonly EvidenceRef[],
): Promise<boolean> {
  if (!refs.length) return true;
  const appId = loadConfig()?.appId ?? (await readOwnerFeishuAppId(client, ownerId)) ?? undefined;
  return (await verifyLocalWithApp(client, ownerId, refs, appId)).length === refs.length;
}

/** Returns only locally eligible exact references, preserving the input objects. */
export async function eligibleLocalOfficeEvidence<T extends EvidenceRef>(
  client: PoolClient,
  ownerId: string,
  refs: readonly T[],
) {
  const appId = loadConfig()?.appId ?? (await readOwnerFeishuAppId(client, ownerId)) ?? undefined;
  return verifyLocalWithApp(client, ownerId, refs, appId);
}

export async function lockLocalGrants(client: PoolClient, ownerId: string): Promise<boolean> {
  if (!(await lockViewerAccess(client, ownerId, null))) return false;
  // A share lock on existing rows alone cannot serialize a first connection.
  // OAuth publication takes the exclusive form before taking grant row locks.
  await client.query('SELECT pg_advisory_xact_lock_shared(hashtext($1), hashtext($2))', [
    'office-learning/identity',
    ownerId,
  ]);
  await client.query(
    `SELECT 1 FROM office_learning_grants WHERE owner_id=$1 ORDER BY purpose FOR SHARE`,
    [ownerId],
  );
  return true;
}

async function sourceStamps(db: Pool | PoolClient, ownerId: string, appId: string) {
  const query = (client: PoolClient) =>
    client.query<{ purpose: Purpose }>(
      `SELECT g.purpose,g.revision,g.source_stamp,(g.refresh_expires_at>clock_timestamp()) AS valid
     FROM office_learning_grants g
     WHERE g.owner_id=$1 AND g.app_id=$2 AND g.status<>'disconnected'
       AND g.owner_id IN (${activeOwnerIds})
     ORDER BY g.purpose`,
      [ownerId, appId],
    );
  const { rows } = await ('release' in db ? query(db) : withOwnerRead(db, ownerId, query));
  return rows;
}

function stampDigest(rows: Awaited<ReturnType<typeof sourceStamps>>, kind?: OfficeKind) {
  const purpose = kind === 'document' ? 'documents' : kind;
  return digest(JSON.stringify(purpose ? rows.filter((row) => row.purpose === purpose) : rows));
}

async function verifyLocalWithApp<T extends EvidenceRef>(
  client: PoolClient,
  ownerId: string,
  refs: readonly T[],
  appId: string | undefined,
): Promise<T[]> {
  if (!refs.length || !appId) return [];
  const valid = refs.filter((ref) => z.string().uuid().safeParse(ref.permissionVersion).success);
  if (!valid.length || !(await lockLocalGrants(client, ownerId))) return [];
  const { rows } = await client.query<{
    permission_version: string;
    source_id: string;
    version: string;
  }>(
    `SELECT e.permission_version,e.source_id,e.version ${eligible} AND g.app_id=$2
     AND e.permission_version=ANY($3::uuid[])`,
    [ownerId, appId, valid.map((ref) => ref.permissionVersion)],
  );
  const versions = new Map(rows.map((row) => [row.permission_version, row]));
  return valid.filter((ref) => {
    const row = versions.get(ref.permissionVersion);
    return row?.source_id === ref.sourceId && row.version === ref.version;
  });
}

// Short-TTL (30s) cache for live Feishu remote verification results so chat turns, /activity
// refreshes, and periodic proactive scans do not repeat remote directory/revision walks
// for the same unchanged evidence version. Local DB grant/root/access_valid/viewer
// revocation checks still run on every call; custom test transports bypass this cache.
// Cache hits never extend expiration so revoked remote permissions cannot persist past TTL.
const LIVE_VERIFY_CACHE_TTL_MS = 30_000;
const LIVE_VERIFY_CACHE_MAX = 512;
const liveVerifyCache = new Map<string, number>();

function liveVerifyKey(ownerId: string, appId: string, row: StoredEvidence): string {
  return `${ownerId}|${appId}|${row.root_id}|${row.grant_revision}|${row.source_id}|${row.version}|${row.permission_version}`;
}

function readLiveVerifyCache(key: string): boolean {
  const expiresAt = liveVerifyCache.get(key);
  if (expiresAt === undefined) return false;
  if (expiresAt <= Date.now()) {
    liveVerifyCache.delete(key);
    return false;
  }
  return true;
}

function writeLiveVerifyCache(key: string): void {
  if (liveVerifyCache.size >= LIVE_VERIFY_CACHE_MAX) {
    const oldest = liveVerifyCache.keys().next().value;
    if (oldest !== undefined) liveVerifyCache.delete(oldest);
  }
  liveVerifyCache.set(key, Date.now() + LIVE_VERIFY_CACHE_TTL_MS);
}

export function evidence(
  pool: Pool,
  config: FeishuConfig | null,
  bindings: LearningGrants | null,
  remote: LearningSources | null,
  enableLiveCache = false,
): LearningEvidenceAccess {
  async function findEvidence(
    ownerId: string,
    ref: EvidenceRef,
  ): Promise<StoredEvidence | undefined> {
    if (!config || !z.string().uuid().safeParse(ref.permissionVersion).success) return undefined;
    const { rows } = await withOwnerRead(pool, ownerId, (client) =>
      client.query<StoredEvidence>(
        `SELECT ${projection} ${eligible}
        AND e.source_id=$2 AND e.version=$3 AND e.permission_version=$4 AND g.app_id=$5`,
        [ownerId, ref.sourceId, ref.version, ref.permissionVersion, config.appId],
      ),
    );
    return rows[0];
  }

  async function stillCurrent(ownerId: string, ref: EvidenceRef, rootId: string) {
    const { rowCount } = await withOwnerRead(pool, ownerId, (client) =>
      client.query(
        `SELECT 1 ${eligible} AND e.source_id=$2 AND e.version=$3 AND e.permission_version=$4
        AND r.id=$5 AND g.app_id=$6`,
        [ownerId, ref.sourceId, ref.version, ref.permissionVersion, rootId, config?.appId],
      ),
    );
    return rowCount === 1;
  }

  async function verify(
    ownerId: string,
    row: StoredEvidence,
    {
      signal,
      beforeRequest,
      readOnly,
      purpose,
      sourceOverride,
    }: {
      signal?: AbortSignal;
      beforeRequest?: () => Promise<void>;
      readOnly?: boolean;
      purpose?: 'standing' | 'memory';
      sourceOverride?: LearningSources;
    } = {},
  ): Promise<EvidenceEligibility> {
    signal?.throwIfAborted();
    const effectiveRemote = sourceOverride ?? remote;
    if (!bindings || !effectiveRemote) return 'unavailable';
    if (row.path.length > maxDirectoryDepth + 1 || !paragraphsFit(row.paragraphs))
      return 'ineligible';
    const ref = {
      sourceId: row.source_id,
      version: row.version,
      permissionVersion: row.permission_version,
    };
    // Worker guards can block for domain reasons that are distinct from a provider outage.
    let authorizationFailed = false;
    async function permit() {
      try {
        await beforeRequest?.();
      } catch (error) {
        authorizationFailed = true;
        throw error;
      }
    }
    const check = async () => {
      signal?.throwIfAborted();
      await requireRoot(pool, ownerId, row.root_id, row.grant_revision);
      await permit();
      signal?.throwIfAborted();
    };
    const scoped = effectiveRemote.withGuard(check, signal);
    try {
      await check();
      // Scope the 30s remote verification cache strictly to unguarded read-only views
      // (e.g. Oversight activity/detail timelines); live inference, memory learning,
      // proactive publication/delivery, and standing-task execution always re-verify live.
      const cacheKey =
        enableLiveCache && readOnly && !beforeRequest && config && purpose !== 'standing'
          ? liveVerifyKey(ownerId, config.appId, row)
          : null;
      let cacheHit = false;
      const allowed = await bindings.use(
        ownerId,
        row.kind === 'calendar' ? 'calendar' : 'documents',
        row.grant_revision,
        async ({ token }) => {
          if (cacheKey && readLiveVerifyCache(cacheKey)) {
            cacheHit = true;
            return true;
          }
          if (row.kind === 'calendar') {
            if (!row.event || (await scoped.primary(token)).id !== row.root_remote_id) return false;
            const { start, end } = calendarWindow(Date.now());
            const starts = Date.parse(row.event.startsAt);
            const ends = Date.parse(row.event.endsAt);
            if (starts >= end || ends < start) return false;
            const events = await scoped.calendar(
              token,
              row.root_remote_id,
              Math.max(starts - 1_000, start),
              Math.min(ends + 1_000, end),
            );
            return events.some(
              (item) =>
                item.id === row.remote_id &&
                !!item.paragraphs &&
                eventVersion(item) === row.version,
            );
          }
          if (row.path.at(-1) !== row.remote_id) return false;
          const object = await documentAtPath(
            scoped,
            token,
            { kind: row.kind, remoteId: row.root_remote_id },
            row.path,
          );
          if (!object || `feishu-docx:${object}` !== row.source_id) {
            if (purpose === 'standing') throw new FeishuError('permission_denied');
            return false;
          }
          const revision = await scoped.revision(token, object);
          return revision.version === row.version && revision.title === row.title;
        },
        beforeRequest ? check : undefined,
        readOnly,
      );
      await permit();
      if (!allowed || !(await stillCurrent(ownerId, ref, row.root_id))) return 'ineligible';
      // Account deactivation can commit during the remote checks as well.
      const finalStatus = await withOwnerTransaction(pool, ownerId, async (client) =>
        (await readViewerAccess(client, ownerId, null)) ? 'eligible' : 'ineligible',
      );
      if (finalStatus === 'eligible' && cacheKey && !cacheHit) writeLiveVerifyCache(cacheKey);
      return finalStatus;
    } catch (failure) {
      let error = failure;
      // A guard change during an in-flight request takes precedence over its outcome.
      if (error instanceof FeishuError && beforeRequest) {
        try {
          await permit();
        } catch (rechecked) {
          error = rechecked;
        }
      }
      signal?.throwIfAborted();
      if (
        error instanceof BackgroundPausedError ||
        (authorizationFailed &&
          (purpose === 'standing' ||
            (error instanceof ApplicationError && error.errorCode === 'FORBIDDEN')))
      )
        throw error;
      if (authorizationFailed) return 'unavailable';
      if (purpose === 'memory' && upstreamBackoffCode(error)) throw error;
      if (readOnly && error instanceof FeishuError && error.reason === 'reconnect')
        return 'unavailable';
      if (
        purpose === 'standing' &&
        row.kind !== 'calendar' &&
        error instanceof FeishuError &&
        (error.reason === 'permission_denied' || error.reason === 'not_found')
      )
        await retireDocumentPermission(
          pool,
          ownerId,
          row.grant_revision,
          row.root_id,
          row.permission_version,
        );
      if (
        error instanceof LocalAccessChanged ||
        (error instanceof FeishuError &&
          (['permission_denied', 'not_found', 'reconnect', 'missing_scope'].includes(
            error.reason,
          ) ||
            (purpose !== 'standing' && error.reason === 'too_large')))
      )
        return 'ineligible';
      return 'unavailable';
    }
  }

  const verifyEvidence: LearningEvidenceAccess['verifyEvidence'] = async (
    ownerId,
    ref,
    signal,
    beforeRequest,
    purpose,
  ) => {
    signal?.throwIfAborted();
    const row = await findEvidence(ownerId, ref);
    return row ? verify(ownerId, row, { signal, beforeRequest, purpose }) : 'ineligible';
  };

  const verifyEvidenceReadOnly: NonNullable<
    LearningEvidenceAccess['verifyEvidenceReadOnly']
  > = async (ownerId, ref, signal) => {
    signal?.throwIfAborted();
    const row = await findEvidence(ownerId, ref);
    return row ? verify(ownerId, row, { signal, readOnly: true }) : 'ineligible';
  };

  return {
    async readEvidence(ownerId, ref, beforeRequest) {
      const row = await findEvidence(ownerId, ref);
      if (!row) return null;
      const result = await verify(ownerId, row, { beforeRequest, purpose: 'memory' });
      if (result === 'unavailable') throw new FeishuError('temporary_failure');
      return result === 'eligible' ? toEvidence(row) : null;
    },
    async readSourceStamp(ownerId, kind) {
      if (!config) return 'unconfigured';
      return stampDigest(await sourceStamps(pool, ownerId, config.appId), kind);
    },
    async verifyLocalSourceStamps(client, ownerId, { document, calendar }) {
      if (document === undefined && calendar === undefined) return true;
      if (!config)
        return (
          (document === undefined || document === 'unconfigured') &&
          (calendar === undefined || calendar === 'unconfigured')
        );
      if (!(await lockLocalGrants(client, ownerId))) return false;
      const rows = await sourceStamps(client, ownerId, config.appId);
      return (
        (document === undefined || document === stampDigest(rows, 'document')) &&
        (calendar === undefined || calendar === stampDigest(rows, 'calendar'))
      );
    },
    async listEvidence(ownerId, kind, beforeRequest) {
      if (!bindings || !remote) return [];
      const { rows } = await withOwnerRead(pool, ownerId, (client) =>
        client.query<StoredEvidence>(
          `SELECT ${projection} ${eligible}
          AND ($2::text IS NULL OR (r.kind='calendar')=($2='calendar')) AND g.app_id=$3
          ORDER BY e.observed_at DESC,e.source_id,e.permission_version`,
          [ownerId, kind ?? null, config?.appId],
        ),
      );
      // Memoize directory page listings within this single listEvidence pass so verifying
      // dozens of sibling documents in the same Drive/Wiki folder does not re-fetch the same
      // folder listing N times and trip Feishu OpenAPI rate limits. Guards still run on every read.
      const pageCache = new Map<string, Awaited<ReturnType<LearningSources['page']>>>();
      const cachedSource = (base: LearningSources): LearningSources => ({
        ...base,
        withGuard(guard, sig) {
          const guarded = base.withGuard(guard, sig);
          return {
            ...guarded,
            async page(token, pageKind, root, parent, pageToken, pageSize) {
              await guard();
              const key = JSON.stringify([
                pageKind,
                root,
                parent ?? null,
                pageToken ?? null,
                pageSize ?? null,
              ]);
              const hit = pageCache.get(key);
              if (hit) return hit;
              const fresh = await guarded.page(token, pageKind, root, parent, pageToken, pageSize);
              pageCache.set(key, fresh);
              return fresh;
            },
          };
        },
      });
      const sourceOverride = cachedSource(remote);
      const results = new Map<string, OfficeEvidence>();
      for (const row of rows) {
        if (results.has(row.source_id)) continue;
        const eligibility = await verify(ownerId, row, {
          beforeRequest,
          sourceOverride,
          purpose: 'memory',
        });
        if (eligibility === 'unavailable') throw new FeishuError('temporary_failure');
        if (eligibility !== 'eligible') continue;
        results.set(row.source_id, toEvidence(row));
      }
      return [...results.values()];
    },
    createVerificationSession(options) {
      const readOnly = Boolean(options?.readOnly);
      // Respect test/caller overrides such as `{ ...office, verifyEvidence: stub }`.
      if (readOnly) {
        if (this.verifyEvidenceReadOnly !== verifyEvidenceReadOnly) {
          return {
            verifyEvidence: (ownerId, ref, signal) =>
              this.verifyEvidenceReadOnly?.(ownerId, ref, signal) ?? Promise.resolve('unavailable'),
          };
        }
      } else if (this.verifyEvidence !== verifyEvidence) {
        return this;
      }
      if (!remote) {
        return {
          verifyEvidence: async () => 'unavailable' as const,
        };
      }
      // Coalesce concurrent & repeated directory page listings within this single operation
      // so inspecting a page of sibling Drive/Wiki memories does not trip Feishu QPS limits.
      const pageCache = new Map<string, Promise<Awaited<ReturnType<LearningSources['page']>>>>();
      const sourceOverride: LearningSources = {
        ...remote,
        withGuard(guard, sig) {
          const guarded = remote.withGuard(guard, sig);
          return {
            ...guarded,
            async page(token, pageKind, root, parent, pageToken, pageSize) {
              await guard();
              const key = JSON.stringify([
                pageKind,
                root,
                parent ?? null,
                pageToken ?? null,
                pageSize ?? null,
              ]);
              let inflight = pageCache.get(key);
              if (!inflight) {
                inflight = guarded
                  .page(token, pageKind, root, parent, pageToken, pageSize)
                  .catch((error: unknown) => {
                    pageCache.delete(key);
                    throw error;
                  });
                pageCache.set(key, inflight);
              }
              return inflight;
            },
          };
        },
      };
      return {
        async verifyEvidence(ownerId, ref, signal, beforeRequest, purpose) {
          signal?.throwIfAborted();
          const row = await findEvidence(ownerId, ref);
          return row
            ? verify(ownerId, row, { signal, beforeRequest, purpose, readOnly, sourceOverride })
            : 'ineligible';
        },
      };
    },
    verifyEvidence,
    verifyEvidenceReadOnly,
    async verifyLocalEvidence(client, ownerId, refs) {
      return (
        (await verifyLocalWithApp(client, ownerId, refs, config?.appId)).length === refs.length
      );
    },
    eligibleLocalEvidence(client, ownerId, refs) {
      return verifyLocalWithApp(client, ownerId, refs, config?.appId);
    },
  };
}
