import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import {
  createExecutorIdentity,
  createExternalActionApprovalProjection,
  executeExternalAction,
} from '../../src/features/approvals/public.js';
import { withOwnerTransaction } from '../../src/db/transaction.js';
import { createApp } from '../../src/http/app.js';
import {
  createExternalAction,
  decideExternalAction,
} from '../../src/features/approvals/external-actions/service.js';
import { readExternalAction } from '../../src/features/approvals/external-actions/projection.js';
import { lockOwner } from '../../src/features/model-providers/public.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import {
  fixtureAuthority,
  seedExternalActionSource,
  emailAction,
} from '../helpers/external-action-fixture.js';
import { createIntegrationDatabase, type IntegrationDatabase } from './setup.js';
import {
  ExternalActionApprovalDetailSchema,
  ExternalActionOperationReceiptSchema,
  type ExternalActionApprovalDetail,
} from '@along/contracts';
import { z } from 'zod';

let db: IntegrationDatabase;
beforeAll(async () => {
  db = await createIntegrationDatabase();
}, 30000);
afterAll(async () => {
  await db?.close();
});

test('app and worker runtime roles complete their own transitions without cross-owner access', async () => {
  const bootstrap = await readFile(
    new URL('../../../../infra/db/init-roles.sql', import.meta.url),
    'utf8',
  );
  // Validate init-roles.sql inside a rolled-back transaction so we never mutate
  // cluster-global role definitions on a shared Postgres server.
  const roleCheck = await db.pool.connect();
  try {
    await roleCheck.query('BEGIN');
    await roleCheck.query(bootstrap);
    await roleCheck.query('ROLLBACK');
  } catch (error) {
    await roleCheck.query('ROLLBACK');
    throw error;
  } finally {
    roleCheck.release();
  }
  const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
  const appLoginRole = `along_test_app_${suffix}`;
  const workerLoginRole = `along_test_worker_${suffix}`;
  const password = `pw_${randomUUID().replaceAll('-', '')}`;
  const makeRolePool = (loginRole: string) => {
    const url = new URL(db.connectionString);
    url.username = loginRole;
    url.password = password;
    return new Pool({ connectionString: url.toString(), max: 2 });
  };
  const scopedBootstrap = bootstrap
    .replaceAll('along_app', appLoginRole)
    .replaceAll('along_worker', workerLoginRole);
  await db.pool.query(scopedBootstrap);
  await db.pool.query(`ALTER ROLE "${appLoginRole}" PASSWORD '${password}'`);
  await db.pool.query(`ALTER ROLE "${workerLoginRole}" PASSWORD '${password}'`);
  const appPool = makeRolePool(appLoginRole);
  const workerPool = makeRolePool(workerLoginRole);
  try {
    const { config } = fixtureAuthority();
    const { ownerId, session, input } = await seedExternalActionSource(db.pool);
    const viewer = { ownerId, sessionId: session!.sessionId };
    const appDeps = { pool: appPool, config },
      workerDeps = { pool: workerPool, config };
    expect((await appPool.query('SELECT current_user AS role')).rows[0].role).toBe(appLoginRole);
    expect((await workerPool.query('SELECT current_user AS role')).rows[0].role).toBe(
      workerLoginRole,
    );
    const ref = await withOwnerTransaction(appPool, ownerId, (client) =>
      createExternalAction(client, config, ownerId, input),
    );
    const detail = await readExternalAction(appDeps, viewer, ref.approval_id);
    await decideExternalAction(appDeps, viewer, ref.approval_id, {
      action: 'confirm',
      body: {
        idempotency_key: randomUUID(),
        presentation_hash: detail.presentation_hash!,
        seen_content: detail.preview!.body,
      },
    });
    const identity = await createExecutorIdentity();
    expect(
      await executeExternalAction(
        { pool: workerPool, config: {} },
        identity,
        ownerId,
        ref.approval_id,
      ),
    ).toBe(false);
    expect(
      (await readExternalAction(appDeps, viewer, ref.approval_id)).effect.permit_id,
    ).toBeNull();
    const other = await seedExternalActionSource(db.pool);
    expect(await executeExternalAction(workerDeps, identity, other.ownerId, ref.approval_id)).toBe(
      false,
    );
    // Explicit test capability throws before supplying a trustworthy outcome.
    // The worker must conservatively persist unknown, not invent a receipt.
    expect(await executeExternalAction(workerDeps, identity, ownerId, ref.approval_id)).toBe(true);
    expect(await readExternalAction(appDeps, viewer, ref.approval_id)).toMatchObject({
      state: 'approved',
      effect: { status: 'unknown', permit_id: expect.any(String), upstream_receipt_id: null },
    });
    expect(await executeExternalAction(workerDeps, identity, ownerId, ref.approval_id)).toBe(false);
  } finally {
    await Promise.all([appPool.end(), workerPool.end()]);
    // Drop owned privileges/default-privilege entries in this DB so DROP ROLE succeeds cleanly.
    await db.pool.query(`DROP OWNED BY "${appLoginRole}", "${workerLoginRole}"`);
    await db.pool.query(`DROP ROLE IF EXISTS "${appLoginRole}"`);
    await db.pool.query(`DROP ROLE IF EXISTS "${workerLoginRole}"`);
  }
});

