import { Elysia } from 'elysia';
import type { HttpAccess } from '../../http/access.js';
import { okEnvelope } from '../../http/errors.js';
import { responses } from '../../http/model.js';
import { literalUuidAt } from '../../http/request/path.js';
import { notReady, validationError } from '../../platform/errors.js';
import type { MemoryService } from './public.js';
import * as account from './account-model.js';

// Root write plus descendants, using the router's exact-or-slash scope matcher.
export const memoryWriteScopes = ['/api/v1/memories'] as const;

export function createMemoryController(service: MemoryService | undefined, access: HttpAccess) {
  const parse = access.parser({
    ready: () => {
      if (!service) throw notReady('memory unavailable');
    },
  });
  return new Elysia({ name: 'memory', strictPath: true })
    .resolve({ as: 'local' }, async ({ request }) => {
      const actor = await access.requireActor(request);
      if (!service) throw notReady('memory unavailable');
      return { actor, service, requestId: access.requestId(request) };
    })
    .get(
      '/api/v1/memories/account/settings',
      async ({ actor, service, requestId }) =>
        okEnvelope(await service.account.settings(actor.ownerId), requestId),
      { response: responses(account.AccountMemorySettingsSchema) },
    )
    .post(
      '/api/v1/memories/account/settings',
      async ({ actor, service, body, requestId }) =>
        okEnvelope(await service.account.saveSettings(actor.ownerId, body), requestId),
      {
        parse,
        body: account.AccountMemorySaveSettingsSchema,
        response: responses(account.AccountMemorySettingsSchema),
      },
    )
    .get(
      '/api/v1/memories/account',
      async ({ actor, service, query, requestId }) =>
        okEnvelope(await service.account.list(actor.ownerId, query.cursor ?? null), requestId),
      {
        query: account.AccountMemoryQuerySchema,
        response: responses(account.AccountMemoryPageSchema),
      },
    )
    .post(
      '/api/v1/memories/account',
      async ({
        actor,
        service,
        body: { requestId: key, source, disclosureScope, ...fields },
        requestId,
      }) =>
        okEnvelope(
          await service.account.create(actor.ownerId, key, fields, {
            ...(source ? { source } : {}),
            ...(disclosureScope ? { disclosureScope } : {}),
            viewer: {
              sessionId: actor.sessionId,
              authKind: actor.authKind,
            },
          }),
          requestId,
        ),
      {
        parse,
        body: account.AccountMemoryCreateSchema,
        response: responses(account.AccountMemoryRefSchema),
      },
    )
    .get(
      '/api/v1/memories/account/items/:id',
      async ({ actor, service, path, requestId }) =>
        okEnvelope(
          await service.account.detail(actor.ownerId, literalUuidAt(path, 5, 'memory not found')),
          requestId,
        ),
      { response: responses(account.AccountMemoryDetailSchema) },
    )
    .post(
      '/api/v1/memories/account/items/:id/correct',
      async ({
        actor,
        service,
        path,
        body: { expectedRevision: revision, disclosureScope, ...fields },
        requestId,
      }) =>
        okEnvelope(
          await service.account.change(
            actor.ownerId,
            { id: literalUuidAt(path, 5, 'memory not found'), revision },
            fields,
            disclosureScope ? { disclosureScope } : undefined,
          ),
          requestId,
        ),
      {
        parse,
        body: account.AccountMemoryCorrectSchema,
        response: responses(account.AccountMemoryRefSchema),
      },
    )
    .post(
      '/api/v1/memories/account/items/:id/forget',
      async ({ actor, service, path, body, requestId }) =>
        okEnvelope(
          await service.account.change(
            actor.ownerId,
            { id: literalUuidAt(path, 5, 'memory not found'), revision: body.expectedRevision },
            null,
          ),
          requestId,
        ),
      {
        parse,
        body: account.AccountMemoryForgetSchema,
        response: responses(account.AccountMemoryRefSchema),
      },
    )
    .get(
      '/api/v1/memories/search',
      async ({ service, actor, request, requestId }) => {
        const params = new URL(request.url).searchParams;
        const allowedKeys = new Set(['q', 'limit', 'stores', 'disclosureScope']);
        if (
          [...params.keys()].some((key) => !allowedKeys.has(key)) ||
          [...allowedKeys].some((key) => params.getAll(key).length > 1)
        )
          throw validationError('invalid memory search query');
        const q = params.get('q')?.trim() ?? '';
        if (!q || q.length > 500) throw validationError('invalid memory search query');
        const limitRaw = params.get('limit');
        if (limitRaw !== null && !/^[1-9][0-9]*$/.test(limitRaw))
          throw validationError('invalid memory search limit');
        const storesRaw = params.get('stores');
        let allowedStores: ('note' | 'account')[] | undefined;
        if (storesRaw !== null) {
          const parsed = storesRaw
            .split(',')
            .map((part) => part.trim())
            .filter(Boolean);
          if (!parsed.length || parsed.some((s) => s !== 'note' && s !== 'account'))
            throw validationError('invalid memory stores filter');
          allowedStores = [...new Set(parsed)] as ('note' | 'account')[];
        }
        const scopeRaw = params.get('disclosureScope');
        if (
          scopeRaw !== null &&
          scopeRaw !== 'private_readonly' &&
          scopeRaw !== 'work_preference'
        ) {
          throw validationError('invalid disclosure scope filter');
        }
        return okEnvelope(
          await service.searchUnified(actor.ownerId, {
            query: q,
            ...(limitRaw !== null ? { limit: Number(limitRaw) } : {}),
            ...(allowedStores ? { allowedStores } : {}),
            ...(scopeRaw ? { disclosureScope: scopeRaw } : {}),
          }),
          requestId,
        );
      },
      { response: responses(account.UnifiedMemorySearchResponseSchema) },
    );
}
