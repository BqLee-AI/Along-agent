import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import {
  RecurringReminderSchema,
  RecurringReminderListSchema,
  type RecurringCommand,
  type RecurringRule,
} from '@along/contracts';
import { createApp, type App } from '../../src/http/app.js';
import { serve } from '../../src/http/server.js';
import { runCancelPhase, runSchedulePhase } from '../../src/features/tasks/public.js';
import { FUTURE_REMINDER_WALL_TIME } from '../helpers/harness-consumer.js';
import {
  createIntegrationDatabase,
  seedAdmittedSession,
  type IntegrationDatabase,
} from '../integration/setup.js';

let db: IntegrationDatabase;
let server: Server;
let app: App;
let base: string;
const origin = new URL(process.env.APP_ORIGIN ?? 'http://localhost:3000').origin;
const path = '/api/v1/recurring-reminders';
const envelope = z.object({ code: z.literal(0), data: z.unknown() });
async function data(response: Response) {
  expect(response.status).toBe(200);
  return envelope.parse(await response.json()).data;
}

beforeAll(async () => {
  db = await createIntegrationDatabase();
  const deps = { pool: db.pool, tzdbVersion: 'fixture-v1' };
  app = createApp(deps);
  server = serve({ port: 0, deps });
  await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 30000);

afterAll(async () => {
  if (server) {
    const { promise, resolve } = Promise.withResolvers<void>();
    server.close(() => resolve());
    server.closeAllConnections();
    await promise;
  }
  await db?.close();
});

for (const mode of ['local', 'http'] as const) {
  test(`D8.recurring-reminders.${mode}`, async () => {
    const owner = await seedAdmittedSession(db.pool);
    const other = await seedAdmittedSession(db.pool);
    const send = (resource: string, init: RequestInit) =>
      mode === 'http'
        ? fetch(`${base}${resource}`, init)
        : app.handle(new Request(`${base}${resource}`, init));
    const get = (session = owner, resource = path) =>
      send(resource, {
        headers: { cookie: `better-auth.session_token=${session.token}` },
      });
    const post = (body: RecurringCommand, session = owner, headers: Record<string, string> = {}) =>
      send(path, {
        method: 'POST',
        headers: {
          cookie: `better-auth.session_token=${session.token}`,
          'content-type': 'application/json',
          'x-csrf-token': session.csrfToken,
          origin,
          ...headers,
        },
        body: JSON.stringify(body),
      });
    const accepted = async (response: Response) =>
      RecurringReminderSchema.parse(await data(response));
    const list = async (session = owner) =>
      RecurringReminderListSchema.parse(await data(await get(session))).items;
    const rule: RecurringRule = {
      start_local_date: FUTURE_REMINDER_WALL_TIME.slice(0, 10),
      time: '09:00',
      timezone_id: 'Asia/Shanghai',
      frequency: 'weekly',
      weekdays: [1, 2, 3, 4, 5],
      fold: 'ask',
      count: 5,
    };
    const create: RecurringCommand = {
      action: 'create',
      note: '核对账单',
      rule,
      idempotency_key: randomUUID(),
    };
    expect((await send(path, {})).status).toBe(401);
    expect(await list()).toEqual([]);
    expect((await post(create, owner, { 'x-csrf-token': 'wrong' })).status).toBe(403);
    expect((await post(create, owner, { origin: 'https://unrelated.invalid' })).status).toBe(403);
    expect((await post(create, owner, { origin: '' })).status).toBe(403);
    expect(await list()).toEqual([]);

    const created = await accepted(await post(create));
    expect(created.rule).toEqual(rule);
    expect(created.current?.wall_time.endsWith('T09:00:00')).toBe(true);
    expect(await accepted(await post(create))).toEqual(created);
    expect(await list()).toEqual([created]);
    expect(await list(other)).toEqual([]);
    const first = created.current!;
    const target = { series_id: created.series_id, revision: created.revision };
    const stop: RecurringCommand = { ...target, action: 'stop', idempotency_key: randomUUID() };
    expect([403, 404]).toContain((await post(stop, other)).status);
    expect(await list()).toEqual([created]);
    await runSchedulePhase(db.pool);
    const detail = await get(owner, `/api/v1/tasks/${first.task_id}`);
    expect(await data(detail)).toMatchObject({
      series_id: created.series_id,
      state: 'scheduled',
      schedule_receipt: `sched:${first.task_id}`,
    });
    expect(await data(await get(owner, '/api/v1/tasks'))).toMatchObject({ items: [] });

    const skipped = await accepted(
      await post({
        ...target,
        action: 'skip',
        original_slot_wall_time: first.original_slot_wall_time,
        idempotency_key: randomUUID(),
      }),
    );
    const second = skipped.current!;
    expect(second.task_id).not.toBe(first.task_id);
    await runSchedulePhase(db.pool);
    const overridden = await accepted(
      await post({
        ...target,
        action: 'override',
        original_slot_wall_time: second.original_slot_wall_time,
        wall_time: `${second.wall_time.slice(0, 10)}T10:00:00`,
        idempotency_key: randomUUID(),
      }),
    );
    expect(overridden.current).toMatchObject({
      original_slot_wall_time: second.original_slot_wall_time,
      wall_time: `${second.wall_time.slice(0, 10)}T10:00:00`,
    });
    const third = overridden.current!;
    expect(third.task_id).not.toBe(second.task_id);
    await runSchedulePhase(db.pool);
    expect(await accepted(await post(stop))).toMatchObject({ state: 'stopped', current: null });
    expect(await list(other)).toEqual([]);
    await runCancelPhase(db.pool);
    const { rows } = await db.pool.query(
      `SELECT id,state,recreated_from_task_id,wall_time FROM tasks WHERE owner_id=$1 AND series_id=$2 ORDER BY wall_time`,
      [owner.userId, created.series_id],
    );
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.id)).toEqual([first.task_id, second.task_id, third.task_id]);
    expect(rows.map((row) => row.wall_time)).toEqual([
      first.wall_time,
      second.wall_time,
      third.wall_time,
    ]);
    expect(rows[2]?.recreated_from_task_id).toBe(second.task_id);
    expect(rows.every((row) => row.state === 'cancelled')).toBe(true);
    const events = await db.pool.query(
      `SELECT task_id,type,evidence_ref FROM task_events WHERE owner_id=$1`,
      [owner.userId],
    );
    expect(
      events.rows
        .filter((row) => row.type === 'created')
        .map((row) => row.task_id)
        .sort(),
    ).toEqual([first.task_id, second.task_id, third.task_id].sort());
    expect(
      events.rows
        .filter((row) => row.type === 'cancel_requested')
        .map((row) => row.task_id)
        .sort(),
    ).toEqual([first.task_id, second.task_id, third.task_id].sort());
    for (const task of [first, second, third]) {
      expect(events.rows).toContainEqual({
        task_id: task.task_id,
        type: 'scheduled',
        evidence_ref: `sched:${task.task_id}`,
      });
      const { rows: receipts } = await db.pool.query(
        `SELECT id,expected_state_version,provider_receipt_id FROM outbox
         WHERE owner_id=$1 AND task_id=$2 AND command->>'kind'='cancel'`,
        [owner.userId, task.task_id],
      );
      expect(receipts).toHaveLength(1);
      const receipt = receipts[0]!;
      expect(receipt.provider_receipt_id).toBe(
        `pg-cancel:${receipt.id}:${receipt.expected_state_version}`,
      );
      expect(events.rows).toContainEqual({
        task_id: task.task_id,
        type: 'cancelled',
        evidence_ref: receipt.provider_receipt_id,
      });
    }
  }, 30000);
}
