import type { Pool, PoolClient } from 'pg';
import type { SearchBudgetSettings, SearchBudgetView } from '@along/contracts';
import { drizzleClient } from '../../db/drizzle.js';
import { withOwnerRead } from '../../db/transaction.js';
import { searchBudgetSettings } from '../../platform/db/schema/platform.js';

type Budget = Omit<SearchBudgetView, 'backend' | 'dailyUsage'>;

const BAIDU_COST_MILLI_YUAN = 36;
const resetDisplay = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export type BaiduSearchReservation = 'all' | 'personal_limit' | 'platform_limit' | 'duplicate';

type BudgetDay = {
  budget_day: string;
  resets_at: Date;
  personal_used: number;
  installation_used: number;
};

function installationLimit(settings: SearchBudgetSettings): number {
  return (
    settings.freeDailyCalls + Math.floor((settings.paidDailyBudgetFen * 10) / BAIDU_COST_MILLI_YUAN)
  );
}

// Resolve the Beijing calendar day once, using the database statement clock.
const dayQuery = `SELECT (statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date AS budget_day`;

const settingsProjection = `personal_daily_limit AS "personalDailyLimit",
  free_daily_calls AS "freeDailyCalls", paid_daily_budget_fen AS "paidDailyBudgetFen"`;

const usageProjection = `calendar.budget_day::text, ((calendar.budget_day + 1)::timestamp
  AT TIME ZONE 'Asia/Shanghai') AS resets_at,
  usage.personal_used, usage.installation_used`;

const dayUsage = `FROM (${dayQuery}) calendar
  CROSS JOIN LATERAL (
    SELECT count(*)::int AS personal_used,
      CASE WHEN $2::boolean THEN installation_search_usage(calendar.budget_day) ELSE 0 END AS installation_used
    FROM search_budget_reservations
    WHERE budget_day = calendar.budget_day AND baidu_reserved AND owner_id = $1
  ) usage`;

/** The caller commits this search's once-only permit before dispatch. */
export async function reserveBaiduSearch(
  client: PoolClient,
  ownerId: string,
  invocationId: string,
  useBaidu = true,
): Promise<BaiduSearchReservation> {
  if (!useBaidu) {
    const inserted = await client.query(
      `INSERT INTO search_budget_reservations (invocation_id, owner_id, budget_day, baidu_reserved)
       SELECT $1::uuid, $2::uuid, budget_day, false FROM (${dayQuery}) calendar
       ON CONFLICT (invocation_id) DO NOTHING`,
      [invocationId, ownerId],
    );
    return inserted.rowCount === 1 ? 'all' : 'duplicate';
  }
  // All admissions and settings updates serialize on this row. Read the clock and
  // usage in the next statement so a lock wait can cross midnight or a prior commit.
  const {
    rows: [settings],
  } = await client.query<SearchBudgetSettings & { isolation: string }>(
    `SELECT ${settingsProjection}, current_setting('transaction_isolation') AS isolation
     FROM search_budget_settings FOR NO KEY UPDATE`,
  );
  if (settings.isolation !== 'read committed') {
    throw new Error('Search budget reservations require READ COMMITTED');
  }
  const {
    rows: [day],
  } = await client.query<BudgetDay>(`SELECT ${usageProjection} ${dayUsage}`, [ownerId, true]);
  const decision =
    day.personal_used >= settings.personalDailyLimit
      ? 'personal_limit'
      : day.installation_used >= installationLimit(settings)
        ? 'platform_limit'
        : 'all';
  // Record the decision even at a limit, so replay cannot change dispatch after
  // an administrator raises the ceiling or a new day starts.
  const inserted = await client.query(
    `INSERT INTO search_budget_reservations (invocation_id, owner_id, budget_day, baidu_reserved)
     VALUES ($1, $2, $3, $4) ON CONFLICT (invocation_id) DO NOTHING`,
    [invocationId, ownerId, day.budget_day, decision === 'all'],
  );
  return inserted.rowCount === 1 ? decision : 'duplicate';
}

function usageView(used: number, limit: number): SearchBudgetView['personal'] {
  return { used, limit, remaining: Math.max(0, limit - used) };
}

export async function readSearchBudget(
  db: Pool | PoolClient,
  ownerId: string,
  admin: boolean,
): Promise<Budget> {
  if (!('release' in db))
    return withOwnerRead(db, ownerId, (client) => readSearchBudget(client, ownerId, admin));
  const {
    rows: [row],
  } = await db.query<SearchBudgetSettings & BudgetDay>(
    `SELECT ${settingsProjection}, ${usageProjection} ${dayUsage}
     CROSS JOIN search_budget_settings`,
    [ownerId, admin],
  );
  const { personalDailyLimit, freeDailyCalls, paidDailyBudgetFen } = row;
  const result: Budget = {
    personal: usageView(row.personal_used, personalDailyLimit),
    resetsAt: row.resets_at.toISOString(),
    resetsAtDisplay: resetDisplay.format(row.resets_at),
  };
  if (admin) {
    result.admin = {
      personalDailyLimit,
      freeDailyCalls,
      paidDailyBudgetFen,
      ...usageView(row.installation_used, installationLimit(row)),
      estimatedPaidMilliYuan:
        Math.max(0, row.installation_used - freeDailyCalls) * BAIDU_COST_MILLI_YUAN,
    };
  }
  return result;
}

export async function updateSearchBudget(
  client: PoolClient,
  ownerId: string,
  settings: SearchBudgetSettings,
): Promise<Budget> {
  await drizzleClient(client).update(searchBudgetSettings).set({
    personalDailyLimit: settings.personalDailyLimit,
    freeDailyCalls: settings.freeDailyCalls,
    paidDailyBudgetFen: settings.paidDailyBudgetFen,
  });
  return readSearchBudget(client, ownerId, true);
}
