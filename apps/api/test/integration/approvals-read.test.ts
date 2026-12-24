import { expectApplicationRejection } from '../helpers/application-error.js';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { ApprovalDetailSchema, EnvelopeSchema } from '@along/contracts';
import {
  confirmApproval,
  rejectApproval,
  createCancelTaskApproval,
  readApprovalDecision,
  readReleaseApprovalDetail,
  reviseApproval,
  getApprovalDetail,
  listApprovalsForOwner,
} from '../../src/features/approvals/public.js';
import { withOwnerTransaction } from '../../src/db/transaction.js';
import { loadTimeContext } from '../../src/features/time/public.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  type IntegrationDatabase,
  seedApproval,
} from './setup.js';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { handleRequest } from '../helpers/http-app.js';
import { seedAdmittedSession as seedSession } from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;

async function confirm(pool: Pool, ownerId: string, approvalId: string) {
  const { detail } = await getApprovalDetail({ pool }, ownerId, approvalId);
  return confirmApproval({ pool }, ownerId, approvalId, {
    presentation_hash: detail.presentation_hash,
    seen_content: detail.echo_text,
    idempotency_key: randomUUID(),
  });
}

async function historyFacts(pool: Pool, ownerId: string) {
  const facts: Record<string, unknown[]> = {};
  for (const table of [
    'approvals',
    'approval_revision_requests',
    'tasks',
    'task_events',
    'outbox',
    'notifications',
    'agent_runs',
    'run_attempts',
    'tool_invocations',
    'tool_calls',
    'document_approval_decisions',
  ]) {
    facts[table] = (
      await pool.query(
        `SELECT to_jsonb(t) AS fact FROM ${table} t WHERE owner_id = $1 ORDER BY to_jsonb(t)::text`,
        [ownerId],
      )
    ).rows;
  }
  return facts;
}

