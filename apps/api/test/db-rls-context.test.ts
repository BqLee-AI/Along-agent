import { describe, expect, test } from 'bun:test';
import { readdir, readFile } from 'node:fs/promises';
import type { Pool, PoolClient } from 'pg';
import {
  createAppPool,
  createPool,
  createWorkerPool,
  resolveOwnershipPoolMax,
} from '../src/db/pool.js';
import { getDbOwner, runWithDbOwner, runWithoutDbOwner } from '../src/db/rls-context.js';
import {
  onAfterCommit,
  setTransactionOwner,
  withClient,
  withOwnerRead,
  withOwnerTransaction,
  withSessionClient,
  withSystemClient,
  withSystemTransaction,
  withTransaction,
} from '../src/db/transaction.js';
import { createApp } from '../src/http/app.js';

const alice = '11111111-1111-4111-8111-111111111111';
const bob = '22222222-2222-4222-8222-222222222222';
const setOwner = "SELECT set_config('app.current_owner_id', $1, true)";

function fixture(failRollback = false) {
  const queries: unknown[][] = [];
  const discarded: boolean[] = [];
  const client = {
    async query(...args: unknown[]) {
      queries.push(args);
      if (failRollback && args[0] === 'ROLLBACK') throw new Error('connection lost');
      return { command: args[0] };
    },
    release(destroy = false) {
      discarded.push(destroy);
    },
  } as unknown as PoolClient;
  const pool = { connect: async () => client } as unknown as Pool;
  return { pool, client, queries, discarded };
}

test('role-specific DSNs are independent and retain the single-DSN default', async () => {
  const names = ['DATABASE_URL', 'APP_DATABASE_URL', 'WORKER_DATABASE_URL'] as const;
  const saved = names.map((name) => process.env[name]);
  const pools: Pool[] = [];
  const selected = (pool: Pool | null) => {
    if (pool) pools.push(pool);
    return pool?.options.connectionString;
  };
  try {
    for (const name of names) delete process.env[name];
    expect(createAppPool()).toBeNull();
    expect(createWorkerPool()).toBeNull();
    process.env.DATABASE_URL = 'postgresql://localhost/shared';
    expect(selected(createAppPool())).toBe(process.env.DATABASE_URL);
    expect(selected(createWorkerPool())).toBe(process.env.DATABASE_URL);
    process.env.APP_DATABASE_URL = 'postgresql://localhost/app';
    process.env.WORKER_DATABASE_URL = 'postgresql://localhost/worker';
    expect(selected(createAppPool())).toBe(process.env.APP_DATABASE_URL);
    expect(selected(createWorkerPool())).toBe(process.env.WORKER_DATABASE_URL);
    expect(selected(createPool())).toBe(process.env.DATABASE_URL);
  } finally {
    names.forEach((name, i) => {
      const value = saved[i];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    });
    await Promise.all(pools.map((pool) => pool.end()));
  }
});

