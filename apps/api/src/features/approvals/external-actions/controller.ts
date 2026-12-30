import { Elysia } from 'elysia';
import type { Pool } from 'pg';
import {
  ExternalActionApprovalDetailSchema,
  ExternalActionDecisionBodySchema,
  ExternalActionOperationReceiptSchema,
  ExternalActionReconciliationBodySchema,
  ExternalActionRevisionBodySchema,
} from '@along/contracts';
import {
  configuredAppOrigin,
  matchesConfiguredOrigin,
  ownerSessionOf,
  requireSignedSession,
  type HttpAccess,
} from '../../../http/access.js';
import { okEnvelope } from '../../../http/errors.js';
import { responses } from '../../../http/model.js';
import { literalUuidAt } from '../../../http/request/path.js';
import { forbidden, notReady, unauthorized } from '../../../platform/errors.js';
import type { Actor } from '../../identity/public.js';
import { decideExternalAction } from './service.js';
import { readExternalAction } from './projection.js';
import type { ExternalActionConfig } from './store.js';

export const externalActionWriteScope = '/api/v1/external-action-approvals';
const path = `${externalActionWriteScope}/:id`;
export function createExternalActionController(
  pool: Pool | null,
  config: ExternalActionConfig,
  access: HttpAccess,
) {
  const expectedOrigin = configuredAppOrigin();
  const loginRequired = () => unauthorized('请先登录 Along。');
  function viewer(actor: Actor) {
    if (actor.authKind !== 'session') throw loginRequired();
    const signed = requireSignedSession(actor, loginRequired);
    if (!pool) throw notReady();
    return ownerSessionOf(signed);
  }
  const parse = access.parser();
  function validatePath({ path, params }: { path: string; params: { id: string } }) {
    params.id = literalUuidAt(path, 3, 'external action approval not found');
  }
  // Session-bound CSRF is enforced by the parser. The exact configured Origin
  // is required in addition; extension/dev actor authentication is insufficient.
  const writeOptions = {
    parse: async ({ request }: { request: Request }) => {
      viewer(await access.requireActor(request));
      if (!matchesConfiguredOrigin(request, expectedOrigin)) throw forbidden('Origin mismatch');
      return parse({ request });
    },
    transform: validatePath,
    response: responses(ExternalActionOperationReceiptSchema),
  };
  return new Elysia({ name: 'external-action-approvals', strictPath: true })
    .resolve({ as: 'local' }, async ({ request }) => ({
      actor: await access.requireActor(request),
      requestId: access.requestId(request),
    }))
    .get(
      path,
      async ({ actor, path, requestId, set }) => {
        const principal = viewer(actor);
        set.headers['cache-control'] = 'no-store';
        return okEnvelope(
          await readExternalAction(
            { pool: pool!, config },
            principal,
            literalUuidAt(path, 3, 'external action approval not found'),
          ),
          requestId,
        );
      },
      { response: responses(ExternalActionApprovalDetailSchema) },
    )
    .post(
      `${path}/actions/confirm`,
      async ({ actor, params, body, requestId }) => {
        const principal = viewer(actor);
        return okEnvelope(
          await decideExternalAction({ pool: pool!, config }, principal, params.id, {
            action: 'confirm',
            body,
          }),
          requestId,
        );
      },
      { ...writeOptions, body: ExternalActionDecisionBodySchema },
    )
    .post(
      `${path}/actions/reject`,
      async ({ actor, params, body, requestId }) => {
        const principal = viewer(actor);
        return okEnvelope(
          await decideExternalAction({ pool: pool!, config }, principal, params.id, {
            action: 'reject',
            body,
          }),
          requestId,
        );
      },
      { ...writeOptions, body: ExternalActionDecisionBodySchema },
    )
    .post(
      `${path}/actions/revise`,
      async ({ actor, params, body, requestId }) => {
        const principal = viewer(actor);
        return okEnvelope(
          await decideExternalAction({ pool: pool!, config }, principal, params.id, {
            action: 'revise',
            body,
          }),
          requestId,
        );
      },
      { ...writeOptions, body: ExternalActionRevisionBodySchema },
    )
    .post(
      `${path}/actions/reconcile`,
      async ({ actor, params, body, requestId }) => {
        const principal = viewer(actor);
        return okEnvelope(
          await decideExternalAction({ pool: pool!, config }, principal, params.id, {
            action: 'resolve_not_effective',
            body,
          }),
          requestId,
        );
      },
      { ...writeOptions, body: ExternalActionReconciliationBodySchema },
    );
}
