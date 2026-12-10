import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../../../db/transaction.js';
import { lockViewerAccess } from '../../identity/public.js';
import { digest, FeishuError, type Purpose } from './feishu.js';
import type { LearningGrants } from './grants.js';
import {
  calendarWindow,
  eventVersion,
  type Entry,
  type LearningSources,
  type OfficeEvent,
  type Paragraph,
  type RootKind,
} from './sources.js';

type Cursor = { queue: string[][]; page?: string; pages: string[]; partial: boolean };
export type Root = {
  id: string;
  owner_id: string;
  purpose: Purpose;
  kind: RootKind;
  remote_id: string;
  revision: string;
  lease_id: string;
  scan_id: string;
  scan_cursor: Cursor | null;
};
type RecordStatus =
  | 'read'
  | 'unsupported'
  | 'permission_denied'
  | 'temporary_failure'
  | 'too_large';
type Observation = {
  entry: Entry;
  path: string[];
  status: RecordStatus;
  version?: string;
  paragraphs?: Paragraph[];
};

async function claim(pool: Pool, appId: string) {
  const {
    rows: [root],
  } = await pool.query<Root>(
    `WITH candidate AS (
    SELECT r.id,g.revision FROM office_learning_roots r JOIN office_learning_grants g USING (owner_id,purpose)
    WHERE g.status='connected' AND g.app_id=$1 AND r.due_at<=clock_timestamp()
      AND (r.lease_until IS NULL OR r.lease_until<clock_timestamp())
    ORDER BY r.due_at,r.id FOR UPDATE OF r SKIP LOCKED LIMIT 1
  ) UPDATE office_learning_roots r SET lease_id=gen_random_uuid(),lease_until=clock_timestamp()+interval '3 minutes',
    scan_id=coalesce(r.scan_id,gen_random_uuid()),status='scanning' FROM candidate WHERE r.id=candidate.id
    RETURNING r.id,r.owner_id,r.purpose,r.kind,r.remote_id,r.lease_id,r.scan_id,r.scan_cursor,candidate.revision`,
    [appId],
  );
  return root;
}

export async function requireRoot(
  pool: Pool,
  ownerId: string,
  rootId: string,
  revision: string,
  leaseId?: string,
) {
  const check = await pool.query(
    `SELECT 1 FROM office_learning_roots r JOIN office_learning_grants g USING (owner_id,purpose)
    JOIN users u ON u.id=r.owner_id
    WHERE r.owner_id=$1 AND r.id=$2 AND g.revision=$3 AND g.status='connected'
      AND g.refresh_expires_at>clock_timestamp() AND ($4::uuid IS NULL OR r.lease_id=$4)
      AND u.status='active' AND EXISTS (SELECT 1 FROM identity_account_admissions a WHERE a.user_id=u.id)`,
    [ownerId, rootId, revision, leaseId ?? null],
  );
  if (check.rowCount !== 1) throw new FeishuError('not_found');
}

async function lockClaim(client: PoolClient, root: Root) {
  if (!(await lockViewerAccess(client, root.owner_id, null))) return false;
  // Settings writes take the grant lock before touching roots. Keep the same
  // ordering here, accepting snapshots only for the claimed revision and lease.
  const check = await client.query(
    `SELECT 1 FROM office_learning_grants WHERE owner_id=$1 AND purpose=$2
    AND revision=$3 AND status='connected' FOR UPDATE`,
    [root.owner_id, root.purpose, root.revision],
  );
  if (!check.rowCount) return false;
  const lease = await client.query(
    `SELECT 1 FROM office_learning_roots WHERE id=$1 AND lease_id=$2 FOR UPDATE`,
    [root.id, root.lease_id],
  );
  return lease.rowCount === 1;
}

const sourceId = (kind: RootKind, root: string, object: string) =>
  kind === 'calendar'
    ? `feishu-calendar:${digest(JSON.stringify([root, object]))}`
    : `feishu-docx:${object}`;