test('authorization revocation during preparation wins before permit; no write starts', async () => {
  const { config } = fixtureAuthority();
  const { ownerId, session, input } = await seedExternalActionSource(db.pool);
  const runId = input.source.kind === 'standing' ? input.source.run_id : null;
  // Tie local authorization to a real PG revision row instead of a single boolean closure.
  const dbLocal = async (client: import('pg').PoolClient) => {
    const { rows } = await client.query<{ rev: string | null }>(
      `SELECT t.authority->>'revision' AS rev
         FROM standing_task_runs r
         JOIN standing_tasks t ON t.owner_id=r.owner_id AND t.id=r.standing_task_id
        WHERE r.owner_id=$1 AND r.id=$2`,
      [ownerId, runId],
    );
    return rows[0]?.rev === 'v1';
  };
  await withOwnerTransaction(db.pool, ownerId, async (client) => {
    await client.query(
      `UPDATE standing_tasks t SET authority='{"revision":"v1"}'::jsonb
         FROM standing_task_runs r
        WHERE t.owner_id=r.owner_id AND t.id=r.standing_task_id AND r.owner_id=$1 AND r.id=$2`,
      [ownerId, runId],
    );
  });
  config.source!.lockLocal = dbLocal;
  config.targets!.email_send!.authority.lockLocal = dbLocal;
  const deps = { pool: db.pool, config };
  const viewer = { ownerId, sessionId: session!.sessionId };
  const ref = await withOwnerTransaction(db.pool, ownerId, (client) =>
    createExternalAction(client, config, ownerId, input),
  );
  const detail = await readExternalAction(deps, viewer, ref.approval_id);
  await decideExternalAction(deps, viewer, ref.approval_id, {
    action: 'confirm',
    body: {
      idempotency_key: randomUUID(),
      presentation_hash: detail.presentation_hash!,
      seen_content: detail.preview!.body,
    },
  });
  const preparing = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  let writes = 0;
  config.targets!.email_send!.executor.prepare = async () => {
    preparing.resolve();
    await resume.promise;
    return null;
  };
  config.targets!.email_send!.executor.executeOnce = () => {
    writes++;
    throw new Error('unexpected write');
  };
  const running = executeExternalAction(
    deps,
    await createExecutorIdentity(),
    ownerId,
    ref.approval_id,
  );
  try {
    await preparing.promise;
    await withOwnerTransaction(db.pool, ownerId, async (client) => {
      await client.query("SET LOCAL lock_timeout='1s'");
      await lockOwner(client, ownerId);
      await client.query(
        `UPDATE standing_tasks t SET authority='{"revision":"revoked"}'::jsonb
           FROM standing_task_runs r
          WHERE t.owner_id=r.owner_id AND t.id=r.standing_task_id AND r.owner_id=$1 AND r.id=$2`,
        [ownerId, runId],
      );
    });
  } finally {
    resume.resolve();
    await running;
  }
  expect(await running).toBe(false);
  expect(writes).toBe(0);
  expect(await readExternalAction(deps, viewer, ref.approval_id)).toMatchObject({
    state: 'approved',
    preview: null,
    effect: { status: 'not_started', permit_id: null },
  });
});

