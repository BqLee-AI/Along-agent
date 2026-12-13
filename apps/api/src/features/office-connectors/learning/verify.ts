import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { withTransaction } from '../../../db/transaction.js';
import { ApplicationError } from '../../../platform/errors.js';
import { activeOwnerIds, lockViewerAccess, readViewerAccess } from '../../identity/public.js';
import { BackgroundPausedError } from '../../oversight/public.js';
import { digest, FeishuError, loadConfig, type FeishuConfig, type Purpose } from './feishu.js';
import { LocalAccessChanged, type LearningGrants } from './grant-store.js';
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
  ): Promise<EvidenceEligibility>;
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
export function verifyLocalOfficeEvidence(
  client: PoolClient,
  ownerId: string,
  refs: readonly EvidenceRef[],
): Promise<boolean> {
  return refs.length
    ? verifyLocalWithApp(client, ownerId, refs, loadConfig()?.appId).then(
        (eligible) => eligible.length === refs.length,
      )
    : Promise.resolve(true);
}

/** Returns only locally eligible exact references, preserving the input objects. */
export function eligibleLocalOfficeEvidence<T extends EvidenceRef>(
  client: PoolClient,
  ownerId: string,
  refs: readonly T[],
) {
  return verifyLocalWithApp(client, ownerId, refs, loadConfig()?.appId);
}