maybe('approvals read routes', () => {
  let database: IntegrationDatabase;
  let pool: Pool;
  beforeAll(async () => {
    database = await createIntegrationDatabase();
    pool = database.pool;
  });
  afterAll(async () => {
    await database?.close();
  });

  it('reads release materials on the supplied read-only client without expiring or consuming them', async () => {
    const seed = await seedApproval(pool, { expiresInHours: -1 });
    const before = await historyFacts(pool, seed.ownerId);
    const client = await pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      expect(await readReleaseApprovalDetail(client, seed.ownerId, seed.id)).toMatchObject({
        approvalState: 'pending',
        timezone: 'Asia/Shanghai',
        documentPath: null,
        documentPreview: null,
      });
      expect(await readReleaseApprovalDetail(client, randomUUID(), seed.id)).toEqual({
        approvalState: null,
        reminderText: null,
        wallTime: null,
        timezone: null,
        documentPath: null,
        documentPreview: null,
      });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    expect(await historyFacts(pool, seed.ownerId)).toEqual(before);
  });

  it('lists only pending by default with keyset pagination', async () => {
    const owner = randomUUID();
    await seedApproval(pool, { ownerId: owner });
    await seedApproval(pool, { ownerId: owner });
    const first = await listApprovalsForOwner({ pool }, owner, { limit: '1' });
    expect(first.items).toHaveLength(1);
    expect(first.items[0]?.status).toBe('pending');
    expect(first.next_cursor).not.toBeNull();
    const second = await listApprovalsForOwner({ pool }, owner, {
      limit: '1',
      cursor: first.next_cursor ?? undefined,
    });
    expect(second.items).toHaveLength(1);
    expect(second.items[0]?.approval_id).not.toBe(first.items[0]?.approval_id);
  });

  it('projects effective expired without writing', async () => {
    const owner = randomUUID();
    const seed = await seedApproval(pool, { ownerId: owner, expiresInHours: -1 });
    const { detail } = await getApprovalDetail({ pool }, owner, seed.id);
    expect(detail.status).toBe('expired');
    expect(detail.result).toEqual({ task_id: null, successor_approval_id: null });
    const { rows } = await pool.query<{ state: string }>(
      'SELECT state FROM approvals WHERE id = $1',
      [seed.id],
    );
    expect(rows[0]?.state).toBe('pending');
  });

  it('detail exposes frozen snapshot and echo', async () => {
    const owner = randomUUID();
    const seed = await seedApproval(pool, { ownerId: owner });
    const { detail } = await getApprovalDetail({ pool }, owner, seed.id);
    expect(detail.approval_id).toBe(seed.id);
    expect(detail.presentation_hash).toBe(seed.presentationHash);
    expect(detail.echo_text).toContain('请确认');
    expect(detail.snapshot.timezone_id).toBe('Asia/Shanghai');
    expect(detail.result).toEqual({ task_id: null, successor_approval_id: null });
  });

  it('cross-owner reads are forbidden, missing rows are 404', async () => {
    const seed = await seedApproval(pool, {});
    await expectApplicationRejection(getApprovalDetail({ pool }, randomUUID(), seed.id), {
      status: 403,
    });
    await expectApplicationRejection(getApprovalDetail({ pool }, seed.ownerId, randomUUID()), {
      status: 404,
    });
  });

  it('recovers the actual created task without replaying confirmation or adding effects', async () => {
    const seed = await seedApproval(pool);
    const consumed = await confirm(pool, seed.ownerId, seed.id);
    const before = await historyFacts(pool, seed.ownerId);
    for (let read = 0; read < 2; read++) {
      const { detail, successorId } = await getApprovalDetail({ pool }, seed.ownerId, seed.id);
      expect(ApprovalDetailSchema.parse(detail)).toMatchObject({
        status: 'consumed',
        result: { task_id: consumed.task_id, successor_approval_id: null },
      });
      expect(successorId).toBeNull();
    }
    expect(await historyFacts(pool, seed.ownerId)).toEqual(before);
  });

  it('recovers the actual cancelled target, not a consumed creation reference', async () => {
    const seed = await seedApproval(pool);
    const created = await confirm(pool, seed.ownerId, seed.id);
    const cancel = await withOwnerTransaction(pool, seed.ownerId, (client) =>
      createCancelTaskApproval(client, {
        ownerId: seed.ownerId,
        conversationId: randomUUID(),
        originalText: '取消喝水提醒',
        wallTime: '2026-11-02 09:20',
        timezoneId: 'Asia/Shanghai',
        fold: 0,
        offsetSeconds: 28800,
        tzdbVersion: '2024a',
        fireAtUtc: new Date(Date.now() + 25 * 3600_000).toISOString(),
        targetTaskId: created.task_id,
        expectedStateVersion: 1,
      }),
    );
    const consumed = await confirm(pool, seed.ownerId, cancel.approvalId);
    expect(consumed.task_id).toBe(created.task_id);
    const before = await historyFacts(pool, seed.ownerId);
    const { detail } = await getApprovalDetail({ pool }, seed.ownerId, cancel.approvalId);
    expect(ApprovalDetailSchema.parse(detail)).toMatchObject({
      kind: 'cancel_task',
      status: 'consumed',
      result: { task_id: created.task_id, successor_approval_id: null },
    });
    const stored = await pool.query('SELECT consumed_task_id FROM approvals WHERE id = $1', [
      cancel.approvalId,
    ]);
    expect(stored.rows[0].consumed_task_id).toBeNull();
    expect(await historyFacts(pool, seed.ownerId)).toEqual(before);
    await expectApplicationRejection(getApprovalDetail({ pool }, randomUUID(), cancel.approvalId), {
      status: 403,
    });
  });

  it('keeps actual successor and predecessor links without writing revision decisions', async () => {
    const seed = await seedApproval(pool);
    const revised = await reviseApproval(
      { pool, timeContext: loadTimeContext('fixture-v1') },
      seed.ownerId,
      seed.id,
      {
        raw_text: '2027-11-02 09:20 喝水',
        confirmed_timezone: 'Asia/Shanghai',
        idempotency_key: randomUUID(),
      },
    );
    const before = await historyFacts(pool, seed.ownerId);
    const { detail, successorId } = await getApprovalDetail({ pool }, seed.ownerId, seed.id);
    expect(ApprovalDetailSchema.parse(detail)).toMatchObject({
      status: 'superseded',
      result: { task_id: null, successor_approval_id: revised.successor_approval_id },
    });
    expect(successorId).toBe(revised.successor_approval_id);
    const successor = await getApprovalDetail(
      { pool },
      seed.ownerId,
      revised.successor_approval_id,
    );
    expect(successor.detail.recreated_from).toBe(seed.id);
    expect(successor.detail.result).toEqual({ task_id: null, successor_approval_id: null });
    expect(await historyFacts(pool, seed.ownerId)).toEqual(before);
  });

  it('uses one effective instant for status, remaining lifetime and result at expiry', async () => {
    const seed = await seedApproval(pool);
    const boundary = new Date('2099-11-01T00:00:00.000Z');
    await pool.query('UPDATE approvals SET expires_at = $2, fire_at_utc = $3 WHERE id = $1', [
      seed.id,
      boundary,
      new Date('2099-11-02T00:00:00.000Z'),
    ]);
    let calls = 0;
    const before = await historyFacts(pool, seed.ownerId);
    const pending = await getApprovalDetail(
      {
        pool,
        now: () => {
          calls++;
          return calls === 1 ? new Date(boundary.getTime() - 1000) : boundary;
        },
      },
      seed.ownerId,
      seed.id,
    );
    expect(calls).toBe(1);
    expect(pending.detail).toMatchObject({
      status: 'pending',
      expires_in_seconds: 1,
      result: { task_id: null, successor_approval_id: null },
    });
    const expired = await getApprovalDetail({ pool, now: () => boundary }, seed.ownerId, seed.id);
    expect(expired.detail).toMatchObject({
      status: 'expired',
      expires_in_seconds: 0,
      result: { task_id: null, successor_approval_id: null },
    });
    expect(await historyFacts(pool, seed.ownerId)).toEqual(before);
  });

  it('projects fire-time expiry and rejected details without result references or effects', async () => {
    const due = await seedApproval(pool, { fireInHours: -1 });
    const rejected = await seedApproval(pool);
    await rejectApproval({ pool }, rejected.ownerId, rejected.id, {
      idempotency_key: randomUUID(),
    });
    for (const [seed, status] of [
      [due, 'expired'],
      [rejected, 'rejected'],
    ] as const) {
      const before = await historyFacts(pool, seed.ownerId);
      const { detail } = await getApprovalDetail({ pool }, seed.ownerId, seed.id);
      expect(ApprovalDetailSchema.parse(detail)).toMatchObject({
        status,
        result: { task_id: null, successor_approval_id: null },
      });
      const client = await pool.connect();
      try {
        expect(await readApprovalDecision(client, seed.ownerId, seed.id)).toMatchObject({
          status,
          task_id: null,
          successor_id: null,
        });
      } finally {
        client.release();
      }
      expect(await historyFacts(pool, seed.ownerId)).toEqual(before);
    }
  });

  it('reports a corrupt consumed result instead of null success and still enforces owner', async () => {
    const seed = await seedApproval(pool, { state: 'consumed' });
    const before = await historyFacts(pool, seed.ownerId);
    await expectApplicationRejection(getApprovalDetail({ pool }, seed.ownerId, seed.id), {
      status: 409,
      errorCode: 'STATE_CONFLICT',
    });
    await expectApplicationRejection(getApprovalDetail({ pool }, randomUUID(), seed.id), {
      status: 403,
    });
    const client = await pool.connect();
    try {
      await expectApplicationRejection(readApprovalDecision(client, seed.ownerId, seed.id), {
        status: 409,
        errorCode: 'STATE_CONFLICT',
      });
    } finally {
      client.release();
    }
    expect(await historyFacts(pool, seed.ownerId)).toEqual(before);
  });
});

