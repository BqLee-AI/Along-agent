import {
  McpServerCreateSchema,
  McpServerListSchema,
  McpServerRevisionActionSchema,
  McpServerSyncInputSchema,
  McpServerSyncResultSchema,
  McpServerUpdateSchema,
  McpServerViewSchema,
} from '@along/contracts';
import { Elysia } from 'elysia';
import { z } from 'zod';
import type { HttpAccess } from '../../http/access.js';
import { okEnvelope } from '../../http/errors.js';
import { responses } from '../../http/model.js';
import { literalUuidAt } from '../../http/request/path.js';
import { forbidden, notReady, validationError } from '../../platform/errors.js';
import type { McpActor, RemoteMcpService } from './service.js';

export const mcpServerWriteScope = '/api/v1/mcp-servers';
const root = mcpServerWriteScope;

export function isMcpServerPatch(method: string, pathname: string): boolean {
  return (
    method === 'PATCH' &&
    pathname.startsWith(`${root}/`) &&
    pathname.slice(root.length + 1).indexOf('/') === -1
  );
}

function serverIdFromPath(path: string): string {
  return literalUuidAt(path, 3, 'mcp server not found');
}

export function createRemoteMcpController(
  service: RemoteMcpService | undefined,
  access: HttpAccess,
) {
  const parseCredential = access.parser({ model: true });
  const parseWrite = access.parser();

  async function signedActor(
    request: Request,
  ): Promise<{ service: RemoteMcpService; actor: McpActor }> {
    const actor = await access.requireActor(request);
    // Managed MCP servers require a real signed session; dev/extension tokens cannot manage them.
    if (!actor.sessionId || actor.authKind === 'extension_token') {
      throw forbidden('signed session required');
    }
    if (!service) throw notReady('managed MCP service unavailable');
    return { service, actor: { ownerId: actor.ownerId, sessionId: actor.sessionId } };
  }

  async function parseSignedWrite<T>(
    request: Request,
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
    credentialCapable: boolean,
  ) {
    const context = await signedActor(request);
    // Match email-connectors / billing / entitlements: strictly check configured APP_ORIGIN,
    // never trusting request.url which may reflect an internal reverse-proxy hop.
    const expectedOrigin = URL.parse(process.env.APP_ORIGIN ?? 'http://localhost:3000')?.origin;
    if (!expectedOrigin || request.headers.get('origin') !== expectedOrigin) {
      throw forbidden('Origin mismatch');
    }
    const raw = await (credentialCapable ? parseCredential : parseWrite)({ request });
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw validationError(parsed.error.issues[0]?.message ?? 'invalid mcp server request');
    }
    return { ...context, input: parsed.data, requestId: access.requestId(request) };
  }

  return new Elysia({ name: 'remote-mcp', strictPath: true })
    .get(
      root,
      async ({ request, set }) => {
        set.headers['cache-control'] = 'no-store';
        const { service: svc, actor } = await signedActor(request);
        return okEnvelope(await svc.list(actor), access.requestId(request));
      },
      { response: responses(McpServerListSchema) },
    )
    .get(
      `${root}/:id`,
      async ({ request, path, set }) => {
        set.headers['cache-control'] = 'no-store';
        const { service: svc, actor } = await signedActor(request);
        return okEnvelope(await svc.get(actor, serverIdFromPath(path)), access.requestId(request));
      },
      { response: responses(McpServerViewSchema) },
    )
    .post(
      root,
      async ({ request, set }) => {
        set.headers['cache-control'] = 'no-store';
        const {
          service: svc,
          actor,
          input,
          requestId,
        } = await parseSignedWrite(request, McpServerCreateSchema, true);
        return okEnvelope(await svc.create(actor, input, requestId), requestId);
      },
      { parse: 'none', response: responses(McpServerViewSchema) },
    )
    .patch(
      `${root}/:id`,
      async ({ request, path, set }) => {
        set.headers['cache-control'] = 'no-store';
        const {
          service: svc,
          actor,
          input,
          requestId,
        } = await parseSignedWrite(request, McpServerUpdateSchema, true);
        return okEnvelope(
          await svc.update(actor, serverIdFromPath(path), input, requestId),
          requestId,
        );
      },
      { parse: 'none', response: responses(McpServerViewSchema) },
    )
    .post(
      `${root}/:id/actions/disable`,
      async ({ request, path, set }) => {
        set.headers['cache-control'] = 'no-store';
        const {
          service: svc,
          actor,
          input,
          requestId,
        } = await parseSignedWrite(request, McpServerRevisionActionSchema, false);
        return okEnvelope(
          await svc.disable(actor, serverIdFromPath(path), input.expected_revision, requestId),
          requestId,
        );
      },
      { parse: 'none', response: responses(McpServerViewSchema) },
    )
    .post(
      `${root}/:id/actions/enable`,
      async ({ request, path, set }) => {
        set.headers['cache-control'] = 'no-store';
        const {
          service: svc,
          actor,
          input,
          requestId,
        } = await parseSignedWrite(request, McpServerRevisionActionSchema, false);
        return okEnvelope(
          await svc.enable(actor, serverIdFromPath(path), input.expected_revision, requestId),
          requestId,
        );
      },
      { parse: 'none', response: responses(McpServerViewSchema) },
    )
    .post(
      `${root}/:id/actions/delete`,
      async ({ request, path, set }) => {
        set.headers['cache-control'] = 'no-store';
        const {
          service: svc,
          actor,
          input,
          requestId,
        } = await parseSignedWrite(request, McpServerRevisionActionSchema, false);
        return okEnvelope(
          await svc.delete(actor, serverIdFromPath(path), input.expected_revision, requestId),
          requestId,
        );
      },
      { parse: 'none', response: responses(z.strictObject({ deleted: z.literal(true) })) },
    )
    .post(
      `${root}/:id/actions/sync`,
      async ({ request, path, set }) => {
        set.headers['cache-control'] = 'no-store';
        const {
          service: svc,
          actor,
          input,
          requestId,
        } = await parseSignedWrite(request, McpServerSyncInputSchema, false);
        return okEnvelope(
          await svc.sync(actor, serverIdFromPath(path), input, request.signal),
          requestId,
        );
      },
      { parse: 'none', response: responses(McpServerSyncResultSchema) },
    );
}