test('pool caps default for missing or invalid values and clamp integer values to their bounds', async () => {
  const caps = ['DB_POOL_MAX', 'WORKER_DB_POOL_MAX', 'RUN_DRIVER_OWNERSHIP_POOL_MAX'] as const;
  const names = [...caps, 'WORKER_DATABASE_URL'];
  const saved = names.map((name) => process.env[name]);
  const cases = [
    [undefined, [8, 8, 5]],
    ['', [8, 8, 5]],
    ['  ', [8, 8, 5]],
    ['12junk', [8, 8, 5]],
    ['12.5', [8, 8, 5]],
    ['Infinity', [8, 8, 5]],
    ['-1', [2, 2, 3]],
    ['2', [2, 2, 3]],
    ['3', [3, 3, 3]],
    [' 12 ', [12, 12, 12]],
    ['32', [32, 32, 32]],
    ['33', [32, 32, 32]],
    [
      ['9', '11', '7'],
      [9, 11, 7],
    ],
  ] as const;
  const pools: Pool[] = [];
  try {
    const dsn = 'postgresql://localhost/pool_caps';
    process.env.WORKER_DATABASE_URL = dsn;
    for (const [raw, expected] of cases) {
      for (const [i, name] of caps.entries()) {
        const value = typeof raw === 'object' ? raw[i] : raw;
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      const main = createPool(dsn)!;
      const worker = createWorkerPool()!;
      pools.push(main, worker);
      const actual: readonly number[] = [
        main.options.max,
        worker.options.max,
        resolveOwnershipPoolMax(),
      ];
      expect(actual).toEqual(expected);
    }
  } finally {
    names.forEach((name, i) => {
      const value = saved[i];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    });
    await Promise.all(pools.map((pool) => pool.end()));
  }
});

describe('transaction-local DB identity', () => {
  test('nested owner and system scopes restore their caller across async boundaries', async () => {
    await runWithDbOwner(alice, async () => {
      await runWithoutDbOwner(async () => {
        await Promise.resolve();
        expect(getDbOwner()).toBeUndefined();
        await runWithDbOwner(bob, async () => expect(getDbOwner()).toBe(bob));
        expect(getDbOwner()).toBeUndefined();
      });
      expect(getDbOwner()).toBe(alice);
    });
    expect(getDbOwner()).toBeUndefined();
  });

  test('rejects invalid UUIDs before submitting a setting', async () => {
    const { client, queries } = fixture();
    for (const id of ['', ' ', 'not-a-uuid', alice + 'x']) {
      await expect(setTransactionOwner(client, id)).rejects.toThrow('UUID');
    }
    expect(queries).toEqual([]);
    await setTransactionOwner(client, alice);
    expect(queries).toEqual([[setOwner, [alice]]]);
  });

  test('explicit reads, writes and implicit helpers bind the right transaction only', async () => {
    const { pool, queries, discarded } = fixture();
    const work = async (client: PoolClient) => {
      await client.query('SELECT 1');
      return getDbOwner();
    };
    await runWithDbOwner(alice, async () => {
      expect(await withOwnerTransaction(pool, bob, work)).toBe(bob);
      expect(await withOwnerRead(pool, bob, work)).toBe(bob);
      expect(await withTransaction(pool, work)).toBe(alice);
      expect(await withClient(pool, work)).toBe(alice);
      expect(await withSystemTransaction(pool, work)).toBeUndefined();
      expect(await withSystemClient(pool, work)).toBeUndefined();
      expect(getDbOwner()).toBe(alice);
    });
    expect(await withClient(pool, work)).toBeUndefined();
    expect(queries).toEqual([
      ['BEGIN'],
      [setOwner, [bob]],
      ['SELECT 1'],
      ['COMMIT'],
      ['BEGIN READ ONLY'],
      [setOwner, [bob]],
      ['SELECT 1'],
      ['COMMIT'],
      ['BEGIN'],
      [setOwner, [alice]],
      ['SELECT 1'],
      ['COMMIT'],
      ['BEGIN READ ONLY'],
      [setOwner, [alice]],
      ['SELECT 1'],
      ['COMMIT'],
      ['BEGIN'],
      ['SELECT 1'],
      ['COMMIT'],
      ['SELECT 1'],
      ['SELECT 1'],
    ]);
    expect(discarded).toEqual(Array(7).fill(false));
  });

  test('a session fence keeps one checkout and discards it on uncertain unlock', async () => {
    const { pool, queries, discarded } = fixture();
    await withSessionClient(pool, async (client, markClean) => {
      await withOwnerRead(client, alice, async (db) => db.query('SELECT 1'));
      expect(discarded).toEqual([]);
      await withOwnerTransaction(client, alice, async (db) => db.query('SELECT 2'));
      expect(discarded).toEqual([]);
      markClean();
    });
    expect(queries).toEqual([
      ['BEGIN READ ONLY'],
      [setOwner, [alice]],
      ['SELECT 1'],
      ['COMMIT'],
      ['BEGIN'],
      [setOwner, [alice]],
      ['SELECT 2'],
      ['COMMIT'],
    ]);
    await expect(
      withSessionClient(pool, async () => {
        throw new Error('unlock failed');
      }),
    ).rejects.toThrow('unlock failed');
    expect(discarded).toEqual([false, true]);
  });

  test('sets snapshot isolation before the first query and rolls back a rejected owner', async () => {
    const { pool, queries, discarded } = fixture();
    await withOwnerTransaction(
      pool,
      alice,
      async (client) => client.query('SELECT 1'),
      'repeatable read read only',
    );
    await expect(
      withOwnerTransaction(pool, '', async (client) => client.query('SELECT 2')),
    ).rejects.toThrow('UUID');
    expect(queries).toEqual([
      ['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'],
      [setOwner, [alice]],
      ['SELECT 1'],
      ['COMMIT'],
      ['BEGIN'],
      ['ROLLBACK'],
    ]);
    expect(discarded).toEqual([false, false]);
  });

  test('rollback discards callbacks, restores scope and evicts a connection if cleanup fails', async () => {
    for (const broken of [false, true]) {
      const { pool, queries, discarded } = fixture(broken);
      let ran = false;
      await expect(
        withOwnerRead(pool, alice, async (client) => {
          onAfterCommit(client, () => {
            ran = true;
          });
          throw new Error('read failed');
        }),
      ).rejects.toThrow('read failed');
      expect(queries).toEqual([['BEGIN READ ONLY'], [setOwner, [alice]], ['ROLLBACK']]);
      expect(discarded).toEqual([broken]);
      expect(getDbOwner()).toBeUndefined();
      if (!broken) await withOwnerTransaction(pool, bob, async () => {});
      expect(ran).toBe(false);
    }
  });
});

test('Elysia isolates concurrent requests through eager authentication and lazy GET resolution', async () => {
  const app = createApp({
    pool: null,
    resolveActor: async (request) => {
      const ownerId = request.headers.cookie === 'session=a' ? alice : bob;
      await Promise.resolve();
      return {
        ownerId,
        sessionId: null,
        timezoneId: null,
        // /me reads this property in the actual handler, after awaiting requireActor.
        get displayName() {
          return getDbOwner() ?? 'missing';
        },
      };
    },
  })
    .post('/api/v1/bots/owner-probe', async () => {
      await Promise.resolve();
      return getDbOwner() ?? 'anonymous';
    })
    .get('/owner-probe', async () => {
      await Promise.resolve();
      return getDbOwner() ?? 'anonymous';
    });
  const send = (path: string, init: RequestInit = {}) =>
    app.handle(new Request('http://localhost' + path, init));
  await runWithDbOwner(bob, async () => {
    const [first, second, lazy, anonymous] = await Promise.all([
      send('/api/v1/bots/owner-probe', { method: 'POST', headers: { cookie: 'session=a' } }),
      send('/api/v1/bots/owner-probe', { method: 'POST', headers: { cookie: 'session=b' } }),
      send('/api/v1/me', { headers: { cookie: 'session=a', 'x-owner-id': bob } }),
      send('/owner-probe'),
    ]);
    expect(await first.text()).toBe(alice);
    expect(await second.text()).toBe(bob);
    expect(await lazy.json()).toMatchObject({ data: { user: { display_name: alice } } });
    expect(await anonymous.text()).toBe('anonymous');
    expect(getDbOwner()).toBe(bob);
  });
});

test('every migrated table is either explicitly global or forced behind an owner policy', async () => {
  const globalTables = [
    'users',
    'sessions',
    'auth_accounts',
    'installation_admin',
    'identity_account_admissions',
    'identity_contacts',
    'identity_invitations',
    'identity_challenges',
    'identity_mail_deliveries',
    'identity_action_keys',
    'identity_rate_limits',
    'billing_webhook_events', // Global provider replay IDs, including unassigned events.
    'prompt_versions',
    'search_budget_settings',
    'schema_migrations',
  ];
  const directory = new URL('../../../infra/migrations/', import.meta.url);
  const files = (await readdir(directory)).filter((file) => file.endsWith('.sql')).sort();
  const sql = await Promise.all(
    files.map(async (file) =>
      (await readFile(new URL(file, directory), 'utf8'))
        .replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, '')
        .toLowerCase(),
    ),
  );
  const names = (text: string, pattern: RegExp) =>
    new Set([...text.matchAll(pattern)].map((match) => match[1]!));
  // Expand the single owner_id template for the same coverage checks as literal DDL.
  // The child policies must stay explicit: their ownership paths differ by FK.
  const cutover = sql[files.findIndex((file) => file.startsWith('0074_'))]!;
  const loop = /foreach\s+tbl\s+in\s+array\s+array\[([^\]]+)\]\s+loop([\s\S]*?)end loop/.exec(
    cutover,
  )!;
  const direct = [...loop[1]!.matchAll(/'(\w+)'/g)].map((match) => match[1]!);
  expect(direct).toHaveLength(88);
  expect(new Set(direct).size).toBe(88);
  expect(names(cutover, /create\s+policy\s+owner_isolation\s+on\s+(\w+)/g).size).toBe(15);
  const migration = sql
    .join('\n')
    .replace(loop[0], direct.map((table) => loop[2]!.replaceAll('%i', table)).join('\n'));
  const tables = names(migration, /\bcreate\s+table\s+(?:if\s+not\s+exists\s+)?"?(\w+)"?\s*\(/g);
  for (const name of globalTables) expect(tables.delete(name)).toBe(true);
  expect(names(migration, /alter\s+table\s+(\w+)\s+enable\s+row\s+level\s+security/g)).toEqual(
    tables,
  );
  expect(names(migration, /alter\s+table\s+(\w+)\s+force\s+row\s+level\s+security/g)).toEqual(
    tables,
  );
  expect(names(migration, /create\s+policy\s+\w+\s+on\s+(\w+)/g)).toEqual(tables);
  const backoffPolicies = migration.match(
    /create\s+policy\s+\w+\s+on\s+worker_owner_backoffs\b[^;]+/g,
  );
  expect(backoffPolicies).toHaveLength(1);
  const owner = "owner_id = nullif(current_setting('app.current_owner_id', true), '')::uuid";
  expect(backoffPolicies![0]!.replace(/\s+/g, ' ')).toEndWith(
    `using (${owner}) with check (${owner})`,
  );
  for (const table of [
    'stored_objects',
    'owner_storage_usage',
    'cloud_workspaces',
    'cloud_workspace_files',
    'account_quota_usage',
  ]) {
    const policies = migration.match(
      new RegExp(`create\\s+policy\\s+\\w+\\s+on\\s+${table}\\b[^;]+`, 'g'),
    );
    expect(policies).toHaveLength(1);
    expect(policies![0]!.replace(/\s+/g, ' ')).toEndWith(`using (${owner}) with check (${owner})`);
  }
  const overrideWriter = `${owner} and current_setting('app.override_write', true) = 'on'`;
  const overridePolicies = migration.match(
    /create\s+policy\s+\w+\s+on\s+account_entitlement_overrides\b[^;]+/g,
  );
  expect(
    overridePolicies
      ?.map((policy) => policy.replace(/\s+/g, ' ').split('account_entitlement_overrides ')[1])
      .sort(),
  ).toEqual([
    `for select using (${owner})`,
    `using (${overrideWriter}) with check (${overrideWriter})`,
  ]);
  const checkoutPolicies = migration.match(
    /create\s+policy\s+\w+\s+on\s+billing_checkout_sessions\b[^;]+/g,
  );
  const billingWriter = `${owner} and current_setting('app.billing_write', true) = 'on'`;
  expect(
    checkoutPolicies
      ?.map((policy) => policy.replace(/\s+/g, ' ').split('billing_checkout_sessions ')[1])
      .sort(),
  ).toEqual([
    `for select using (${owner})`,
    `using (${billingWriter}) with check (${billingWriter})`,
  ]);
  const auditPolicies = migration.match(
    /create\s+policy\s+\w+\s+on\s+security_audit_events\b[^;]+/g,
  );
  // Pre-auth failures may be appended without an owner but must never be tenant-readable.
  expect(
    auditPolicies
      ?.map((policy) => policy.replace(/\s+/g, ' ').split('security_audit_events ')[1])
      .sort(),
  ).toEqual([
    `for insert with check (owner_id is null or ${owner})`,
    `for select using (${owner})`,
  ]);
});
