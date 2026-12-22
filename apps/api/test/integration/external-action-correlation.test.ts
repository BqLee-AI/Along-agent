import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { withOwnerTransaction } from '../../src/db/transaction.js';
import {
  createExternalAction,
  createExternalActionApprovalProjection,
} from '../../src/features/approvals/public.js';
import { decideExternalAction } from '../../src/features/approvals/external-actions/service.js';
import { readExternalAction } from '../../src/features/approvals/external-actions/projection.js';
import {
  fixtureAuthority,
  seedExternalActionSource,
  emailAction,
} from '../helpers/external-action-fixture.js';
import { createIntegrationDatabase, type IntegrationDatabase } from './setup.js';

let db: IntegrationDatabase;
beforeAll(async () => {
  db = await createIntegrationDatabase();
}, 30000);
afterAll(async () => await db?.close());

test('same delegation refusal crosses distinct source runs but a new host delegation may propose', async () => {
  const first = await seedExternalActionSource(db.pool);
  const second = await seedExternalActionSource(db.pool, first);
  const { config } = fixtureAuthority();
  const deps = { pool: db.pool, config };
  const create = (fixture: typeof first) =>
    withOwnerTransaction(db.pool, fixture.ownerId, (client) =>
      createExternalAction(client, config, fixture.ownerId, fixture.input),
    );
  const a = await create(first),
    b = await create(second);
  expect(a.approval_id).not.toBe(b.approval_id);
  const viewer = { ownerId: first.ownerId, sessionId: first.session!.sessionId };
  const detail = await readExternalAction(deps, viewer, a.approval_id);
  const exact = {
    idempotency_key: randomUUID(),
    presentation_hash: detail.presentation_hash!,
    seen_content: detail.preview!.body,
  };
  const projection = createExternalActionApprovalProjection(deps);
  const prepared = await projection.prepareDisclosure(first.ownerId, b);
  expect(prepared).not.toBeNull();
  await decideExternalAction(deps, viewer, a.approval_id, { action: 'reject', body: exact });
  expect((await readExternalAction(deps, viewer, b.approval_id)).can_confirm).toBe(false);
  expect(
    await withOwnerTransaction(db.pool, first.ownerId, (client) =>
      projection.revalidateForDelivery(client, first.ownerId, prepared),
    ),
  ).toEqual({ status: 'skipped', reason: 'ineligible' });
  const third = await seedExternalActionSource(db.pool, first);
  await expect(create(third)).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
  expect(await create(first)).toEqual(a);
  const independent = await seedExternalActionSource(db.pool, {
    ...first,
    delegation: randomUUID(),
  });
  expect((await create(independent)).approval_id).not.toBe(a.approval_id);
});

test('one complete 80KiB replacement fits, escaped oversized proposal or edit preserves previous pending', async () => {
  const fixture = await seedExternalActionSource(db.pool);
  const { config } = fixtureAuthority();
  const deps = { pool: db.pool, config };
  if (emailAction.kind !== 'email_send') throw new Error('expected fixture email');
  fixture.input.action = { ...emailAction, body: 'a'.repeat(80 * 1024) };
  const create = () =>
    withOwnerTransaction(db.pool, fixture.ownerId, (client) =>
      createExternalAction(client, config, fixture.ownerId, fixture.input),
    );
  await expect(
    withOwnerTransaction(db.pool, fixture.ownerId, (client) =>
      createExternalAction(client, {}, fixture.ownerId, fixture.input),
    ),
  ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
  const oversized = { ...fixture.input, action: { ...emailAction, body: '\\'.repeat(70 * 1024) } };
  await expect(
    withOwnerTransaction(db.pool, fixture.ownerId, (client) =>
      createExternalAction(client, config, fixture.ownerId, oversized),
    ),
  ).rejects.toMatchObject({ errorCode: 'PAYLOAD_TOO_LARGE' });
  const a = await create();
  const viewer = { ownerId: fixture.ownerId, sessionId: fixture.session!.sessionId };
  const detail = await readExternalAction(deps, viewer, a.approval_id);
  const revision = {
    idempotency_key: randomUUID(),
    presentation_hash: detail.presentation_hash!,
    presentation_version: detail.presentation_version!,
    replacement: { ...emailAction, body: 'b'.repeat(80 * 1024) },
  };
  const receipt = await decideExternalAction(deps, viewer, a.approval_id, {
    action: 'revise',
    body: revision,
  });
  const b = await readExternalAction(deps, viewer, receipt.successor_approval_id!);
  expect(b.preview?.action).toEqual(revision.replacement);
  await expect(
    decideExternalAction(deps, viewer, b.approval_id, {
      action: 'revise',
      body: {
        ...revision,
        idempotency_key: randomUUID(),
        presentation_hash: b.presentation_hash!,
        replacement: { ...emailAction, body: '\\'.repeat(70 * 1024) },
      },
    }),
  ).rejects.toMatchObject({ errorCode: 'PAYLOAD_TOO_LARGE' });
  expect((await readExternalAction(deps, viewer, b.approval_id)).state).toBe('pending');
});

test('online disclosure does not hold owner lock; revoke before delivery permission is skipped', async () => {
  const fixture = await seedExternalActionSource(db.pool);
  const { config, revoke } = fixtureAuthority();
  const ref = await withOwnerTransaction(db.pool, fixture.ownerId, (client) =>
    createExternalAction(client, config, fixture.ownerId, fixture.input),
  );
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  config.source!.verifyOnline = async () => {
    started.resolve();
    await release.promise;
  };
  const projection = createExternalActionApprovalProjection({ pool: db.pool, config });
  const preparing = projection.prepareDisclosure(fixture.ownerId, ref);
  await started.promise;
  // The owner lock must be obtainable while the read-only remote verification waits.
  const other = db.connect();
  try {
    await withOwnerTransaction(other, fixture.ownerId, async (client) => {
      await client.query("SET LOCAL lock_timeout='1s'");
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [fixture.ownerId]);
      revoke();
    });
    // Simulate stale online success from both adapters. Final local recheck must win.
    config.targets!.email_send!.authority.verifyOnline = async () => {};
    release.resolve();
    const prepared = await preparing;
    expect(prepared).not.toBeNull();
    expect(
      await withOwnerTransaction(db.pool, fixture.ownerId, (client) =>
        projection.revalidateForDelivery(client, fixture.ownerId, prepared),
      ),
    ).toEqual({ status: 'skipped', reason: 'ineligible' });
  } finally {
    release.resolve();
    await other.end();
  }
});
