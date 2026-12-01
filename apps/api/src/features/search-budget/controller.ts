import { Elysia } from 'elysia';
import type { Pool } from 'pg';
import { SearchBudgetSettingsSchema, SearchBudgetViewSchema } from '@along/contracts';
import { withTransaction } from '../../db/transaction.js';
import type { HttpAccess } from '../../http/access.js';
import { okEnvelope } from '../../http/errors.js';
import { responses } from '../../http/model.js';
import { forbidden, notReady, unauthorized } from '../../platform/errors.js';
import {
  isInstallationAdmin,
  lockInstallationAdmin,
  lockViewerAccess,
} from '../identity/public.js';
import { readSearchBudget, updateSearchBudget } from './public.js';

export const personalSearchBudgetPath = '/api/v1/me/search-budget';
export const adminSearchBudgetPath = '/api/v1/admin/search-budget';

const budgetResponses = responses(SearchBudgetViewSchema);

export function createSearchBudgetController(pool: Pool | null, access: HttpAccess) {
  return new Elysia({ name: 'search-budget', strictPath: true })
    .get(
      personalSearchBudgetPath,
      async ({ request }) => {
        const { ownerId } = await access.requireActor(request);
        if (!pool) throw notReady();
        const admin = await isInstallationAdmin(pool, ownerId);
        return okEnvelope(await readSearchBudget(pool, ownerId, admin), access.requestId(request));
      },
      { response: budgetResponses },
    )
    .put(
      adminSearchBudgetPath,
      async ({ request, body }) => {
        const { ownerId, sessionId } = await access.requireActor(request);
        if (!sessionId) throw unauthorized();
        if (!pool) throw notReady();
        const budget = await withTransaction(pool, async (client) => {
          if (!(await lockViewerAccess(client, ownerId, sessionId))) throw unauthorized();
          if (!(await lockInstallationAdmin(client, ownerId))) throw forbidden();
          return updateSearchBudget(client, ownerId, body);
        });
        return okEnvelope(budget, access.requestId(request));
      },
      { parse: access.parser(), body: SearchBudgetSettingsSchema, response: budgetResponses },
    );
}
