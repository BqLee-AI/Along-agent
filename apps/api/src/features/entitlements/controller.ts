import { EntitlementOverridesSchema, EntitlementsViewSchema } from '@along/contracts';
import { randomUUID } from 'node:crypto';
import { Elysia } from 'elysia';
import type { Pool } from 'pg';
import { z } from 'zod';
import { setTransactionOwner, withOwnerTransaction } from '../../db/transaction.js';
import type { HttpAccess } from '../../http/access.js';
import { okEnvelope } from '../../http/errors.js';
import { responses } from '../../http/model.js';
import { recordSecurityAuditEvent } from '../../platform/audit/security-audit.js';
import { forbidden, notFound, notReady, unauthorized } from '../../platform/errors.js';
import {
  countExtensionTokens,
  isActiveOwner,
  lockInstallationAdmin,
  lockViewerAccess,
} from '../identity/public.js';
import { countPersonalBots } from '../bots/public.js';
import { countPersonalSkills } from '../skills/public.js';
import { countStandingTasks } from '../standing-tasks/public.js';
import { countFeishuLearningRoots } from '../office-connectors/public.js';
import { countEmailConnections } from '../email-connectors/public.js';
import { countActiveMcpServers } from '../remote-mcp/public.js';
import { countConcurrentRuns } from '../conversations/public.js';
import { storageBytesUsed } from '../storage/public.js';
import { countCloudWorkspaces } from '../workspaces/public.js';
import { readMeteredUsage, resolveEffectiveEntitlements } from './service.js';

const overrideIdSchema = z.string().uuid().toLowerCase();
const overrideInput = z
  .object({
    ownerId: z.string().uuid().toLowerCase(),
    overrides: EntitlementOverridesSchema,
    reason: z.string().trim().min(1).max(500),
    expiresAt: z.string().datetime({ offset: true }).nullish(),
  })
  .strict();

export function createEntitlementsController(pool: Pool | null, access: HttpAccess) {
  const origin = URL.parse(process.env.APP_ORIGIN ?? 'http://localhost:3000')?.origin;
  return new Elysia({ name: 'entitlements', strictPath: true })
    .get(
      '/api/v1/me/entitlements',
      async ({ request }) => {
        const { ownerId } = await access.requireActor(request);
        if (!pool) throw notReady();
        const data = await withOwnerTransaction(
          pool,
          ownerId,
          async (client) => {
            const now = new Date();
            return {
              ...(await resolveEffectiveEntitlements(client, ownerId, now)),
              usage: {
                personalBots: await countPersonalBots(client, ownerId),
                personalSkills: await countPersonalSkills(client, ownerId),
                standingTasks: await countStandingTasks(client, ownerId),
                feishuLearningRoots: await countFeishuLearningRoots(client, ownerId),
                emailConnections: await countEmailConnections(client, ownerId),
                mcpServers: await countActiveMcpServers(client, ownerId),
                extensionTokens: await countExtensionTokens(client, ownerId),
                concurrentRuns: await countConcurrentRuns(client, ownerId),
                storageBytesUsed: await storageBytesUsed(client, ownerId),
                cloudWorkspacesCount: await countCloudWorkspaces(client, ownerId),
                ...(await readMeteredUsage(client, ownerId, now)),
              },
            };
          },
          'repeatable read read only',
        );
        return okEnvelope(data, access.requestId(request));
      },
      { response: responses(EntitlementsViewSchema) },
    )
    .post(
      '/api/v1/admin/entitlement-overrides',
      async ({ request, body }) => {
        const { ownerId: actorId, sessionId } = await access.requireActor(request);
        if (!sessionId) throw unauthorized();
        if (!origin || request.headers.get('origin') !== origin) throw forbidden('Origin mismatch');
        if (!pool) throw notReady();
        const requestId = access.requestId(request);
        const id = randomUUID();
        // The active admin and session are global identity facts. Bind all tenant writes,
        // including audit evidence, to the target owner in the same transaction.
        await withOwnerTransaction(pool, body.ownerId, async (client) => {
          if (!(await lockViewerAccess(client, actorId, sessionId))) throw unauthorized();
          if (!(await lockInstallationAdmin(client, actorId))) throw forbidden();
          if (!(await isActiveOwner(client, body.ownerId, { lock: 'share' }))) throw notFound();
          await client.query("SELECT set_config('app.override_write','on',true)");
          await client.query(
            `INSERT INTO account_entitlement_overrides (id,owner_id,overrides,reason,created_by,expires_at)
          VALUES ($1,$2,$3,$4,$5,$6)`,
            [id, body.ownerId, body.overrides, body.reason, actorId, body.expiresAt],
          );
          await recordSecurityAuditEvent(client, {
            ownerId: body.ownerId,
            actorId,
            eventType: 'entitlement.override_change',
            outcome: 'succeeded',
            resourceType: 'entitlement_override',
            resourceId: id,
            requestId,
            metadata: { fields: Object.keys(body.overrides), expiresAt: body.expiresAt ?? null },
          });
        });
        return okEnvelope({ id }, requestId);
      },
      {
        parse: access.parser(),
        body: overrideInput,
        response: responses(z.object({ id: z.string().uuid() })),
      },
    )
    .post(
      '/api/v1/admin/entitlement-overrides/:overrideId/revoke',
      async ({ request, params }) => {
        const actor = await access.requireActor(request);
        const { ownerId: actorId, sessionId } = actor;
        if (!sessionId) throw unauthorized();
        if (!origin || request.headers.get('origin') !== origin) throw forbidden('Origin mismatch');
        await access.csrf(request, actor);
        if (!pool) throw notReady();
        const requestId = access.requestId(request);
        const revokedId = await withOwnerTransaction(pool, actorId, async (client) => {
          if (!(await lockViewerAccess(client, actorId, sessionId))) throw unauthorized();
          if (!(await lockInstallationAdmin(client, actorId))) throw forbidden();
          const id = overrideIdSchema.safeParse(params.overrideId);
          if (!id.success) throw notFound();
          // The scoped lookup is permitted only while bound to the verified admin.
          // The mutation and its audit then run under the target tenant's RLS context.
          const { rows } = await client.query<{ owner_id: string | null }>(
            'SELECT resolve_entitlement_override_owner($1) AS owner_id',
            [id.data],
          );
          const ownerId = rows[0]?.owner_id;
          if (!ownerId) throw notFound();
          await setTransactionOwner(client, ownerId);
          await client.query("SELECT set_config('app.override_write','on',true)");
          const updated = await client.query(
            `UPDATE account_entitlement_overrides SET revoked_at=now()
             WHERE id=$1 AND owner_id=$2 AND revoked_at IS NULL`,
            [id.data, ownerId],
          );
          // Concurrent revokes serialize on the row; only the first produces audit evidence.
          if (updated.rowCount) {
            await recordSecurityAuditEvent(client, {
              ownerId,
              actorId,
              eventType: 'entitlement.override_change',
              outcome: 'succeeded',
              resourceType: 'entitlement_override',
              resourceId: id.data,
              requestId,
              metadata: { action: 'revoke' },
            });
          }
          return id.data;
        });
        return okEnvelope({ id: revokedId }, requestId);
      },
      { parse: 'none', response: responses(z.object({ id: z.string().uuid() })) },
    );
}