async function accept(
  pool: Pool,
  root: Root,
  cursor: Cursor | null,
  observations: Observation[],
  completeStatus: 'ready' | 'partial' | 'permission_denied',
) {
  await withTransaction(pool, async (client) => {
    if (!(await lockClaim(client, root))) return;
    const previous = observations.length
      ? await client.query<{
          remote_id: string;
          status: RecordStatus;
          version: string | null;
          path: string[];
          title: string;
          url: string | null;
          source_id: string;
          grant_revision: string;
        }>(
          `SELECT remote_id,status,version,path,title,url,source_id,grant_revision FROM office_learning_evidence
      WHERE root_id=$1 AND remote_id=ANY($2::text[])`,
          [root.id, observations.map(({ entry }) => entry.id)],
        )
      : null;
    const prior = new Map(previous?.rows.map((row) => [row.remote_id, row]));
    let changed = false;
    for (const { entry, path, status, version, paragraphs } of observations) {
      const id = sourceId(root.kind, root.remote_id, entry.object);
      const old = prior.get(entry.id);
      if (status === 'temporary_failure' && old?.status === 'read') {
        // Keep the previously observed version available for a live check;
        // a provider outage is not evidence of revocation or a newer version.
        await client.query(
          `UPDATE office_learning_evidence SET seen_scan=$3 WHERE root_id=$1 AND remote_id=$2`,
          [root.id, entry.id, root.scan_id],
        );
        continue;
      }
      if (
        (status === 'read' || old?.status === 'read') &&
        (!old ||
          old.status !== status ||
          old.version !== version ||
          old.source_id !== id ||
          old.grant_revision !== root.revision ||
          old.title !== entry.title ||
          old.url !== entry.url ||
          old.path.length !== path.length ||
          old.path.some((part, i) => part !== path[i]))
      )
        changed = true;
      await client.query(
        `INSERT INTO office_learning_evidence(root_id,remote_id,source_id,seen_scan,grant_revision,path,
        format,status,version,title,url,modified_at,paragraphs,event) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
        ON CONFLICT(root_id,remote_id) DO UPDATE SET source_id=excluded.source_id,seen_scan=excluded.seen_scan,
          grant_revision=excluded.grant_revision, path=excluded.path, format=excluded.format, status=excluded.status,
          version=excluded.version, title=excluded.title, url=excluded.url, modified_at=excluded.modified_at,
          paragraphs=excluded.paragraphs, event=excluded.event,
          observed_at=CASE WHEN office_learning_evidence.version=excluded.version AND office_learning_evidence.title=excluded.title
            THEN office_learning_evidence.observed_at ELSE excluded.observed_at END,
          permission_version=CASE WHEN office_learning_evidence.status='read' AND excluded.status='read'
            AND office_learning_evidence.path=excluded.path AND office_learning_evidence.source_id=excluded.source_id
            AND office_learning_evidence.grant_revision=excluded.grant_revision THEN office_learning_evidence.permission_version
            ELSE excluded.permission_version END`,
        [
          root.id,
          entry.id,
          id,
          root.scan_id,
          root.revision,
          path,
          entry.format,
          status,
          version ?? null,
          entry.title,
          entry.url,
          entry.modifiedAt,
          paragraphs ? JSON.stringify(paragraphs) : null,
          entry.event ? JSON.stringify(entry.event) : null,
        ],
      );
    }
    if (cursor) {
      await client.query(
        `UPDATE office_learning_roots SET lease_id=NULL,lease_until=NULL,scan_cursor=$2,
        due_at=clock_timestamp() WHERE id=$1`,
        [root.id, JSON.stringify(cursor)],
      );
    } else {
      // Only the final page may consider unseen entries to have moved out. A
      // transport or pagination failure does not masquerade as an empty scan.
      const removed = await client.query<{ status: RecordStatus }>(
        `DELETE FROM office_learning_evidence WHERE root_id=$1
        AND (seen_scan<>$2 OR $3='permission_denied') RETURNING status`,
        [root.id, root.scan_id, completeStatus],
      );
      changed ||= removed.rows.some(({ status }) => status === 'read');
      await client.query(
        `UPDATE office_learning_roots SET lease_id=NULL,lease_until=NULL,scan_cursor=NULL,scan_id=NULL,
        status=$2,checked_at=clock_timestamp(),due_at=clock_timestamp()+CASE WHEN $2='ready'
          THEN interval '5 minutes' ELSE interval '90 seconds' END WHERE id=$1`,
        [root.id, completeStatus],
      );
    }
    if (changed)
      await client.query(
        `UPDATE office_learning_grants SET source_stamp=gen_random_uuid()
      WHERE owner_id=$1 AND purpose=$2`,
        [root.owner_id, root.purpose],
      );
  });
}

export interface StoredEvidence {
  remote_id: string;
  source_id: string;
  version: string;
  permission_version: string;
  grant_revision: string;
  title: string;
  url: string | null;
  modified_at: Date | null;
  observed_at: Date;
  paragraphs: Paragraph[];
  event: OfficeEvent | null;
  path: string[];
  root_id: string;
  root_remote_id: string;
  kind: RootKind;
}

function failureStatus(error: FeishuError): RecordStatus {
  switch (error.reason) {
    case 'permission_denied':
    case 'not_found':
      return 'permission_denied';
    case 'too_large':
      return 'too_large';
    default:
      return 'temporary_failure';
  }
}

