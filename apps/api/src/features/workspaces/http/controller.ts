import { randomUUID } from 'node:crypto';
import { Elysia } from 'elysia';
import type { Pool } from 'pg';
import { workspaceSummarySchema } from '@along/contracts';
import {
  configuredAppOrigin,
  requireSignedSession,
  type HttpAccess,
} from '../../../http/access.js';
import { okEnvelope } from '../../../http/errors.js';
import { responses } from '../../../http/model.js';
import { withOwnerRead, withOwnerTransaction } from '../../../db/transaction.js';
import {
  isUuid,
  forbidden,
  notFound,
  notReady,
  stateConflict,
  validationError,
} from '../../../platform/errors.js';
import { listWorkspaces } from '../registry/service.js';
import { assertWithinResourceQuota } from '../../entitlements/public.js';
import {
  cloudEnabled,
  cloudGrant,
  countCloudWorkspaces,
  hostEnabled,
  listAvailableWorkspaces,
} from '../cloud/grant.js';
import { listCloudRows, type CloudFileRow } from '../cloud/files.js';
import { registerCloudFile, deleteCloudFile } from '../cloud/write.js';
import { archiveCloudWorkspace } from '../cloud/archive.js';
import { canonicalRelativePath } from '../registry/path-policy.js';
import {
  WorkspacesSchema,
  CloudWorkspaceInput,
  CloudFileInput,
  CloudFileSchema,
  CloudFilesSchema,
  CloudDeletedFileSchema,
  CloudArchivedWorkspaceSchema,
} from './model.js';

export const workspaceWriteScope = '/api/v1/workspaces';
const base = workspaceWriteScope;
const files = `${base}/:workspaceId/files`;

function isSameAppOrigin(origin: string, requestUrl: string): boolean {
  const configured = configuredAppOrigin();
  if (configured && origin === configured) return true;
  const target = URL.parse(requestUrl)?.origin;
  return Boolean(target && origin === target);
}

function fileMetadata(row: CloudFileRow) {
  return { ...row, byte_size: Number(row.byte_size) };
}

export function createWorkspaceController(access: HttpAccess, pool?: Pool | null) {
  const loginRequired = () => forbidden('signed session required');
  async function cloudContext(request: Request, id?: string) {
    const actor = await access.requireActor(request);
    if (request.method !== 'GET') await access.csrf(request, actor);
    if (!pool || !cloudEnabled()) throw notReady('Cloud workspaces unavailable');
    if (id !== undefined && !isUuid(id)) throw notFound();
    return {
      db: pool,
      owner: actor.ownerId,
      sessionId: actor.sessionId,
      requestId: access.requestId(request),
    };
  }
  return new Elysia({ name: 'workspaces', strictPath: true })
    .get(
      base,
      async ({ request }) => {
        const actor = await access.requireActor(request);
        if (!cloudEnabled()) {
          if (!hostEnabled()) throw notReady('Cloud workspaces unavailable');
          return okEnvelope({ items: listWorkspaces(actor.ownerId) }, access.requestId(request));
        }
        if (!pool) throw notReady();
        const items = await withOwnerRead(pool, actor.ownerId, (client) =>
          listAvailableWorkspaces(client, actor.ownerId),
        );
        return okEnvelope({ items }, access.requestId(request));
      },
      { response: responses(WorkspacesSchema) },
    )
    .post(
      base,
      async ({ request }) => {
        const { db, owner, requestId } = await cloudContext(request);
        const parsed = CloudWorkspaceInput.safeParse(await access.json(request));
        if (!parsed.success) throw validationError('Invalid workspace label');
        const { label } = parsed.data;
        const workspace_id = randomUUID();
        await withOwnerTransaction(db, owner, async (client) => {
          await assertWithinResourceQuota(
            client,
            owner,
            'maxCloudWorkspaces',
            countCloudWorkspaces,
          );
          const result = await client.query(
            `INSERT INTO cloud_workspaces(id,owner_id,label) VALUES($1,$2,$3)
           ON CONFLICT (owner_id,label) WHERE status='active' DO NOTHING`,
            [workspace_id, owner, label],
          );
          if (!result.rowCount) throw stateConflict('Workspace label already exists');
        });
        return okEnvelope(
          { workspace_id, label, readable_paths: [], writable_paths: [], output_directories: [''] },
          requestId,
        );
      },
      { parse: 'none', response: responses(workspaceSummarySchema) },
    )
    .post(
      `${base}/:workspaceId/archive`,
      async ({ request, params }) => {
        const { db, owner, requestId } = requireSignedSession(
          await cloudContext(request, params.workspaceId),
          loginRequired,
        );
        const origin = request.headers.get('origin');
        if (!origin || !isSameAppOrigin(origin, request.url)) throw forbidden('Origin mismatch');
        const workspace_id = params.workspaceId;
        await withOwnerTransaction(db, owner, (client) =>
          archiveCloudWorkspace(client, owner, cloudGrant(owner, workspace_id)),
        );
        return okEnvelope({ workspace_id, status: 'archived' as const }, requestId);
      },
      { parse: 'none', response: responses(CloudArchivedWorkspaceSchema) },
    )
    .get(
      files,
      async ({ request, params }) => {
        const { db, owner, requestId } = await cloudContext(request, params.workspaceId);
        const rows = await withOwnerRead(db, owner, (client) =>
          listCloudRows(client, owner, cloudGrant(owner, params.workspaceId)),
        );
        return okEnvelope({ items: rows.map(fileMetadata) }, requestId);
      },
      { response: responses(CloudFilesSchema) },
    )
    .post(
      files,
      async ({ request, params }) => {
        const { db, owner, requestId } = await cloudContext(request, params.workspaceId);
        const parsed = CloudFileInput.safeParse(await access.json(request));
        if (!parsed.success) throw validationError('Invalid workspace file');
        const data = parsed.data;
        const row = await withOwnerTransaction(db, owner, (client) =>
          registerCloudFile(
            db,
            client,
            owner,
            cloudGrant(owner, params.workspaceId),
            data.relative_path,
            data,
          ),
        );
        return okEnvelope(fileMetadata(row), requestId);
      },
      { parse: 'none', response: responses(CloudFileSchema) },
    )
    .delete(
      files,
      async ({ request, params }) => {
        const { db, owner, requestId } = await cloudContext(request, params.workspaceId);
        const paths = new URL(request.url).searchParams.getAll('relative_path');
        if (paths.length !== 1 || !paths[0]) throw validationError('relative_path is required');
        const relative = canonicalRelativePath(paths[0]);
        await withOwnerTransaction(db, owner, (client) =>
          deleteCloudFile(client, owner, cloudGrant(owner, params.workspaceId), relative),
        );
        return okEnvelope({ relative_path: relative, status: 'deleted' as const }, requestId);
      },
      { parse: 'none', response: responses(CloudDeletedFileSchema) },
    );
}
