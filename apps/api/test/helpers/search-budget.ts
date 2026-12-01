import type { SearchBudgetSettings } from '@along/contracts';
import type { Pool } from 'pg';
import { withTransaction } from '../../src/db/transaction.js';
import { updateSearchBudget } from '../../src/features/search-budget/public.js';

export function setTestSearchBudget(pool: Pool, ownerId: string, settings: SearchBudgetSettings) {
  return withTransaction(pool, (client) => updateSearchBudget(client, ownerId, settings));
}