export async function syncDue(
  pool: Pool,
  appId: string,
  bindings: LearningGrants,
  discovery: LearningSources,
  limit: number,
) {
  let processed = 0;
  for (; processed < limit; processed++) {
    const root = await claim(pool, appId);
    if (!root) break;
    try {
      const step = await bindings.use(
        root.owner_id,
        root.purpose,
        root.revision,
        async ({ token }) => {
          const remote = discovery.withGuard(() =>
            requireRoot(pool, root.owner_id, root.id, root.revision, root.lease_id),
          );
          if (root.kind === 'calendar') {
            if ((await remote.primary(token)).id !== root.remote_id)
              throw new FeishuError('permission_denied');
            const { start, end } = calendarWindow(Date.now());
            const events = await remote.calendar(token, root.remote_id, start, end);
            return {
              cursor: null,
              status: 'ready' as const,
              observations: events.map((entry): Observation => ({
                entry,
                path: [],
                status: 'read',
                version: eventVersion(entry),
                paragraphs: entry.paragraphs!,
              })),
            };
          }
          const cursor = root.scan_cursor ?? { queue: [[]], pages: [], partial: false };
          const directory = cursor.queue[0]!;
          let result;
          try {
            result = await remote.page(
              token,
              root.kind,
              root.remote_id,
              directory.at(-1),
              cursor.page,
            );
          } catch (error) {
            if (
              !(error instanceof FeishuError) ||
              (error.reason !== 'permission_denied' && error.reason !== 'not_found') ||
              !directory.length
            )
              throw error;
            // Other branches remain useful. End this branch, but make its denied
            // coverage visible and revoke children formerly observed under it.
            result = { items: [], next: null };
            cursor.partial = true;
          }
          const observations: Observation[] = [];
          for (const entry of result.items) {
            const path = [...directory, entry.id];
            if (entry.descend && !directory.includes(entry.id)) cursor.queue.push(path);
            if (!entry.record) continue;
            if (entry.format !== 'docx') {
              observations.push({ entry, path, status: 'unsupported' });
              continue;
            }
            try {
              const before = await remote.revision(token, entry.object);
              const prior = await pool.query<{ paragraphs: Paragraph[]; url: string | null }>(
                `SELECT paragraphs,url
              FROM office_learning_evidence WHERE root_id=$1 AND remote_id=$2 AND source_id=$3 AND status='read'
                AND grant_revision=$4 AND version=$5`,
                [
                  root.id,
                  entry.id,
                  sourceId(root.kind, root.remote_id, entry.object),
                  root.revision,
                  before.version,
                ],
              );
              const paragraphs =
                prior.rows[0]?.paragraphs ?? (await remote.blocks(token, entry.object));
              const after = prior.rows[0] ? before : await remote.revision(token, entry.object);
              if (before.version !== after.version || before.title !== after.title)
                throw new FeishuError('temporary_failure');
              const url =
                entry.url ??
                prior.rows[0]?.url ??
                (await remote.documentLink(token, entry, root.kind));
              observations.push({
                entry: { ...entry, title: after.title, url },
                path,
                status: 'read',
                version: after.version,
                paragraphs,
              });
            } catch (error) {
              if (
                !(error instanceof FeishuError) ||
                error.reason === 'reconnect' ||
                error.reason === 'missing_scope'
              )
                throw error;
              const status = failureStatus(error);
              cursor.partial = true;
              observations.push({ entry, path, status });
            }
          }
          if (result.next) {
            if (cursor.pages.includes(result.next)) throw new FeishuError('temporary_failure');
            cursor.pages.push(result.next);
            cursor.page = result.next;
          } else {
            cursor.queue.shift();
            cursor.page = undefined;
            cursor.pages = [];
          }
          return {
            cursor: cursor.queue.length ? cursor : null,
            observations,
            status: cursor.partial ? ('partial' as const) : ('ready' as const),
          };
        },
      );
      await accept(pool, root, step.cursor, step.observations, step.status);
    } catch (error) {
      if (
        error instanceof FeishuError &&
        (error.reason === 'permission_denied' || error.reason === 'not_found')
      ) {
        await accept(pool, root, null, [], 'permission_denied');
      } else {
        // A page cursor can expire while the app is down. Restart the next scan
        // from the root on error; the previous snapshot is not considered verified.
        await pool.query(
          `UPDATE office_learning_roots SET lease_id=NULL,lease_until=NULL,scan_id=NULL,scan_cursor=NULL,
          status='temporary_failure',due_at=clock_timestamp()+interval '90 seconds' WHERE id=$1 AND lease_id=$2`,
          [root.id, root.lease_id],
        );
        if (!(error instanceof FeishuError)) throw error;
      }
    }
  }
  return processed;
}
