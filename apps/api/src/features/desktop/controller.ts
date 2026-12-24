import { Elysia } from 'elysia';
import type { Pool } from 'pg';
import {
  DesktopApprovalDecideResponseSchema,
  DesktopAuditListSchema,
  DesktopDeviceCreatedSchema,
  DesktopDeviceListSchema,
  DesktopDeviceRevokeBodySchema,
  DesktopDeviceRevokedSchema,
  DesktopSessionListSchema,
} from '@along/contracts';
import type { HttpAccess } from '../../http/access.js';
import { okEnvelope } from '../../http/errors.js';
import { responses } from '../../http/model.js';
import { ApplicationError, validationError } from '../../platform/errors.js';
import { listDesktopActionEvents } from './audit.js';
import { createDesktopDevice, listDesktopDevices, revokeDesktopDevice } from './devices.js';
import type { DesktopAgentHub } from './hub.js';
import { decideDesktopApproval, listDesktopSessions } from './sessions.js';

export const desktopWriteScopes = ['/api/v1/desktop/devices', '/api/v1/desktop/sessions'] as const;

export function createDesktopController(
  deps: { pool: Pool | null; desktopHub?: DesktopAgentHub },
  access: HttpAccess,
) {
  async function requireSigned(request: Request) {
    const actor = await access.requireActor(request);
    if (!actor.sessionId) {
      throw new ApplicationError(403, 'FORBIDDEN', 'signed session required', {
        reason: 'SIGNED_SESSION_REQUIRED',
      });
    }
    return actor;
  }

  return new Elysia({ name: 'desktop', strictPath: true })
    .get(
      '/api/v1/desktop/devices',
      async ({ request }) => {
        const actor = await requireSigned(request);
        return okEnvelope(
          await listDesktopDevices(deps.pool, actor, deps.desktopHub),
          access.requestId(request),
        );
      },
      { response: responses(DesktopDeviceListSchema) },
    )
    .post(
      '/api/v1/desktop/devices',
      async ({ request, body }) => {
        const actor = await requireSigned(request);
        const requestId = access.requestId(request);
        return okEnvelope(
          await createDesktopDevice(deps.pool, actor, body, deps.desktopHub, requestId),
          requestId,
        );
      },
      {
        parse: access.parser(),
        response: responses(DesktopDeviceCreatedSchema),
      },
    )
    .post(
      '/api/v1/desktop/devices/:deviceId/actions/revoke',
      async ({ request, params, body }) => {
        const actor = await requireSigned(request);
        if (!DesktopDeviceRevokeBodySchema.safeParse(body).success) {
          throw validationError('撤销设备请求不需要额外参数。');
        }
        const requestId = access.requestId(request);
        return okEnvelope(
          await revokeDesktopDevice(deps.pool, actor, params.deviceId, deps.desktopHub, requestId),
          requestId,
        );
      },
      {
        parse: access.parser(),
        response: responses(DesktopDeviceRevokedSchema),
      },
    )
    .get(
      '/api/v1/desktop/sessions',
      async ({ request }) => {
        const actor = await requireSigned(request);
        return okEnvelope(await listDesktopSessions(deps.pool, actor), access.requestId(request));
      },
      { response: responses(DesktopSessionListSchema) },
    )
    .get(
      '/api/v1/desktop/sessions/:sessionId/events',
      async ({ request, params }) => {
        const actor = await requireSigned(request);
        return okEnvelope(
          await listDesktopActionEvents(deps.pool, actor.ownerId, params.sessionId),
          access.requestId(request),
        );
      },
      { response: responses(DesktopAuditListSchema) },
    )
    .post(
      '/api/v1/desktop/sessions/:sessionId/approvals/:approvalId/actions/decide',
      async ({ request, params, body }) => {
        const actor = await requireSigned(request);
        return okEnvelope(
          await decideDesktopApproval(deps.pool, actor, params.sessionId, params.approvalId, body),
          access.requestId(request),
        );
      },
      {
        parse: access.parser(),
        response: responses(DesktopApprovalDecideResponseSchema),
      },
    );
}
