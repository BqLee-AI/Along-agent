import type { Pool, PoolClient } from 'pg';
import { withOwnerRead } from '../../../db/transaction.js';
import { forbidden, isUuid, notReady } from '../../../platform/errors.js';
import { documentAtPath } from './document-path.js';
import { digest, FeishuError, type FeishuConfig } from './feishu.js';
import { LocalAccessChanged, type LearningGrants } from './grant-store.js';
import { retireCalendarPermission, retireDocumentPermission } from './retire-permission.js';
import { calendarWindow, eventVersion, type LearningSources } from './sources.js';
import { maxDirectoryDepth } from './sync.js';
import { lockLocalGrants } from './verify.js';

export type StandingOfficeChoice = { kind: 'document' | 'calendar'; id: string };
type Root = { id: string; rootId: string; remoteId: string; grantRevision: string; label: string };
type Calendar = Root & { kind: 'calendar' };
type Document = Root & {
  kind: 'document';
  directoryKind: 'drive' | 'wiki';
  path: string[];
  sourceId: string;
};
export type StandingOfficeSource = Calendar | Document;
export type StandingOfficeProof =
  | { kind: 'document'; id: string; version: string; titleDigest: string }
  | { kind: 'calendar'; id: string; start: number; end: number; revision: string };

type SourceOption = StandingOfficeChoice & { label: string; url?: string };
type ReadMaterial = { source: string; text: string };
type StandingOfficeRead = { material: ReadMaterial; proof: StandingOfficeProof };
type Guard = () => Promise<void>;
type VerifyPurpose = 'execution' | 'disclosure';

export interface StandingOfficeAccess {
  listStandingSources(client: PoolClient, ownerId: string): Promise<SourceOption[]>;
  freezeStandingSource(
    client: PoolClient,
    ownerId: string,
    choice: StandingOfficeChoice,
  ): Promise<StandingOfficeSource>;
  assertStandingSource(
    client: PoolClient,
    ownerId: string,
    source: StandingOfficeSource,
  ): Promise<void>;
  readStandingSource(
    ownerId: string,
    source: StandingOfficeSource,
    authorize: Guard,
  ): Promise<StandingOfficeRead>;
  verifyStandingSource(
    ownerId: string,
    source: StandingOfficeSource,
    proof: StandingOfficeProof,
    authorize?: Guard,
    purpose?: VerifyPurpose,
  ): Promise<void>;
}

// A document permission version follows the object, path and grant, not its content revision.
// No folder-wide reads or fallback through another path are allowed.
const scopedRows = `WITH roots AS (
    SELECT r.*,g.revision FROM office_learning_roots r JOIN office_learning_grants g USING(owner_id,purpose)
    WHERE r.owner_id=$1 AND g.app_id=$2 AND g.status='connected'
      AND g.refresh_expires_at>clock_timestamp() AND r.status<>'permission_denied'
  ) SELECT 'document' AS kind,e.permission_version AS id,r.id AS "rootId",r.kind AS "directoryKind",
      r.remote_id AS "remoteId",r.revision AS "grantRevision", e.title AS label,
      e.path,e.source_id AS "sourceId",e.url
    FROM roots r JOIN office_learning_evidence e ON e.root_id=r.id AND e.grant_revision=r.revision
    WHERE ($4::text IS NULL OR $4='document') AND ($3::uuid IS NULL OR e.permission_version=$3)
      AND r.kind IN ('wiki','drive') AND e.status='read' AND e.format='docx'
      AND cardinality(e.path) BETWEEN 1 AND ${maxDirectoryDepth + 1}
  UNION ALL
    SELECT 'calendar',r.id,r.id,NULL,r.remote_id,r.revision,r.title,NULL,NULL,NULL
    FROM roots r WHERE r.kind='calendar' AND ($4::text IS NULL OR $4='calendar')
      AND ($3::uuid IS NULL OR r.id=$3)
  ORDER BY kind,label,id`;

