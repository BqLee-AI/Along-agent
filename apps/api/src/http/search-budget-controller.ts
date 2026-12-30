import { Elysia } from 'elysia';
import type { Pool } from 'pg';
import { SearchBudgetSettingsSchema, SearchBudgetViewSchema } from '@along/contracts';
import { readWebSearchUsage } from '../agent/tools/invocations/web-search-usage.js';
import { webSearchBackend } from '../agent/tools/web-search-client.js';
import { withClient, withTransaction } from '../db/transaction.js';
import {
  isInstallationAdmin,
  lockInstallationAdmin,
  lockViewerAccess,
} from '../features/identity/public.js';
import { readSearchBudget, updateSearchBudget } from '../features/search-budget/public.js';
import { forbidden, notReady, unauthorized } from '../platform/errors.js';
import { requireSignedSession, type HttpAccess } from './access.js';
import { okEnvelope } from './errors.js';
import { responses } from './model.js';

export const personalSearchBudgetPath = '/api/v1/me/search-budget';
export const adminSearchBudgetPath = '/api/v1/admin/search-budget';

const budgetResponses = responses(SearchBudgetViewSchema);

function currentSearchBackend() {
  const backend = webSearchBackend();
  if (!backend) return 'unavailable';
  if (backend.kind === 'deepseek') return 'deepseek';
  return backend.all ? 'baidu' : 'free';
}

export function createSearchBudgetController(pool: Pool | null, access: HttpAccess) {
  return new Elysia({ name: 'search-budget', strictPath: true })
    .get(
      personalSearchBudgetPath,
      async ({ request }) => {
        const { ownerId } = await access.requireActor(request);
        if (!pool) throw notReady();
        const { budget, dailyUsage } = await withClient(pool, async (client) => {
          const admin = await isInstallationAdmin(client, ownerId);
          const budget = await readSearchBudget(client, ownerId, admin);
          return { budget, dailyUsage: await readWebSearchUsage(client, ownerId) };
        });
        return okEnvelope(
          { ...budget, backend: currentSearchBackend(), dailyUsage },
          access.requestId(request),
        );
      },
      { response: budgetResponses },
    )
    .put(
      adminSearchBudgetPath,
      async ({ request, body }) => {
        const { ownerId, sessionId } = requireSignedSession(
          await access.requireActor(request),
          unauthorized,
        );
        if (!pool) throw notReady();
        const budget = await withTransaction(pool, async (client) => {
          if (!(await lockViewerAccess(client, ownerId, sessionId))) throw unauthorized();
          if (!(await lockInstallationAdmin(client, ownerId))) throw forbidden();
          const updated = await updateSearchBudget(client, ownerId, body);
          return { ...updated, dailyUsage: await readWebSearchUsage(client, ownerId) };
        });
        return okEnvelope(
          { ...budget, backend: currentSearchBackend() },
          access.requestId(request),
        );
      },
      { parse: access.parser(), body: SearchBudgetSettingsSchema, response: budgetResponses },
    );
}
