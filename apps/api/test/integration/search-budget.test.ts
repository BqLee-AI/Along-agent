import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { withTransaction } from '../../src/db/transaction.js';
import { readSearchBudget, reserveBaiduSearch } from '../../src/features/search-budget/public.js';
import { setTestSearchBudget } from '../helpers/search-budget.js';

const url = process.env.DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('Baidu search budget in PostgreSQL', () => {
  const schema = `search_budget_test_${randomUUID().replaceAll('-', '')}`;
  const setup = new Pool({ connectionString: url });
  const pool = new Pool({
    connectionString: url,
    options: `-c search_path=${schema} -c timezone=Pacific/Honolulu`,
  });
  const administrator = randomUUID();
  const ownerA = randomUUID();
  const ownerB = randomUUID();
  const defaults = { personalDailyLimit: 10, freeDailyCalls: 50, paidDailyBudgetFen: 0 };

  beforeAll(async () => {
    await setup.query(`CREATE SCHEMA ${schema}`);
    await pool.query(
      "CREATE TABLE schema_migrations(version text PRIMARY KEY); INSERT INTO schema_migrations VALUES ('0048')",
    );
    const migration = await readFile(
      new URL('../../../../infra/migrations/0049_search_budget.sql', import.meta.url),
      'utf8',
    );
    await pool.query(migration);
    await pool.query(migration);
  });

  afterAll(async () => {
    await pool.end();
    try {
      await setup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await setup.end();
    }
  });

  beforeEach(async () => {
    await pool.query(`TRUNCATE search_budget_reservations;
      UPDATE search_budget_settings SET personal_daily_limit = DEFAULT,
        free_daily_calls = DEFAULT, paid_daily_budget_fen = DEFAULT`);
  });

  function reserve(owner: string, invocation: string = randomUUID()) {
    return withTransaction(pool, (client) => reserveBaiduSearch(client, owner, invocation));
  }

  test('projects defaults and excludes installation settings from the personal read', async () => {
    const personal = await readSearchBudget(pool, ownerA, false);
    expect(personal).toEqual({
      personal: { used: 0, limit: 10, remaining: 10 },
      resetsAt: expect.stringMatching(/T16:00:00\.000Z$/),
      resetsAtDisplay: expect.stringMatching(/00:00$/),
    });
    expect(await readSearchBudget(pool, administrator, true)).toEqual({
      ...personal,
      admin: { ...defaults, used: 0, limit: 50, remaining: 50, estimatedPaidMilliYuan: 0 },
    });
  });

  test('counts both owners atomically against the same installation limit', async () => {
    await setTestSearchBudget(pool, administrator, { ...defaults, freeDailyCalls: 1 });
    const results = await Promise.all([reserve(ownerA), reserve(ownerB)]);
    expect(results.sort()).toEqual(['all', 'platform_limit']);
    const [a, b, admin] = await Promise.all([
      readSearchBudget(pool, ownerA, false),
      readSearchBudget(pool, ownerB, false),
      readSearchBudget(pool, administrator, true),
    ]);
    expect([a.personal.used, b.personal.used].sort()).toEqual([0, 1]);
    expect(admin.personal.used).toBe(0);
    expect(admin.admin).toMatchObject({ used: 1, limit: 1, remaining: 0 });
  });

  test('shares the personal limit across distinct bot invocations for one owner', async () => {
    await setTestSearchBudget(pool, administrator, { ...defaults, personalDailyLimit: 1 });
    const botAInvocation = randomUUID();
    const botBInvocation = randomUUID();
    const results = await Promise.all([
      reserve(ownerA, botAInvocation),
      reserve(ownerA, botBInvocation),
    ]);
    expect(results.sort()).toEqual(['all', 'personal_limit']);
    expect(await reserve(ownerB)).toBe('all');
    expect((await readSearchBudget(pool, ownerA, false)).personal).toEqual({
      used: 1,
      limit: 1,
      remaining: 0,
    });
  });

  test('admits only one concurrent duplicate and never upgrades a prior free-only decision', async () => {
    const invocation = randomUUID();
    const results = await Promise.all([reserve(ownerA, invocation), reserve(ownerA, invocation)]);
    expect(results.sort()).toEqual(['all', 'duplicate']);
    const denied = randomUUID();
    await setTestSearchBudget(pool, administrator, { ...defaults, freeDailyCalls: 1 });
    expect(await reserve(ownerB, denied)).toBe('platform_limit');
    await setTestSearchBudget(pool, administrator, defaults);
    expect(await reserve(ownerB, denied)).toBe('duplicate');
    expect(await reserve(ownerA, invocation)).toBe('duplicate');
    expect((await readSearchBudget(pool, administrator, true)).admin?.used).toBe(1);
  });

  test('only accounts for committed reservations', async () => {
    const invocation = randomUUID();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      expect(await reserveBaiduSearch(client, ownerA, invocation)).toBe('all');
      expect((await readSearchBudget(pool, ownerA, false)).personal.used).toBe(0);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    expect(await reserve(ownerA, invocation)).toBe('all');
    expect((await readSearchBudget(pool, ownerA, false)).personal.used).toBe(1);
  });

  test('ignores prior Beijing days for current quota while still deduplicating old invocations', async () => {
    const priorInvocation = randomUUID();
    await setTestSearchBudget(pool, administrator, {
      personalDailyLimit: 1,
      freeDailyCalls: 1,
      paidDailyBudgetFen: 0,
    });
    await pool.query(
      `INSERT INTO search_budget_reservations (invocation_id, owner_id, budget_day, baidu_reserved)
       VALUES ($1, $2, (statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date - 1, true)`,
      [priorInvocation, ownerA],
    );
    expect((await readSearchBudget(pool, ownerA, true)).admin?.used).toBe(0);
    expect(await reserve(ownerA, priorInvocation)).toBe('duplicate');
    expect(await reserve(ownerA)).toBe('all');
    expect(await reserve(ownerB)).toBe('platform_limit');
  });

  test('uses whole additional calls, estimates the paid share, and preserves usage on settings edits', async () => {
    const settings = { ...defaults, freeDailyCalls: 1, paidDailyBudgetFen: 7 };
    expect((await setTestSearchBudget(pool, administrator, settings)).admin).toEqual({
      ...settings,
      used: 0,
      limit: 2,
      remaining: 2,
      estimatedPaidMilliYuan: 0,
    });
    expect(await reserve(ownerA)).toBe('all');
    expect(await reserve(ownerA)).toBe('all');
    expect(await reserve(ownerB)).toBe('platform_limit');
    const lowered = await setTestSearchBudget(pool, ownerA, {
      ...settings,
      personalDailyLimit: 1,
      paidDailyBudgetFen: 3,
    });
    expect(lowered.personal).toEqual({ used: 2, limit: 1, remaining: 0 });
    expect(lowered.admin).toMatchObject({
      used: 2,
      limit: 1,
      remaining: 0,
      estimatedPaidMilliYuan: 36,
    });
    expect(await reserve(ownerA)).toBe('personal_limit');
    expect(await reserve(ownerB)).toBe('platform_limit');
    await expect(
      setTestSearchBudget(pool, administrator, { ...settings, paidDailyBudgetFen: -1 }),
    ).rejects.toMatchObject({ code: '23514' });
    expect((await readSearchBudget(pool, ownerB, true)).admin).toEqual(lowered.admin);
  });
});