maybe('task approval history HTTP consumer', () => {
  let database: IntegrationDatabase;
  let pool: Pool;
  let server: Server;
  let origin: string;

  beforeAll(async () => {
    database = await createIntegrationDatabase();
    pool = database.pool;
    server = createServer((req, res) => {
      void handleRequest(req, res, { pool, tzdbVersion: '2024a' });
    });
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing HTTP address');
    origin = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
    await database?.close();
  });

  it('returns the real result with the shared strict DTO and owner/no-store boundaries', async () => {
    const owner = await seedSession(pool);
    const outsider = await seedSession(pool);
    const seed = await seedApproval(pool, { ownerId: owner.userId });
    const { detail } = await getApprovalDetail({ pool }, owner.userId, seed.id);
    const consumed = await confirmApproval({ pool }, owner.userId, seed.id, {
      presentation_hash: detail.presentation_hash,
      seen_content: detail.echo_text,
      idempotency_key: randomUUID(),
    });
    const url = `${origin}/api/v1/approvals/${seed.id}`;
    const response = await fetch(url, {
      headers: { cookie: `better-auth.session_token=${owner.token}` },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const envelope = EnvelopeSchema.parse(await response.json());
    expect(ApprovalDetailSchema.parse(envelope.data)).toMatchObject({
      approval_id: seed.id,
      status: 'consumed',
      result: { task_id: consumed.task_id, successor_approval_id: null },
    });

    for (const [path, cookie, status, code] of [
      [url, outsider.token, 403, 'FORBIDDEN'],
      [`${origin}/api/v1/approvals/${randomUUID()}`, owner.token, 404, 'NOT_FOUND'],
      [`${origin}/api/v1/approvals/not-a-uuid`, owner.token, 404, 'NOT_FOUND'],
      [url, '', 401, 'UNAUTHENTICATED'],
    ] as const) {
      const denied = await fetch(path, {
        headers: cookie ? { cookie: `better-auth.session_token=${cookie}` } : {},
      });
      expect(denied.status).toBe(status);
      expect(denied.headers.get('cache-control')).toBe('no-store');
      const failure = EnvelopeSchema.parse(await denied.json());
      expect(failure.data).toBeNull();
      expect(failure.error?.code).toBe(code);
    }
  });

  it('does not turn a missing consumed task result into an HTTP success', async () => {
    const owner = await seedSession(pool);
    const seed = await seedApproval(pool, { ownerId: owner.userId, state: 'consumed' });
    const response = await fetch(`${origin}/api/v1/approvals/${seed.id}`, {
      headers: { cookie: `better-auth.session_token=${owner.token}` },
    });
    expect(response.status).toBe(409);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const envelope = EnvelopeSchema.parse(await response.json());
    expect(envelope.data).toBeNull();
    expect(envelope.error?.code).toBe('STATE_CONFLICT');
  });
});
