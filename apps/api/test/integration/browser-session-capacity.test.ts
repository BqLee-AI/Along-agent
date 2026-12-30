import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withOwnerTransaction } from '../../src/db/transaction.js';
import {
  claimBrowserAction,
  type BrowserActionClaim,
} from '../../src/features/conversations/public.js';
import { seedHarnessRunWithInvocations } from '../helpers/channels-fixture.js';
import { createIntegrationDatabase, seedApproval } from './setup.js';

interface BrowserRun {
  ownerId: string;
  runId: string;
  conversationId: string;
  attemptId: string;
  invocationId: string;
}

async function seedBrowserInvocation(pool: Pool, run: Omit<BrowserRun, 'invocationId'>) {
  const invocationId = randomUUID();
  await pool.query(
    `INSERT INTO tool_invocations(invocation_id, owner_id, conversation_id, run_id,
       call_key, first_attempt_id, first_request_id, tool_id, args_hash, args_bytes,
       execution_kind, frozen_context)
     VALUES ($1,$2,$3,$4,$1::uuid::text,$5,'browser-capacity','browser_use',repeat('0',64),2,
       'non_transactional','{}')`,
    [invocationId, run.ownerId, run.conversationId, run.runId, run.attemptId],
  );
  return invocationId;
}

async function seedBrowserRun(pool: Pool, ownerId: string): Promise<BrowserRun> {
  const { runId, conversationId, attemptId } = await seedHarnessRunWithInvocations(pool, ownerId, {
    insertAttempt: true,
  });
  const run = { ownerId, runId, conversationId, attemptId };
  return { ...run, invocationId: await seedBrowserInvocation(pool, run) };
}

async function suspendForApproval(client: PoolClient, run: BrowserRun, approvalId: string) {
  const invocationId = randomUUID();
  await client.query(
    `INSERT INTO tool_invocations(invocation_id, owner_id, conversation_id, run_id,
       call_key, first_attempt_id, first_request_id, tool_id, args_hash, args_bytes,
       execution_kind, frozen_context, state, outcome_kind, result_version, approval_id,
       accepted_result, accepted_attempt_id, accepted_request_id, accepted_at)
     VALUES ($1,$2,$3,$4,'approval',$5,'approval','propose_task',repeat('0',64),2,
       'local','{}','completed','approval_pending',1,$6,$7,$5,'approval',now())`,
    [
      invocationId,
      run.ownerId,
      run.conversationId,
      run.runId,
      run.attemptId,
      approvalId,
      { status: 'ok', result: { kind: 'approval', approval: { approvalId } } },
    ],
  );
  const checkpointId = randomUUID();
  await client.query(
    `INSERT INTO run_checkpoints(id, owner_id, attempt_id, seq, kind, payload, stream_protocol_version)
     VALUES ($1,$2,$3,1,'harness_snapshot',$4,'harness/v2')`,
    [
      checkpointId,
      run.ownerId,
      run.attemptId,
      { version: 2, waiting: { invocation_id: invocationId, approval_id: approvalId } },
    ],
  );
  await client.query(
    `UPDATE agent_runs SET status='suspended_approval', waiting_checkpoint_id=$2,
       waiting_invocation_id=$3, waiting_approval_id=$4 WHERE id=$1`,
    [run.runId, checkpointId, invocationId, approvalId],
  );
}