test('runtime FOR NO KEY UPDATE waiting on lockOwner does not deadlock with web revise inserting FK successor', async () => {
  const { config } = fixtureAuthority();
  const fixture = await seedExternalActionSource(db.pool);
  const { ownerId, session } = fixture;
  const conversationId = randomUUID();
  const runId = randomUUID();
  const invocationId = randomUUID();
  const messageId = randomUUID();
  const attemptId = randomUUID();
  await withOwnerTransaction(db.pool, ownerId, async (client) => {
    await createFixtureConversation(client, ownerId, { id: conversationId, title: 'Lock test' });
    await client.query(
      `INSERT INTO messages(id,owner_id,conversation_id,role,content,created_at) VALUES($1,$2,$3,'user','hi',clock_timestamp())`,
      [messageId, ownerId, conversationId],
    );
    await client.query(
      `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,status,budget_max_iterations,budget_max_tokens,input_message_id,created_at)
       VALUES($1,$2,$3,'test-v1','chat','running',4,1000,$4,clock_timestamp())`,
      [runId, ownerId, conversationId, messageId],
    );
    await client.query(
      `INSERT INTO tool_invocations(invocation_id,owner_id,conversation_id,run_id,call_key,first_attempt_id,first_request_id,tool_id,args_hash,args_bytes,execution_kind,frozen_context,state)
       VALUES($1,$2,$3,$4,'harness/1',$5,'lock-test','email_send',$6,2,'non_transactional','{"confirmedTimezone":null,"anchorReceivedAtUtc":"2026-01-01T00:00:00Z","receivedAtUtc":"2026-01-01T00:00:00Z","foldChoice":"none","rulesetId":"r1","tzdbVersion":"v1","aliasVersion":"v1","available":true}'::jsonb,'reserved')`,
      [invocationId, ownerId, conversationId, runId, attemptId, 'a'.repeat(64)],
    );
  });
  const ref = await withOwnerTransaction(db.pool, ownerId, (client) =>
    createExternalAction(client, config, ownerId, {
      ...fixture.input,
      source: { kind: 'conversation', invocation_id: invocationId },
    }),
  );
  const viewer = { ownerId, sessionId: session!.sessionId };
  const deps = { pool: db.pool, config };
  const detail = await readExternalAction(deps, viewer, ref.approval_id);

  const runtimeConn = await db.pool.connect();
  const webConn = await db.pool.connect();
  let runtimeLockOwner: Promise<unknown> | undefined;
  try {
    await runtimeConn.query('BEGIN');
    await webConn.query('BEGIN');
    await runtimeConn.query("SET LOCAL lock_timeout='3s'");
    await webConn.query("SET LOCAL lock_timeout='3s'");
    await runtimeConn.query("SET LOCAL deadlock_timeout='100ms'");
    await webConn.query("SET LOCAL deadlock_timeout='100ms'");

    // Runtime holds FOR NO KEY UPDATE on tool_invocations (matching binding.ts).
    await runtimeConn.query(
      'SELECT invocation_id FROM tool_invocations WHERE invocation_id=$1 AND owner_id=$2 FOR NO KEY UPDATE',
      [invocationId, ownerId],
    );
    // Web holds lockOwner.
    await lockOwner(webConn, ownerId);
    const {
      rows: [webBackend],
    } = await webConn.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');

    // Runtime now waits on lockOwner held by Web.
    runtimeLockOwner = lockOwner(runtimeConn, ownerId).catch((error) => error);
    let blocked = false;
    for (let i = 0; i < 100; i++) {
      const { rowCount } = await db.pool.query(
        'SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',
        [webBackend!.pid],
      );
      if (rowCount) {
        blocked = true;
        break;
      }
      await db.pool.query('SELECT pg_sleep(0.01)');
    }
    expect(blocked).toBe(true);

    // Web inserts a successor approval referencing (owner_id, invocation_id), taking FK KEY SHARE.
    // With FOR NO KEY UPDATE on Runtime, this must succeed immediately with zero deadlock.
    const successorId = randomUUID();
    await webConn.query(
      `INSERT INTO external_action_approvals(id,owner_id,source_kind,source_invocation_id,delegation_id,source_evidence,correlation_basis,action_correlation_key,target_connection_id,target_purpose,target_grant_revision,action_kind,created_at,expires_at,replaces_approval_id,frozen_action,presentation_version,presentation_hash,seen_content)
       SELECT $1,owner_id,source_kind,source_invocation_id,delegation_id,source_evidence,correlation_basis,action_correlation_key,target_connection_id,target_purpose,target_grant_revision,action_kind,clock_timestamp(),expires_at,id,frozen_action,presentation_version,$3,$4
         FROM external_action_approvals WHERE owner_id=$2 AND id=$5`,
      [successorId, ownerId, detail.presentation_hash, detail.preview!.body, ref.approval_id],
    );
    await webConn.query(
      "UPDATE external_action_approvals SET state='superseded' WHERE owner_id=$1 AND id=$2",
      [ownerId, ref.approval_id],
    );
    await webConn.query(
      `INSERT INTO external_action_decisions(owner_id,idempotency_key,target_approval_id,action,request_hash,successor_approval_id)
       VALUES($1,$2,$3,'revise',$4,$5)`,
      [ownerId, randomUUID(), ref.approval_id, 'b'.repeat(64), successorId],
    );
    await webConn.query('COMMIT');
    const runtimeResult = await runtimeLockOwner;
    expect(runtimeResult instanceof Error).toBe(false);
    await runtimeConn.query('COMMIT');
  } finally {
    await runtimeConn.query('ROLLBACK').catch(() => {});
    await webConn.query('ROLLBACK').catch(() => {});
    runtimeConn.release();
    webConn.release();
    await runtimeLockOwner;
  }
});

