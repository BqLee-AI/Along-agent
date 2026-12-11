import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { withTransaction } from '../../../db/transaction.js';
import { forbidden, notReady, validationError } from '../../../platform/errors.js';
import { lockViewerAccess, readViewerAccess } from '../../identity/public.js';
import { encryptCredential, decryptCredential } from '../../model-providers/public.js';
import {
  digest,
  FeishuError,
  feishuClient,
  loadConfig,
  type FeishuConfig,
  type Purpose,
  type Transport,
} from './feishu.js';
import {
  grants,
  requireConfig,
  type DeviceCheck,
  type DeviceStart,
  type GrantState,
  type OAuthResult,
  type Viewer,
} from './grants.js';
import {
  calendarWindow,
  eventVersion,
  officeCoverage,
  sources,
  type EvidenceEligibility,
  type EvidenceRef,
  type OfficeEvidence,
  type OfficeKind,
  type RootKind,
} from './sources.js';
import { requireRoot, syncDue, type StoredEvidence } from './sync.js';

export type { EvidenceEligibility, EvidenceRef, OfficeEvidence, OfficeKind } from './sources.js';
export type OfficeLearningConfig = FeishuConfig;
type Folder = 'wiki' | 'drive';
type RootStatus =
  | 'pending'
  | 'scanning'
  | 'ready'
  | 'partial'
  | 'permission_denied'
  | 'temporary_failure';
type Coverage = {
  format: string;
  state: 'read' | 'unsupported' | 'permission_denied' | 'temporary_failure' | 'too_large';
  count: number;
};
type ConnectionStatus = { state: GrantState; name: string | null };
type RootView = {
  id: string;
  kind: RootKind;
  title: string;
  status: RootStatus;
  checkedAt: Date | null;
  coverage: Coverage[];
};
export interface OfficeLearningStatus {
  configured: boolean;
  connections: Record<Purpose, ConnectionStatus>;
  roots: RootView[];
  formats: typeof officeCoverage;
}
export interface RootPage {
  items: { id: string; title: string; selection: string }[];
  next: string | null;
}
export interface OfficeLearning {
  status(viewer: Viewer): Promise<OfficeLearningStatus>;
  begin(viewer: Viewer, purpose: Purpose): Promise<{ authorizationUrl: string }>;
  finish(
    viewer: Viewer,
    state: string,
    code: string | null,
    rejected: boolean,
  ): Promise<OAuthResult>;
  startDevice(viewer: Viewer, purpose: Purpose): Promise<DeviceStart>;
  checkDevice(viewer: Viewer, attemptId: string): Promise<DeviceCheck>;
  disconnect(viewer: Viewer, purpose: Purpose): Promise<{ upstreamRevoked: boolean | null }>;
  browse(viewer: Viewer, kind: Folder, parent?: string, page?: string): Promise<RootPage>;
  addRoot(viewer: Viewer, selection: string): Promise<void>;
  removeRoot(viewer: Viewer, id: string): Promise<void>;
  runDue(limit?: number): Promise<number>;
  readSourceStamp(ownerId: string, kind?: OfficeKind): Promise<string>;
  verifyLocalSourceStamps(
    client: PoolClient,
    ownerId: string,
    expected: Partial<Record<OfficeKind, string>>,
  ): Promise<boolean>;
  /** Rejects an unverifiable snapshot so consumers can retry the same source stamp. */
  listEvidence(ownerId: string, kind?: OfficeKind): Promise<OfficeEvidence[]>;
  /** Reads one exact reference, or rejects if live eligibility cannot be determined. */
  readEvidence(ownerId: string, ref: EvidenceRef): Promise<OfficeEvidence | null>;
  verifyEvidence(ownerId: string, ref: EvidenceRef): Promise<EvidenceEligibility>;
  verifyLocalEvidence(
    client: PoolClient,
    ownerId: string,
    refs: readonly EvidenceRef[],
  ): Promise<boolean>;
}

