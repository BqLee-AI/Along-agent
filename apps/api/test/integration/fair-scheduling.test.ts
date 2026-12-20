import { registerRunCapacityCases } from './run-capacity-cases.js';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { createRunDriver } from '../../src/agent/execution/driver/driver.js';
import { createWorkerPool } from '../../src/db/pool.js';
import { withOwnerRead, withOwnerTransaction, withTransaction } from '../../src/db/transaction.js';
import { confirmApproval } from '../../src/features/approvals/reminder/confirm.js';
import { getApprovalDetail } from '../../src/features/approvals/reminder/service.js';
import {
  listClaimCandidates,
  listDueScheduleRows,
  listDueSendRows,
} from '../../src/features/tasks/scheduler/scheduler-repository.js';
import { runClaimPhase, runSchedulePhase } from '../../src/features/tasks/public.js';
import {
  claimBotOpenings,
  createFirstBotConversation,
} from '../../src/features/conversations/first-conversation.js';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import { runAccountMemoryLearning } from '../../src/features/memory/public.js';
import { claimNewsSubscriptions } from '../../src/features/news-briefings/worker.js';
import { loadTimeContext } from '../../src/features/time/public.js';
import {
  clearOwnerBackoff,
  ownerRankSql,
  ownerReadySql,
  recordOwnerBackoffFailure,
} from '../../src/platform/scheduling/fairness.js';
import { createFixtureConversation, seedFixtureBot } from '../helpers/bot-conversation.js';
import { configureTestModel, controlledModelDeps } from '../helpers/model-selection.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  seedApproval,
  type IntegrationDatabase,
} from './setup.js';

