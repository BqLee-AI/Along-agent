import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { withOwnerRead, withOwnerTransaction } from '../../../db/transaction.js';
import { forbidden, notReady, validationError } from '../../../platform/errors.js';
import { assertWithinResourceQuota, isBillingEnabled } from '../../entitlements/public.js';
import { activeOwnerIds, lockViewerAccess, readViewerAccess } from '../../identity/public.js';
import { decryptCredential, encryptCredential } from '../../model-providers/public.js';
import type { FeishuConfig, Purpose } from './feishu.js';
import {
  LocalAccessChanged,
  type GrantState,
  type LearningGrants,
  type Viewer,
} from './grant-store.js';
import { officeCoverage, type LearningSources, type RootKind } from './sources.js';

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
export interface LearningRootAccess {
  status(viewer: Viewer): Promise<OfficeLearningStatus>;
  browse(viewer: Viewer, kind: 'wiki' | 'drive', parent?: string, page?: string): Promise<RootPage>;
  addRoot(viewer: Viewer, selection: string): Promise<void>;
  removeRoot(viewer: Viewer, id: string): Promise<void>;
}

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
const selectionSchema = z.object({
  kind: z.enum(['wiki', 'drive']),
  id: z.string().regex(/^[A-Za-z0-9._@-]{1,300}$/),
  title: z.string(),
  revision: z.string().uuid(),
  expires: z.number(),
});

export async function countFeishuLearningRoots(
  client: PoolClient,
  ownerId: string,
): Promise<number> {
  const { rows } = await client.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM office_learning_roots WHERE owner_id=$1',
    [ownerId],
  );
  return rows[0]!.count;
}

export function roots(
  pool: Pool,
  config: FeishuConfig | null,
  bindings: LearningGrants | null,
  remote: LearningSources | null,
): LearningRootAccess {
  return {
    async status(viewer) {
      const connections: OfficeLearningStatus['connections'] = {
        documents: { state: 'disconnected', name: null },
        calendar: { state: 'disconnected', name: null },
      };
      const { rows } = await withOwnerRead(pool, viewer.ownerId, (client) =>
        client.query<{
          purpose: Purpose;
          state: GrantState;
          display_name: string | null;
        }>(
          `SELECT purpose,display_name,
          CASE WHEN status='connected' AND (app_id IS DISTINCT FROM $2 OR refresh_expires_at<=clock_timestamp())
            THEN 'reconnect' ELSE status END AS state FROM office_learning_grants WHERE owner_id=$1`,
          [viewer.ownerId, config?.appId],
        ),
      );
      for (const row of rows)
        connections[row.purpose] = { state: row.state, name: row.display_name };
      const result = await withOwnerRead(pool, viewer.ownerId, (client) =>
        client.query<RootView>(
          `SELECT r.id,r.kind,r.title,r.status,r.checked_at AS "checkedAt",
          coalesce((SELECT jsonb_agg(jsonb_build_object('format',s.format,'state',s.status,'count',s.count) ORDER BY s.format,s.status)
            FROM (SELECT e.format,e.status,count(*) AS count FROM office_learning_evidence e
              WHERE e.root_id=r.id AND g.status='connected' AND e.grant_revision=g.revision AND g.app_id=$2
              AND g.refresh_expires_at>clock_timestamp() GROUP BY e.format,e.status) s), '[]'::jsonb) AS coverage
          FROM office_learning_roots r JOIN office_learning_grants g USING (owner_id,purpose)
          WHERE r.owner_id=$1 ORDER BY r.kind,r.title,r.id`,
          [viewer.ownerId, config?.appId],
        ),
      );
      return { configured: !!config, connections, roots: result.rows, formats: officeCoverage };
    },
    async browse(viewer, kind, parent, page) {
      const app = config;
      if (!app || !bindings || !remote) throw notReady('Feishu learning is not configured');
      return bindings.use(viewer.ownerId, 'documents', undefined, async ({ token, revision }) => {
        // Recheck active owner, viewer session, and exact connected grant revision immediately
        // before every HTTP attempt (including rate-limit retries) so revocation aborts reads.
        const guard = async () => {
          const { rowCount } = await withOwnerRead(pool, viewer.ownerId, (client) =>
            client.query(
              `SELECT 1 FROM office_learning_grants WHERE owner_id=$1 AND purpose='documents'
              AND status='connected' AND revision=$2 AND app_id=$3
              AND refresh_expires_at>clock_timestamp() AND owner_id IN (${activeOwnerIds})`,
              [viewer.ownerId, revision, app.appId],
            ),
          );
          if (
            rowCount !== 1 ||
            !(await withOwnerTransaction(pool, viewer.ownerId, (client) =>
              readViewerAccess(client, viewer.ownerId, viewer.sessionId),
            ))
          )
            throw new LocalAccessChanged();
        };
        const guardedRemote = remote.withGuard(guard);
        const result =
          kind === 'wiki'
            ? await guardedRemote.wikiPicker(token, page)
            : await guardedRemote.drivePicker(token, parent ?? '', page);
        try {
          await guard();
        } catch (error) {
          if (error instanceof LocalAccessChanged) throw forbidden();
          throw error;
        }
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
      const app = config;
      if (!app || !bindings || !remote) throw notReady('Feishu learning is not configured');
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
        const guardedRemote = remote.withGuard(async () => {
          const { rowCount } = await withOwnerRead(pool, viewer.ownerId, (client) =>
            client.query(
              `SELECT 1 FROM office_learning_grants WHERE owner_id=$1 AND purpose='documents'
              AND status='connected' AND revision=$2 AND app_id=$3
              AND refresh_expires_at>clock_timestamp() AND owner_id IN (${activeOwnerIds})`,
              [viewer.ownerId, selected.revision, app.appId],
            ),
          );
          if (
            rowCount !== 1 ||
            !(await withOwnerTransaction(pool, viewer.ownerId, (client) =>
              readViewerAccess(client, viewer.ownerId, viewer.sessionId),
            ))
          )
            throw new LocalAccessChanged();
        });
        await guardedRemote.page(token, selected.kind, selected.id, undefined);
      });
      await withOwnerTransaction(pool, viewer.ownerId, async (client) => {
        if (!(await lockViewerAccess(client, viewer.ownerId, viewer.sessionId))) throw forbidden();
        const { rowCount } = await client.query(
          `SELECT 1 FROM office_learning_grants WHERE owner_id=$1 AND purpose='documents'
          AND status='connected' AND revision=$2 AND app_id=$3 AND refresh_expires_at>clock_timestamp() FOR UPDATE`,
          [viewer.ownerId, selected.revision, app.appId],
        );
        if (rowCount !== 1) throw new LocalAccessChanged();
        if (isBillingEnabled()) {
          // The document grant row serializes root changes, including OAuth auto-mount.
          const existing = await client.query(
            `SELECT 1 FROM office_learning_roots WHERE owner_id=$1 AND kind=$2 AND remote_id=$3`,
            [viewer.ownerId, selected.kind, selected.id],
          );
          if (existing.rowCount) return;
          await assertWithinResourceQuota(
            client,
            viewer.ownerId,
            'maxFeishuLearningRoots',
            countFeishuLearningRoots,
          );
        }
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
      await withOwnerTransaction(pool, viewer.ownerId, async (client) => {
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
  };
}
