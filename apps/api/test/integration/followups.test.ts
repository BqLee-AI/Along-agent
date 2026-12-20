import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRunDriver } from '../../src/agent/execution/driver/driver.js';
import { finishFollowupGoal } from '../../src/agent/execution/result/followup-goal.js';
import type { HarnessServices } from '../../src/agent/execution/contracts.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { admitDueFollowup } from '../../src/agent/run/event-followup.js';
import { withTransaction } from '../../src/db/transaction.js';
import {
  createContextPolicy,
  insertAttempt,
  insertRun,
} from '../../src/features/conversations/public.js';
import {
  cancelFollowup,
  enqueueDueFollowups,
  listDueFollowupEvents,
  listFollowups,
  processFollowupResults,
  registerFollowupFromSource,
} from '../../src/features/followups/public.js';
import { loadTimeContext } from '../../src/features/time/public.js';
import { runFollowupTick } from '../../src/worker/followups.js';
import {
  configureWorkspaceRegistry,
  readWorkspaceFile,
  type WorkspaceRegistration,
} from '../../src/features/workspaces/public.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { configureTestModel, controlledModelDeps } from '../helpers/model-selection.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;
const timeContext = loadTimeContext('fixture-v1');
const path = 'brief.txt';
const condition = '缺少截止日期';
const model = 'followup-fixture-model';

interface SourceBinding {
  ownerId: string;
  conversationId: string;
  runId: string;
  workspaceId: string;
}

const harness: HarnessServices = {
  maxIterations: 8,
  maxTokens: 8000,
  contextPolicy: createContextPolicy({ completionCap: 512, model }),
  model() {
    throw new Error('the timer and rejected admission must never call the model');
  },
};

