import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { createServer as tcpServer, connect } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { withOwnerTransaction } from '../../src/db/transaction.js';
import {
  createExternalAction,
  decideExternalAction,
} from '../../src/features/approvals/external-actions/service.js';
import {
  loadApproval,
  type BoundUpstreamReceipt,
} from '../../src/features/approvals/external-actions/store.js';
import {
  acceptExternalActionReceipt,
  createExternalActionWorker,
  executeExternalAction,
  recoverExternalAction,
} from '../../src/features/approvals/external-actions/execution.js';
import {
  createExecutorIdentity,
  observeExecutorChild,
  verifyExecutorExit,
  type ExecutorIdentity,
} from '../../src/features/approvals/external-actions/process-identity.js';
import {
  emailAction,
  seedExternalActionSource,
  fixtureAuthority,
} from '../helpers/external-action-fixture.js';
import { createIntegrationDatabase, databaseUrl, type IntegrationDatabase } from './setup.js';

let database: IntegrationDatabase;
const enabled = Boolean(databaseUrl);
const fixture = fixtureAuthority();
const config = fixture.config;
const ledger = new Map<string, BoundUpstreamReceipt>();
config.targets!.email_send!.executor.verifyReceipt = (_row, receipt) =>
  isDeepStrictEqual(ledger.get(receipt.upstream_receipt_id), receipt);
const deps = () => ({ pool: database.pool, config });
const row = (owner: string, id: string) =>
  withOwnerTransaction(database.pool, owner, (c) => loadApproval(c, owner, id)).then((r) => r!);
