import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createServer, type Server } from 'node:http';
import { createApp, type App } from '../../src/http/app.js';
import { createActorResolver, type ActorResolver } from '../../src/http/auth.js';
import { serve } from '../../src/http/server.js';
import { createBrowserExtensionToken } from '../../src/features/identity/public.js';
import { lockOwner } from '../../src/features/model-providers/public.js';
import {
  createIntegrationDatabase,
  seedAdmittedSession,
  type IntegrationDatabase,
} from '../integration/setup.js';
import {
  createExternalAction,
  createExternalActionApprovalProjection,
  createExecutorIdentity,
  executeExternalAction,
  type BoundUpstreamReceipt,
} from '../../src/features/approvals/public.js';
import { withOwnerTransaction } from '../../src/db/transaction.js';
import {
  fixtureAuthority,
  seedExternalActionSource,
  emailAction,
} from '../helpers/external-action-fixture.js';
import { insertExternalActionWithPresentation } from '../helpers/external-action-presentation-fixture.js';
import {
  ExternalActionApprovalDetailSchema,
  ExternalActionOperationReceiptSchema,
  ExternalActionSchema,
} from '@along/contracts';
import { z } from 'zod';
const detailEnvelope = z.object({ data: ExternalActionApprovalDetailSchema });
const operationEnvelope = z.object({ data: ExternalActionOperationReceiptSchema });

let db: IntegrationDatabase;
let server: Server;
let app: App;
let base: string;
const authority = fixtureAuthority();
const origin = new URL(process.env.APP_ORIGIN ?? 'http://localhost:3000').origin;
const root = '/api/v1/external-action-approvals';