test('frozen proposal approval, replacement and revocation preserve original facts', async () => {
  const { config, revoke } = fixtureAuthority();
  const { ownerId, session, input } = await seedExternalActionSource(db.pool);
  const create = () =>
    withOwnerTransaction(db.pool, ownerId, (client) =>
      createExternalAction(client, config, ownerId, input),
    );
  const first = await create();
  expect(await create()).toEqual(first);
  const app = createApp({ pool: db.pool, tzdbVersion: 'fixture-v1', externalActionConfig: config });
  const headers = {
    cookie: `better-auth.session_token=${session!.token}`,
    origin: 'http://localhost:3000',
    'x-csrf-token': session!.csrfToken,
    'content-type': 'application/json',
  };
  const request = (id: string, action?: string, body?: unknown) =>
    app.handle(
      new Request(
        `http://localhost:3000/api/v1/external-action-approvals/${id}${action ? `/actions/${action}` : ''}`,
        { headers, ...(action ? { method: 'POST', body: JSON.stringify(body) } : {}) },
      ),
    );
  const get = async (id: string): Promise<ExternalActionApprovalDetail> => {
    const response = await request(id);
    expect(response.status).toBe(200);
    return z.object({ data: ExternalActionApprovalDetailSchema }).parse(await response.json()).data;
  };
  const original = await get(first.approval_id);
  expect(original.preview?.action).toEqual(emailAction);
  const wrong = await request(first.approval_id, 'confirm', {
    idempotency_key: randomUUID(),
    presentation_hash: original.presentation_hash,
    seen_content: original.preview!.body + ' ',
  });
  expect(wrong.status).toBe(409);
  const revision = {
    idempotency_key: randomUUID(),
    presentation_version: original.presentation_version,
    presentation_hash: original.presentation_hash,
    replacement: { ...emailAction, body: '修改后的正文\n' },
  };
  const revised = await request(first.approval_id, 'revise', revision);
  expect(revised.status).toBe(200);
  const successor = z
    .object({ data: ExternalActionOperationReceiptSchema })
    .parse(await revised.json()).data.successor_approval_id!;
  expect((await get(first.approval_id)).state).toBe('superseded');
  const detail = await get(successor);
  expect(detail.expires_at).toBe(original.expires_at);
  expect(detail.preview?.action).toEqual(revision.replacement);
  revoke();
  const masked = await get(successor);
  expect(masked.preview).toBeNull();
  expect(masked.can_confirm).toBe(false);
  const decision = {
    idempotency_key: randomUUID(),
    presentation_hash: detail.presentation_hash,
    seen_content: detail.preview!.body,
  };
  expect((await request(successor, 'confirm', decision)).status).toBe(409);
  expect((await request(successor, 'reject', decision)).status).toBe(200);
  expect((await get(successor)).state).toBe('rejected');
  expect((await request(successor, 'reject', decision)).status).toBe(200);
});

