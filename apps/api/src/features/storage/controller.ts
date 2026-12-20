import { Elysia } from 'elysia';
import type { Pool } from 'pg';
import type { HttpAccess } from '../../http/access.js';
import { okEnvelope } from '../../http/errors.js';
import { withOwnerTransaction } from '../../db/transaction.js';
import { isUuid, notFound, notReady, validationError } from '../../platform/errors.js';
import {
  commitUpload,
  deleteObjectsInTx,
  downloadUrl,
  reserveUpload,
  storageUsage,
  uploadSchema,
} from './service.js';

export const storageWriteScope = '/api/v1/storage';
const base = storageWriteScope;
const noParse = { parse: 'none' } as const;

export function createStorageController(pool: Pool | null, access: HttpAccess) {
  async function context(request: Request, id?: string) {
    const actor = await access.requireActor(request);
    if (request.method !== 'GET') await access.csrf(request, actor);
    if (!pool) throw notReady();
    if (id !== undefined && !isUuid(id)) throw notFound();
    return { db: pool, owner: actor.ownerId, requestId: access.requestId(request) };
  }
  return new Elysia({ name: 'storage', strictPath: true })
    .post(
      `${base}/uploads`,
      async ({ request }) => {
        const { db, owner, requestId } = await context(request);
        const input = uploadSchema.safeParse(await access.json(request));
        if (!input.success) throw validationError('invalid upload reservation');
        return okEnvelope(await reserveUpload(db, owner, input.data), requestId);
      },
      noParse,
    )
    .post(
      `${base}/uploads/:objectId/commit`,
      async ({ request, params }) => {
        const { db, owner, requestId } = await context(request, params.objectId);
        return okEnvelope(await commitUpload(db, owner, params.objectId), requestId);
      },
      noParse,
    )
    .get(`${base}/objects/:objectId/download-url`, async ({ request, params }) => {
      const { db, owner, requestId } = await context(request, params.objectId);
      return okEnvelope(await downloadUrl(db, owner, params.objectId), requestId);
    })
    .delete(
      `${base}/objects/:objectId`,
      async ({ request, params }) => {
        const { db, owner, requestId } = await context(request, params.objectId);
        await withOwnerTransaction(db, owner, (client) =>
          deleteObjectsInTx(client, owner, [params.objectId], false),
        );
        return okEnvelope({ object_id: params.objectId, status: 'deleted' as const }, requestId);
      },
      noParse,
    )
    .get(`${base}/usage`, async ({ request }) => {
      const { db, owner, requestId } = await context(request);
      return okEnvelope(await storageUsage(db, owner), requestId);
    });
}
