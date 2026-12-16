import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Pool } from 'pg';
import { handleRequest } from '../helpers/http-app.js';
import type { AppDeps } from '../../src/http/contracts.js';
import type { Actor } from '../../src/features/identity/session/actor.js';
import { createTimeContext, loadTimeContext } from '../../src/features/time/context.js';
import { createCancelTaskApproval } from '../../src/features/approvals/public.js';
import { withTransaction } from '../../src/db/transaction.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import {
  admitTestUser,
  createIntegrationDatabase,
  databaseUrl,
  type IntegrationDatabase,
  seedApproval,
} from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;
const healthy = loadTimeContext('fixture-v1');
const unavailable = createTimeContext('fixture-v1', null, null);

async function withApi(
  pool: Pool,
  use: (base: string, deps: AppDeps, ownerId: string) => Promise<void>,
): Promise<void> {
  const ownerId = randomUUID();
  await pool.query(
    "INSERT INTO users (id, auth_email, display_name, timezone_id) VALUES ($1,$2,'A4 tester','Asia/Shanghai')",
    [ownerId, `a4-${ownerId}@along.test`],
  );
  await admitTestUser(pool, ownerId);
  const actor: Actor = {
    ownerId,
    sessionId: null,
    displayName: 'A4 tester',
    timezoneId: 'Asia/Shanghai',
  };
  const deps: AppDeps = {
    pool,
    timeContext: healthy,
    tzdbVersion: 'fixture-v1',
    resolveActor: async () => actor,
  };
  const server = createServer((req, res) => {
    void handleRequest(req, res, deps);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    await use(`http://127.0.0.1:${port}`, deps, ownerId);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

maybe('A4 readiness, pool recovery, and bad-rules approval confirmation invariants', () => {
  let database: IntegrationDatabase;
  let pool: Pool;

  beforeAll(async () => {
    database = await createIntegrationDatabase();
    pool = database.pool;
  });

  afterAll(async () => {
    await database?.close();
  });

  for (const state of ['idle', 'checked_out'] as const) {
    it(`survives a real ${state} backend disconnect and reconnects`, async () => {
      const source = `
        import { createPool } from ${JSON.stringify(new URL('../../src/db/pool.ts', import.meta.url).href)};
        const target = createPool();
        const control = createPool();
        const client = await target.connect();
        const before = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
        const { promise: ended, resolve } = Promise.withResolvers();
        client.once('end', resolve);
        if (${JSON.stringify(state)} === 'idle') client.release();
        const terminated = (await control.query('SELECT pg_terminate_backend($1) AS terminated', [before])).rows[0].terminated;
        if (!terminated) throw new Error('owned backend was not terminated');
        await ended;
        if (${JSON.stringify(state)} === 'checked_out') client.release();
        const after = (await target.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
        console.log(JSON.stringify({ before, after, terminated }));
        await target.end();
        await control.end();
      `;
      const child = Bun.spawn([process.execPath, '--eval', source], {
        env: { ...process.env, DATABASE_URL: database.connectionString },
        signal: AbortSignal.timeout(3_000),
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      if (exitCode !== 0) throw new Error(stderr);
      const result = JSON.parse(stdout) as {
        before: number;
        after: number;
        terminated: boolean;
      };
      expect(result.terminated).toBe(true);
      expect(result.after).not.toBe(result.before);
    });
  }

  it('healthy real DB is ready without checking migrations; rules fail before DB and liveness stays independent', async () => {
    await withApi(pool, async (base, deps) => {
      expect((await fetch(`${base}/readyz`)).status).toBe(200);
      const closed = database.connect();
      await closed.end();
      deps.pool = closed;
      const noDb = await fetch(`${base}/readyz`);
      expect(noDb.status).toBe(503);
      expect(await noDb.json()).toEqual({ status: 'not_ready', reason: 'NOT_READY' });
      deps.timeContext = unavailable;
      const both = await fetch(`${base}/readyz`);
      expect(await both.json()).toEqual({ status: 'not_ready', reason: 'TZDB_UNAVAILABLE' });
      expect((await fetch(`${base}/healthz`)).status).toBe(200);
    });
  });

  it('bad rules do not block frozen approval reads/confirmation, task reads or cancellation confirmations', async () => {
    await withApi(pool, async (base, deps, ownerId) => {
      const seed = await seedApproval(pool, { ownerId });
      const conversationId = await createFixtureConversation(pool, ownerId);
      deps.timeContext = unavailable;
      const detail = await fetch(`${base}/api/v1/approvals/${seed.id}`);
      expect(detail.status).toBe(200);
      const stored = (await detail.json()) as {
        data: { echo_text: string; presentation_hash: string };
      };
      const confirm = await fetch(`${base}/api/v1/approvals/${seed.id}/actions/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          presentation_hash: seed.presentationHash,
          seen_content: stored.data.echo_text,
          idempotency_key: randomUUID(),
        }),
      });
      expect(confirm.status).toBe(200);
      const confirmed = (await confirm.json()) as { data: { task_id: string } };
      const task = await fetch(`${base}/api/v1/tasks/${confirmed.data.task_id}`);
      expect(task.status).toBe(200);
      const cancelApproval = await withTransaction(pool, (client) =>
        createCancelTaskApproval(client, {
          ownerId,
          conversationId,
          targetTaskId: confirmed.data.task_id,
          expectedStateVersion: 1,
          originalText: `取消任务 ${confirmed.data.task_id}`,
          wallTime: '2027-10-17 09:20',
          timezoneId: 'Asia/Shanghai',
          fold: 0,
          offsetSeconds: 28800,
          fireAtUtc: '2027-10-17T01:20:00Z',
          tzdbVersion: '2024a',
        }),
      );
      const cancelDetail = await fetch(`${base}/api/v1/approvals/${cancelApproval.approvalId}`);
      expect(cancelDetail.status).toBe(200);
      const echo = (await cancelDetail.json()) as {
        data: { echo_text: string; presentation_hash: string };
      };
      const cancelled = await fetch(
        `${base}/api/v1/approvals/${cancelApproval.approvalId}/actions/confirm`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            presentation_hash: echo.data.presentation_hash,
            seen_content: echo.data.echo_text,
            idempotency_key: randomUUID(),
          }),
        },
      );
      expect(cancelled.status).toBe(200);
      const { rows } = await pool.query(
        'SELECT t.tzdb_version, t.wall_time, t.fold, t.resolved_utc_offset_seconds, t.fire_at_utc = a.fire_at_utc AS frozen, t.state FROM tasks t JOIN approvals a ON a.id = t.source_approval_id WHERE t.id = $1',
        [confirmed.data.task_id],
      );
      expect(rows[0]).toMatchObject({
        tzdb_version: '2024a',
        wall_time: '2026-10-17 09:20',
        fold: 0,
        resolved_utc_offset_seconds: 28800,
        frozen: true,
        state: 'cancel_pending',
      });
    });
  });
});