beforeAll(async () => {
  db = await createIntegrationDatabase();
  const deps = { pool: db.pool, tzdbVersion: 'fixture-v1', externalActionConfig: authority.config };
  app = createApp(deps);
  server = serve({ port: 0, deps });
  await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 30000);

async function closeServer(server: Server) {
  const { promise, resolve } = Promise.withResolvers<void>();
  server.close(() => resolve());
  server.closeAllConnections();
  await promise;
}
afterAll(async () => {
  if (server) await closeServer(server);
  await db?.close();
});

// Observe a real blocked backend before letting the database deadline pass.
async function waitForBlock(pid: number) {
  const deadline = performance.now() + 3000;
  while (performance.now() < deadline) {
    const { rowCount } = await db.pool.query(
      'SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',
      [pid],
    );
    if (rowCount) return;
    await db.pool.query('SELECT pg_sleep(0.01)');
  }
  throw new Error('approval request did not wait for owner lock');
}

async function waitForDispatchEnd(approvalId: string) {
  const deadline = performance.now() + 3000;
  while (performance.now() < deadline) {
    const { rows } = await db.pool.query<{ ended: boolean }>(
      'SELECT dispatch_ended_at IS NOT NULL AS ended FROM external_action_approvals WHERE id=$1',
      [approvalId],
    );
    if (rows[0]?.ended) return;
    await db.pool.query('SELECT pg_sleep(0.01)');
  }
  throw new Error('transport end was not persisted');
}

for (const mode of ['local', 'http'] as const) {
  test(`D8.external-action-approval.${mode}`, async () => {
    const fixture = await seedExternalActionSource(db.pool);
    const session = fixture.session!;
    const ref = await withOwnerTransaction(db.pool, fixture.ownerId, (client) =>
      createExternalAction(client, authority.config, fixture.ownerId, fixture.input),
    );
    const path = `${root}/${ref.approval_id}`;
    const send = (route: string, init: RequestInit = {}) =>
      mode === 'http'
        ? fetch(`${base}${route}`, init)
        : app.handle(new Request(`${base}${route}`, init));
    const headers = { cookie: `better-auth.session_token=${session.token}` };
    const command = {
      idempotency_key: randomUUID(),
      seen_content: 'proposal',
      presentation_hash: 'a'.repeat(64),
    };
    const post = (supplied: Record<string, string>, body: unknown = command) =>
      send(`${path}/actions/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...supplied },
        body: JSON.stringify(body),
      });
    expect((await send(path)).status).toBe(401);
    expect((await post({})).status).toBe(401);
    const other = await seedAdmittedSession(db.pool);
    expect(
      (await send(path, { headers: { cookie: `better-auth.session_token=${other.token}` } }))
        .status,
    ).toBe(404);
    const get = async (resource = path) => {
      const response = await send(resource, { headers });
      expect(response.status).toBe(200);
      return detailEnvelope.parse(await response.json()).data;
    };
    const detail = await get();
    expect(detail.preview?.action).toEqual(emailAction);
    expect(detail.effect.status).toBe('not_started');
    expect((await post({ ...headers, 'x-csrf-token': session.csrfToken })).status).toBe(403);
    expect((await post({ ...headers, origin, 'x-csrf-token': 'wrong' })).status).toBe(403);
    expect(
      (
        await post({
          ...headers,
          origin: 'https://unrelated.invalid',
          'x-csrf-token': session.csrfToken,
        })
      ).status,
    ).toBe(403);
    const signed = { ...headers, origin, 'x-csrf-token': session.csrfToken };
    const extension = await createBrowserExtensionToken(
      db.pool,
      {
        ownerId: fixture.ownerId,
        sessionId: session.sessionId,
        authKind: 'session',
        displayName: 'Fixture',
        timezoneId: null,
      },
      { name: 'Approval boundary fixture' },
    );
    const extensionHeaders = { authorization: `Bearer ${extension.token}`, origin };
    expect((await send(path, { headers: extensionHeaders })).status).toBe(403);
    expect((await post(extensionHeaders)).status).toBe(403);

    // Real dev actor resolver, captured with the bridge enabled only for this app.
    const oldAllow = process.env.ALLOW_DEV_AUTH;
    const oldOwner = process.env.DEV_OWNER_ID;
    let devResolver: ActorResolver;
    try {
      process.env.ALLOW_DEV_AUTH = '1';
      process.env.DEV_OWNER_ID = fixture.ownerId;
      devResolver = createActorResolver({ pool: db.pool });
    } finally {
      if (oldAllow === undefined) delete process.env.ALLOW_DEV_AUTH;
      else process.env.ALLOW_DEV_AUTH = oldAllow;
      if (oldOwner === undefined) delete process.env.DEV_OWNER_ID;
      else process.env.DEV_OWNER_ID = oldOwner;
    }
    const devDeps = {
      pool: db.pool,
      tzdbVersion: 'fixture-v1',
      externalActionConfig: authority.config,
      resolveActor: devResolver,
    };
    const devApp = createApp(devDeps);
    const devServer = mode === 'http' ? serve({ port: 0, deps: devDeps }) : null;
    try {
      if (devServer) await once(devServer, 'listening');
      const devBase = devServer
        ? `http://127.0.0.1:${(devServer.address() as AddressInfo).port}`
        : base;
      const devSend = (route: string, init: RequestInit = {}) =>
        devServer
          ? fetch(`${devBase}${route}`, init)
          : devApp.handle(new Request(`${devBase}${route}`, init));
      expect((await devSend(path)).status).toBe(401);
      expect(
        (
          await devSend(`${path}/actions/confirm`, {
            method: 'POST',
            headers: { origin, 'content-type': 'application/json' },
            body: JSON.stringify(command),
          })
        ).status,
      ).toBe(401);
    } finally {
      if (devServer) await closeServer(devServer);
    }
    expect((await post(signed)).status).toBe(409);
    const exact = {
      idempotency_key: randomUUID(),
      presentation_hash: detail.presentation_hash!,
      seen_content: detail.preview!.body,
    };
    expect((await post(signed, { ...exact, unexpected: true })).status).toBe(400);
    const oversized = { ...exact, seen_content: '\\'.repeat(70 * 1024) };
    expect((await post(signed, oversized)).status).toBe(413);
    expect((await get()).state).toBe('pending');
    const upperPath = `${root}/${ref.approval_id.toUpperCase()}`;
    expect((await get(upperPath)).approval_id).toBe(ref.approval_id);
    const response = await send(`${upperPath}/actions/confirm`, {
      method: 'POST',
      headers: { ...signed, 'content-type': 'application/json' },
      body: JSON.stringify({ ...exact, idempotency_key: exact.idempotency_key.toUpperCase() }),
    });
    expect(response.status).toBe(200);
    expect(operationEnvelope.parse(await response.json()).data).toMatchObject({
      action: 'confirm',
      status: 'approved',
      duplicate: false,
    });
    expect((await get()).effect).toMatchObject({
      status: 'not_started',
      permit_id: null,
      upstream_receipt_id: null,
    });
    const duplicate = await post(signed, exact);
    expect(operationEnvelope.parse(await duplicate.json()).data.duplicate).toBe(true);
    const changed = await post(signed, { ...exact, seen_content: `${exact.seen_content}changed` });
    expect(changed.status).toBe(409);
    expect(await changed.json()).toMatchObject({ error: { code: 'STATE_CONFLICT' } });
    expect(
      (
        await send(`${path}/actions/reject`, {
          method: 'POST',
          headers: { ...signed, 'content-type': 'application/json' },
          body: JSON.stringify({ ...exact, idempotency_key: randomUUID() }),
        })
      ).status,
    ).toBe(409);
    const revisedFixture = await seedExternalActionSource(db.pool, {
      ownerId: fixture.ownerId,
      delegation: randomUUID(),
      matter: randomUUID(),
    });
    const revisedRef = await withOwnerTransaction(db.pool, fixture.ownerId, (client) =>
      createExternalAction(client, authority.config, fixture.ownerId, revisedFixture.input),
    );
    const revisedPath = `${root}/${revisedRef.approval_id}`;
    const beforeRevision = await get(revisedPath);
    const revision = {
      idempotency_key: randomUUID(),
      presentation_version: beforeRevision.presentation_version,
      presentation_hash: beforeRevision.presentation_hash,
      replacement: { ...emailAction, body: 'Revised D8 exact body\n' },
    };
    const revise = (body: unknown, resource = revisedPath) =>
      send(`${resource}/actions/revise`, {
        method: 'POST',
        headers: { ...signed, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const revisionResponse = await revise(
      revision,
      `${root}/${revisedRef.approval_id.toUpperCase()}`,
    );
    expect(revisionResponse.status).toBe(200);
    const revised = operationEnvelope.parse(await revisionResponse.json()).data;
    expect(revised.status).toBe('superseded');
    expect((await get(revisedPath)).successor_approval_id).toBe(revised.successor_approval_id);
    const successor = await get(`${root}/${revised.successor_approval_id}`);
    expect(successor.preview?.action).toEqual(revision.replacement);
    expect(successor.expires_at).toBe(beforeRevision.expires_at);
    expect(
      operationEnvelope.parse(
        await (
          await revise({ ...revision, idempotency_key: revision.idempotency_key.toUpperCase() })
        ).json(),
      ).data,
    ).toMatchObject({ duplicate: true, successor_approval_id: revised.successor_approval_id });
    expect((await revise({ ...revision, replacement: emailAction })).status).toBe(409);

    const expiring = await seedExternalActionSource(db.pool, {
      ownerId: fixture.ownerId,
      delegation: randomUUID(),
      matter: randomUUID(),
    });
    const {
      rows: [expiry],
    } = await db.pool.query<{ expires: Date }>(
      "SELECT clock_timestamp()+interval '2 seconds' AS expires",
    );
    expiring.input.expires_at = expiry!.expires;
    const expiringRef = await withOwnerTransaction(db.pool, fixture.ownerId, (client) =>
      createExternalAction(client, authority.config, fixture.ownerId, expiring.input),
    );
    const expiringPath = `${root}/${expiringRef.approval_id}`;
    const expiringDetail = await get(expiringPath);
    const locker = await db.pool.connect();
    let pending: Promise<Response> | undefined;
    try {
      await locker.query('BEGIN');
      await lockOwner(locker, fixture.ownerId);
      const {
        rows: [backend],
      } = await locker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      pending = send(`${expiringPath}/actions/confirm`, {
        method: 'POST',
        headers: { ...signed, 'content-type': 'application/json' },
        body: JSON.stringify({
          idempotency_key: randomUUID(),
          presentation_hash: expiringDetail.presentation_hash,
          seen_content: expiringDetail.preview!.body,
        }),
      });
      await waitForBlock(backend!.pid);
      await locker.query('SELECT pg_sleep_until($1::timestamptz)', [expiring.input.expires_at]);
      await locker.query('COMMIT');
      const expired = await pending;
      expect(expired.status).toBe(410);
      expect(await expired.json()).toMatchObject({ error: { code: 'APPROVAL_EXPIRED' } });
      expect((await get(expiringPath)).state).toBe('expired');
      const {
        rows: [stored],
      } = await db.pool.query(
        `SELECT state, permit_id, (SELECT count(*)::int FROM external_action_decisions WHERE owner_id=$1 AND target_approval_id=$2) AS decisions FROM external_action_approvals WHERE owner_id=$1 AND id=$2`,
        [fixture.ownerId, expiringRef.approval_id],
      );
      expect(stored).toMatchObject({ state: 'expired', permit_id: null, decisions: 0 });
    } finally {
      await locker.query('ROLLBACK');
      locker.release();
      await pending;
    }
    await db.pool.query(
      "UPDATE sessions SET created_at=now()-interval '8 days',expires_at=now()-interval '1 day' WHERE id=$1",
      [session.sessionId],
    );
    expect((await send(path, { headers })).status).toBe(401);
    expect((await post(signed, exact)).status).toBe(401);
  });
  test(`D8.external-action-frozen-presentation.${mode}`, async () => {
    for (const invalid of [
      { presentation_version: 'unsupported-v99' },
      { presentation_hash: 'b'.repeat(64), seen_content: 'not the frozen action' },
    ]) {
      const fixture = await seedExternalActionSource(db.pool);
      const row = await insertExternalActionWithPresentation(db.pool, fixture, invalid);
      const path = `${root}/${row.id}`;
      const headers = {
        cookie: `better-auth.session_token=${fixture.session!.token}`,
        origin,
        'x-csrf-token': fixture.session!.csrfToken,
        'content-type': 'application/json',
      };
      const send = (route: string, init: RequestInit = {}) =>
        mode === 'http'
          ? fetch(`${base}${route}`, init)
          : app.handle(new Request(`${base}${route}`, init));
      for (const action of ['confirm', 'reject', 'revise'] as const) {
        const body = {
          idempotency_key: randomUUID(),
          presentation_hash: row.presentation_hash,
          ...(action === 'revise'
            ? { presentation_version: row.presentation_version, replacement: row.frozen_action }
            : { seen_content: row.seen_content }),
        };
        const response = await send(`${path}/actions/${action}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        });
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ error: { code: 'PRESENTATION_MISMATCH' } });
      }
      const read = await send(path, { headers });
      expect(read.status).toBe(409);
      expect(await read.json()).toMatchObject({ error: { code: 'PRESENTATION_MISMATCH' } });
      const {
        rows: [stored],
      } = await db.pool.query(
        `SELECT state, permit_id, (SELECT count(*)::int FROM external_action_decisions WHERE owner_id=$1 AND target_approval_id=$2) AS decisions FROM external_action_approvals WHERE owner_id=$1 AND id=$2`,
        [fixture.ownerId, row.id],
      );
      expect(stored).toMatchObject({ state: 'pending', permit_id: null, decisions: 0 });
      const projection = createExternalActionApprovalProjection({
        pool: db.pool,
        config: authority.config,
      });
      expect(
        await projection.readSummary(fixture.ownerId, {
          approval_kind: 'external_action',
          approval_id: row.id,
        }),
      ).toEqual({ status: 'skipped', reason: 'ineligible' });
    }
  });

  test(`D8.external-action-session-expiry.${mode}`, async () => {
    const fixture = await seedExternalActionSource(db.pool);
    const ref = await withOwnerTransaction(db.pool, fixture.ownerId, (client) =>
      createExternalAction(client, authority.config, fixture.ownerId, fixture.input),
    );
    const path = `${root}/${ref.approval_id}`;
    const session = fixture.session!;
    const headers = {
      cookie: `better-auth.session_token=${session.token}`,
      origin,
      'x-csrf-token': session.csrfToken,
      'content-type': 'application/json',
    };
    const send = (route: string, init: RequestInit = {}) =>
      mode === 'http'
        ? fetch(`${base}${route}`, init)
        : app.handle(new Request(`${base}${route}`, init));
    const detail = detailEnvelope.parse(await (await send(path, { headers })).json()).data;
    const locker = await db.pool.connect();
    let pending: Promise<Response> | undefined;
    try {
      // Block the final candidate lock, not the earlier replay or online checks.
      await locker.query('BEGIN');
      await locker.query(
        'SELECT id FROM external_action_approvals WHERE owner_id=$1 AND id=$2 FOR UPDATE',
        [fixture.ownerId, ref.approval_id],
      );
      const {
        rows: [backend],
      } = await locker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const {
        rows: [expiry],
      } = await db.pool.query<{ expires_at: Date }>(
        "UPDATE sessions SET expires_at=clock_timestamp()+interval '2 seconds' WHERE id=$1 RETURNING expires_at",
        [session.sessionId],
      );
      pending = send(`${path}/actions/confirm`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          idempotency_key: randomUUID(),
          presentation_hash: detail.presentation_hash,
          seen_content: detail.preview!.body,
        }),
      });
      await waitForBlock(backend!.pid);
      await locker.query('SELECT pg_sleep_until($1::timestamptz)', [expiry!.expires_at]);
      await locker.query('COMMIT');
      const denied = await pending;
      expect(denied.status).toBe(401);
      expect(await denied.json()).toMatchObject({ error: { code: 'UNAUTHENTICATED' } });
      const {
        rows: [stored],
      } = await db.pool.query(
        `SELECT state, permit_id, (SELECT count(*)::int FROM external_action_decisions WHERE owner_id=$1 AND target_approval_id=$2) AS decisions FROM external_action_approvals WHERE owner_id=$1 AND id=$2`,
        [fixture.ownerId, ref.approval_id],
      );
      expect(stored).toMatchObject({ state: 'pending', permit_id: null, decisions: 0 });
    } finally {
      await locker.query('ROLLBACK');
      locker.release();
      await pending;
    }
  });

  test(`D8.external-action-execution.${mode}`, async () => {
    const fixture = await seedExternalActionSource(db.pool);
    const ref = await withOwnerTransaction(db.pool, fixture.ownerId, (client) =>
      createExternalAction(client, authority.config, fixture.ownerId, fixture.input),
    );
    const resource = `${root}/${ref.approval_id}`;
    const headers = {
      cookie: `better-auth.session_token=${fixture.session!.token}`,
      origin,
      'x-csrf-token': fixture.session!.csrfToken,
      'content-type': 'application/json',
    };
    const send = (path: string, init: RequestInit = {}) =>
      mode === 'http'
        ? fetch(`${base}${path}`, init)
        : app.handle(new Request(`${base}${path}`, init));
    const read = async () =>
      detailEnvelope.parse(await (await send(resource, { headers })).json()).data;
    const detail = await read();
    const command = {
      idempotency_key: randomUUID(),
      presentation_hash: detail.presentation_hash,
      seen_content: detail.preview!.body,
    };
    expect(
      (
        await send(`${resource}/actions/confirm`, {
          method: 'POST',
          headers,
          body: JSON.stringify(command),
        })
      ).status,
    ).toBe(200);
    expect((await read()).effect.status).toBe('not_started');
    const received: unknown[] = [];
    let receiptId: string | null = null;
    const upstream = createServer(async (request, response) => {
      const parts: Buffer[] = [];
      for await (const part of request) parts.push(Buffer.from(part));
      const action = ExternalActionSchema.parse(JSON.parse(Buffer.concat(parts).toString('utf8')));
      received.push(action);
      if (action.kind === 'email_send' && action.subject === 'Uncertain action') {
        response.writeHead(504, { connection: 'close' }).end();
        return;
      }
      receiptId = randomUUID();
      response
        .writeHead(200, { 'content-type': 'application/json', connection: 'close' })
        .end(JSON.stringify({ id: receiptId }));
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const endpoint = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    const drained = Promise.withResolvers<void>();
    const executor = authority.config.targets!.email_send!.executor;
    const config = {
      ...authority.config,
      targets: {
        email_send: {
          authority: authority.config.targets!.email_send!.authority,
          executor: {
            ...executor,
            executeOnce(row: Parameters<typeof executor.executeOnce>[0]) {
              const outcome = (async () => {
                const response = await fetch(endpoint, {
                  method: 'POST',
                  body: JSON.stringify(row.frozen_action),
                });
                if (!response.ok) return { kind: 'unknown' as const };
                const result = z.object({ id: z.string() }).parse(await response.json());
                const receipt: BoundUpstreamReceipt = {
                  permit_id: row.permit_id!,
                  target_connection_id: row.target_connection_id,
                  target_grant_revision: row.target_grant_revision,
                  action_kind: row.action_kind,
                  presentation_hash: row.presentation_hash,
                  upstream_receipt_id: result.id,
                  evidence: { fixture: true },
                };
                return { kind: 'executed' as const, receipt };
              })();
              return {
                outcome,
                ended: outcome.then(() => {
                  drained.resolve();
                  return { fixture: 'drained' };
                }),
              };
            },
            verifyReceipt(
              _row: Parameters<typeof executor.verifyReceipt>[0],
              receipt: BoundUpstreamReceipt,
            ) {
              return (
                receiptId !== null &&
                receipt.upstream_receipt_id === receiptId &&
                received.length === 1
              );
            },
          },
        },
      },
    };
    try {
      const deps = { pool: db.pool, config };
      const identity = await createExecutorIdentity();
      // Pause may land after approval but before a permit. No capability call
      // starts until the owner explicitly resumes.
      await db.pool.query(
        'INSERT INTO account_background_pauses(owner_id,paused_since,updated_at) VALUES($1,clock_timestamp(),clock_timestamp())',
        [fixture.ownerId],
      );
      expect(await executeExternalAction(deps, identity, fixture.ownerId, ref.approval_id)).toBe(
        false,
      );
      expect(received).toHaveLength(0);
      expect((await read()).effect.permit_id).toBeNull();
      await db.pool.query(
        'UPDATE account_background_pauses SET resumed_at=clock_timestamp() WHERE owner_id=$1',
        [fixture.ownerId],
      );
      const winners = await Promise.all([
        executeExternalAction(deps, identity, fixture.ownerId, ref.approval_id),
        executeExternalAction(deps, identity, fixture.ownerId, ref.approval_id),
      ]);
      expect(winners.filter(Boolean)).toHaveLength(1);
      await drained.promise;
      expect(received).toEqual([emailAction]);
      expect((await read()).effect).toMatchObject({
        status: 'executed',
        upstream_receipt_id: receiptId,
      });
      // Drain persistence is independent from result persistence.
      await waitForDispatchEnd(ref.approval_id);
      expect((await read()).effect.dispatch_ended_at).not.toBeNull();
      expect(await executeExternalAction(deps, identity, fixture.ownerId, ref.approval_id)).toBe(
        false,
      );
      expect(received).toHaveLength(1);

      const uncertain = await seedExternalActionSource(db.pool, {
        ownerId: fixture.ownerId,
        delegation: randomUUID(),
        matter: randomUUID(),
      });
      if (emailAction.kind !== 'email_send') throw new Error('expected fixture email');
      uncertain.input.action = { ...emailAction, subject: 'Uncertain action' };
      const uncertainRef = await withOwnerTransaction(db.pool, fixture.ownerId, (client) =>
        createExternalAction(client, config, fixture.ownerId, uncertain.input),
      );
      const uncertainPath = `${root}/${uncertainRef.approval_id}`;
      const readUncertain = async () =>
        detailEnvelope.parse(await (await send(uncertainPath, { headers })).json()).data;
      const before = await readUncertain();
      expect(
        (
          await send(`${uncertainPath}/actions/confirm`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              idempotency_key: randomUUID(),
              presentation_hash: before.presentation_hash,
              seen_content: before.preview!.body,
            }),
          })
        ).status,
      ).toBe(200);
      expect(
        await executeExternalAction(deps, identity, fixture.ownerId, uncertainRef.approval_id),
      ).toBe(true);
      await waitForDispatchEnd(uncertainRef.approval_id);
      const unknown = await readUncertain();
      expect(unknown.effect.status).toBe('unknown');
      expect(unknown.can_reconcile).toBe(true);
      const reconciliation = {
        idempotency_key: randomUUID(),
        permit_id: unknown.effect.permit_id!.toUpperCase(),
        action_correlation_key: unknown.action_correlation_key,
        basis: 'Verified no acceptance through the controlled upstream ledger.',
        confirmed_not_effective: true,
      };
      const reconcile = (body: unknown, path = uncertainPath) =>
        send(`${path}/actions/reconcile`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        });
      const accepted = await reconcile(
        reconciliation,
        `${root}/${uncertainRef.approval_id.toUpperCase()}`,
      );
      expect(accepted.status).toBe(200);
      expect(operationEnvelope.parse(await accepted.json()).data).toMatchObject({
        action: 'resolve_not_effective',
        duplicate: false,
      });
      expect((await readUncertain()).effect.resolved_at).not.toBeNull();
      expect(
        operationEnvelope.parse(
          await (
            await reconcile({
              ...reconciliation,
              idempotency_key: reconciliation.idempotency_key.toUpperCase(),
              permit_id: reconciliation.permit_id.toLowerCase(),
            })
          ).json(),
        ).data.duplicate,
      ).toBe(true);
      expect((await reconcile({ ...reconciliation, basis: 'Different evidence' })).status).toBe(
        409,
      );
      expect(received).toHaveLength(2);
    } finally {
      await closeServer(upstream);
    }
  });
  test(`D8.external-action-disclosure.${mode}`, async () => {
    const fixture = await seedExternalActionSource(db.pool);
    const ref = await withOwnerTransaction(db.pool, fixture.ownerId, (client) =>
      createExternalAction(client, authority.config, fixture.ownerId, fixture.input),
    );
    const projection = createExternalActionApprovalProjection({
      pool: db.pool,
      config: authority.config,
    });
    const prepared = await projection.prepareDisclosure(fixture.ownerId, ref);
    expect(prepared).not.toBeNull();
    const before = await withOwnerTransaction(db.pool, fixture.ownerId, (client) =>
      projection.revalidateForDelivery(client, fixture.ownerId, prepared),
    );
    expect(before).toMatchObject({
      status: 'eligible',
      summary: {
        approval_kind: 'external_action',
        approval_id: ref.approval_id,
        href: `/external-action-approvals/${ref.approval_id}`,
      },
    });
    expect(JSON.stringify(before)).not.toContain('recipient@example.test');
    expect(
      await projection.readSummary(fixture.ownerId, {
        ...ref,
        approval_id: ref.approval_id.toUpperCase(),
      }),
    ).toEqual(before);
    // A prepared online verification is a single delivery attempt, not a cache.
    expect(
      await withOwnerTransaction(db.pool, fixture.ownerId, (client) =>
        projection.revalidateForDelivery(client, fixture.ownerId, prepared),
      ),
    ).toEqual({ status: 'skipped', reason: 'ineligible' });
    const resource = `${root}/${ref.approval_id}`;
    const headers = {
      cookie: `better-auth.session_token=${fixture.session!.token}`,
      origin,
      'x-csrf-token': fixture.session!.csrfToken,
      'content-type': 'application/json',
    };
    const send = (path: string, init: RequestInit = {}) =>
      mode === 'http'
        ? fetch(`${base}${path}`, init)
        : app.handle(new Request(`${base}${path}`, init));
    const response = await send(resource, { headers });
    const detail = detailEnvelope.parse(await response.json()).data;
    expect(
      (
        await send(`${resource}/actions/reject`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            idempotency_key: randomUUID(),
            presentation_hash: detail.presentation_hash,
            seen_content: detail.preview!.body,
          }),
        })
      ).status,
    ).toBe(200);
    expect(await projection.readSummary(fixture.ownerId, ref)).toEqual({
      status: 'skipped',
      reason: 'ineligible',
    });
  });
}