const selectionSchema = z.object({
  kind: z.enum(['wiki', 'drive']),
  id: z.string().regex(/^[A-Za-z0-9._@-]{1,300}$/),
  title: z.string(),
  revision: z.string().uuid(),
  expires: z.number(),
});
const projection = `e.remote_id,e.source_id,e.version,e.permission_version,e.grant_revision,e.title,e.url,e.modified_at,
  e.observed_at,e.paragraphs,e.event,e.path,r.id AS root_id,r.remote_id AS root_remote_id,r.kind`;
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
    observedAt: row.observed_at.toISOString(),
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
    ? verifyLocalWithApp(client, ownerId, refs, loadConfig()?.appId)
    : Promise.resolve(true);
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
     FROM office_learning_grants g JOIN users u ON u.id=g.owner_id
     WHERE g.owner_id=$1 AND g.app_id=$2 AND g.status<>'disconnected' AND u.status='active'
       AND EXISTS (SELECT 1 FROM identity_account_admissions a WHERE a.user_id=u.id)
     ORDER BY g.purpose`,
    [ownerId, appId],
  );
  return rows;
}

function stampDigest(rows: Awaited<ReturnType<typeof sourceStamps>>, kind?: OfficeKind) {
  const purpose = kind === 'document' ? 'documents' : kind;
  return digest(JSON.stringify(purpose ? rows.filter((row) => row.purpose === purpose) : rows));
}

async function verifyLocalWithApp(
  client: PoolClient,
  ownerId: string,
  refs: readonly EvidenceRef[],
  appId: string | undefined,
): Promise<boolean> {
  if (!refs.length) return true;
  if (!appId || refs.some((ref) => !z.string().uuid().safeParse(ref.permissionVersion).success))
    return false;
  if (!(await lockLocalGrants(client, ownerId))) return false;
  const { rows } = await client.query<{
    permission_version: string;
    source_id: string;
    version: string;
  }>(
    `SELECT e.permission_version,e.source_id,e.version ${eligible} AND g.app_id=$2
     AND e.permission_version=ANY($3::uuid[])`,
    [ownerId, appId, refs.map((ref) => ref.permissionVersion)],
  );
  const versions = new Map(rows.map((row) => [row.permission_version, row]));
  return refs.every((ref) => {
    const row = versions.get(ref.permissionVersion);
    return row?.source_id === ref.sourceId && row.version === ref.version;
  });
}

export function createOfficeLearning(
  pool: Pool,
  config: OfficeLearningConfig | null = loadConfig(),
  request?: Transport,
): OfficeLearning {
  const remoteClient = config ? feishuClient(config, request) : null;
  const remote = remoteClient ? sources(remoteClient) : null;
  const bindings =
    config && remoteClient && remote ? grants(pool, config, remoteClient, remote.primary) : null;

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

  async function verify(ownerId: string, row: StoredEvidence): Promise<EvidenceEligibility> {
    if (!bindings || !remote) return 'unavailable';
    const ref = {
      sourceId: row.source_id,
      version: row.version,
      permissionVersion: row.permission_version,
    };
    const scoped = remote.withGuard(() =>
      requireRoot(pool, ownerId, row.root_id, row.grant_revision),
    );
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
              (item) => item.id === row.remote_id && eventVersion(item) === row.version,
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
              if (pageBudget-- === 0) throw new FeishuError('temporary_failure');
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
      );
      if (!allowed || !(await stillCurrent(ownerId, ref, row.root_id))) return 'ineligible';
      // Account deactivation can commit during the remote checks as well.
      return await withTransaction(pool, async (client) =>
        (await readViewerAccess(client, ownerId, null)) ? 'eligible' : 'ineligible',
      );
    } catch (error) {
      if (
        error instanceof FeishuError &&
        ['permission_denied', 'not_found', 'reconnect', 'missing_scope'].includes(error.reason)
      )
        return 'ineligible';
      return 'unavailable';
    }
  }

  return {
    async status(viewer) {
      const connections: OfficeLearningStatus['connections'] = {
        documents: { state: 'disconnected', name: null },
        calendar: { state: 'disconnected', name: null },
      };
      const { rows } = await pool.query<{
        purpose: Purpose;
        state: GrantState;
        display_name: string | null;
      }>(
        `SELECT purpose,display_name,
        CASE WHEN status='connected' AND (app_id IS DISTINCT FROM $2 OR refresh_expires_at<=clock_timestamp())
          THEN 'reconnect' ELSE status END AS state FROM office_learning_grants WHERE owner_id=$1`,
        [viewer.ownerId, config?.appId],
      );
      for (const row of rows)
        connections[row.purpose] = { state: row.state, name: row.display_name };
      const roots = await pool.query<RootView>(
        `SELECT r.id,r.kind,r.title,r.status,r.checked_at AS "checkedAt",
        coalesce((SELECT jsonb_agg(jsonb_build_object('format',s.format,'state',s.status,'count',s.count) ORDER BY s.format,s.status)
          FROM (SELECT e.format,e.status,count(*) AS count FROM office_learning_evidence e
            WHERE e.root_id=r.id AND g.status='connected' AND e.grant_revision=g.revision AND g.app_id=$2
            AND g.refresh_expires_at>clock_timestamp() GROUP BY e.format,e.status) s), '[]'::jsonb) AS coverage
        FROM office_learning_roots r JOIN office_learning_grants g USING (owner_id,purpose)
        WHERE r.owner_id=$1 ORDER BY r.kind,r.title,r.id`,
        [viewer.ownerId, config?.appId],
      );
      return { configured: !!config, connections, roots: roots.rows, formats: officeCoverage };
    },
    async begin(viewer, purpose) {
      if (!bindings) throw notReady('Feishu learning is not configured');
      return bindings.begin(viewer, purpose);
    },
    async finish(viewer, state, code, rejected) {
      return bindings ? bindings.finish(viewer, state, code, rejected) : 'temporary_failure';
    },
    async startDevice(viewer, purpose) {
      if (!bindings) throw notReady('Feishu learning is not configured');
      return bindings.startDevice(viewer, purpose);
    },
    async checkDevice(viewer, attemptId) {
      return bindings ? bindings.checkDevice(viewer, attemptId) : { status: 'temporary_failure' };
    },
    async disconnect(viewer, purpose) {
      if (bindings) return bindings.disconnect(viewer, purpose);
      // An operator removing app configuration must not lock users out of local
      // revocation, which does not depend on successfully reaching Feishu.
      return withTransaction(pool, async (client) => {
        if (!(await lockViewerAccess(client, viewer.ownerId, viewer.sessionId))) throw forbidden();
        const result = await client.query(
          'DELETE FROM office_learning_grants WHERE owner_id=$1 AND purpose=$2',
          [viewer.ownerId, purpose],
        );
        return { upstreamRevoked: result.rowCount ? false : null };
      });
    },
    async browse(viewer, kind, parent, page) {
      const app = requireConfig(config);
      if (!bindings || !remote) throw notReady('Feishu learning is not configured');
      return bindings.use(viewer.ownerId, 'documents', undefined, async ({ token, revision }) => {
        const result =
          kind === 'wiki'
            ? await remote.wikiPicker(token, page)
            : await remote.drivePicker(token, parent ?? '', page);
        const { rowCount } = await pool.query(
          `SELECT 1 FROM office_learning_grants WHERE owner_id=$1 AND purpose='documents'
          AND status='connected' AND revision=$2`,
          [viewer.ownerId, revision],
        );
        if (
          rowCount !== 1 ||
          !(await withTransaction(pool, (client) =>
            readViewerAccess(client, viewer.ownerId, viewer.sessionId),
          ))
        )
          throw forbidden();
        const expires = Date.now() + 15 * 60_000;
        return {
          next: result.next,
          items: result.items.map(({ id, title }) => ({
            id,
            title,
            selection: encryptCredential(
              app.key,
              viewer.ownerId,
              'office-learning/root-selection/1',
              JSON.stringify({ kind, id, title, revision, expires }),
            ),
          })),
        };
      });
    },
    async addRoot(viewer, selection) {
      const app = requireConfig(config);
      if (!bindings || !remote) throw notReady('Feishu learning is not configured');
      let selected: z.infer<typeof selectionSchema>;
      try {
        selected = selectionSchema.parse(
          JSON.parse(
            decryptCredential(
              app.key,
              viewer.ownerId,
              'office-learning/root-selection/1',
              selection,
            ),
          ),
        );
      } catch {
        throw validationError('请重新选择飞书资料范围。');
      }
      if (selected.expires <= Date.now()) throw validationError('选择已过期，请重新打开范围选择。');
      await bindings.use(viewer.ownerId, 'documents', selected.revision, async ({ token }) => {
        await remote.page(token, selected.kind, selected.id, undefined);
      });
      await withTransaction(pool, async (client) => {
        if (!(await lockViewerAccess(client, viewer.ownerId, viewer.sessionId))) throw forbidden();
        const { rowCount } = await client.query(
          `SELECT 1 FROM office_learning_grants WHERE owner_id=$1 AND purpose='documents'
          AND status='connected' AND revision=$2 FOR UPDATE`,
          [viewer.ownerId, selected.revision],
        );
        if (rowCount !== 1) throw new FeishuError('reconnect');
        const inserted = await client.query(
          `INSERT INTO office_learning_roots(owner_id,purpose,kind,remote_id,title)
          VALUES ($1,'documents',$2,$3,$4) ON CONFLICT (owner_id,kind,remote_id) DO NOTHING`,
          [viewer.ownerId, selected.kind, selected.id, selected.title],
        );
        if (inserted.rowCount)
          await client.query(
            `UPDATE office_learning_grants SET source_stamp=gen_random_uuid()
          WHERE owner_id=$1 AND purpose='documents'`,
            [viewer.ownerId],
          );
      });
    },
    async removeRoot(viewer, id) {
      await withTransaction(pool, async (client) => {
        if (!(await lockViewerAccess(client, viewer.ownerId, viewer.sessionId))) throw forbidden();
        await client.query(
          `SELECT 1 FROM office_learning_grants WHERE owner_id=$1 AND purpose='documents' FOR UPDATE`,
          [viewer.ownerId],
        );
        const result = await client.query(
          `DELETE FROM office_learning_roots WHERE owner_id=$1 AND purpose='documents' AND id=$2`,
          [viewer.ownerId, id],
        );
        if (result.rowCount)
          await client.query(
            `UPDATE office_learning_grants SET source_stamp=gen_random_uuid()
          WHERE owner_id=$1 AND purpose='documents'`,
            [viewer.ownerId],
          );
      });
    },
    async runDue(limit = 4) {
      return bindings && config && remote
        ? syncDue(pool, config.appId, bindings, remote, limit)
        : 0;
    },
    async readEvidence(ownerId, ref) {
      const row = await findEvidence(ownerId, ref);
      if (!row) return null;
      const result = await verify(ownerId, row);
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
    async listEvidence(ownerId, kind) {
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
        const eligibility = await verify(ownerId, row);
        if (eligibility === 'unavailable') throw new FeishuError('temporary_failure');
        if (eligibility !== 'eligible') continue;
        results.set(row.source_id, toEvidence(row));
      }
      return [...results.values()];
    },
    async verifyEvidence(ownerId, ref) {
      const row = await findEvidence(ownerId, ref);
      return row ? verify(ownerId, row) : 'ineligible';
    },
    verifyLocalEvidence(client, ownerId, refs) {
      return verifyLocalWithApp(client, ownerId, refs, config?.appId);
    },
  };
}