test('refusing an external action blocks the same delegation across Runs, including prepared delivery', async () => {
  const { config } = fixtureAuthority();
  const first = await seedExternalActionSource(db.pool);
  const { ownerId, session, input, matter } = first;
  const deps = { pool: db.pool, config };
  const viewer = { ownerId, sessionId: session!.sessionId };
  const create = (proposal: typeof input) =>
    withOwnerTransaction(db.pool, ownerId, (client) =>
      createExternalAction(client, config, ownerId, proposal),
    );
  const original = await create(input);
  const second = await seedExternalActionSource(db.pool, first);
  const sibling = await create({ ...input, source: second.input.source });
  expect(sibling.approval_id).not.toBe(original.approval_id);
  const detail = await readExternalAction(deps, viewer, original.approval_id);
  const siblingDetail = await readExternalAction(deps, viewer, sibling.approval_id);
  expect(siblingDetail).toMatchObject({
    action_correlation_key: detail.action_correlation_key,
    can_confirm: true,
  });
  const projection = createExternalActionApprovalProjection(deps);
  const prepared = await projection.prepareDisclosure(ownerId, sibling);
  expect(prepared).not.toBeNull();

  await expect(
    decideExternalAction(deps, viewer, original.approval_id, {
      action: 'reject',
      body: {
        idempotency_key: randomUUID(),
        presentation_hash: detail.presentation_hash!,
        seen_content: detail.preview!.body,
      },
    }),
  ).resolves.toMatchObject({ status: 'rejected' });
  expect(await readExternalAction(deps, viewer, sibling.approval_id)).toMatchObject({
    state: 'pending',
    can_confirm: false,
    effect: { status: 'not_started' },
  });
  expect(
    await withOwnerTransaction(db.pool, ownerId, (client) =>
      projection.revalidateForDelivery(client, ownerId, prepared),
    ),
  ).toEqual({ status: 'skipped', reason: 'ineligible' });

  const third = await seedExternalActionSource(db.pool, first);
  const retry = { ...input, source: third.input.source };
  await expect(create(retry)).rejects.toMatchObject({
    errorCode: 'STATE_CONFLICT',
    details: { approval_id: original.approval_id, reason: 'delegation_rejected' },
  });
  expect(await create(input)).toEqual(original);
  const independent = await create({
    ...retry,
    source_claim: { matter, delegation: randomUUID() },
  });
  expect(await readExternalAction(deps, viewer, independent.approval_id)).toMatchObject({
    action_correlation_key: detail.action_correlation_key,
    state: 'pending',
    can_confirm: true,
  });
  const { rows } = await db.pool.query<{ id: string }>(
    'SELECT id FROM external_action_approvals WHERE owner_id=$1',
    [ownerId],
  );
  expect(rows.map(({ id }) => id).sort()).toEqual(
    [original.approval_id, sibling.approval_id, independent.approval_id].sort(),
  );
});