async function lockLocalGrants(client: PoolClient, ownerId: string): Promise<boolean> {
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
  const { rows } = await db.query<{ purpose: Purpose }>(
    `SELECT g.purpose,g.revision,g.source_stamp,(g.refresh_expires_at>clock_timestamp()) AS valid
     FROM office_learning_grants g
     WHERE g.owner_id=$1 AND g.app_id=$2 AND g.status<>'disconnected'
       AND g.owner_id IN (${activeOwnerIds})
     ORDER BY g.purpose`,
    [ownerId, appId],
  );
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

export function evidence(
  pool: Pool,
  config: FeishuConfig | null,
  bindings: LearningGrants | null,
  remote: LearningSources | null,
): LearningEvidenceAccess {
  async function findEvidence(
    ownerId: string,
    ref: EvidenceRef,
  ): Promise<StoredEvidence | undefined> {
    if (!config || !z.string().uuid().safeParse(ref.permissionVersion).success) return undefined;
    const { rows } = await pool.query<StoredEvidence>(
      `SELECT ${projection} ${eligible}
      AND e.source_id=$2 AND e.version=$3 AND e.permission_version=$4 AND g.app_id=$5`,
      [ownerId, ref.sourceId, ref.version, ref.permissionVersion, config.appId],
    );
    return rows[0];
  }

  async function stillCurrent(ownerId: string, ref: EvidenceRef, rootId: string) {
    const { rowCount } = await pool.query(
      `SELECT 1 ${eligible} AND e.source_id=$2 AND e.version=$3 AND e.permission_version=$4
      AND r.id=$5 AND g.app_id=$6`,
      [ownerId, ref.sourceId, ref.version, ref.permissionVersion, rootId, config?.appId],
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
    }: {
      signal?: AbortSignal;
      beforeRequest?: () => Promise<void>;
      readOnly?: boolean;
    } = {},
  ): Promise<EvidenceEligibility> {
    signal?.throwIfAborted();
    if (!bindings || !remote) return 'unavailable';
    if (row.path.length > maxDirectoryDepth + 1 || !paragraphsFit(row.paragraphs))
      return 'ineligible';
    const ref = {
      sourceId: row.source_id,
      version: row.version,
      permissionVersion: row.permission_version,
    };
    const check = async () => {
      signal?.throwIfAborted();
      await requireRoot(pool, ownerId, row.root_id, row.grant_revision);
      await beforeRequest?.();
      signal?.throwIfAborted();
    };
    const scoped = remote.withGuard(check, signal);
    try {
      const allowed = await bindings.use(
        ownerId,
        row.kind === 'calendar' ? 'calendar' : 'documents',
        row.grant_revision,
        async ({ token }) => {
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
          let parent: string | undefined;
          let object: string | undefined;
          // The exact permission path from the scan is verified live. Direct read
          // alone would still succeed for a document moved outside the selected root.
          let pageBudget = 80;
          for (const component of row.path) {
            const seen = new Set<string>();
            let page: string | undefined;
            let match;
            for (;;) {
              if (pageBudget-- === 0) throw new FeishuError('too_large');
              const result = await scoped.page(
                token,
                row.kind,
                row.root_remote_id,
                parent,
                page,
                '50',
              );
              match = result.items.find((entry) => entry.id === component);
              if (match || !result.next) break;
              if (seen.has(result.next)) throw new FeishuError('temporary_failure');
              seen.add(result.next);
              page = result.next;
            }
            if (!match || (component !== row.remote_id && !match.descend)) return false;
            parent = component;
            if (component === row.remote_id && match.format === 'docx') object = match.object;
          }
          if (!object || `feishu-docx:${object}` !== row.source_id) return false;
          const revision = await scoped.revision(token, object);
          return revision.version === row.version && revision.title === row.title;
        },
        beforeRequest ? check : undefined,
        readOnly,
      );
      await beforeRequest?.();
      if (!allowed || !(await stillCurrent(ownerId, ref, row.root_id))) return 'ineligible';
      // Account deactivation can commit during the remote checks as well.
      return await withTransaction(pool, async (client) =>
        (await readViewerAccess(client, ownerId, null)) ? 'eligible' : 'ineligible',
      );
    } catch (failure) {
      let error = failure;
      if (error instanceof FeishuError && beforeRequest) {
        // A guard change during an in-flight request takes precedence over
        // the upstream result, including an upstream failure.
        try {
          await beforeRequest();
        } catch (rechecked) {
          error = rechecked;
        }
      }
      signal?.throwIfAborted();
      if (error instanceof BackgroundPausedError) throw error;
      // Only classification of an explicit authorization withdrawal belongs
      // to the owning worker. Other errors make the evidence unverifiable.
      if (beforeRequest && error instanceof ApplicationError && error.errorCode === 'FORBIDDEN')
        throw error;
      if (readOnly && error instanceof FeishuError && error.reason === 'reconnect')
        return 'unavailable';
      if (
        error instanceof LocalAccessChanged ||
        (error instanceof FeishuError &&
          ['permission_denied', 'not_found', 'reconnect', 'missing_scope', 'too_large'].includes(
            error.reason,
          ))
      )
        return 'ineligible';
      return 'unavailable';
    }
  }

  return {
    async readEvidence(ownerId, ref, beforeRequest) {
      const row = await findEvidence(ownerId, ref);
      if (!row) return null;
      const result = await verify(ownerId, row, { beforeRequest });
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
      if (!bindings) return [];
      const { rows } = await pool.query<StoredEvidence>(
        `SELECT ${projection} ${eligible}
        AND ($2::text IS NULL OR (r.kind='calendar')=($2='calendar')) AND g.app_id=$3
        ORDER BY e.observed_at DESC,e.source_id,e.permission_version`,
        [ownerId, kind ?? null, config?.appId],
      );
      const results = new Map<string, OfficeEvidence>();
      for (const row of rows) {
        if (results.has(row.source_id)) continue;
        const eligibility = await verify(ownerId, row, { beforeRequest });
        if (eligibility === 'unavailable') throw new FeishuError('temporary_failure');
        if (eligibility !== 'eligible') continue;
        results.set(row.source_id, toEvidence(row));
      }
      return [...results.values()];
    },
    async verifyEvidence(ownerId, ref, signal, beforeRequest) {
      signal?.throwIfAborted();
      const row = await findEvidence(ownerId, ref);
      return row ? verify(ownerId, row, { signal, beforeRequest }) : 'ineligible';
    },
    async verifyEvidenceReadOnly(ownerId, ref, signal) {
      signal?.throwIfAborted();
      const row = await findEvidence(ownerId, ref);
      return row ? verify(ownerId, row, { signal, readOnly: true }) : 'ineligible';
    },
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