async function approved(existing?: { ownerId: string; delegation: string; matter: string }) {
  const seed = await seedExternalActionSource(database.pool, existing);
  const ref = await withOwnerTransaction(database.pool, seed.ownerId, (c) =>
    createExternalAction(c, config, seed.ownerId, seed.input),
  );
  const r = await row(seed.ownerId, ref.approval_id);
  // Fixture uses the real append-only decision and state transition; existing
  // owner reuses its original session only when reconciliation is requested.
  await withOwnerTransaction(database.pool, seed.ownerId, async (c) => {
    await c.query("UPDATE external_action_approvals SET state='approved' WHERE id=$1", [r.id]);
    await c.query(
      "INSERT INTO external_action_decisions(owner_id,idempotency_key,target_approval_id,action,request_hash) VALUES($1,$2,$3,'confirm',$4)",
      [seed.ownerId, randomUUID(), r.id, 'a'.repeat(64)],
    );
  });
  return { ...seed, id: r.id };
}
async function upstream(reject = false) {
  const accepted = Promise.withResolvers<BoundUpstreamReceipt>();
  const received = Promise.withResolvers<void>();
  const partial = Promise.withResolvers<void>();
  let count = 0,
    response: ServerResponse | undefined,
    receipt: BoundUpstreamReceipt | undefined;
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('error', () => {});
    req.on('data', (chunk) => {
      body += chunk;
      partial.resolve();
    });
    req.on('end', () => {
      count++;
      const { action, binding } = JSON.parse(body);
      response = res;
      received.resolve();
      if (reject || !isDeepStrictEqual(action, emailAction)) return;
      // This upstream chooses the opaque receipt ID only once it has independently
      // accepted the complete action. The client supplies binding, never receipt.
      expect(binding).toEqual({
        permit_id: expect.any(String),
        target_connection_id: expect.any(String),
        target_grant_revision: expect.any(String),
        action_kind: 'email_send',
        presentation_hash: expect.any(String),
      });
      receipt = {
        ...binding,
        upstream_receipt_id: `Accepted-${randomUUID()}`,
        evidence: { fixture: true },
      };
      ledger.set(receipt!.upstream_receipt_id, receipt!);
      accepted.resolve(receipt!);
    });
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    accepted: accepted.promise,
    received: received.promise,
    partial: partial.promise,
    count: () => count,
    respond() {
      response!.statusCode = receipt ? 200 : 422;
      response!.end(receipt ? JSON.stringify(receipt) : '');
    },
    async close() {
      if (receipt) ledger.delete(receipt.upstream_receipt_id);
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      server.closeAllConnections();
      await closed.promise;
    },
  };
}
const worker = fileURLToPath(
  new URL('./external-action-execution-fault-child.ts', import.meta.url),
);
type Phase = { phase: string; identity?: ExecutorIdentity; pid?: number; permitted?: boolean };
async function child(
  seed: Awaited<ReturnType<typeof approved>>,
  url: string,
  mode: string,
  db = database.connectionString,
) {
  const p = spawn(process.execPath, ['--no-env-file', worker], {
    env: {
      ...process.env,
      ACTION_FAULT_INPUT: JSON.stringify({
        db,
        ownerId: seed.ownerId,
        approvalId: seed.id,
        url,
        mode,
      }),
    },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  p.stderr!.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  const messages = new Map<string, Phase>(),
    waiting = new Map<string, ReturnType<typeof Promise.withResolvers<Phase>>>();
  const exited = Promise.withResolvers<void>();
  p.on('message', (raw: unknown) => {
    const value = raw as Phase;
    messages.set(value.phase, value);
    waiting.get(value.phase)?.resolve(value);
  });
  p.once('exit', () => {
    exited.resolve();
    for (const [phase, w] of waiting)
      if (!messages.has(phase)) w.reject(new Error(`child exited before ${phase}: ${stderr}`));
  });
  p.once('error', (error) => {
    exited.reject(error);
    for (const w of waiting.values()) w.reject(error);
  });
  function phase(name: string) {
    const got = messages.get(name);
    if (got) return Promise.resolve(got);
    if (p.exitCode !== null || p.signalCode !== null)
      return Promise.reject(new Error(`child exited before ${name}: ${stderr}`));
    const pending = waiting.get(name);
    if (pending) return pending.promise;
    const w = Promise.withResolvers<Phase>();
    waiting.set(name, w);
    return w.promise;
  }
  const identity = (await phase('identity')).identity!;
  const observation = observeExecutorChild(p, identity);
  p.send('identity');
  return {
    p,
    identity,
    observation,
    phase,
    waitRequest<T>(event: Promise<T>): Promise<T> {
      return Promise.race([
        event,
        phase('finished').then(() => {
          throw new Error(`child finished before submitting request: ${stderr}`);
        }),
      ]);
    },
    send: (name: string) => p.send(name),
    async kill() {
      p.kill('SIGKILL');
      await exited.promise;
    },
    async close() {
      if (p.exitCode === null && p.signalCode === null) {
        p.kill('SIGKILL');
        await exited.promise;
      }
    },
  };
}
async function killBackend(pid: number) {
  expect(
    (await database.pool.query('SELECT pg_terminate_backend($1) AS terminated', [pid])).rows[0]
      .terminated,
  ).toBe(true);
}
// The test-owned loopback proxy drops the real server's COMMIT completion
// frame, not a mocked query Promise. Independent SQL must find the permit.
async function loseCommitAck() {
  const target = new URL(database.connectionString);
  const sockets = new Set<Socket>();
  const pgPort = Number(target.port),
    pgHost = target.hostname;
  const dropped = Promise.withResolvers<void>();
  const proxy = tcpServer((front) => {
    const back = connect(pgPort, pgHost);
    sockets.add(front);
    sockets.add(back);
    for (const s of [front, back]) {
      s.on('error', () => {});
      s.on('close', () => {
        sockets.delete(s);
        (s === front ? back : front).destroy();
      });
    }
    let startup = true,
      forward = Buffer.alloc(0),
      reverse = Buffer.alloc(0),
      permit = false,
      commit = false;
    front.on('data', (chunk) => {
      forward = Buffer.concat([forward, chunk]);
      while (forward.length >= (startup ? 4 : 5)) {
        const length = forward.readUInt32BE(startup ? 0 : 1) + (startup ? 0 : 1);
        if (forward.length < length) return;
        const frame = forward.subarray(0, length);
        forward = forward.subarray(length);
        if (startup) startup = false;
        else if (frame[0] === 81 || frame[0] === 80) {
          const text = frame.toString('utf8');
          if (text.includes("effect_state='dispatching'") && text.includes('UPDATE')) permit = true;
          if (permit && text.includes('COMMIT')) commit = true;
        }
        back.write(frame);
      }
    });
    back.on('data', (chunk) => {
      reverse = Buffer.concat([reverse, chunk]);
      while (reverse.length >= 5) {
        const size = reverse.readUInt32BE(1) + 1;
        if (reverse.length < size) return;
        const frame = reverse.subarray(0, size);
        reverse = reverse.subarray(size);
        if (commit && frame[0] === 67 && frame.toString('utf8', 5).startsWith('COMMIT')) {
          dropped.resolve();
          front.destroy();
          back.destroy();
          return;
        }
        front.write(frame);
      }
    });
  });
  const listening = Promise.withResolvers<void>();
  proxy.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  target.hostname = '127.0.0.1';
  target.port = String((proxy.address() as AddressInfo).port);
  target.searchParams.set('sslmode', 'disable');
  return {
    db: target.toString(),
    dropped: dropped.promise,
    async close() {
      const done = Promise.withResolvers<void>();
      proxy.close(() => done.resolve());
      for (const s of sockets) s.destroy();
      await done.promise;
    },
  };
}

describe.skipIf(!enabled)('external action real effect fault matrix', () => {
  beforeAll(async () => {
    database = await createIntegrationDatabase();
  }, 30000);
  afterAll(async () => {
    await database?.close();
  });
  test('independent worker scan preserves live dispatch and definitive original rejection', async () => {
    const seed = await approved();
    const up = await upstream(true);
    // A child holds the first worker's real effect transport while a second
    // independently scans the same DB, then the original receives a definite rejection.
    const c = await child(seed, up.url, 'normal');
    const independentPool = database.connect();
    const other = createExternalActionWorker({ pool: independentPool, config });
    try {
      await c.waitRequest(up.received);
      await other.tick();
      const active = await row(seed.ownerId, seed.id);
      expect(active.effect_state).toBe('dispatching');
      expect(active.dispatch_ended_at).toBeNull();
      // The complete request was seen but expressly rejected by the upstream.
      // Even a plausible opaque ID and exact local binding cannot prove acceptance.
      expect(
        await acceptExternalActionReceipt(deps(), seed.ownerId, seed.id, {
          permit_id: active.permit_id!,
          target_connection_id: active.target_connection_id,
          target_grant_revision: active.target_grant_revision,
          action_kind: active.action_kind,
          presentation_hash: active.presentation_hash,
          upstream_receipt_id: `Accepted-${randomUUID()}`,
          evidence: { fixture: true },
        }),
      ).toBe(false);
      up.respond();
      expect((await c.phase('finished')).permitted).toBe(true);
      await c.phase('end_persisted');
      await other.tick();
      expect((await row(seed.ownerId, seed.id)).effect_state).toBe('failed');
      expect(up.count()).toBe(1);
    } finally {
      other.stop();
      await independentPool.end();
      await c.close();
      await up.close();
    }
  }, 10000);
  test('persisted drain permits recovery while original process lives and a late outcome remains admissible', async () => {
    const seed = await approved(),
      up = await upstream();
    const c = await child(seed, up.url, 'drained_without_outcome');
    try {
      const receipt = await c.waitRequest(up.accepted);
      up.respond();
      await c.phase('outcome_ready');
      await c.phase('end_persisted');
      const drained = await row(seed.ownerId, seed.id);
      expect(drained.effect_state).toBe('dispatching');
      expect(drained.dispatch_end_reason).toBe('transport_drained');
      expect(
        await verifyExecutorExit(c.identity, drained.executor_process_identity!, c.observation),
      ).toBeNull();
      expect(await recoverExternalAction(deps(), seed.ownerId, seed.id, c.observation)).toBe(true);
      expect((await row(seed.ownerId, seed.id)).effect_state).toBe('unknown');
      c.send('outcome_ready');
      expect((await c.phase('finished')).permitted).toBe(true);
      const executed = await row(seed.ownerId, seed.id);
      expect(executed.effect_state).toBe('executed');
      expect(executed.upstream_receipt_id).toBe(receipt.upstream_receipt_id);
      expect(up.count()).toBe(1);
    } finally {
      await c.close();
      await up.close();
    }
  }, 10000);
  test('corrupt frozen facts fail direct eligibility, receipt acceptance and do not starve scan', async () => {
    const bad = await approved();
    const good = await approved();
    const up = await upstream();
    const c = await child(good, up.url, 'normal');
    const identity = await createExecutorIdentity();
    // Simulate pre-existing corrupt storage, not a legal application update.
    async function corrupt(seed: typeof bad) {
      await withOwnerTransaction(database.pool, seed.ownerId, async (client) => {
        await client.query(
          'ALTER TABLE external_action_approvals DISABLE TRIGGER external_action_approval_guard',
        );
        await client.query(
          "UPDATE external_action_approvals SET seen_content='tampered' WHERE id=$1",
          [seed.id],
        );
        await client.query('SET CONSTRAINTS ALL IMMEDIATE');
        await client.query(
          'ALTER TABLE external_action_approvals ENABLE TRIGGER external_action_approval_guard',
        );
      });
    }
    const prepared = new Set<string>();
    const scanConfig = fixtureAuthority().config;
    scanConfig.targets!.email_send!.executor.prepare = async (r) => {
      prepared.add(r.id);
      throw new Error('fixture transport unavailable');
    };
    const scanner = createExternalActionWorker({ pool: database.pool, config: scanConfig });
    try {
      const receipt = await c.waitRequest(up.accepted);
      await corrupt(bad);
      await expect(
        executeExternalAction(deps(), identity, bad.ownerId, bad.id),
      ).rejects.toMatchObject({
        code: 400001, // PRESENTATION_MISMATCH maps to HTTP 409.
        errorCode: 'PRESENTATION_MISMATCH',
      });
      expect((await row(bad.ownerId, bad.id)).permit_id).toBeNull();
      const next = await approved();
      await scanner.tick();
      expect(prepared.has(bad.id)).toBe(false);
      expect(prepared.has(next.id)).toBe(true);
      await c.kill();
      await recoverExternalAction(deps(), good.ownerId, good.id, c.observation);
      await corrupt(good);
      expect(await acceptExternalActionReceipt(deps(), good.ownerId, good.id, receipt)).toBe(false);
      expect((await row(good.ownerId, good.id)).effect_state).toBe('unknown');
    } finally {
      scanner.stop();
      await c.close();
      await up.close();
    }
  }, 10000);
  test('timeout while transport lives: unknown, no end until socket closes', async () => {
    const seed = await approved(),
      up = await upstream();
    const c = await child(seed, up.url, 'timeout');
    try {
      await c.waitRequest(up.accepted);
      await c.phase('timeout_ready');
      c.send('timeout_ready');
      expect((await c.phase('finished')).permitted).toBe(true);
      expect((await row(seed.ownerId, seed.id)).effect_state).toBe('unknown');
      expect((await row(seed.ownerId, seed.id)).dispatch_ended_at).toBeNull();
      expect(up.count()).toBe(1);
      up.respond();
      await c.phase('closed');
      await c.phase('end_persisted');
      expect((await row(seed.ownerId, seed.id)).dispatch_end_reason).toBe('transport_drained');
    } finally {
      await c.close();
      await up.close();
    }
  }, 10000);
  test('committed permit then process killed before write: strong original exit only', async () => {
    const seed = await approved(),
      up = await upstream();
    const c = await child(seed, up.url, 'before_write');
    try {
      await c.phase('before_write');
      const initial = await row(seed.ownerId, seed.id);
      expect(initial.effect_state).toBe('dispatching');
      expect(await recoverExternalAction(deps(), seed.ownerId, seed.id, c.observation)).toBe(false);
      expect((await row(seed.ownerId, seed.id)).effect_state).toBe('dispatching');
      expect(
        await verifyExecutorExit(c.identity, initial.executor_process_identity!, c.observation),
      ).toBeNull();
      await c.kill();
      expect(up.count()).toBe(0);
      expect(
        await verifyExecutorExit(
          { ...c.identity, instanceId: randomUUID() },
          initial.executor_process_identity!,
          c.observation,
        ),
      ).toBeNull();
      const invisible = { ...initial.executor_process_identity!, pid_namespace: 'other-namespace' };
      expect(
        await verifyExecutorExit({ ...c.identity, processIdentity: invisible }, invisible),
      ).toBeNull();
      if (process.platform === 'linux')
        expect(
          await verifyExecutorExit(c.identity, initial.executor_process_identity!),
        ).not.toBeNull();
      await recoverExternalAction(deps(), seed.ownerId, seed.id, c.observation);
      const ended = await row(seed.ownerId, seed.id);
      expect(ended.effect_state).toBe('unknown');
      expect(ended.dispatch_end_reason).toBe('process_exit_verified');
      expect(ended.permit_id).toBe(initial.permit_id);
    } finally {
      await c.close();
      await up.close();
    }
  }, 10000);
  test('upstream accepts then kill before receipt; verify late bound receipt', async () => {
    const seed = await approved(),
      up = await upstream();
    const c = await child(
      { ...seed, ownerId: seed.ownerId.toUpperCase(), id: seed.id.toUpperCase() },
      up.url,
      'normal',
    );
    try {
      const receipt = await c.waitRequest(up.accepted);
      await c.kill();
      await recoverExternalAction(
        deps(),
        seed.ownerId.toUpperCase(),
        seed.id.toUpperCase(),
        c.observation,
      );
      expect((await row(seed.ownerId, seed.id)).effect_state).toBe('unknown');
      const retry = await seedExternalActionSource(database.pool, {
        ownerId: seed.ownerId,
        delegation: randomUUID(),
        matter: seed.matter,
      });
      await expect(
        withOwnerTransaction(database.pool, seed.ownerId, (client) =>
          createExternalAction(client, config, seed.ownerId, retry.input),
        ),
      ).rejects.toMatchObject({
        errorCode: 'STATE_CONFLICT',
        details: {
          approval_kind: 'external_action',
          approval_id: seed.id,
          reason: 'related_effect_unknown',
        },
      });
      for (const invalid of [
        { ...receipt, upstream_receipt_id: `fixture:${receipt.permit_id}` },
        { ...receipt, upstream_receipt_id: 'unaccepted' },
        { ...receipt, upstream_receipt_id: '' },
        { ...receipt, permit_id: undefined } as unknown as BoundUpstreamReceipt,
        { ...receipt, presentation_hash: '' },
        { ...receipt, target_connection_id: randomUUID() },
        { ...receipt, target_grant_revision: randomUUID() },
        { ...receipt, permit_id: randomUUID() },
      ])
        expect(await acceptExternalActionReceipt(deps(), seed.ownerId, seed.id, invalid)).toBe(
          false,
        );
      expect(
        await acceptExternalActionReceipt(
          deps(),
          seed.ownerId.toUpperCase(),
          seed.id.toUpperCase(),
          {
            ...receipt,
            permit_id: receipt.permit_id.toUpperCase(),
            target_connection_id: receipt.target_connection_id.toUpperCase(),
            target_grant_revision: receipt.target_grant_revision.toUpperCase(),
          },
        ),
      ).toBe(true);
      expect(await acceptExternalActionReceipt(deps(), seed.ownerId, seed.id, receipt)).toBe(true);
      expect(
        await acceptExternalActionReceipt(deps(), seed.ownerId, seed.id, {
          ...receipt,
          upstream_receipt_id: receipt.upstream_receipt_id.toLowerCase(),
        }),
      ).toBe(false);
      expect((await row(seed.ownerId, seed.id)).upstream_receipt_id).toBe(
        receipt.upstream_receipt_id,
      );
      expect(up.count()).toBe(1);
    } finally {
      await c.close();
      await up.close();
    }
  }, 10000);
  test('partial request never earns an upstream receipt even after process exit', async () => {
    const seed = await approved(),
      up = await upstream();
    const c = await child(seed, up.url, 'partial');
    try {
      await c.waitRequest(up.partial);
      const original = await row(seed.ownerId, seed.id);
      await c.kill();
      await recoverExternalAction(deps(), seed.ownerId, seed.id, c.observation);
      expect(up.count()).toBe(0);
      expect(
        await acceptExternalActionReceipt(deps(), seed.ownerId, seed.id, {
          permit_id: original.permit_id!,
          target_connection_id: original.target_connection_id,
          target_grant_revision: original.target_grant_revision,
          action_kind: original.action_kind,
          presentation_hash: original.presentation_hash,
          upstream_receipt_id: `fixture:${original.permit_id}`,
          evidence: { fixture: true },
        }),
      ).toBe(false);
      expect((await row(seed.ownerId, seed.id)).effect_state).toBe('unknown');
    } finally {
      await c.close();
      await up.close();
    }
  }, 10000);
  test('termination of original PG backend while effect transport alive is not dispatch end', async () => {
    const seed = await approved(),
      up = await upstream();
    const sibling = await approved({
      ownerId: seed.ownerId,
      delegation: seed.delegation,
      matter: seed.matter,
    });
    const c = await child(seed, up.url, 'normal');
    try {
      const committed = await c.phase('committed');
      await c.waitRequest(up.accepted);
      await killBackend(committed.pid!);
      await recoverExternalAction(deps(), seed.ownerId, seed.id, c.observation);
      const live = await row(seed.ownerId, seed.id);
      expect(live.dispatch_ended_at).toBeNull();
      expect(live.effect_state).toBe('dispatching');
      expect((await row(seed.ownerId, sibling.id)).blocked_by_approval_id).toBe(seed.id);
      const other = await child(sibling, up.url, 'normal');
      try {
        expect((await other.phase('finished')).permitted).toBe(false);
        expect(up.count()).toBe(1);
      } finally {
        await other.close();
      }
    } finally {
      await c.close();
      await up.close();
    }
  }, 10000);
  test('backend killed before commit and real COMMIT acknowledgement dropped: zero writes', async () => {
    const up = await upstream(),
      before = await approved();
    const a = await child(before, up.url, 'before_commit');
    try {
      const phase = await a.phase('before_commit');
      await killBackend(phase.pid!);
      a.send('before_commit');
      expect((await a.phase('finished')).permitted).toBe(false);
      expect((await row(before.ownerId, before.id)).permit_id).toBeNull();
    } finally {
      await a.close();
    }
    const after = await approved(),
      proxy = await loseCommitAck();
    const b = await child(after, up.url, 'normal', proxy.db);
    try {
      await proxy.dropped;
      expect((await b.phase('finished')).permitted).toBe(false);
      const persisted = await row(after.ownerId, after.id);
      expect(persisted.permit_id).not.toBeNull();
      expect(persisted.effect_state).toBe('unknown');
      expect(persisted.dispatch_end_reason).toBe('never_started');
      expect(up.count()).toBe(0);
    } finally {
      await b.close();
      await proxy.close();
      await up.close();
    }
  }, 15000);
  test('result transaction backend killed after effect, recover only through original exit and receipt', async () => {
    const seed = await approved(),
      up = await upstream();
    const c = await child(seed, up.url, 'result_commit');
    try {
      const receipt = await c.waitRequest(up.accepted);
      up.respond();
      const phase = await c.phase('result_commit');
      await killBackend(phase.pid!);
      c.send('result_commit');
      await c.phase('result_lost');
      await c.kill();
      await recoverExternalAction(deps(), seed.ownerId, seed.id, c.observation);
      expect((await row(seed.ownerId, seed.id)).effect_state).toBe('unknown');
      expect(await acceptExternalActionReceipt(deps(), seed.ownerId, seed.id, receipt)).toBe(true);
      expect(up.count()).toBe(1);
    } finally {
      await c.close();
      await up.close();
    }
  }, 10000);
  test('manual resolution plus contradictory late receipt blocks new unpermitted candidate', async () => {
    const seed = await approved(),
      up = await upstream();
    const c = await child(seed, up.url, 'normal');
    try {
      const receipt = await c.waitRequest(up.accepted);
      await c.kill();
      await recoverExternalAction(deps(), seed.ownerId, seed.id, c.observation);
      const ended = await row(seed.ownerId, seed.id);
      await decideExternalAction(
        deps(),
        { ownerId: seed.ownerId, sessionId: seed.session!.sessionId },
        seed.id,
        {
          action: 'resolve_not_effective',
          body: {
            idempotency_key: randomUUID(),
            permit_id: ended.permit_id!,
            action_correlation_key: ended.action_correlation_key,
            basis: 'checked controlled upstream',
            confirmed_not_effective: true,
          },
        },
      );
      const next = await approved({
        ownerId: seed.ownerId,
        delegation: randomUUID(),
        matter: seed.matter,
      });
      const other = await child(next, up.url, 'before_prepare_return');
      try {
        await other.phase('prepared');
        expect(await acceptExternalActionReceipt(deps(), seed.ownerId, seed.id, receipt)).toBe(
          true,
        );
        other.send('prepared');
        expect((await other.phase('finished')).permitted).toBe(false);
        const blocked = await row(seed.ownerId, next.id);
        expect(blocked.blocked_by_approval_id).toBe(seed.id);
        expect(blocked.permit_id).toBeNull();
        expect(up.count()).toBe(1);
        expect((await row(seed.ownerId, seed.id)).effect_state).toBe('executed');
        const decisions = await withOwnerTransaction(database.pool, seed.ownerId, (c) =>
          c.query<{ action: string }>(
            'SELECT action FROM external_action_decisions WHERE target_approval_id=$1 ORDER BY action',
            [seed.id],
          ),
        );
        expect(decisions.rows.map((d) => d.action)).toEqual(['confirm', 'resolve_not_effective']);
      } finally {
        await other.close();
      }
    } finally {
      await c.close();
      await up.close();
    }
    // Opposite race: if the new permit is already committed, the late receipt
    // must not retroactively retract it or fabricate a transport-end fact.
    const prior = await approved(),
      priorUp = await upstream(),
      first = await child(prior, priorUp.url, 'normal');
    try {
      const receipt = await first.waitRequest(priorUp.accepted);
      await first.kill();
      await recoverExternalAction(deps(), prior.ownerId, prior.id, first.observation);
      const ended = await row(prior.ownerId, prior.id);
      await decideExternalAction(
        deps(),
        { ownerId: prior.ownerId, sessionId: prior.session!.sessionId },
        prior.id,
        {
          action: 'resolve_not_effective',
          body: {
            idempotency_key: randomUUID(),
            permit_id: ended.permit_id!,
            action_correlation_key: ended.action_correlation_key,
            basis: 'checked controlled upstream',
            confirmed_not_effective: true,
          },
        },
      );
      const next = await approved({
        ownerId: prior.ownerId,
        delegation: randomUUID(),
        matter: prior.matter,
      });
      const second = await child(next, priorUp.url, 'before_write');
      try {
        await second.phase('before_write');
        const permitted = await row(prior.ownerId, next.id);
        expect(await acceptExternalActionReceipt(deps(), prior.ownerId, prior.id, receipt)).toBe(
          true,
        );
        const after = await row(prior.ownerId, next.id);
        expect(after.permit_id).toBe(permitted.permit_id);
        expect(after.effect_state).toBe('dispatching');
        expect(after.blocked_by_approval_id).toBeNull();
        expect(after.dispatch_ended_at).toBeNull();
        expect(priorUp.count()).toBe(1);
      } finally {
        await second.close();
      }
    } finally {
      await first.close();
      await priorUp.close();
    }
  }, 15000);
});