function matches(current: StandingOfficeSource | undefined, expected: StandingOfficeSource) {
  return (
    current?.kind === expected.kind &&
    current.id === expected.id &&
    current.rootId === expected.rootId &&
    current.remoteId === expected.remoteId &&
    current.grantRevision === expected.grantRevision &&
    (expected.kind !== 'document' ||
      (current.kind === 'document' &&
        current.directoryKind === expected.directoryKind &&
        current.sourceId === expected.sourceId &&
        current.path.length === expected.path.length &&
        current.path.every((value, i) => value === expected.path[i])))
  );
}

export function standingReads(
  pool: Pool,
  config: FeishuConfig | null,
  bindings: LearningGrants | null,
  remote: LearningSources | null,
): StandingOfficeAccess {
  async function rows(db: Pool | PoolClient, ownerId: string, choice?: StandingOfficeChoice) {
    if (!config || (choice && !isUuid(choice.id))) return [];
    const query = (client: PoolClient) =>
      client.query<StandingOfficeSource & { url?: string }>(scopedRows, [
        ownerId,
        config.appId,
        choice?.id ?? null,
        choice?.kind ?? null,
      ]);
    const result = await ('release' in db ? query(db) : withOwnerRead(db, ownerId, query));
    return result.rows;
  }

  async function requireScope(
    db: Pool | PoolClient,
    ownerId: string,
    source: StandingOfficeSource,
  ) {
    if (!matches((await rows(db, ownerId, source))[0], source)) throw new LocalAccessChanged();
  }

  async function use<T>(
    ownerId: string,
    source: StandingOfficeSource,
    authorize: Guard | undefined,
    perform: (office: LearningSources, token: string) => Promise<T>,
  ) {
    if (!bindings || !remote) throw notReady('飞书资料暂不可用。');
    const guard = async () => {
      await authorize?.();
      await requireScope(pool, ownerId, source);
    };
    try {
      const scoped = remote.withGuard(guard, AbortSignal.timeout(25_000));
      const result = await bindings.use(
        ownerId,
        source.kind === 'document' ? 'documents' : 'calendar',
        source.grantRevision,
        ({ token }) => perform(scoped, token),
        guard,
      );
      await guard();
      return result;
    } catch (error) {
      if (error instanceof LocalAccessChanged) throw forbidden('飞书资料的授权已失效。');
      if (!(error instanceof FeishuError)) throw error;
      if (error.reason === 'permission_denied' || error.reason === 'not_found') {
        if (source.kind === 'document')
          await retireDocumentPermission(
            pool,
            ownerId,
            source.grantRevision,
            source.rootId,
            source.id,
          );
        else await retireCalendarPermission(pool, ownerId, source.grantRevision);
      }
      if (['permission_denied', 'not_found', 'reconnect', 'missing_scope'].includes(error.reason))
        throw forbidden('飞书资料的授权已失效。');
      throw notReady('未能完整读取或核对飞书资料。');
    }
  }

  async function document(office: LearningSources, token: string, source: Document) {
    const object = await documentAtPath(
      office,
      token,
      { kind: source.directoryKind, remoteId: source.remoteId },
      source.path,
    );
    if (!object || `feishu-docx:${object}` !== source.sourceId)
      throw new FeishuError('permission_denied');
    return object;
  }

  async function primaryCalendar(office: LearningSources, token: string, source: Calendar) {
    const primary = await office.primary(token);
    if (primary.id !== source.remoteId) throw new FeishuError('permission_denied');
    return primary;
  }

  async function calendar(
    office: LearningSources,
    token: string,
    source: Calendar,
    start: number,
    end: number,
  ) {
    const primary = await primaryCalendar(office, token, source);
    const entries = await office.calendar(token, primary.id, start, end, true);
    if (
      entries.length > 100 ||
      entries.some((entry) => !entry.event || !entry.paragraphs) ||
      new Set(entries.map(({ id }) => id)).size !== entries.length
    )
      throw new FeishuError('too_large');
    entries.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return {
      label: primary.title,
      entries,
      revision: digest(
        JSON.stringify([primary.title, entries.map((entry) => [entry.id, eventVersion(entry)])]),
      ),
    };
  }

  return {
    async listStandingSources(client, ownerId) {
      // When both the auto-mounted top-level My Space root and a nested folder are synced,
      // deduplicate identical documents by sourceId so pickers show one entry per file.
      const seenDocuments = new Set<string>();
      const options: SourceOption[] = [];
      for (const row of await rows(client, ownerId)) {
        if (row.kind === 'document') {
          if (seenDocuments.has(row.sourceId)) continue;
          seenDocuments.add(row.sourceId);
        }
        options.push({
          kind: row.kind,
          id: row.id,
          label: row.label,
          ...(row.url ? { url: row.url } : {}),
        });
      }
      return options;
    },
    async freezeStandingSource(client, ownerId, choice) {
      if (!(await lockLocalGrants(client, ownerId))) throw forbidden();
      const [found] = await rows(client, ownerId, choice);
      if (!found) throw forbidden('所选飞书资料未获授权。');
      delete found.url;
      return found;
    },
    async assertStandingSource(client, ownerId, source) {
      if (!(await lockLocalGrants(client, ownerId))) throw forbidden();
      try {
        await requireScope(client, ownerId, source);
      } catch (error) {
        if (error instanceof LocalAccessChanged) throw forbidden('飞书资料的授权已失效。');
        throw error;
      }
    },
    async readStandingSource(ownerId, source, authorize) {
      return use<StandingOfficeRead>(ownerId, source, authorize, async (office, token) => {
        if (source.kind === 'document') {
          const object = await document(office, token, source);
          const before = await office.revision(token, object);
          const paragraphs = await office.blocks(token, object);
          const after = await office.revision(token, object);
          if (before.version !== after.version || before.title !== after.title)
            throw new FeishuError('temporary_failure');
          return {
            material: {
              source: after.title,
              text: [after.title, ...paragraphs.map(({ text }) => text)].join('\n'),
            },
            proof: {
              kind: 'document',
              id: source.id,
              version: after.version,
              titleDigest: digest(after.title),
            },
          };
        }
        const { start, end } = calendarWindow(Date.now());
        const { label, revision, entries } = await calendar(office, token, source, start, end);
        return {
          material: {
            source: label,
            text: [
              `${new Date(start).toISOString()} 至 ${new Date(end).toISOString()}（UTC）`,
              ...(entries.length
                ? entries.map(
                    ({ event, paragraphs }) =>
                      `${event!.startsAt} – ${event!.endsAt}\n${paragraphs!.map(({ text }) => text).join('\n')}`,
                  )
                : ['该范围内没有日历事项。']),
            ].join('\n\n'),
          },
          proof: { kind: 'calendar', id: source.id, start, end, revision },
        };
      });
    },
    async verifyStandingSource(ownerId, source, proof, authorize, purpose = 'execution') {
      if (source.id !== proof.id || source.kind !== proof.kind) throw forbidden();
      await use(ownerId, source, authorize, async (office, token) => {
        // A committed draft uses the versions proven at execution. Disclosure
        // needs live access to the same sources, not an unchanged live version.
        if (source.kind === 'document' && proof.kind === 'document') {
          const object = await document(office, token, source);
          const current = await office.revision(token, object);
          if (
            purpose === 'execution' &&
            (current.version !== proof.version || digest(current.title) !== proof.titleDigest)
          )
            throw forbidden('飞书文档已不再对应本次核对的版本。');
        } else if (source.kind === 'calendar' && proof.kind === 'calendar') {
          if (purpose === 'disclosure') {
            const primary = await primaryCalendar(office, token, source);
            await office.assertCalendarEventsAccess(token, primary.id, proof.start, proof.end);
          } else {
            const { revision } = await calendar(office, token, source, proof.start, proof.end);
            if (revision !== proof.revision) throw forbidden('日历已不再对应本次核对的版本。');
          }
        }
      });
    },
  };
}
