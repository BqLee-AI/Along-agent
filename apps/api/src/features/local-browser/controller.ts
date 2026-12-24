import { Elysia } from 'elysia';
import type { Pool } from 'pg';
import {
  LOCAL_BROWSER_MAX_RESULT_HTTP_BODY_BYTES,
  LocalBrowserApprovalDecidedSchema,
  LocalBrowserCommandResultAckSchema,
  LocalBrowserLeaseListSchema,
  LocalBrowserLeaseViewSchema,
  LocalBrowserNextCommandResponseSchema,
} from '@along/contracts';
import { queryOf, type HttpAccess } from '../../http/access.js';
import { okEnvelope } from '../../http/errors.js';
import { responses } from '../../http/model.js';
import { literalUuidAt } from '../../http/request/path.js';
import {
  createLocalBrowserLease,
  decideLocalBrowserApproval,
  getLocalBrowserLease,
  grantLocalBrowserOrigin,
  heartbeatLocalBrowserLease,
  listLocalBrowserLeases,
  pollNextLocalBrowserCommand,
  revokeLocalBrowserLease,
  submitLocalBrowserCommandResult,
} from './service.js';

export const localBrowserWriteScope = '/api/v1/local-browser';

function leaseIdOf(path: string): string {
  return literalUuidAt(path, 4, 'local browser lease not found');
}

function subResourceIdOf(path: string, message: string): string {
  return literalUuidAt(path, 6, message);
}

export function createLocalBrowserController(pool: Pool | null, access: HttpAccess) {
  const parseJson = access.parser();
  const parseCommandResult = access.parser({ maxBytes: LOCAL_BROWSER_MAX_RESULT_HTTP_BODY_BYTES });

  return new Elysia({ name: 'local-browser', strictPath: true })
    .resolve({ as: 'local' }, async ({ request }) => ({
      actor: await access.requireActor(request),
      requestId: access.requestId(request),
    }))
    .get(
      '/api/v1/local-browser/leases',
      async ({ actor, requestId }) =>
        okEnvelope(await listLocalBrowserLeases(pool, actor), requestId),
      { response: responses(LocalBrowserLeaseListSchema) },
    )
    .post(
      '/api/v1/local-browser/leases',
      async ({ actor, body, requestId }) =>
        okEnvelope(await createLocalBrowserLease(pool, actor, body), requestId),
      {
        parse: parseJson,
        response: responses(LocalBrowserLeaseViewSchema),
      },
    )
    .get(
      '/api/v1/local-browser/leases/:id',
      async ({ actor, path, requestId }) =>
        okEnvelope(await getLocalBrowserLease(pool, actor, leaseIdOf(path)), requestId),
      { response: responses(LocalBrowserLeaseViewSchema) },
    )
    .post(
      '/api/v1/local-browser/leases/:id/heartbeat',
      async ({ actor, path, body, requestId }) =>
        okEnvelope(await heartbeatLocalBrowserLease(pool, actor, leaseIdOf(path), body), requestId),
      {
        parse: parseJson,
        response: responses(LocalBrowserLeaseViewSchema),
      },
    )
    .post(
      '/api/v1/local-browser/leases/:id/grant-origin',
      async ({ actor, path, body, requestId }) =>
        okEnvelope(await grantLocalBrowserOrigin(pool, actor, leaseIdOf(path), body), requestId),
      {
        parse: parseJson,
        response: responses(LocalBrowserLeaseViewSchema),
      },
    )
    .post(
      '/api/v1/local-browser/leases/:id/revoke',
      async ({ actor, path, body, requestId }) =>
        okEnvelope(await revokeLocalBrowserLease(pool, actor, leaseIdOf(path), body), requestId),
      {
        parse: parseJson,
        response: responses(LocalBrowserLeaseViewSchema),
      },
    )
    .get(
      '/api/v1/local-browser/leases/:id/next-command',
      async ({ actor, path, request, requestId }) =>
        okEnvelope(
          await pollNextLocalBrowserCommand(
            pool,
            actor,
            leaseIdOf(path),
            queryOf(request).wait_ms,
            request.signal,
          ),
          requestId,
        ),
      { response: responses(LocalBrowserNextCommandResponseSchema) },
    )
    .post(
      '/api/v1/local-browser/leases/:id/commands/:cmdId/result',
      async ({ actor, path, body, requestId }) =>
        okEnvelope(
          await submitLocalBrowserCommandResult(
            pool,
            actor,
            leaseIdOf(path),
            subResourceIdOf(path, 'local browser command not found'),
            body,
          ),
          requestId,
        ),
      {
        parse: parseCommandResult,
        response: responses(LocalBrowserCommandResultAckSchema),
      },
    )
    .post(
      '/api/v1/local-browser/leases/:id/approvals/:approvalId/decide',
      async ({ actor, path, body, requestId }) =>
        okEnvelope(
          await decideLocalBrowserApproval(
            pool,
            actor,
            leaseIdOf(path),
            subResourceIdOf(path, 'local browser approval not found'),
            body,
          ),
          requestId,
        ),
      {
        parse: parseJson,
        response: responses(LocalBrowserApprovalDecidedSchema),
      },
    );
}