async function assertConcurrentStarts(
  pool: Pool,
  first: BrowserRun,
  second: BrowserRun,
  other: BrowserRun,
  control: string,
) {
  let pending: Promise<BrowserActionClaim> | undefined;
  let settled = false;
  try {
    await withOwnerTransaction(pool, first.ownerId, async (winner) => {
      expect(await claimBrowserAction(winner, first, true)).toBe('claimed');
      // Both must commit while the first transaction still holds its owner lock.
      await withOwnerTransaction(pool, other.ownerId, async (client) => {
        await client.query("SET LOCAL lock_timeout = '3s'");
        expect(await claimBrowserAction(client, other, true)).toBe('claimed');
      });
      await withOwnerTransaction(pool, second.ownerId, async (client) => {
        await client.query("SET LOCAL lock_timeout = '3s'");
        expect(await claimBrowserAction(client, { ...second, invocationId: control }, false)).toBe(
          'claimed',
        );
      });

      let contenderPid: number | undefined;
      pending = withOwnerTransaction(pool, second.ownerId, async (contender) => {
        await contender.query("SET LOCAL lock_timeout = '3s'");
        const { rows } = await contender.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        contenderPid = rows[0]!.pid;
        return claimBrowserAction(contender, second, true);
      });
      const markSettled = () => {
        settled = true;
      };
      void pending.then(markSettled, markSettled);
      let blocked = false;
      for (let i = 0; i < 200 && !settled; i++) {
        if (contenderPid !== undefined) {
          const { rows } = await winner.query<{ blocked: boolean }>(
            'SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked',
            [contenderPid],
          );
          if (rows[0]!.blocked) {
            blocked = true;
            break;
          }
        }
        // Back off only while waiting for PostgreSQL to report the real blocker.
        await winner.query('SELECT pg_sleep(0.01)');
      }
      // Without the owner lock the contender gets 'claimed' before the winner commits.
      if (settled) expect(await pending).toBe('busy');
      expect(blocked).toBe(true);
    });
    expect(await pending).toBe('busy');
  } finally {
    // The winner has committed or rolled back, so the waiter can always drain.
    await pending?.catch(() => {});
  }
}

test('concurrent starts share one owner slot across workers; other owners, controls and terminal runs do not consume it', async () => {
  const db = await createIntegrationDatabase();
  const savedLimit = process.env.BROWSER_MAX_SESSIONS_PER_OWNER;
  delete process.env.BROWSER_MAX_SESSIONS_PER_OWNER;
  try {
    const ownerId = randomUUID();
    const otherOwnerId = randomUUID();
    await db.pool.query(
      `INSERT INTO users(id, auth_email) VALUES ($1,$1::uuid::text || '@local.invalid'),
         ($2,$2::uuid::text || '@local.invalid')`,
      [ownerId, otherOwnerId],
    );
    const first = await seedBrowserRun(db.pool, ownerId);
    const second = await seedBrowserRun(db.pool, ownerId);
    const other = await seedBrowserRun(db.pool, otherOwnerId);
    const control = await seedBrowserInvocation(db.pool, second);
    const approval = await seedApproval(db.pool, { ownerId });

    await assertConcurrentStarts(db.pool, first, second, other, control);
    await withOwnerTransaction(db.pool, ownerId, async (client) => {
      const { rows } = await client.query(
        'SELECT starts_session FROM browser_use_actions WHERE invocation_id=$1',
        [control],
      );
      expect(rows).toEqual([{ starts_session: false }]);
      await client.query("UPDATE agent_runs SET status='paused' WHERE id=$1", [first.runId]);
      expect(await claimBrowserAction(client, second, true)).toBe('busy');
      await suspendForApproval(client, first, approval.id);
      expect(await claimBrowserAction(client, second, true)).toBe('busy');

      await client.query('SAVEPOINT larger_limit');
      process.env.BROWSER_MAX_SESSIONS_PER_OWNER = '2';
      expect(await claimBrowserAction(client, second, true)).toBe('claimed');
      await client.query('ROLLBACK TO SAVEPOINT larger_limit');
      delete process.env.BROWSER_MAX_SESSIONS_PER_OWNER;

      await client.query(
        `UPDATE agent_runs SET status='done', ended_at=now(), waiting_checkpoint_id=NULL,
           waiting_invocation_id=NULL, waiting_approval_id=NULL WHERE id=$1`,
        [first.runId],
      );
      expect(await claimBrowserAction(client, second, true)).toBe('claimed');
    });
  } finally {
    if (savedLimit === undefined) delete process.env.BROWSER_MAX_SESSIONS_PER_OWNER;
    else process.env.BROWSER_MAX_SESSIONS_PER_OWNER = savedLimit;
    await db.close();
  }
});