maybe('followup scheduling and eligibility against PostgreSQL', () => {
  let database: IntegrationDatabase;
  let root: string;
  const workspaces: WorkspaceRegistration[] = [];

  beforeAll(async () => {
    database = await createIntegrationDatabase();
    root = await mkdtemp(join(tmpdir(), 'along-followup-scheduling-'));
  });
  afterEach(async () => {
    workspaces.length = 0;
    await configureWorkspaceRegistry([]);
  });
  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    await database?.close();
  });

  async function source(ownerId?: string): Promise<SourceBinding> {
    const { pool } = database;
    if (!ownerId) {
      ({ userId: ownerId } = await seedAdmittedSession(pool));
      await configureTestModel(pool, ownerId, model);
      const workspaceRoot = await realpath(await mkdtemp(join(root, 'owner-')));
      await writeFile(join(workspaceRoot, path), 'Private fixture document.');
      workspaces.push({
        workspace_id: `documents-${ownerId}`,
        owner_id: ownerId,
        label: 'Documents',
        root: workspaceRoot,
        readable_paths: [path],
        writable_paths: [],
      });
      await configureWorkspaceRegistry(workspaces);
    }
    const workspaceId = `documents-${ownerId}`;
    const conversationId = await createFixtureConversation(pool, ownerId);
    const result = await startConversationRun(
      controlledModelDeps({ pool, timeContext, harness }),
      ownerId,
      randomUUID(),
      {
        conversation_id: conversationId,
        execution: 'harness',
        authorization_revision: 'delegation/1',
        raw_text: `十秒后复查 ${workspaceId}/${path}，如果${condition}就站内通知我。`,
      },
      randomUUID(),
    );
    return { ownerId, conversationId, runId: result.runId, workspaceId };
  }

  async function registration(
    binding: SourceBinding,
    timing: number | Date = 500,
    windowMs = 60000,
  ) {
    const { pool } = database;
    const dueAt =
      timing instanceof Date
        ? timing
        : (
            await pool.query<{ due: Date }>(
              "SELECT clock_timestamp() + $1 * interval '1 millisecond' AS due",
              [timing],
            )
          ).rows[0]!.due;
    const input = {
      workspaceId: binding.workspaceId,
      path,
      condition,
      dueAt,
      expiresAt: new Date(dueAt.getTime() + windowMs),
    };
    const plan = await withTransaction(pool, (client) =>
      registerFollowupFromSource(client, binding, () => input),
    );
    if (!plan || 'failure' in plan) throw new Error('Fixture registration failed');
    return { plan, input };
  }

  async function reach(at: Date) {
    await database.pool.query(
      'SELECT pg_sleep(GREATEST(0, extract(epoch FROM $1::timestamptz-clock_timestamp())))',
      [at],
    );
  }

  function eventFor(id: string) {
    return database.pool.query<{
      id: string;
      run_id: string | null;
      rejection_reason: string | null;
    }>(
      "SELECT id,run_id,rejection_reason FROM agent_event_inbox WHERE source='followup' AND source_key=$1",
      [id],
    );
  }

  async function resultFixture() {
    const { pool } = database;
    const original = await source();
    const { plan } = await registration(original);
    await reach(plan.dueAt);
    await enqueueDueFollowups(pool);
    const { id: eventId } = (await eventFor(plan.id)).rows[0]!;
    const runId = randomUUID();
    const attemptId = randomUUID();
    const followup = {
      eventId,
      followupId: plan.id,
      workspaceId: original.workspaceId,
      path,
      condition,
    };
    const context = { ...original, runId, attemptId, followup };
    const {
      rows: [target],
    } = await pool.query<{
      bot_id: string;
      input_message_id: string;
      workspace_grant: Parameters<typeof readWorkspaceFile>[1];
    }>('SELECT bot_id,input_message_id,workspace_grant FROM agent_followups WHERE id=$1', [
      plan.id,
    ]);
    await withTransaction(pool, async (client) => {
      await client.query("UPDATE agent_runs SET status='done',ended_at=now() WHERE id=$1", [
        original.runId,
      ]);
      await insertRun(client, {
        ...context,
        agentRevision: 'fixture',
        mode: 'chat',
        execution: 'harness',
        maxIterations: 8,
        maxTokens: 8000,
        allowlist: ['workspace_read'],
        inputMessageId: target!.input_message_id,
        frozenContext: { followup, personalBot: { id: target!.bot_id } },
      });
      await insertAttempt(client, { ...context, attemptNo: 1 });
      await client.query(
        `UPDATE agent_event_inbox SET run_id=$2,handed_off_at=clock_timestamp() WHERE id=$1`,
        [eventId, runId],
      );
    });
    const view = async () =>
      (
        await withTransaction(pool, (client) =>
          listFollowups(client, original.ownerId, original.conversationId),
        )
      )[0]!;

    async function readReceipt(
      kind: 'exact' | 'wrong-path' | 'unreadable' | 'older-attempt' = 'exact',
    ) {
      const grant = target!.workspace_grant;
      const observed = await readWorkspaceFile(original.ownerId, grant, path);
      expect(observed.kind).toBe('read');
      const result =
        kind === 'unreadable'
          ? { kind: 'operation_error', path, reason: 'not_found' }
          : { ...observed, path: kind === 'wrong-path' ? 'different.txt' : path };
      const ref = randomUUID();
      const receiptAttempt = kind === 'older-attempt' ? randomUUID() : attemptId;
      if (kind === 'older-attempt')
        await insertAttempt(pool, {
          ownerId: original.ownerId,
          runId,
          attemptId: receiptAttempt,
          attemptNo: 2,
        });
      await pool.query(
        `INSERT INTO tool_invocations(invocation_id,owner_id,conversation_id,run_id,call_key,
           first_attempt_id,first_request_id,tool_id,args_hash,args_bytes,execution_kind,
           frozen_context,state,outcome_kind,result_version,accepted_result,accepted_attempt_id,
           accepted_request_id,accepted_at)
         VALUES ($1,$2,$3,$4,$1::uuid::text,$5,'fixture','workspace_read',repeat('0',64),0,'read_only',
           $6,'completed','success',1,$7,$5,'fixture',clock_timestamp())`,
        [
          ref,
          original.ownerId,
          original.conversationId,
          runId,
          receiptAttempt,
          { workspaceGrant: grant },
          { status: 'ok', result: { ...result, workspace_id: original.workspaceId } },
        ],
      );
      return ref;
    }

    async function complete(answer: 'condition_met' | 'condition_not_met', ref: string) {
      return withTransaction(pool, async (client) => {
        const goal = await finishFollowupGoal(client, context, followup, {
          status: 'completed',
          answer,
          clarification: null,
          outcomes: [
            { description: 'Private fixture document.', status: 'achieved', receipt_refs: [ref] },
          ],
        });
        await client.query("UPDATE agent_runs SET status='done',ended_at=now() WHERE id=$1", [
          runId,
        ]);
        return goal;
      });
    }
    return { context, view, readReceipt, complete };
  }

  it('commits one owner-visible in-app receipt while a false condition remains silent', async () => {
    const { pool } = database;
    const positive = await resultFixture();
    const negative = await resultFixture();
    const positiveRead = await positive.readReceipt();
    const negativeRead = await negative.readReceipt();
    expect(JSON.stringify(await positive.complete('condition_met', positiveRead))).not.toContain(
      'Private fixture',
    );
    await negative.complete('condition_not_met', negativeRead);
    expect(await positive.view()).toMatchObject({
      outcome: 'condition_met',
      deliveryStatus: 'pending',
      receiptId: null,
    });
    await Promise.all([processFollowupResults(pool), processFollowupResults(pool)]);
    const accepted = await positive.view();
    expect(accepted.outcome).toBe('condition_met');
    expect(accepted.deliveryStatus).toBe('accepted');
    expect(accepted.receiptId).toMatch(/^inapp:/);
    expect(await negative.view()).toMatchObject({
      outcome: 'condition_not_met',
      deliveryStatus: null,
      receiptId: null,
    });
    expect(
      (
        await pool.query(
          `SELECT n.id,n.followup_id,x.read_invocation_id
         FROM agent_followup_notices n JOIN agent_followup_results x USING(followup_id)
        WHERE n.followup_id IN ($1,$2)`,
          [positive.context.followup.followupId, negative.context.followup.followupId],
        )
      ).rows,
    ).toEqual([
      {
        id: accepted.receiptId!.slice('inapp:'.length),
        followup_id: positive.context.followup.followupId,
        read_invocation_id: positiveRead,
      },
    ]);
    await pool.query(
      "UPDATE agent_followup_results SET delivery_status='unknown' WHERE followup_id=$1",
      [accepted.id],
    );
    await processFollowupResults(pool);
    expect(await positive.view()).toEqual(accepted);
    expect(
      (
        await pool.query(
          'SELECT delivery_status FROM agent_followup_results WHERE followup_id=$1',
          [accepted.id],
        )
      ).rows,
    ).toEqual([{ delivery_status: 'accepted' }]);
  });

  it('refuses foreign and failed read receipts and records a bare terminal run as failed', async () => {
    const { pool } = database;
    const fixture = await resultFixture();
    const other = await resultFixture();
    for (const ref of [
      randomUUID(),
      await fixture.readReceipt('unreadable'),
      await fixture.readReceipt('wrong-path'),
      await fixture.readReceipt('older-attempt'),
      await other.readReceipt(),
    ])
      await expect(fixture.complete('condition_not_met', ref)).rejects.toMatchObject({
        errorCode: 'STATE_CONFLICT',
      });

    await pool.query("UPDATE agent_runs SET status='failed',ended_at=now() WHERE id=$1", [
      fixture.context.runId,
    ]);
    await processFollowupResults(pool);
    expect(await fixture.view()).toMatchObject({
      outcome: 'failed',
      reason: 'run_failed',
      deliveryStatus: null,
      receiptId: null,
    });
  });

  it('retains unknown without intake and rechecks document authority before accepting pending delivery', async () => {
    const { pool } = database;
    const unknown = await resultFixture();
    const revoked = await resultFixture();
    const beforeJudgment = await resultFixture();
    const revokedRead = await beforeJudgment.readReceipt();
    await unknown.complete('condition_met', await unknown.readReceipt());
    await revoked.complete('condition_met', await revoked.readReceipt());
    await pool.query(
      "UPDATE agent_followup_results SET delivery_status='unknown' WHERE followup_id=$1",
      [unknown.context.followup.followupId],
    );
    await configureWorkspaceRegistry([]);
    expect(await beforeJudgment.complete('condition_met', revokedRead)).toMatchObject({
      status: 'blocked',
      answer: 'needs_input',
    });
    expect(await beforeJudgment.view()).toMatchObject({
      outcome: 'needs_input',
      reason: 'document_scope_revoked',
      deliveryStatus: null,
      receiptId: null,
    });
    await processFollowupResults(pool);
    expect(await unknown.view()).toMatchObject({
      outcome: 'condition_met',
      deliveryStatus: 'unknown',
      receiptId: null,
    });
    expect(await revoked.view()).toMatchObject({
      outcome: 'condition_met',
      reason: 'delivery_authority_revoked',
      deliveryStatus: null,
      receiptId: null,
    });
    expect(
      (
        await pool.query('SELECT 1 FROM agent_followup_notices WHERE followup_id IN ($1,$2)', [
          unknown.context.followup.followupId,
          revoked.context.followup.followupId,
        ])
      ).rows,
    ).toEqual([]);
  });

  it('publishes a registered plan once across two independent scheduler processes', async () => {
    const { pool } = database;
    const binding = await source();
    const { plan, input } = await registration(binding, 1000);
    expect((await eventFor(plan.id)).rows).toEqual([]);
    expect(
      await withTransaction(pool, (client) =>
        registerFollowupFromSource(client, binding, () => input),
      ),
    ).toEqual(plan);
    await expect(
      withTransaction(pool, (client) =>
        registerFollowupFromSource(client, binding, () => ({
          ...input,
          expiresAt: new Date(input.expiresAt.getTime() + 1000),
        })),
      ),
    ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
    await expect(
      withTransaction(pool, (client) =>
        registerFollowupFromSource(client, binding, () => ({
          ...input,
          condition: '模型附加的条件',
        })),
      ),
    ).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });

    await reach(plan.dueAt);
    const worker = fileURLToPath(new URL('./fixtures/followup-enqueue.ts', import.meta.url));
    const scan = () =>
      Bun.spawn([process.execPath, '--no-env-file', worker], {
        env: { ...process.env, FOLLOWUP_TEST_CONNECTION: database.connectionString },
        stdout: 'ignore',
        stderr: 'inherit',
      }).exited;
    expect(await Promise.all([scan(), scan()])).toEqual([0, 0]);
    const events = (await eventFor(plan.id)).rows;
    expect(events).toEqual([{ id: expect.any(String), run_id: null, rejection_reason: null }]);
    expect(
      await withTransaction(pool, (client) =>
        listFollowups(client, binding.ownerId, binding.conversationId),
      ),
    ).toEqual([
      {
        ...plan,
        path,
        condition,
        status: 'queued',
        reason: null,
        runId: null,
        outcome: null,
        deliveryStatus: null,
        receiptId: null,
      },
    ]);
    await withTransaction(pool, (client) =>
      cancelFollowup(client, binding.ownerId, binding.conversationId, plan.id),
    );
    expect(await listDueFollowupEvents(pool, 10)).not.toContain(events[0]!.id);
  });

  it('rolls back the due transition when the inbox insert fails', async () => {
    const { pool } = database;
    const binding = await source();
    const { plan } = await registration(binding);
    // Force the unique index to reject the insert. The scheduler must retain the
    // original schedule so it can publish after the fault is removed.
    await pool.query(
      `INSERT INTO agent_event_inbox(owner_id,conversation_id,source,source_key,payload_hash)
       VALUES ($1,$2,'followup',$3,repeat('0',64))`,
      [binding.ownerId, binding.conversationId, plan.id],
    );
    await reach(plan.dueAt);
    try {
      await expect(enqueueDueFollowups(pool)).rejects.toMatchObject({ code: '23505' });
      expect(
        await withTransaction(pool, (client) =>
          listFollowups(client, binding.ownerId, binding.conversationId),
        ),
      ).toEqual([
        {
          ...plan,
          path,
          condition,
          status: 'scheduled',
          reason: null,
          runId: null,
          outcome: null,
          deliveryStatus: null,
          receiptId: null,
        },
      ]);
    } finally {
      await pool.query("DELETE FROM agent_event_inbox WHERE source='followup' AND source_key=$1", [
        plan.id,
      ]);
    }
    await enqueueDueFollowups(pool);
    expect((await eventFor(plan.id)).rows).toHaveLength(1);
    await withTransaction(pool, (client) =>
      cancelFollowup(client, binding.ownerId, binding.conversationId, plan.id),
    );
  });

  it('skips running and paused conversations while another conversation remains eligible', async () => {
    const { pool } = database;
    const first = await source();
    const second = await source(first.ownerId);
    const a = (await registration(first)).plan;
    const b = (await registration(second)).plan;
    await reach(b.dueAt);
    await enqueueDueFollowups(pool);
    const aEvent = (await eventFor(a.id)).rows[0]!;
    const bEvent = (await eventFor(b.id)).rows[0]!;
    await pool.query("UPDATE agent_runs SET status='done' WHERE id=$1", [second.runId]);
    expect(await listDueFollowupEvents(pool, 1)).toEqual([bEvent.id]);
    await pool.query("UPDATE agent_runs SET status='paused' WHERE id=$1", [first.runId]);
    expect(await listDueFollowupEvents(pool, 1)).toEqual([bEvent.id]);
    await pool.query("UPDATE agent_runs SET status='done' WHERE id=$1", [first.runId]);
    expect(await listDueFollowupEvents(pool, 10)).toEqual(
      expect.arrayContaining([aEvent.id, bEvent.id]),
    );
    for (const [binding, plan] of [
      [first, a],
      [second, b],
    ] as const) {
      await withTransaction(pool, (client) =>
        cancelFollowup(client, binding.ownerId, binding.conversationId, plan.id),
      );
    }
  });

  it('keeps cancellation and expiry durable and conceals another owner’s followup', async () => {
    const { pool } = database;
    const binding = await source();
    const { userId: other } = await seedAdmittedSession(pool);
    const cancelled = (await registration(binding)).plan;
    const expiry = await source(binding.ownerId);
    const expired = (await registration(expiry, 250, 25)).plan;
    await expect(
      withTransaction(pool, (client) =>
        cancelFollowup(client, other, binding.conversationId, cancelled.id),
      ),
    ).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
    expect(
      await withTransaction(pool, (client) => listFollowups(client, other, binding.conversationId)),
    ).toEqual([]);
    expect(
      await withTransaction(pool, (client) =>
        cancelFollowup(client, binding.ownerId, binding.conversationId, cancelled.id),
      ),
    ).toMatchObject({ status: 'cancelled', reason: 'cancelled_by_owner' });
    await reach(cancelled.dueAt > expired.expiresAt ? cancelled.dueAt : expired.expiresAt);
    await enqueueDueFollowups(pool);
    expect((await eventFor(cancelled.id)).rows).toEqual([]);
    expect((await eventFor(expired.id)).rows).toEqual([]);
    expect(
      await withTransaction(pool, (client) =>
        listFollowups(client, expiry.ownerId, expiry.conversationId),
      ),
    ).toEqual([
      {
        ...expired,
        path,
        condition,
        status: 'expired',
        reason: 'window_expired',
        runId: null,
        outcome: null,
        deliveryStatus: null,
        receiptId: null,
      },
    ]);
  });

  it('admits the next conversation in the same tick when an earlier model is unavailable', async () => {
    const { pool } = database;
    const unavailable = await source();
    const available = await source();
    const first = (await registration(unavailable)).plan;
    const second = (await registration(available)).plan;
    await pool.query("UPDATE agent_runs SET status='done' WHERE id IN ($1,$2)", [
      unavailable.runId,
      available.runId,
    ]);
    await pool.query('UPDATE model_providers SET enabled=false WHERE owner_id=$1', [
      unavailable.ownerId,
    ]);
    await reach(second.dueAt);
    const driver = createRunDriver(pool);
    try {
      await runFollowupTick(controlledModelDeps({ pool, timeContext, harness, runDriver: driver }));
      expect((await eventFor(first.id)).rows[0]).toMatchObject({
        rejection_reason: 'model_unavailable',
        run_id: null,
      });
      expect((await eventFor(second.id)).rows[0]?.run_id).toEqual(expect.any(String));
    } finally {
      await driver.shutdown();
    }
  });

  it('rechecks the owner cap if chat takes the last slot after followup selection', async () => {
    const { pool } = database;
    const binding = await source();
    const { plan } = await registration(binding);
    await pool.query("UPDATE agent_runs SET status='done' WHERE id=$1", [binding.runId]);
    await reach(plan.dueAt);
    await enqueueDueFollowups(pool);
    const event = (await eventFor(plan.id)).rows[0]!;
    const driver = createRunDriver(pool, { orphanScan: false });
    const previousLimit = process.env.MAX_CONCURRENT_RUNS_PER_OWNER;
    process.env.MAX_CONCURRENT_RUNS_PER_OWNER = '2';
    try {
      expect(await listDueFollowupEvents(pool, 16)).toContain(event.id);
      const first = await source(binding.ownerId);
      await source(binding.ownerId);
      const deps = controlledModelDeps({ pool, timeContext, harness, runDriver: driver });
      await expect(admitDueFollowup(deps, event.id)).rejects.toMatchObject({
        code: 429,
        errorCode: 'BUDGET_EXCEEDED',
        details: { reason: 'OWNER_CONCURRENT_RUN_LIMIT' },
      });
      expect(await listDueFollowupEvents(pool, 16)).not.toContain(event.id);
      const previous = process.env.BILLING_ENABLED;
      process.env.BILLING_ENABLED = 'true';
      try {
        expect(await listDueFollowupEvents(pool, 16)).not.toContain(event.id);
        await pool.query(
          `INSERT INTO account_subscriptions(owner_id,plan_code,billing_status) VALUES($1,'pro','active')`,
          [binding.ownerId],
        );
        expect(await listDueFollowupEvents(pool, 16)).toContain(event.id);
        await pool.query(
          `UPDATE account_subscriptions SET billing_status='past_due',grace_until=now() WHERE owner_id=$1`,
          [binding.ownerId],
        );
        expect(await listDueFollowupEvents(pool, 16)).not.toContain(event.id);
        await pool.query(
          `INSERT INTO account_entitlement_overrides(id,owner_id,overrides,reason)
          VALUES(gen_random_uuid(),$1,'{"maxConcurrentRuns":null}','unlimited')`,
          [binding.ownerId],
        );
        expect(await listDueFollowupEvents(pool, 16)).toContain(event.id);
      } finally {
        if (previous === undefined) delete process.env.BILLING_ENABLED;
        else process.env.BILLING_ENABLED = previous;
      }
      expect((await eventFor(plan.id)).rows[0]).toMatchObject({
        run_id: null,
        rejection_reason: null,
      });
      await pool.query("UPDATE agent_runs SET status='done' WHERE id=$1", [first.runId]);
      expect(await listDueFollowupEvents(pool, 16)).toContain(event.id);
      await withTransaction(pool, (client) =>
        cancelFollowup(client, binding.ownerId, binding.conversationId, plan.id),
      );
    } finally {
      if (previousLimit === undefined) delete process.env.MAX_CONCURRENT_RUNS_PER_OWNER;
      else process.env.MAX_CONCURRENT_RUNS_PER_OWNER = previousLimit;
      await driver.shutdown();
    }
  });

  it('fills available capacity in one due burst, reports a failed admission, and leaves excess queued', async () => {
    const { pool } = database;
    const first = await source();
    const bindings = [first];
    // Exercise the process-wide driver capacity independently of the per-account cap.
    for (let index = 1; index < 4; index++) bindings.push(await source());
    const {
      rows: [clock],
    } = await pool.query<{ due: Date }>("SELECT clock_timestamp() + interval '2 seconds' AS due");
    const due = clock!.due;
    const plans = await Promise.all(bindings.map((binding) => registration(binding, due)));
    await pool.query("UPDATE agent_runs SET status='done' WHERE id=ANY($1::uuid[])", [
      bindings.map(({ runId }) => runId),
    ]);
    await reach(due);
    await enqueueDueFollowups(pool);
    const events = new Set(
      await Promise.all(plans.map(async ({ plan }) => (await eventFor(plan.id)).rows[0]!.id)),
    );
    const order = (await listDueFollowupEvents(pool, 16)).filter((eventId) => events.has(eventId));
    expect(order).toHaveLength(4);
    await pool.query(`CREATE FUNCTION fail_burst_handoff() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'injected admission failure'; END $$;
      CREATE TRIGGER fail_burst_handoff BEFORE UPDATE ON agent_event_inbox
      FOR EACH ROW WHEN (OLD.id='${order[1]}' AND NEW.run_id IS NOT NULL)
      EXECUTE FUNCTION fail_burst_handoff()`);
    const driver = createRunDriver(pool);
    const hold = Promise.withResolvers<void>();
    const deps = controlledModelDeps({
      pool,
      timeContext,
      harness,
      runDriver: driver,
      async runHarness() {
        await hold.promise;
        throw new Error('end controlled execution');
      },
    });
    const errors: unknown[] = [];
    const reportError = (error: unknown) => errors.push(error);
    const handoffs = async () =>
      (
        await pool.query<{ run_id: string | null; rejection_reason: string | null }>(
          `SELECT run_id,rejection_reason FROM agent_event_inbox WHERE id=ANY($1::uuid[])
           ORDER BY array_position($1::uuid[],id)`,
          [order],
        )
      ).rows;
    const pending = { run_id: null, rejection_reason: null };
    const started = { run_id: expect.any(String), rejection_reason: null };
    try {
      const reservation = await driver.acquire(randomUUID());
      await driver.acquire(randomUUID());
      await runFollowupTick(deps, reportError);
      expect(await handoffs()).toEqual([started, pending, started, pending]);
      expect(errors).toEqual([
        expect.objectContaining({
          message: `follow-up event ${order[1]} admission failed`,
          cause: expect.objectContaining({ message: 'injected admission failure' }),
        }),
      ]);
      await expect(driver.acquire(randomUUID())).rejects.toMatchObject({
        errorCode: 'STATE_CONFLICT',
      });

      await pool.query('ALTER TABLE agent_event_inbox DISABLE TRIGGER fail_burst_handoff');
      await driver.release(reservation);
      await runFollowupTick(deps, reportError);
      expect(await handoffs()).toEqual([started, started, started, pending]);
      expect(errors).toHaveLength(1);
    } finally {
      hold.resolve();
      await driver.shutdown();
      await pool.query(
        'DROP TRIGGER fail_burst_handoff ON agent_event_inbox; DROP FUNCTION fail_burst_handoff()',
      );
    }
  });

  it('records live owner and document revocation without creating a background Run', async () => {
    const { pool } = database;
    const removeDocument = await source();
    const disableOwner = await source();
    const docPlan = (await registration(removeDocument)).plan;
    const ownerPlan = (await registration(disableOwner)).plan;
    await pool.query("UPDATE agent_runs SET status='done' WHERE id IN ($1,$2)", [
      removeDocument.runId,
      disableOwner.runId,
    ]);
    await reach(ownerPlan.dueAt);
    await enqueueDueFollowups(pool);
    await configureWorkspaceRegistry([]);
    await pool.query("UPDATE users SET status='disabled' WHERE id=$1", [disableOwner.ownerId]);

    const driver = createRunDriver(pool);
    const deps = controlledModelDeps({ pool, timeContext, harness, runDriver: driver });
    try {
      for (const [plan, reason] of [
        [docPlan, 'document_scope_revoked'],
        [ownerPlan, 'owner_revoked'],
      ] as const) {
        const event = (await eventFor(plan.id)).rows[0]!;
        expect(await admitDueFollowup(deps, event.id)).toEqual({ kind: 'rejected' });
        expect(await admitDueFollowup(deps, event.id)).toEqual({ kind: 'rejected' });
        expect((await eventFor(plan.id)).rows).toEqual([
          { id: event.id, run_id: null, rejection_reason: reason },
        ]);
        expect(await listDueFollowupEvents(pool, 10)).not.toContain(event.id);
      }
      expect(
        await withTransaction(pool, (client) =>
          listFollowups(client, removeDocument.ownerId, removeDocument.conversationId),
        ),
      ).toEqual([
        {
          ...docPlan,
          path,
          condition,
          status: 'rejected',
          reason: 'document_scope_revoked',
          runId: null,
          outcome: 'needs_input',
          deliveryStatus: null,
          receiptId: null,
        },
      ]);
    } finally {
      await driver.shutdown();
    }
  });
});