(databaseUrl ? describe : describe.skip)('fair scheduling on PostgreSQL', () => {
  let db: IntegrationDatabase;
  beforeAll(async () => {
    db = await createIntegrationDatabase();
  }, 30_000);
  afterAll(async () => {
    await db?.close();
  });
  async function pause(owner: string) {
    await db.pool.query(
      'INSERT INTO account_background_pauses(owner_id,paused_since,updated_at) VALUES($1, now(), now())',
      [owner],
    );
  }

  test('a saturated worker pool leaves control and both configured execution slots available', async () => {
    const originalWorker = process.env.WORKER_DB_POOL_MAX;
    const originalOwner = process.env.RUN_DRIVER_OWNERSHIP_POOL_MAX;
    process.env.WORKER_DB_POOL_MAX = '2';
    process.env.RUN_DRIVER_OWNERSHIP_POOL_MAX = '1';
    const worker = createWorkerPool()!;
    const driver = createRunDriver(db.pool, { orphanScan: false });
    try {
      const held = await Promise.all([worker.connect(), worker.connect()]);
      try {
        expect(worker.idleCount).toBe(0);
        expect(worker.options.max).toBe(2);
        const first = await driver.acquire(randomUUID());
        await driver.acquire(randomUUID());
        await expect(driver.acquire(randomUUID())).rejects.toMatchObject({
          errorCode: 'STATE_CONFLICT',
        });
        const control = await db.pool.query('SELECT pg_backend_pid() AS pid');
        const pid = await first.transaction(
          async (client) => (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid,
        );
        expect(pid).not.toBe(control.rows[0].pid);
      } finally {
        for (const client of held) client.release();
      }
    } finally {
      if (originalWorker === undefined) delete process.env.WORKER_DB_POOL_MAX;
      else process.env.WORKER_DB_POOL_MAX = originalWorker;
      if (originalOwner === undefined) delete process.env.RUN_DRIVER_OWNERSHIP_POOL_MAX;
      else process.env.RUN_DRIVER_OWNERSHIP_POOL_MAX = originalOwner;
      await driver.shutdown();
      await worker.end();
    }
  });

  test('owner ranking interleaves before slicing and preserves arrival order in every round', async () => {
    const rankedJobs = async (jobs: string[], limit: number) =>
      (
        await db.pool.query<{ job: string }>(
          `SELECT job FROM unnest($1::text[]) WITH ORDINALITY AS jobs(job,arrival)
           ORDER BY ${ownerRankSql('left(job,1)', 'arrival')},arrival LIMIT $2`,
          [jobs, limit],
        )
      ).rows.map((row) => row.job);
    const jobs = ['A1', 'A2', 'B1', 'C1', 'C2', 'B2', 'A3'];
    expect(await rankedJobs(jobs, 3)).toEqual(['A1', 'B1', 'C1']);
    expect(await rankedJobs(jobs, 7)).toEqual(['A1', 'B1', 'C1', 'A2', 'C2', 'B2', 'A3']);
    expect(await rankedJobs([], 7)).toEqual([]);
  });

  test('the first two opening claims serve both owners despite ten older jobs and a background pause', async () => {
    const { pool } = db;
    const a = (await seedAdmittedSession(pool)).userId;
    const b = (await seedAdmittedSession(pool)).userId;
    await pause(a);
    for (const owner of [...Array<string>(10).fill(a), b]) {
      await withTransaction(pool, async (client) => {
        const bot = await seedFixtureBot(client, owner);
        await createFirstBotConversation(client, owner, bot, null, null);
      });
    }
    await pool.query(
      "UPDATE bot_openings SET available_at=now()-interval '1 day' WHERE owner_id=$1",
      [a],
    );
    const jobs = await claimBotOpenings(pool, randomUUID(), 2);
    expect(jobs.map((job) => job.ownerId).sort()).toEqual([a, b].sort());
  });

  test('schedule, claim and send interleave committed reminders even for paused accounts', async () => {
    const { pool } = db;
    const a = (await seedAdmittedSession(pool)).userId;
    const b = (await seedAdmittedSession(pool)).userId;
    await pause(b);
    for (const ownerId of [a, a, b]) {
      const seed = await seedApproval(pool, { ownerId });
      const { detail } = await getApprovalDetail({ pool }, ownerId, seed.id);
      await confirmApproval({ pool }, ownerId, seed.id, {
        presentation_hash: seed.presentationHash,
        seen_content: detail.echo_text,
        idempotency_key: randomUUID(),
      });
    }
    const owners = (rows: { owner_id: string }[]) => rows.map((row) => row.owner_id);
    expect(owners(await withTransaction(pool, (client) => listDueScheduleRows(client, 2)))).toEqual(
      [a, b],
    );
    await runSchedulePhase(pool);
    await pool.query(
      `UPDATE tasks SET fire_at_utc=now()-CASE WHEN owner_id=$1 THEN interval '20 seconds' ELSE interval '5 seconds' END`,
      [a],
    );
    expect(
      owners(await withTransaction(pool, (client) => listClaimCandidates(client, 'fair', 2))),
    ).toEqual([a, b]);
    await runClaimPhase(pool, 'fair');
    await pool.query(
      `UPDATE outbox SET created_at=now()-interval '20 seconds' WHERE owner_id=$1 AND command->>'kind'='send'`,
      [a],
    );
    expect(owners(await withTransaction(pool, (client) => listDueSendRows(client, 2)))).toEqual([
      a,
      b,
    ]);
  });

  test('news skips paused, locked and leased owners, then rotates to the least recently checked', async () => {
    const { pool } = db;
    const owners = [];
    for (let i = 0; i < 11; i++) {
      const owner = (await seedAdmittedSession(pool)).userId;
      owners.push(owner);
      await pool.query(
        `WITH binding AS (
        INSERT INTO news_wechat_bindings(id,owner_id,platform_user_id,credential_ciphertext)
        VALUES(gen_random_uuid(),$1,gen_random_uuid()::text,'fixture') RETURNING id)
        INSERT INTO news_subscriptions(owner_id,binding_id,topics,enabled,enabled_at,last_checked_at)
        SELECT $1,id,ARRAY['news'],true,now(),CASE WHEN $2 THEN now() END FROM binding`,
        [owner, i === 10],
      );
    }
    await pause(owners[0]!);
    const locker = await pool.connect();
    try {
      await locker.query('BEGIN');
      await locker.query('SELECT 1 FROM news_subscriptions WHERE owner_id=$1 FOR UPDATE', [
        owners[1],
      ]);
      const batch = await claimNewsSubscriptions(pool);
      expect(batch.map((row) => row.owner_id).sort()).toEqual(owners.slice(2, 10).sort());
      expect((await claimNewsSubscriptions(pool)).map((row) => row.owner_id)).toEqual([
        owners[10]!,
      ]);
      expect(await claimNewsSubscriptions(pool)).toEqual([]);
      expect(
        (
          await pool.query(
            `SELECT count(*)::int AS n FROM news_subscriptions WHERE lease_until-last_checked_at=interval '5 minutes'`,
          )
        ).rows[0].n,
      ).toBe(9);
    } finally {
      await locker.query('ROLLBACK');
      locker.release();
    }
    expect((await claimNewsSubscriptions(pool)).map((row) => row.owner_id)).toEqual([owners[1]!]);
    await pool.query(
      `UPDATE news_subscriptions SET lease_until=now()-interval '1 second' WHERE owner_id=$1`,
      [owners[2]],
    );
    expect((await claimNewsSubscriptions(pool)).map((row) => row.owner_id)).toEqual([owners[2]!]);
  });

  test('recording failures doubles the DB deadline to the cap without overflowing after a long outage', async () => {
    const { pool } = db;
    const owner = (await seedAdmittedSession(pool)).userId;
    const kind = 'memory-learning';
    await withOwnerTransaction(pool, owner, async (client) => {
      const ready = await client.query(`SELECT ${ownerReadySql('$1::uuid', kind)} AS ready`, [
        owner,
      ]);
      expect(ready.rows).toEqual([{ ready: true }]);
      const failures = [
        [1, 60_000],
        [2, 120_000],
        [3, 240_000],
        [4, 480_000],
        [5, 960_000],
        [6, 1_920_000],
        [7, 3_600_000],
        [50_000, 3_600_000],
      ] as const;
      for (const [count, delay] of failures) {
        if (count === 50_000) {
          await client.query(
            `UPDATE worker_owner_backoffs SET consecutive_failures=$3
             WHERE owner_id=$1 AND worker_kind=$2`,
            [owner, kind, count - 1],
          );
        }
        const before = (await client.query<{ at: string }>('SELECT clock_timestamp()::text AS at'))
          .rows[0]!.at;
        await recordOwnerBackoffFailure(client, owner, kind, 'HTTP_429');
        expect(
          (
            await client.query(
              `SELECT consecutive_failures,
                backoff_until BETWEEN $3::timestamptz+$4*interval '1 millisecond'
                  AND clock_timestamp()+$4*interval '1 millisecond' AS delay_matches
               FROM worker_owner_backoffs WHERE owner_id=$1 AND worker_kind=$2`,
              [owner, kind, before, delay],
            )
          ).rows,
        ).toEqual([{ consecutive_failures: count, delay_matches: true }]);
      }
    });
  });

  test('backoff persists across workers, only suppresses that owner and kind, then expires on the DB clock', async () => {
    const { pool } = db;
    const a = (await seedAdmittedSession(pool)).userId;
    const b = (await seedAdmittedSession(pool)).userId;
    const kind = 'memory-learning';
    // A withdrawn epoch exercises the actual claim and terminal accounting without model I/O.
    for (const owner of [a, b]) {
      await pool.query(
        `INSERT INTO account_memory_learning_jobs(owner_id,epoch,source_key,source)
        SELECT $1,gen_random_uuid(),n::text,'{"kind":"chat"}'::jsonb FROM generate_series(1,4) n`,
        [owner],
      );
    }
    await Promise.all(
      ['HTTP_429', 'HTTP_503'].map((code) =>
        withOwnerTransaction(pool, a, (client) => recordOwnerBackoffFailure(client, a, kind, code)),
      ),
    );
    expect(
      (
        await pool.query(
          `SELECT consecutive_failures,backoff_until>now()+interval '90 seconds' AS doubled FROM worker_owner_backoffs WHERE owner_id=$1`,
          [a],
        )
      ).rows,
    ).toEqual([{ consecutive_failures: 2, doubled: true }]);
    await withOwnerRead(pool, a, async (client) => {
      const { rows } = await client.query(
        `SELECT ${ownerReadySql('$1::uuid', 'office-learning')} AS office_ready,
           ${ownerReadySql('$1::uuid', kind)} AS memory_ready`,
        [a],
      );
      expect(rows).toEqual([{ office_ready: true, memory_ready: false }]);
    });
    const done = async () =>
      (
        await pool.query(`SELECT owner_id FROM account_memory_learning_jobs WHERE state='done'`)
      ).rows
        .map((row) => row.owner_id)
        .sort();
    await runAccountMemoryLearning(pool);
    expect(await done()).toEqual([b]);
    await pool.query(
      "UPDATE worker_owner_backoffs SET backoff_until=now()-interval '1 second' WHERE owner_id=$1",
      [a],
    );
    const { rows } = await withOwnerRead(pool, a, (client) =>
      client.query(`SELECT ${ownerReadySql('$1::uuid', kind)} AS ready`, [a]),
    );
    expect(rows).toEqual([{ ready: true }]);
    await runAccountMemoryLearning(pool);
    expect(await done()).toEqual([a, b, b].sort());
    await withOwnerTransaction(pool, a, (client) => clearOwnerBackoff(client, a, kind));
    expect(
      (await pool.query('SELECT 1 FROM worker_owner_backoffs WHERE owner_id=$1', [a])).rowCount,
    ).toBe(0);
  });

  test('racing conversations share two slots; replay and same-conversation conflict take precedence', async () => {
    const { pool } = db;
    const owner = (await seedAdmittedSession(pool)).userId;
    const model = 'fair-admission';
    await configureTestModel(pool, owner, model);
    const deps = controlledModelDeps({
      pool,
      timeContext: loadTimeContext('fixture-v1'),
      harness: {
        maxIterations: 8,
        maxTokens: 8000,
        contextPolicy: createContextPolicy({ model, completionCap: 512 }),
      },
    });
    const admit = (conversationId: string, key: string) =>
      startConversationRun(
        deps,
        owner,
        randomUUID(),
        {
          conversation_id: conversationId,
          execution: 'harness',
          authorization_revision: 'delegation/1',
          raw_text: '你好',
        },
        key,
      );
    const first = await createFixtureConversation(pool, owner);
    const key = randomUUID();
    const run = await admit(first, key);
    const others = await Promise.all([
      createFixtureConversation(pool, owner),
      createFixtureConversation(pool, owner),
    ]);
    const previous = process.env.MAX_CONCURRENT_RUNS_PER_OWNER;
    process.env.MAX_CONCURRENT_RUNS_PER_OWNER = '2';
    try {
      const results = await Promise.allSettled(others.map((id) => admit(id, randomUUID())));
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.find((result) => result.status === 'rejected')?.reason).toMatchObject({
        code: 429,
        errorCode: 'BUDGET_EXCEEDED',
        details: { reason: 'OWNER_CONCURRENT_RUN_LIMIT' },
      });
      expect((await admit(first, key)).runId).toBe(run.runId);
      await expect(admit(first, randomUUID())).rejects.toMatchObject({
        errorCode: 'STATE_CONFLICT',
      });
      expect(
        (await pool.query('SELECT id FROM agent_runs WHERE owner_id=$1', [owner])).rowCount,
      ).toBe(2);
    } finally {
      if (previous === undefined) delete process.env.MAX_CONCURRENT_RUNS_PER_OWNER;
      else process.env.MAX_CONCURRENT_RUNS_PER_OWNER = previous;
    }
  });
});

registerRunCapacityCases();