test('pause prevents confirmation while rejection remains an owner decision; concurrent opposite decisions are unique', async () => {
  const { config } = fixtureAuthority();
  const fixture = await seedExternalActionSource(db.pool);
  const { ownerId, input } = fixture;
  const viewer = { ownerId, sessionId: fixture.session!.sessionId };
  const deps = { pool: db.pool, config };
  const ref = await withOwnerTransaction(db.pool, ownerId, (client) =>
    createExternalAction(client, config, ownerId, input),
  );
  const detail = await readExternalAction(deps, viewer, ref.approval_id);
  const exact = {
    presentation_hash: detail.presentation_hash!,
    seen_content: detail.preview!.body,
    idempotency_key: randomUUID(),
  };
  await withOwnerTransaction(db.pool, ownerId, async (client) => {
    await lockOwner(client, ownerId);
    await client.query(
      'UPDATE users SET background_paused_since=clock_timestamp(), background_paused_until=NULL, background_resumed_at=NULL, background_pause_updated_at=clock_timestamp() WHERE id=$1',
      [ownerId],
    );
  });
  await expect(
    decideExternalAction(deps, viewer, ref.approval_id, { action: 'confirm', body: exact }),
  ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
  expect((await readExternalAction(deps, viewer, ref.approval_id)).state).toBe('pending');
  const {
    rows: [facts],
  } = await db.pool.query(
    'SELECT count(*)::int AS decisions FROM external_action_decisions WHERE owner_id=$1',
    [ownerId],
  );
  expect(facts.decisions).toBe(0);
  await expect(
    decideExternalAction(deps, viewer, ref.approval_id, { action: 'reject', body: exact }),
  ).resolves.toMatchObject({ status: 'rejected' });
  await db.pool.query('UPDATE users SET background_resumed_at=clock_timestamp() WHERE id=$1', [
    ownerId,
  ]);
  const next = await seedExternalActionSource(db.pool, {
    ...fixture,
    delegation: randomUUID(),
    matter: randomUUID(),
  });
  const b = await withOwnerTransaction(db.pool, ownerId, (client) =>
    createExternalAction(client, config, ownerId, next.input),
  );
  const nextDetail = await readExternalAction(deps, viewer, b.approval_id);
  const body = {
    presentation_hash: nextDetail.presentation_hash!,
    seen_content: nextDetail.preview!.body,
  };
  const race = await Promise.allSettled([
    decideExternalAction(deps, viewer, b.approval_id, {
      action: 'confirm',
      body: { ...body, idempotency_key: randomUUID() },
    }),
    decideExternalAction(deps, viewer, b.approval_id, {
      action: 'reject',
      body: { ...body, idempotency_key: randomUUID() },
    }),
  ]);
  expect(race.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  const rejectedRace = race.filter((result) => result.status === 'rejected');
  expect(rejectedRace).toHaveLength(1);
  expect(rejectedRace[0]!.reason).toMatchObject({ errorCode: 'STATE_CONFLICT' });
  const {
    rows: [count],
  } = await db.pool.query(
    'SELECT count(*)::int AS n FROM external_action_decisions WHERE owner_id=$1 AND target_approval_id=$2',
    [ownerId, b.approval_id],
  );
  expect(count.n).toBe(1);
});

test.each(['confirm', 'reject'] as const)(
  'revision and %s cannot both commit on the same original',
  async (action) => {
    const { config } = fixtureAuthority();
    const { ownerId, session, input } = await seedExternalActionSource(db.pool);
    const deps = { pool: db.pool, config };
    const viewer = { ownerId, sessionId: session!.sessionId };
    const ref = await withOwnerTransaction(db.pool, ownerId, (client) =>
      createExternalAction(client, config, ownerId, input),
    );
    const detail = await readExternalAction(deps, viewer, ref.approval_id);
    const [revision, decision] = await Promise.allSettled([
      decideExternalAction(deps, viewer, ref.approval_id, {
        action: 'revise',
        body: {
          idempotency_key: randomUUID(),
          presentation_version: detail.presentation_version!,
          presentation_hash: detail.presentation_hash!,
          replacement: input.action,
        },
      }),
      decideExternalAction(deps, viewer, ref.approval_id, {
        action,
        body: {
          idempotency_key: randomUUID(),
          presentation_hash: detail.presentation_hash!,
          seen_content: detail.preview!.body,
        },
      }),
    ]);
    const stored = await readExternalAction(deps, viewer, ref.approval_id);
    if (revision.status === 'fulfilled') {
      expect(decision.status).toBe('rejected');
      if (decision.status === 'rejected') {
        expect(decision.reason).toMatchObject({ errorCode: 'STATE_CONFLICT' });
      }
      expect(stored.state).toBe('superseded');
      expect(stored.successor_approval_id).toBe(revision.value.successor_approval_id);
      expect((await readExternalAction(deps, viewer, stored.successor_approval_id!)).state).toBe(
        'pending',
      );
    } else {
      expect(revision.status).toBe('rejected');
      if (revision.status === 'rejected') {
        expect(revision.reason).toMatchObject({ errorCode: 'STATE_CONFLICT' });
      }
      expect(decision.status).toBe('fulfilled');
      expect(stored.state).toBe(action === 'confirm' ? 'approved' : 'rejected');
      expect(stored.successor_approval_id).toBeNull();
    }
    const {
      rows: [count],
    } = await db.pool.query(
      'SELECT count(*)::int AS n FROM external_action_decisions WHERE owner_id=$1 AND target_approval_id=$2',
      [ownerId, ref.approval_id],
    );
    expect(count.n).toBe(1);
  },
);

test.each(['confirm', 'reject', 'revise'] as const)(
  '%s waits past expiry, commits expired, and returns expiry without a decision',
  async (action) => {
    const { config } = fixtureAuthority();
    const fixture = await seedExternalActionSource(db.pool);
    const { ownerId, input } = fixture;
    const viewer = { ownerId, sessionId: fixture.session!.sessionId };
    const deps = { pool: db.pool, config };
    const {
      rows: [clock],
    } = await db.pool.query<{ expires: Date }>(
      "SELECT clock_timestamp()+interval '2 seconds' AS expires",
    );
    input.expires_at = clock!.expires;
    const ref = await withOwnerTransaction(db.pool, ownerId, (client) =>
      createExternalAction(client, config, ownerId, input),
    );
    const detail = await readExternalAction(deps, viewer, ref.approval_id);
    const locker = await db.pool.connect();
    let pending: Promise<unknown> | undefined;
    try {
      await locker.query('BEGIN');
      await lockOwner(locker, ownerId);
      const {
        rows: [backend],
      } = await locker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const body = { idempotency_key: randomUUID(), presentation_hash: detail.presentation_hash! };
      const operation =
        action === 'revise'
          ? {
              action,
              body: {
                ...body,
                presentation_version: detail.presentation_version!,
                replacement: input.action,
              },
            }
          : { action, body: { ...body, seen_content: detail.preview!.body } };
      pending = decideExternalAction(deps, viewer, ref.approval_id, operation).then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      let blocked = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const { rowCount } = await db.pool.query(
          'SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',
          [backend!.pid],
        );
        if (rowCount) {
          blocked = true;
          break;
        }
        await db.pool.query('SELECT pg_sleep(0.01)');
      }
      expect(blocked).toBe(true);
      // The database's actual frozen deadline, not a guessed delay, determines release.
      await locker.query('SELECT pg_sleep_until($1::timestamptz)', [input.expires_at]);
      await locker.query('COMMIT');
      expect(await pending).toMatchObject({ error: { errorCode: 'APPROVAL_EXPIRED' } });
      const {
        rows: [stored],
      } = await db.pool.query(
        `SELECT state,(SELECT count(*)::int FROM external_action_decisions WHERE owner_id=$1 AND target_approval_id=$2) AS decisions FROM external_action_approvals WHERE owner_id=$1 AND id=$2`,
        [ownerId, ref.approval_id],
      );
      expect(stored).toMatchObject({ state: 'expired', decisions: 0 });
    } finally {
      await locker.query('ROLLBACK');
      locker.release();
      await pending;
    }
  },
  10000,
);
