import { Elysia } from 'elysia';
import type { Pool } from 'pg';
import { z } from 'zod';
import type { HttpAccess } from '../../../http/access.js';
import { okEnvelope } from '../../../http/errors.js';
import {
  ApplicationError,
  forbidden,
  isUuid,
  notReady,
  validationError,
} from '../../../platform/errors.js';
import {
  createMinutes,
  listSpaces,
  MAX_SPACE_PAGE,
  readDocument,
  searchDocuments,
  TencentDocsError,
} from './client.js';
import { createTencentDocsConnections } from './connections.js';

const base = '/api/v1/office/tencent-docs';
const revisionId = z.string().refine(isUuid);
const revision = z.object({ revision: revisionId }).strict();
const personalToken = z.string().trim().min(1).max(8192).regex(/^\S+$/);
const spacePage = z.number().int().nonnegative().max(MAX_SPACE_PAGE);
const spacesInput = z.object({ token: personalToken, page: spacePage }).strict();
const connectInput = z
  .object({
    token: personalToken,
    revision: revisionId.nullable(),
    spaceId: z.string().refine((value) => value.trim().length > 0),
    spacePage,
  })
  .strict();
const searchInput = revision.extend({
  query: z.string().trim().min(1).max(200),
  page: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).default(0),
});
const readInput = revision.extend({ id: z.string().trim().min(1).max(512) });
const createInput = revision.extend({
  title: z.string().trim().min(1).max(200),
  markdown: z.string().refine((value) => value.trim().length > 0),
});

async function withProvider<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (!(error instanceof TencentDocsError)) throw error;
    if (error.code === 'auth') {
      throw new ApplicationError(403, 'FORBIDDEN', error.message, { reason: 'TENCENT_DOCS_AUTH' });
    }
    if (error.code === 'space_mismatch') {
      throw new ApplicationError(403, 'FORBIDDEN', error.message, {
        reason: 'TENCENT_DOCS_SPACE_MISMATCH',
      });
    }
    throw new ApplicationError(502, 'BAD_GATEWAY', error.message, {
      reason:
        error.code === 'create_indeterminate'
          ? 'TENCENT_DOCS_CREATE_INDETERMINATE'
          : 'TENCENT_DOCS_UNAVAILABLE',
    });
  }
}

export function createTencentDocsController(pool: Pool | null, access: HttpAccess) {
  const controller = new Elysia({ name: 'tencent-docs', strictPath: true });
  const connections = pool ? createTencentDocsConnections(pool) : null;
  const origin = process.env.APP_ORIGIN ?? 'http://localhost:3000';
  const parseCredential = access.parser({ model: true });
  const parseWrite = access.parser();

  async function signedOwner(request: Request): Promise<string> {
    const actor = await access.requireActor(request);
    if (!actor.sessionId) throw forbidden('Signed session required');
    return actor.ownerId;
  }

  function post<S extends z.ZodTypeAny, Data>(
    action: string,
    schema: S,
    run: (
      store: NonNullable<typeof connections>,
      ownerId: string,
      input: z.output<S>,
    ) => Promise<Data>,
    credential = false,
  ) {
    controller.post(
      `${base}/${action}`,
      async ({ request, set }) => {
        set.headers['cache-control'] = 'no-store';
        const ownerId = await signedOwner(request);
        if (request.headers.get('origin') !== origin) throw forbidden('Origin mismatch');
        const parse = credential ? parseCredential : parseWrite;
        const result = schema.safeParse(await parse({ request }));
        if (!result.success) throw validationError('Invalid Tencent Docs request.');
        if (!connections) throw notReady('Tencent Docs connection storage is unavailable.');
        return okEnvelope(await run(connections, ownerId, result.data), access.requestId(request));
      },
      { parse: 'none' },
    );
  }

  controller.get(base, async ({ request, set }) => {
    set.headers['cache-control'] = 'no-store';
    const ownerId = await signedOwner(request);
    if (!connections) throw notReady('Tencent Docs connection storage is unavailable.');
    return okEnvelope(
      { ...(await connections.status(ownerId)), ownerId },
      access.requestId(request),
    );
  });
  post(
    'spaces',
    spacesInput,
    (_store, _ownerId, { token, page }) => withProvider(() => listSpaces(token, page)),
    true,
  );
  post(
    'connect',
    connectInput,
    async (store, ownerId, { token, revision, spaceId, spacePage }) => {
      const { spaces } = await withProvider(() => listSpaces(token, spacePage));
      const space = spaces.find(({ id }) => id === spaceId);
      if (!space) throw validationError('The selected Tencent Docs space is not on that page.');
      return store.save(ownerId, token, revision, space);
    },
    true,
  );
  post('disconnect', revision, (store, ownerId, input) => store.remove(ownerId, input.revision));
  post('search', searchInput, async (store, ownerId, input) => {
    const { token, spaceId } = await store.binding(ownerId, input.revision);
    return withProvider(() => searchDocuments(token, spaceId, input.query, input.page));
  });
  post('read', readInput, async (store, ownerId, input) => {
    const { token, spaceId } = await store.binding(ownerId, input.revision);
    const text = await withProvider(() => readDocument(token, spaceId, input.id));
    return { text };
  });
  post('create', createInput, async (store, ownerId, input) => {
    const { token, spaceId } = await store.binding(ownerId, input.revision);
    return withProvider(() => createMinutes(token, spaceId, input.title, input.markdown));
  });
  return controller;
}
