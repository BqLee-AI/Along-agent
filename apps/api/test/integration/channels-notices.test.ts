import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { withOwnerTransaction } from '../../src/db/transaction.js';
import {
  createExternalAction,
  createTaskApproval,
  rejectApproval,
  reviseApproval,
  verifyDocumentApprovalForNotice,
  type ExternalActionConfig,
} from '../../src/features/approvals/public.js';
import {
  buildDeliveryIdempotencyKey,
  createChannelBindings,
  deliverOneChannelItem,
  enqueueChannelDelivery,
  readNotificationPreferences,
  upsertNotificationPreference,
  WECHAT_ILINK_CAPABILITIES,
  type ChannelDeliveryCandidate,
  type ChannelSendResult,
  type DeliveryStatus,
} from '../../src/features/channels/public.js';
import { createLocalInAppProvider } from '../../src/features/notifications/public.js';
import {
  applyRecurringReminder,
  getTaskDetail,
  readTaskActivity,
  recordReminderCancelBreachIfCancelled,
  requestCancel,
  runClaimPhase,
  runMissedPhase,
  runSchedulePhase,
  runSendPhase,
  verifyReminderDeliverySource,
} from '../../src/features/tasks/public.js';
import { loadTimeContext } from '../../src/features/time/public.js';
import { archiveCloudWorkspace } from '../../src/features/workspaces/cloud/archive.js';
import { cloudGrant } from '../../src/features/workspaces/public.js';
import { createApp } from '../../src/http/app.js';
import {
  convergePausedChannelDeliveries,
  runUnifiedChannelDeliveryTick,
} from '../../src/worker/channel-deliveries.js';
import {
  createFixtureExternalActionConfig,
  enqueueDocApprovalNotice,
  insertToolInvocationRow,
  installChannelTestEnv,
  seedActiveWechatBinding,
  seedHarnessRunWithInvocations,
  waitForPgBlocker,
  withCloudWorkspaceEnv,
} from '../helpers/channels-fixture.js';
import { createIsolatedSchemaDatabase } from '../helpers/pg.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;
const INIT_ROLES = new URL('../../../../infra/db/init-roles.sql', import.meta.url);

async function seedDirectReminderTask(
  pool: Pool,
  ownerId: string,
  fireAt: Date,
  note = '吃维生素',
) {
  const taskId = randomUUID();
  const fireIso = fireAt.toISOString();
  await withOwnerTransaction(pool, ownerId, async (client) => {
    const { invocationIds } = await seedHarnessRunWithInvocations(client, ownerId, {
      invocationCount: 1,
      toolId: 'create_reminder',
    });
    await client.query(
      `INSERT INTO tasks (id, owner_id, kind, source_invocation_id, fire_at_utc, wall_time,
        timezone_id, fold, resolved_utc_offset_seconds, tzdb_version, occurrence, state,
        state_version, original_note)
       VALUES ($1,$2,'notify_only',$3,$4,'2027-01-01 09:00','Asia/Shanghai',0,28800,'fixture-v1',
               'once','saved',1,$5)`,
      [taskId, ownerId, invocationIds[0]!, fireIso, note],
    );
    await client.query(
      `INSERT INTO task_events (id, owner_id, task_id, state_version, type, evidence_ref)
       VALUES (gen_random_uuid(), $1, $2, 1, 'created', 'local')`,
      [ownerId, taskId],
    );
    await client.query(
      `INSERT INTO outbox (id, owner_id, task_id, expected_state_version, command, idempotency_key, status)
       VALUES (gen_random_uuid(), $1, $2, 1, $3::jsonb, $4, 'pending')`,
      [
        ownerId,
        taskId,
        JSON.stringify({
          kind: 'schedule',
          task_id: taskId,
          fire_at_utc: fireIso,
          timezone_id: 'Asia/Shanghai',
          expected_state_version: 1,
          idempotency_key: `schedule:${taskId}`,
        }),
        `schedule:${taskId}`,
      ],
    );
  });
  return { taskId, fireAt, fireIso };
}

maybe('#401 Inc-3: reminder optional push & typed approval notices (PG16)', () => {
  const timeContext = loadTimeContext('fixture-v1');
  let restoreEnv: (() => void) | undefined;
  let db: IntegrationDatabase;
  let pool: Pool;

  beforeAll(async () => {
    restoreEnv = installChannelTestEnv();
    db = await createIntegrationDatabase();
    pool = db.pool;
  });

  afterAll(async () => {
    await db?.close();
    restoreEnv?.();
  });

  const readDeliveryBySource = async (ownerId: string, sourceId: string) =>
    (
      await pool.query<{ status: string; failure_code: string | null }>(
        `SELECT status, failure_code FROM channel_deliveries WHERE owner_id=$1 AND source_id=$2`,
        [ownerId, sourceId],
      )
    ).rows[0];

  const readDeliveryById = async (id: string) =>
    (
      await pool.query<{
        status: string;
        failure_code: string | null;
        attempt_count: number;
        updated_at: Date;
      }>(
        `SELECT status, failure_code, attempt_count, updated_at FROM channel_deliveries WHERE id=$1`,
        [id],
      )
    ).rows[0]!;

  const readCandidateBySource = async (ownerId: string, sourceId: string) =>
    (
      await pool.query<ChannelDeliveryCandidate>(
        `SELECT id, owner_id, channel_kind, binding_id, source_kind, source_id, metadata_json
           FROM channel_deliveries WHERE owner_id=$1 AND source_id=$2`,
        [ownerId, sourceId],
      )
    ).rows[0]!;

  const seedAndFireTask = async (
    ownerId: string,
    fireAt: Date,
    note: string,
    provider: ReturnType<typeof createLocalInAppProvider>,
    sendNow: Date,
  ) => {
    const task = await seedDirectReminderTask(pool, ownerId, fireAt, note);
    await runSchedulePhase(pool);
    await runClaimPhase(pool, 'w1', sendNow);
    await runSendPhase(pool, provider, sendNow.getTime());
    return task;
  };

  const emailPayload = (subject: string, recipient: string, body = '正文') => ({
    kind: 'email_send' as const,
    sender: 'me@example.test',
    envelope_recipients: [recipient],
    to: [recipient],
    cc: [],
    bcc: [],
    subject,
    body,
  });

  test('minimal grant lets real along_worker member acquire FOR SHARE without widening column UPDATE', async () => {
    // Never execute init-roles.sql, CREATE ROLE along_worker, or ALTER ROLE existing along_app/along_worker.
    // Precondition: cluster must already have along_worker provisioned (as CI database.sh does).
    const check = new Pool({ connectionString: databaseUrl!, max: 1 });
    try {
      const exists = (
        await check.query<{ exists: boolean }>(
          `SELECT EXISTS(SELECT 1 FROM pg_roles WHERE rolname = 'along_worker') AS exists`,
        )
      ).rows[0]?.exists;
      if (!exists) {
        throw new Error(
          'Precondition failed: role along_worker must exist before running channel preference privilege test',
        );
      }
    } finally {
      await check.end();
    }

    const iso = await createIsolatedSchemaDatabase(databaseUrl!, { applyMigrations: true });
    const workerRole = `tmp_wrk_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const rolePass = randomBytes(16).toString('hex');
    const url = new URL(iso.connectionString);
    const workerUrl = new URL(iso.connectionString);
    workerUrl.username = workerRole;
    workerUrl.password = rolePass;
    let workerPool: Pool | null = null;
    const errors: unknown[] = [];
    try {
      const initRolesSql = await readFile(INIT_ROLES, 'utf8');
      expect(initRolesSql).toContain(
        'GRANT UPDATE (updated_at) ON TABLE %I.channel_notification_preferences TO along_worker',
      );
      expect(initRolesSql).not.toMatch(
        /GRANT\s+[^;]*\bUPDATE\b\s+ON\s+TABLE\s+%[^;]*channel_notification_preferences\s+TO\s+along_worker/i,
      );

      // Disposable LOGIN member of along_worker; schema USAGE only applies to this isolated schema.
      await iso.pool.query(
        `CREATE ROLE ${workerRole} LOGIN PASSWORD '${rolePass}' IN ROLE along_worker`,
      );
      await iso.pool.query(`GRANT USAGE ON SCHEMA ${iso.schema} TO along_worker`);

      const session = await seedAdmittedSession(iso.pool, { timezoneId: 'Asia/Shanghai' });
      const ownerId = session.userId;
      await seedActiveWechatBinding(iso.pool, ownerId);
      await upsertNotificationPreference(iso.pool, ownerId, {
        sourceKind: 'reminder',
        enabled: true,
      });

      workerPool = new Pool({ connectionString: workerUrl.toString(), max: 2 });
      const client = await workerPool.connect();
      try {
        await client.query(`SET search_path TO ${iso.schema}`);
        // FOR SHARE as along_worker member MUST succeed,
        // while UPDATE on enabled, binding_id, and revision MUST remain denied.
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.current_owner_id', $1, true)`, [ownerId]);
        const { rows } = await client.query<{ enabled: boolean }>(
          `SELECT enabled FROM channel_notification_preferences
            WHERE owner_id = $1 AND source_kind = 'reminder' AND channel_kind = 'wechat_ilink'
            FOR SHARE`,
          [ownerId],
        );
        expect(rows[0]?.enabled).toBe(true);
        for (const col of ['enabled = false', 'binding_id = NULL', 'revision = 99']) {
          await expect(
            client.query(`UPDATE channel_notification_preferences SET ${col} WHERE owner_id = $1`, [
              ownerId,
            ]),
          ).rejects.toThrow(/permission denied/i);
          await client.query('ROLLBACK');
          await client.query('BEGIN');
          await client.query(`SELECT set_config('app.current_owner_id', $1, true)`, [ownerId]);
        }
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
    } catch (err) {
      errors.push(err);
    } finally {
      if (workerPool) await workerPool.end().catch((e: unknown) => errors.push(e));
      await iso.close().catch((e: unknown) => errors.push(e));
      try {
        const admin = new Pool({ connectionString: url.toString(), max: 1 });
        try {
          await admin.query(`DROP ROLE IF EXISTS ${workerRole}`);
        } finally {
          await admin.end();
        }
      } catch (e: unknown) {
        errors.push(e);
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, 'channel preference role test failed');
  });

  test('V1 & V2: binding without pref sends inapp only; enabled pref enqueues on fired, delivers once with deterministic client_id, and splits TaskDetail/activity', async () => {
    const session = await seedAdmittedSession(pool, { timezoneId: 'Asia/Shanghai' });
    const ownerId = session.userId;
    const { bindingId } = await seedActiveWechatBinding(pool, ownerId);
    const receivePool = db.connect();
    try {
      const provider = createLocalInAppProvider(receivePool);
      const fireAt = new Date(Date.now() - 2_000);
      const claimNow = new Date(fireAt.getTime() + 2_500);

      // V1: binding active, preference NOT enabled -> inapp only.
      const t1 = await seedAndFireTask(ownerId, fireAt, '喝水 V1', provider, claimNow);
      const d1 = await pool.query(
        `SELECT * FROM channel_deliveries WHERE owner_id = $1 AND source_kind = 'reminder' AND source_id = $2`,
        [ownerId, t1.taskId],
      );
      expect(d1.rowCount).toBe(0);

      // V2: enable reminder preference -> fired enqueues delivery with frozen inapp copy.
      await upsertNotificationPreference(pool, ownerId, { sourceKind: 'reminder', enabled: true });
      const t2 = await seedAndFireTask(ownerId, fireAt, '吃药 V2', provider, claimNow);
      const { rows: dlvs } = await pool.query<{
        id: string;
        binding_id: string;
        client_id: string;
        payload_text: string;
        status: string;
        expires_at: Date;
        metadata_json: {
          pref_revision: number;
          expected_state_version: number;
          fire_at_utc: string;
        };
      }>(
        `SELECT id, binding_id, client_id, payload_text, status, expires_at, metadata_json
           FROM channel_deliveries
          WHERE owner_id = $1 AND source_kind = 'reminder' AND source_id = $2`,
        [ownerId, t2.taskId],
      );
      expect(dlvs).toHaveLength(1);
      expect(dlvs[0]!.binding_id).toBe(bindingId);
      expect(dlvs[0]!.client_id).toBe(`along-dlv-${dlvs[0]!.id}`);
      expect(dlvs[0]!.payload_text).toContain('吃药 V2');
      expect(dlvs[0]!.metadata_json.pref_revision).toBe(1);
      expect(dlvs[0]!.expires_at.getTime()).toBe(t2.fireAt.getTime() + 15 * 60_000);

      const calls: string[] = [];
      await runUnifiedChannelDeliveryTick(pool, {
        now: () => new Date(t2.fireAt.getTime() + 5_000),
        send: async (_ct, _o, _b, _r, _text, clientId): Promise<ChannelSendResult> => {
          calls.push(clientId);
          return { status: 'accepted', receiptId: '123456', transportInvoked: true };
        },
      });
      expect(calls).toEqual([dlvs[0]!.client_id]);

      const detail = await getTaskDetail({ pool }, ownerId, t2.taskId);
      expect(detail.notifications).toHaveLength(1);
      expect(detail.external_deliveries).toHaveLength(1);
      expect(detail.external_deliveries[0]).toMatchObject({
        id: dlvs[0]!.id,
        channel_kind: 'wechat_ilink',
        status: 'accepted',
        client_id: dlvs[0]!.client_id,
        provider_receipt_id: '123456',
        attempt_count: 1,
      });

      const entries = await readTaskActivity(pool, {
        ownerId,
        sessionId: session.sessionId,
        limit: 50,
      });
      expect(entries.some((e) => e.id.startsWith('reminder-notice:'))).toBe(true);
      const extEntry = entries.find((e) => e.id === `reminder-channel:${dlvs[0]!.id}`);
      expect(extEntry?.status).toBe('accepted');
      expect(extEntry?.label).toContain('不代表手机实收');
    } finally {
      await receivePool.end();
    }
  });

  test('V3: due control fires once; cancel, recurring single skip, and series stop yield zero calls across 2 ticks', async () => {
    const session = await seedAdmittedSession(pool, { timezoneId: 'Asia/Shanghai' });
    const ownerId = session.userId;
    await seedActiveWechatBinding(pool, ownerId);
    await upsertNotificationPreference(pool, ownerId, { sourceKind: 'reminder', enabled: true });
    const receivePool = db.connect();
    try {
      const baseProvider = createLocalInAppProvider(receivePool);
      const fireAt = new Date(Date.now() - 2_000);
      const claimNow = new Date(fireAt.getTime() + 2_500);

      // Control group: uncancelled due task genuinely fires and invokes external transport once.
      let controlInapp = 0;
      let controlExt = 0;
      const control = await seedAndFireTask(
        ownerId,
        fireAt,
        '对照组',
        async (notice) => {
          controlInapp++;
          return baseProvider(notice);
        },
        claimNow,
      );
      await runUnifiedChannelDeliveryTick(pool, {
        now: () => claimNow,
        send: async () => {
          controlExt++;
          return { status: 'accepted', receiptId: 'ctl-1', transportInvoked: true };
        },
      });
      expect(controlInapp).toBe(1);
      expect(controlExt).toBe(1);

      // 1. Single due reminder cancelled -> 2 ticks yield 0 fired, 0 enqueued, 0 calls.
      let inappCalls = 0;
      const countingProvider = async (notice: Parameters<typeof baseProvider>[0]) => {
        inappCalls++;
        return baseProvider(notice);
      };
      const t = await seedDirectReminderTask(pool, ownerId, fireAt, '已到点待取消');
      await runSchedulePhase(pool);
      await requestCancel({ pool, timeContext }, ownerId, t.taskId, {
        idempotency_key: randomUUID(),
      });

      // Helper to seed a genuinely due recurring occurrence without violating tasks_guard_frozen_fields.
      async function seedDueRecurring(startDate: string, note: string) {
        const seriesId = randomUUID();
        const taskId = randomUUID();
        const fireIso = fireAt.toISOString();
        const rule = {
          frequency: 'daily',
          start_local_date: startDate,
          time: '23:55',
          timezone_id: 'Asia/Shanghai',
          fold: 'first',
        };
        await withOwnerTransaction(pool, ownerId, async (client) => {
          await client.query(
            `INSERT INTO recurring_reminder_series (id, owner_id, revision, note, rule, state)
             VALUES ($1, $2, 1, $3, $4::jsonb, 'active')`,
            [seriesId, ownerId, note, JSON.stringify(rule)],
          );
          await client.query(
            `INSERT INTO tasks (id, owner_id, kind, fire_at_utc, wall_time,
               timezone_id, fold, resolved_utc_offset_seconds, tzdb_version, occurrence, state,
               state_version, original_note, series_id, series_revision, series_slot_key)
             VALUES ($1,$2,'notify_only',$3,$4,'Asia/Shanghai',0,28800,'fixture-v1',
                     'once','saved',1,$5,$6,1,$7)`,
            [
              taskId,
              ownerId,
              fireIso,
              `${startDate}T23:55:00`,
              note,
              seriesId,
              `1/${startDate}T23:55:00/1`,
            ],
          );
          await client.query(
            `UPDATE recurring_reminder_series SET current_task_id = $3 WHERE owner_id = $1 AND id = $2`,
            [ownerId, seriesId, taskId],
          );
          await client.query(
            `INSERT INTO task_events (id, owner_id, task_id, state_version, type, evidence_ref)
             VALUES (gen_random_uuid(), $1, $2, 1, 'created', 'local')`,
            [ownerId, taskId],
          );
          await client.query(
            `INSERT INTO outbox (id, owner_id, task_id, expected_state_version, command, idempotency_key, status)
             VALUES (gen_random_uuid(), $1, $2, 1, $3::jsonb, $4, 'pending')`,
            [
              ownerId,
              taskId,
              JSON.stringify({
                kind: 'schedule',
                task_id: taskId,
                fire_at_utc: fireIso,
                timezone_id: 'Asia/Shanghai',
                expected_state_version: 1,
                idempotency_key: `schedule:${taskId}`,
              }),
              `schedule:${taskId}`,
            ],
          );
        });
        return { seriesId, revision: 1, taskId };
      }

      // 2. Recurring reminder single occurrence skip (via requestCancel) on a due slot.
      const skipSeries = await seedDueRecurring('2027-01-01', '单次跳过序列');
      const skippedTaskId = skipSeries.taskId;
      await runSchedulePhase(pool);
      await requestCancel({ pool, timeContext }, ownerId, skippedTaskId, {
        idempotency_key: randomUUID(),
      });

      // 3. Recurring reminder whole-series stop on a due slot.
      const stopSeries = await seedDueRecurring('2027-01-02', '整组停止序列');
      const stoppedTaskId = stopSeries.taskId;
      await runSchedulePhase(pool);
      await withOwnerTransaction(pool, ownerId, (client) =>
        applyRecurringReminder(
          client,
          ownerId,
          {
            action: 'stop',
            series_id: stopSeries.seriesId,
            revision: stopSeries.revision,
            idempotency_key: randomUUID(),
          },
          timeContext,
        ),
      );

      // 4. Overdue cancelled reminder past the 15-minute window relative to DB clock.
      //    Cancel before runSchedulePhase so it enters cancel_pending instead of unscheduled missed.
      const overdueFireAt = new Date(Date.now() - 16 * 60_000);
      const tOverdue = await seedDirectReminderTask(pool, ownerId, overdueFireAt, '超15分钟待取消');
      await requestCancel({ pool, timeContext }, ownerId, tOverdue.taskId, {
        idempotency_key: randomUUID(),
      });
      await runSchedulePhase(pool);

      // Drive local scheduler + unified channel worker for 2 full ticks at real current DB time.
      let extCalls = 0;
      const baseNowMs = Date.now();
      for (const offsetMs of [0, 3_000]) {
        const tickNow = new Date(baseNowMs + offsetMs);
        await runClaimPhase(pool, `w-${offsetMs}`, tickNow);
        await runSendPhase(pool, countingProvider, tickNow.getTime());
        await runMissedPhase(pool, tickNow.getTime());
        await runUnifiedChannelDeliveryTick(pool, {
          now: () => tickNow,
          send: async () => {
            extCalls++;
            return { status: 'accepted', transportInvoked: true };
          },
        });
      }

      const cancelledIds = [t.taskId, tOverdue.taskId, skippedTaskId, stoppedTaskId];
      expect(inappCalls).toBe(0);
      expect(extCalls).toBe(0);
      expect(
        (
          await pool.query(
            `SELECT id, state FROM tasks WHERE owner_id = $1 AND id = ANY($2::uuid[]) AND state = 'fired'`,
            [ownerId, cancelledIds],
          )
        ).rowCount,
      ).toBe(0);
      expect(
        (
          await pool.query(
            `SELECT 1 FROM channel_deliveries
              WHERE owner_id = $1 AND source_kind = 'reminder' AND source_id = ANY($2::text[])`,
            [ownerId, cancelledIds],
          )
        ).rowCount,
      ).toBe(0);
      expect(control.taskId).toBeTruthy();
    } finally {
      await receivePool.end();
    }
  });

  test('V4 & V5: exact deadline boundary skips, disable+reenable does not resurrect old pending, post-permit expiry skips without fallback, unbind resets pref', async () => {
    const session = await seedAdmittedSession(pool, { timezoneId: 'Asia/Shanghai' });
    const ownerId = session.userId;
    const { bindingId } = await seedActiveWechatBinding(pool, ownerId);
    const pref = await upsertNotificationPreference(pool, ownerId, {
      sourceKind: 'reminder',
      enabled: true,
    });
    expect(pref.revision).toBe(1);

    const receivePool = db.connect();
    try {
      const provider = createLocalInAppProvider(receivePool);
      const fireAt = new Date(Date.now() - 2_000);
      const sendNow = new Date(fireAt.getTime() + 500);

      // Enqueue a fired task with pref revision 1.
      const t1 = await seedAndFireTask(ownerId, fireAt, '重开不复活', provider, sendNow);

      // Disable (rev 2) then re-enable (rev 3) on SAME binding.
      await upsertNotificationPreference(pool, ownerId, { sourceKind: 'reminder', enabled: false });
      expect(
        (
          await upsertNotificationPreference(pool, ownerId, {
            sourceKind: 'reminder',
            enabled: true,
          })
        ).revision,
      ).toBe(3);

      let calls = 0;
      await runUnifiedChannelDeliveryTick(pool, {
        now: () => new Date(fireAt.getTime() + 1_000),
        send: async () => {
          calls++;
          return { status: 'accepted', transportInvoked: true };
        },
      });
      expect(calls).toBe(0);
      expect(await readDeliveryBySource(ownerId, t1.taskId)).toEqual({
        status: 'skipped',
        failure_code: 'preference_revision_changed',
      });

      // V4 exact deadline boundary (now === expires_at) -> skipped.
      const t2 = await seedAndFireTask(ownerId, fireAt, '恰好截止', provider, sendNow);
      await runUnifiedChannelDeliveryTick(pool, {
        now: () => new Date(fireAt.getTime() + 15 * 60_000),
        send: async () => {
          calls++;
          return { status: 'accepted', transportInvoked: true };
        },
      });
      expect(calls).toBe(0);
      expect(await readDeliveryBySource(ownerId, t2.taskId)).toEqual({
        status: 'skipped',
        failure_code: 'past_fire_window',
      });

      // V5 post-permit expiry -> skipped (past_fire_window_after_permit), never pending.
      const t3 = await seedAndFireTask(ownerId, fireAt, '许可后超窗', provider, sendNow);
      const c3 = await readCandidateBySource(ownerId, t3.taskId);
      let tick = 0;
      const outcome = await deliverOneChannelItem(pool, c3, {
        now: () => new Date(fireAt.getTime() + (++tick === 1 ? 1_000 : 16 * 60_000)),
        verifySource: (client, candidate) => verifyReminderDeliverySource(client, candidate),
        send: async () => {
          calls++;
          return { status: 'accepted', transportInvoked: true };
        },
      });
      expect(outcome).toBe('skipped');
      expect(calls).toBe(0);
      const r3 = await readDeliveryById(c3.id);
      expect({ status: r3.status, failure_code: r3.failure_code }).toEqual({
        status: 'skipped',
        failure_code: 'past_fire_window_after_permit',
      });

      // Unbind resets preferences so rebinding never inherits them.
      await createChannelBindings(pool).remove(ownerId);
      expect(await readNotificationPreferences(pool, ownerId)).toEqual({
        binding_id: null,
        reminder: false,
        approval_notice: false,
      });
      expect(
        (
          await pool.query<{ enabled: boolean; binding_id: string | null }>(
            `SELECT enabled, binding_id FROM channel_notification_preferences
              WHERE owner_id=$1 AND source_kind='reminder' AND channel_kind='wechat_ilink'`,
            [ownerId],
          )
        ).rows[0],
      ).toEqual({ enabled: false, binding_id: null });
      expect(bindingId).toBeTruthy();
    } finally {
      await receivePool.end();
    }
  });

  test('V6, V7 & V8: unknown never resends, real transport writes cancel_breach, preflight failure does not, audit error does not break Step 4, pause does not suppress reminders', async () => {
    const session = await seedAdmittedSession(pool, { timezoneId: 'Asia/Shanghai' });
    const ownerId = session.userId;
    await seedActiveWechatBinding(pool, ownerId);
    await upsertNotificationPreference(pool, ownerId, { sourceKind: 'reminder', enabled: true });
    // V8: pause background work; reminder MUST still fire and push.
    await withOwnerTransaction(pool, ownerId, (client) =>
      client.query(
        `INSERT INTO account_background_pauses (owner_id, paused_since, paused_until, updated_at)
         VALUES ($1, clock_timestamp(), NULL, clock_timestamp())`,
        [ownerId],
      ),
    );
    const receivePool = db.connect();
    try {
      const provider = createLocalInAppProvider(receivePool);
      const fireAt = new Date(Date.now() - 2_000);
      const sendNow = new Date(fireAt.getTime() + 500);
      const t = await seedAndFireTask(ownerId, fireAt, '暂停仍外推', provider, sendNow);

      // V6: timeout/unknown stays unknown with supportsReceiptLookup=false and zero resend.
      expect(WECHAT_ILINK_CAPABILITIES.supportsReceiptLookup).toBe(false);
      let calls = 0;
      await runUnifiedChannelDeliveryTick(pool, {
        now: () => new Date(fireAt.getTime() + 1_000),
        send: async () => {
          calls++;
          return { status: 'unknown', failureCode: 'transport_error', transportInvoked: true };
        },
      });
      await runUnifiedChannelDeliveryTick(pool, {
        now: () => new Date(fireAt.getTime() + 2_000),
        send: async () => {
          calls++;
          return { status: 'accepted', transportInvoked: true };
        },
      });
      expect(calls).toBe(1);

      // V7a: real transport invocation on cancelled task writes cancel_breach;
      // audit failure MUST still let Step 4 converge status without extra retry.
      const tBreach = await seedAndFireTask(ownerId, fireAt, '违例测试', provider, sendNow);
      const cbRow = await readCandidateBySource(ownerId, tBreach.taskId);
      await pool.query(`UPDATE tasks SET state='cancelled' WHERE id=$1`, [tBreach.taskId]);
      let breachCalls = 0;
      const breached = await deliverOneChannelItem(pool, cbRow, {
        now: () => new Date(fireAt.getTime() + 1_000),
        verifySource: async () => ({ ok: true }),
        send: async () => {
          breachCalls++;
          return { status: 'accepted', receiptId: '999', transportInvoked: true };
        },
        onSendResult: async (p, subject, result) => {
          await recordReminderCancelBreachIfCancelled(
            p,
            subject.owner_id,
            subject.source_id,
            result.status === 'accepted'
              ? (result.receiptId ?? subject.client_id)
              : subject.client_id,
          );
          throw new Error('simulated audit failure');
        },
      });
      expect(breached).toBe('accepted');
      expect(breachCalls).toBe(1);
      expect(
        (
          await pool.query<{ type: string; evidence_ref: string }>(
            `SELECT type, evidence_ref FROM security_events WHERE owner_id=$1 AND task_id=$2`,
            [ownerId, tBreach.taskId],
          )
        ).rows,
      ).toEqual([{ type: 'cancel_breach', evidence_ref: '999' }]);

      // V7b: local preflight failure (transportInvoked: false) MUST NOT write cancel_breach.
      const tPreflight = await seedAndFireTask(ownerId, fireAt, '预检零出站', provider, sendNow);
      const pfRow = await readCandidateBySource(ownerId, tPreflight.taskId);
      await pool.query(`UPDATE tasks SET state='cancelled' WHERE id=$1`, [tPreflight.taskId]);
      await deliverOneChannelItem(pool, pfRow, {
        now: () => new Date(fireAt.getTime() + 1_000),
        verifySource: async () => ({ ok: true }),
        send: async () => ({
          status: 'failed',
          failureCode: 'recipient_mismatch',
          retryable: false,
          transportInvoked: false,
        }),
        onSendResult: async (p, subject) => {
          await recordReminderCancelBreachIfCancelled(
            p,
            subject.owner_id,
            subject.source_id,
            subject.client_id,
          );
        },
      });
      expect(
        (
          await pool.query(`SELECT 1 FROM security_events WHERE owner_id=$1 AND task_id=$2`, [
            ownerId,
            tPreflight.taskId,
          ])
        ).rowCount,
      ).toBe(0);

      // P2-2: activity distinguishes local preflight failure from upstream rejection.
      const pfActivity = await readTaskActivity(pool, {
        ownerId,
        sessionId: session.sessionId,
        limit: 50,
      });
      const pfEntry = pfActivity.find((e) => e.id === `reminder-channel:${pfRow.id}`);
      expect(pfEntry?.label).toContain('本地预检未通过（未发起外部发送）');
      expect(pfEntry?.label).not.toContain('通道明确未受理');
      expect(t.taskId).toBeTruthy();
    } finally {
      await receivePool.end();
    }
  });

  test('P2-1 & P2-2: 429 at deadline, backoff crossing window, and DB clock crossing window terminate as skipped with honest activity copy', async () => {
    const session = await seedAdmittedSession(pool, { timezoneId: 'Asia/Shanghai' });
    const ownerId = session.userId;
    const { bindingId } = await seedActiveWechatBinding(pool, ownerId);
    const pref = await upsertNotificationPreference(pool, ownerId, {
      sourceKind: 'reminder',
      enabled: true,
    });

    async function seedDeliveryWithExpiry(expiresAt: Date) {
      const taskId = randomUUID();
      await withOwnerTransaction(pool, ownerId, (client) =>
        enqueueChannelDelivery(client, {
          ownerId,
          channelKind: 'wechat_ilink',
          bindingId,
          sourceKind: 'reminder',
          sourceId: taskId,
          idempotencyKey: `reminder:test:${randomUUID()}`,
          payloadText: '429 测试',
          expiresAt,
          metadata: { pref_revision: pref.revision },
        }),
      );
      return { taskId, candidate: await readCandidateBySource(ownerId, taskId) };
    }

    const send429 = async (): Promise<ChannelSendResult> => ({
      status: 'failed',
      failureCode: 'http_429',
      retryable: true,
      transportInvoked: true,
    });

    // (a) 429 returned right at exact deadline (now === expires_at after Step 1 & Step 2 pass).
    const expA = new Date(Date.now() + 60_000);
    const caseA = await seedDeliveryWithExpiry(expA);
    let ticksA = 0;
    expect(
      await deliverOneChannelItem(pool, caseA.candidate, {
        now: () => new Date(expA.getTime() - (ticksA++ < 2 ? 5_000 : 0)),
        verifySource: async () => ({ ok: true }),
        send: send429,
      }),
    ).toBe('skipped');
    expect(await readDeliveryBySource(ownerId, caseA.taskId)).toEqual({
      status: 'skipped',
      failure_code: 'http_429_past_fire_window',
    });

    // (b) 429 where backoff (eligible_at) crosses expires_at.
    const expB = new Date(Date.now() + 60_000);
    const caseB = await seedDeliveryWithExpiry(expB);
    expect(
      await deliverOneChannelItem(pool, caseB.candidate, {
        now: () => new Date(expB.getTime() - 10_000),
        verifySource: async () => ({ ok: true }),
        send: send429,
      }),
    ).toBe('skipped');
    expect(await readDeliveryBySource(ownerId, caseB.taskId)).toEqual({
      status: 'skipped',
      failure_code: 'http_429_past_fire_window',
    });

    // (c) JS pre-check believes window is wide open, but PostgreSQL clock_timestamp() has already crossed expires_at.
    const expC = new Date(Date.now() - 1_000);
    const caseC = await seedDeliveryWithExpiry(expC);
    expect(
      await deliverOneChannelItem(pool, caseC.candidate, {
        now: () => new Date(expC.getTime() - 120_000),
        verifySource: async () => ({ ok: true }),
        send: send429,
      }),
    ).toBe('skipped');
    const rowC = await readDeliveryById(caseC.candidate.id);
    expect({
      status: rowC.status,
      failure_code: rowC.failure_code,
      attempt_count: rowC.attempt_count,
    }).toEqual({ status: 'skipped', failure_code: 'http_429_past_fire_window', attempt_count: 1 });

    // (d) Row-lock wait across the 15s-backoff deadline window:
    //     expD is set to DB clock_timestamp() + 15.6s so before the wait begins,
    //     ts + 15s < expD (pre-lock sampling would wrongly re-queue pending).
    //     connA holds FOR UPDATE until DB clock_timestamp() + 15s >= expD, records releaseTs,
    //     and commits; Step 4 must wake up, sample AFTER acquiring the lock, and terminate as
    //     skipped with updated_at >= releaseTs.
    const expD = (
      await pool.query<{ exp: Date }>(
        `SELECT clock_timestamp() + interval '15600 milliseconds' AS exp`,
      )
    ).rows[0]!.exp;
    const caseD = await seedDeliveryWithExpiry(expD);
    const lockConn = await pool.connect();
    try {
      const blockerPid = (await lockConn.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
        .rows[0]!.pid;
      const deliverPromise: Promise<DeliveryStatus | null> = deliverOneChannelItem(
        pool,
        caseD.candidate,
        {
          // Keep JS pre-check open so only the post-lock DB clock_timestamp() guard decides.
          now: () => new Date(expD.getTime() - 120_000),
          verifySource: async () => ({ ok: true }),
          send: async (): Promise<ChannelSendResult> => {
            await lockConn.query('BEGIN');
            await lockConn.query(`SELECT set_config('app.current_owner_id', $1, true)`, [ownerId]);
            await lockConn.query(`SELECT id FROM channel_deliveries WHERE id = $1 FOR UPDATE`, [
              caseD.candidate.id,
            ]);
            const preWaitCheck = (
              await lockConn.query<{ still_valid: boolean }>(
                `SELECT clock_timestamp() + interval '15 seconds' < $1::timestamptz AS still_valid`,
                [expD.toISOString()],
              )
            ).rows[0]!.still_valid;
            expect(preWaitCheck).toBe(true);
            return send429();
          },
        },
      );
      expect(await waitForPgBlocker(pool, blockerPid)).toBe(true);

      // Hold lock until DB clock_timestamp() + 15s has genuinely crossed expD.
      while (true) {
        const crossed = (
          await lockConn.query<{ crossed: boolean }>(
            `SELECT clock_timestamp() + interval '15 seconds' >= $1::timestamptz AS crossed`,
            [expD.toISOString()],
          )
        ).rows[0]!.crossed;
        if (crossed) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const releaseTs = (await lockConn.query<{ ts: Date }>(`SELECT clock_timestamp() AS ts`))
        .rows[0]!.ts;
      await lockConn.query('COMMIT');

      expect(await deliverPromise).toBe('skipped');
      const rowD = await readDeliveryById(caseD.candidate.id);
      expect({ status: rowD.status, failure_code: rowD.failure_code }).toEqual({
        status: 'skipped',
        failure_code: 'http_429_past_fire_window',
      });
      expect(rowD.updated_at.getTime()).toBeGreaterThanOrEqual(releaseTs.getTime());
    } finally {
      await lockConn.query('ROLLBACK').catch(() => {});
      lockConn.release();
    }

    // P2-2: skipped after attempt_count > 0 must NOT claim "未外推" / "发送前拦截".
    const entries = await readTaskActivity(pool, {
      ownerId,
      sessionId: session.sessionId,
      limit: 50,
    });
    const skippedAfter429 = entries.find((e) => e.id === `reminder-channel:${caseC.candidate.id}`);
    expect(skippedAfter429?.label).toContain('本次已跳过发送');
    expect(skippedAfter429?.label).not.toContain('发送前拦截');
    expect(skippedAfter429?.label).not.toContain('未外推');
  });

  test('V9 & V10: typed approval notices (reminder + document + external_action) obey empty enqueue payload, whitelist, default fail-closed, revision successor, and revocation skipping', async () => {
    const session = await seedAdmittedSession(pool, { timezoneId: 'Asia/Shanghai' });
    const ownerId = session.userId;
    await seedActiveWechatBinding(pool, ownerId);
    await upsertNotificationPreference(pool, ownerId, {
      sourceKind: 'approval_notice',
      enabled: true,
    });

    const createReminderApproval = (originalText: string, wallTime: string, fireAtUtc: string) =>
      withOwnerTransaction(pool, ownerId, (client) =>
        createTaskApproval(client, {
          ownerId,
          conversationId: null,
          originalText,
          wallTime,
          timezoneId: 'Asia/Shanghai',
          fold: 0,
          foldChoice: 'none',
          offsetSeconds: 28800,
          fireAtUtc,
          tzdbVersion: 'fixture-v1',
        }),
      );

    // 1. Reminder approval + revise successor + min(expires_at, fire_at_utc).
    const soonFire = new Date(Date.now() + 2 * 3600_000).toISOString();
    const a1 = await createReminderApproval('绝密备注不要泄漏', '2027-06-01 09:00', soonFire);
    const {
      rows: [a1Row],
    } = await pool.query<{ payload_text: string; expires_at: Date; idempotency_key: string }>(
      `SELECT payload_text, expires_at, idempotency_key FROM channel_deliveries
        WHERE owner_id=$1 AND source_kind='approval_notice' AND source_id=$2`,
      [ownerId, a1.approvalId],
    );
    expect(a1Row!.payload_text).toBe('');
    expect(a1Row!.idempotency_key).toBe(
      buildDeliveryIdempotencyKey({
        sourceKind: 'approval_notice',
        approvalKind: 'reminder',
        approvalId: a1.approvalId,
        channelKind: 'wechat_ilink',
      }),
    );
    expect(a1Row!.expires_at.getTime()).toBe(new Date(soonFire).getTime());

    // Revise creates successor with its own notice row; original becomes superseded -> skipped!
    const revised = await reviseApproval({ pool, timeContext }, ownerId, a1.approvalId, {
      raw_text: '2027-11-02 09:20 喝水',
      confirmed_timezone: 'Asia/Shanghai',
      fold_choice: 'none',
      idempotency_key: randomUUID(),
    });
    const sentTexts: string[] = [];
    await runUnifiedChannelDeliveryTick(pool, {
      send: async (_ct, _o, _b, _r, text) => {
        sentTexts.push(text);
        return { status: 'accepted', receiptId: '777', transportInvoked: true };
      },
    });
    expect(sentTexts).toHaveLength(1);
    expect(sentTexts[0]).toContain(`/approvals/${revised.successor_approval_id}`);
    expect(sentTexts[0]).not.toContain('绝密备注不要泄漏');
    expect(sentTexts[0]).not.toContain('喝水');
    expect((await readDeliveryBySource(ownerId, a1.approvalId))?.status).toBe('skipped');

    // Reject before permit -> skipped with zero sends.
    const aReject = await createReminderApproval(
      '待拒绝审批',
      '2027-06-01 09:00',
      new Date(Date.now() + 3 * 3600_000).toISOString(),
    );
    await rejectApproval({ pool }, ownerId, aReject.approvalId, {
      idempotency_key: randomUUID(),
      reason: 'no',
    });
    let extraCalls = 0;
    await runUnifiedChannelDeliveryTick(pool, {
      send: async () => {
        extraCalls++;
        return { status: 'accepted', transportInvoked: true };
      },
    });
    expect(extraCalls).toBe(0);

    // 2. Document approval notice:
    //    (a) Real lockDocumentApprovalNoticeAuthority with revoked shared memory (STATE_CONFLICT)
    //        must converge to skipped WITHOUT blocking subsequent deliveries in the same tick.
    //    (b) DB/runtime error inside authority check must propagate and roll back leaving pending.
    let convId = '';
    let runId = '';
    await withCloudWorkspaceEnv(async () => {
      const wsId = randomUUID();
      const grant = cloudGrant(ownerId, wsId);
      const binding = (
        await pool.query<{ binding_id: string; revision: number }>(
          `SELECT binding_id, revision FROM channel_notification_preferences
            WHERE owner_id=$1 AND source_kind='approval_notice' AND channel_kind='wechat_ilink'`,
          [ownerId],
        )
      ).rows[0]!;
      const docId = await withOwnerTransaction(pool, ownerId, async (client) => {
        const seeded = await seedHarnessRunWithInvocations(client, ownerId, {
          title: 'doc',
          prompt: 'doc',
          insertAttempt: true,
          frozenContext: {
            authorization_revision: 'delegation/1',
            execution_profile: 'compact-memory/1',
            workspace_grants: [grant],
          },
        });
        convId = seeded.conversationId;
        runId = seeded.runId;
        await client.query(
          `INSERT INTO cloud_workspaces (id, owner_id, label, status) VALUES ($1,$2,'MemWS','active')`,
          [wsId, ownerId],
        );
        // Frozen memory epoch mismatch triggers real STATE_CONFLICT inside assertAccountMemoryScopeForRun.
        await client.query(
          `INSERT INTO account_memory_run_context (run_id, owner_id, refs) VALUES ($1, $2, $3::jsonb)`,
          [
            runId,
            ownerId,
            JSON.stringify({
              botId: seeded.botId,
              binding: null,
              bindingEpoch: randomUUID(),
              refs: [],
            }),
          ],
        );
        return enqueueDocApprovalNotice(client, {
          ownerId,
          bindingId: binding.binding_id,
          prefRevision: binding.revision,
          conversationId: convId,
          runId,
          workspaceId: wsId,
          grant,
          relativePath: 'secret.md',
          preview: { before: 'old', after: 'new', body: 'secret diff' },
        });
      });

      // Seed a healthy second approval notice in the same batch to verify non-blocking convergence.
      const healthyApproval = await createReminderApproval(
        '后续正常审批',
        '2027-06-02 09:00',
        new Date(Date.now() + 4 * 3600_000).toISOString(),
      );
      const batchTexts: string[] = [];
      await runUnifiedChannelDeliveryTick(pool, {
        send: async (_ct, _o, _b, _r, text) => {
          batchTexts.push(text);
          return { status: 'accepted', receiptId: 'ok-after-doc', transportInvoked: true };
        },
      });
      expect(await readDeliveryBySource(ownerId, docId)).toEqual({
        status: 'skipped',
        failure_code: 'approval_ineligible',
      });
      expect(batchTexts).toHaveLength(1);
      expect(batchTexts[0]).toContain(`/approvals/${healthyApproval.approvalId}`);
      expect(batchTexts[0]).not.toContain('secret.md');
      expect(batchTexts[0]).not.toContain('secret diff');

      // DB/lock timeout error MUST propagate and roll back, leaving delivery pending.
      const docErrId = await withOwnerTransaction(pool, ownerId, (client) =>
        enqueueDocApprovalNotice(client, {
          ownerId,
          bindingId: binding.binding_id,
          prefRevision: binding.revision,
          conversationId: convId,
          runId,
          workspaceId: wsId,
          grant,
          relativePath: 'err.md',
          baseVersion: '5'.repeat(64),
          newVersion: '6'.repeat(64),
          presentationHash: 'f'.repeat(64),
          preview: { before: 'a', after: 'b' },
        }),
      );
      await expect(
        runUnifiedChannelDeliveryTick(pool, {
          lockDocumentApprovalAuthority: async () => {
            throw new Error('simulated lock timeout 55P03');
          },
          send: async () => ({ status: 'accepted', transportInvoked: true }),
        }),
      ).rejects.toThrow('simulated lock timeout 55P03');
      expect((await readDeliveryBySource(ownerId, docErrId))?.status).toBe('pending');
    });

    // 3. External action approval: real valid row fails closed under default empty config {}.
    const extInvId = await withOwnerTransaction(pool, ownerId, (client) =>
      insertToolInvocationRow(client, {
        ownerId,
        conversationId: convId,
        runId,
        toolId: 'propose_email',
        argsHash: 'd'.repeat(64),
      }),
    );
    const seedConfig = createFixtureExternalActionConfig({
      identityFor: () => `empty-${extInvId}`,
    });
    const realExtRef = await withOwnerTransaction(pool, ownerId, (client) =>
      createExternalAction(client, seedConfig, ownerId, {
        source: { kind: 'conversation', invocation_id: extInvId },
        target_connection_id: randomUUID(),
        target_grant_revision: randomUUID(),
        expires_at: new Date(Date.now() + 3600_000),
        source_claim: {},
        action: emailPayload('空配置测试主题', 'hidden@example.test', '空配置测试正文'),
      }),
    );
    let extCalls = 0;
    await runUnifiedChannelDeliveryTick(pool, {
      externalActionConfig: {} as ExternalActionConfig,
      send: async () => {
        extCalls++;
        return { status: 'accepted', transportInvoked: true };
      },
    });
    expect(extCalls).toBe(0);
    expect((await readDeliveryBySource(ownerId, realExtRef.approval_id))?.status).toBe('skipped');
  });

  test('PUT /api/v1/channels/wechat/preferences enforces session, Origin, CSRF, and binding_id match (409 on rebind)', async () => {
    const session = await seedAdmittedSession(pool, { timezoneId: 'Asia/Shanghai' });
    const ownerId = session.userId;
    const { bindingId: bindingX } = await seedActiveWechatBinding(pool, ownerId);
    const cookie = `better-auth.session_token=${session.token}`;
    const app = createApp({ pool, tzdbVersion: 'fixture-v1' });
    const putPref = (bindingId: string, withOrigin = true) =>
      app.handle(
        new Request('http://localhost:3000/api/v1/channels/wechat/preferences', {
          method: 'PUT',
          headers: {
            cookie,
            ...(withOrigin ? { origin: 'http://localhost:3000' } : {}),
            'x-csrf-token': session.csrfToken,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ source_kind: 'reminder', enabled: true, binding_id: bindingId }),
        }),
      );

    // Missing Origin -> 403
    expect((await putPref(bindingX, false)).status).toBe(403);
    // Valid Origin + CSRF + matching binding_id -> 200
    expect((await putPref(bindingX, true)).status).toBe(200);
    const okGet = await app.handle(
      new Request('http://localhost:3000/api/v1/channels/wechat/preferences', {
        headers: { cookie },
      }),
    );
    expect(okGet.status).toBe(200);
    expect(
      (
        (await okGet.json()) as {
          data: { binding_id: string; reminder: boolean; approval_notice: boolean };
        }
      ).data,
    ).toEqual({ binding_id: bindingX, reminder: true, approval_notice: false });

    // Rebind to bindingY (tab A still holds stale bindingX): stale PUT must return 409 and keep disabled.
    await createChannelBindings(pool).remove(ownerId);
    const { bindingId: bindingY } = await seedActiveWechatBinding(pool, ownerId);
    expect((await putPref(bindingX, true)).status).toBe(409);
    expect(await readNotificationPreferences(pool, ownerId)).toEqual({
      binding_id: bindingY,
      reminder: false,
      approval_notice: false,
    });
  });

  test('P1-3: external_action approval notice converges on pause and never replays after resume with zero ticks during pause', async () => {
    const session = await seedAdmittedSession(pool, { timezoneId: 'Asia/Shanghai' });
    const ownerId = session.userId;
    const { bindingId } = await seedActiveWechatBinding(pool, ownerId);
    const remPref = await upsertNotificationPreference(pool, ownerId, {
      sourceKind: 'reminder',
      enabled: true,
    });
    const appPref = await upsertNotificationPreference(pool, ownerId, {
      sourceKind: 'approval_notice',
      enabled: true,
    });
    const { invocationIds } = await withOwnerTransaction(pool, ownerId, (client) =>
      seedHarnessRunWithInvocations(client, ownerId, {
        title: 'pause',
        prompt: 'pause',
        frozenContext: {},
        toolId: 'propose_email',
        invocationCount: 2,
        argsHash: 'e'.repeat(64),
      }),
    );
    const config = createFixtureExternalActionConfig({
      identityFor: (input) => `pause-${input.source.invocation_id}`,
    });

    // Case A: account paused while external_action notice is pending -> convergePausedChannelDeliveries skips it.
    // Reminder and document approval notices MUST stay untouched (pending).
    const extPaused = await withOwnerTransaction(pool, ownerId, (client) =>
      createExternalAction(client, config, ownerId, {
        source: { kind: 'conversation', invocation_id: invocationIds[0]! },
        target_connection_id: randomUUID(),
        target_grant_revision: randomUUID(),
        expires_at: new Date(Date.now() + 3600_000),
        source_claim: {},
        action: emailPayload('暂停测试', 'p@example.test'),
      }),
    );
    const remId = randomUUID();
    const docId = randomUUID();
    await withOwnerTransaction(pool, ownerId, async (client) => {
      await enqueueChannelDelivery(client, {
        ownerId,
        channelKind: 'wechat_ilink',
        bindingId,
        sourceKind: 'reminder',
        sourceId: remId,
        idempotencyKey: `reminder:pause:${remId}`,
        payloadText: '暂停不影响提醒',
        metadata: { pref_revision: remPref.revision },
      });
      await enqueueChannelDelivery(client, {
        ownerId,
        channelKind: 'wechat_ilink',
        bindingId,
        sourceKind: 'approval_notice',
        sourceId: docId,
        idempotencyKey: buildDeliveryIdempotencyKey({
          sourceKind: 'approval_notice',
          approvalKind: 'document',
          approvalId: docId,
          channelKind: 'wechat_ilink',
        }),
        payloadText: '',
        metadata: { approval_kind: 'document', pref_revision: appPref.revision },
      });
      await client.query(
        `INSERT INTO account_background_pauses (owner_id, paused_since, paused_until, updated_at)
         VALUES ($1, clock_timestamp() - interval '1 minute', NULL, clock_timestamp())`,
        [ownerId],
      );
    });
    expect(await convergePausedChannelDeliveries(pool)).toBe(1);
    const bySource = new Map(
      (
        await pool.query<{ source_id: string; status: string; failure_code: string | null }>(
          `SELECT source_id, status, failure_code FROM channel_deliveries
            WHERE owner_id = $1 AND source_id = ANY($2::text[])`,
          [ownerId, [extPaused.approval_id, remId, docId]],
        )
      ).rows.map((r) => [r.source_id, r]),
    );
    expect(bySource.get(extPaused.approval_id)).toEqual({
      source_id: extPaused.approval_id,
      status: 'skipped',
      failure_code: 'background_paused',
    });
    expect(bySource.get(remId)?.status).toBe('pending');
    expect(bySource.get(docId)?.status).toBe('pending');

    // Case B: created while running -> paused -> resumed with ZERO worker ticks during pause.
    // Revalidation via isBackgroundOpportunitySkipped(client, ownerId, row.created_at) MUST skip without sending.
    await withOwnerTransaction(pool, ownerId, (client) =>
      client.query(`DELETE FROM account_background_pauses WHERE owner_id = $1`, [ownerId]),
    );
    const extResumed = await withOwnerTransaction(pool, ownerId, (client) =>
      createExternalAction(client, config, ownerId, {
        source: { kind: 'conversation', invocation_id: invocationIds[1]! },
        target_connection_id: randomUUID(),
        target_grant_revision: randomUUID(),
        expires_at: new Date(Date.now() + 3600_000),
        source_claim: {},
        action: emailPayload('恢复不补发', 'r@example.test'),
      }),
    );
    await withOwnerTransaction(pool, ownerId, (client) =>
      client.query(
        `INSERT INTO account_background_pauses (owner_id, paused_since, paused_until, resumed_at, updated_at)
         VALUES ($1, clock_timestamp(), NULL, clock_timestamp() + interval '1 second', clock_timestamp())`,
        [ownerId],
      ),
    );
    let sends = 0;
    await runUnifiedChannelDeliveryTick(pool, {
      externalActionConfig: config,
      send: async () => {
        sends++;
        return { status: 'accepted', transportInvoked: true };
      },
    });
    expect((await readDeliveryBySource(ownerId, extResumed.approval_id))?.status).toBe('skipped');
    expect(sends).toBe(0);
  });

  test('V9 positive external_action contract: prepareDisclosure -> revalidateForDelivery emits whitelisted summary, re-prepares on 429 retry, and skips after grant revocation', async () => {
    const session = await seedAdmittedSession(pool, { timezoneId: 'Asia/Shanghai' });
    const ownerId = session.userId;
    await seedActiveWechatBinding(pool, ownerId);
    await upsertNotificationPreference(pool, ownerId, {
      sourceKind: 'approval_notice',
      enabled: true,
    });
    const { invocationIds } = await withOwnerTransaction(pool, ownerId, (client) =>
      seedHarnessRunWithInvocations(client, ownerId, {
        title: 'ext',
        prompt: 'ext',
        frozenContext: {},
        toolId: 'propose_email',
        invocationCount: 1,
        argsHash: 'c'.repeat(64),
      }),
    );
    const invId = invocationIds[0]!;
    let onlineAuthorized = true;
    let onlineChecks = 0;
    const config = createFixtureExternalActionConfig({
      identityFor: () => `mail-${invId}`,
      onVerifyOnline: () => {
        onlineChecks++;
        if (!onlineAuthorized) throw new Error('revoked');
      },
      onTargetVerifyOnline: () => {
        if (!onlineAuthorized) throw new Error('grant_revoked');
      },
    });
    const ref = await withOwnerTransaction(pool, ownerId, (client) =>
      createExternalAction(client, config, ownerId, {
        source: { kind: 'conversation', invocation_id: invId },
        target_connection_id: randomUUID(),
        target_grant_revision: randomUUID(),
        expires_at: new Date(Date.now() + 3600_000),
        source_claim: {},
        action: emailPayload('绝密邮件主题', 'secret-recipient@example.test', '绝密邮件正文内容'),
      }),
    );
    const {
      rows: [queued],
    } = await pool.query<{ payload_text: string; id: string }>(
      `SELECT id, payload_text FROM channel_deliveries
        WHERE owner_id=$1 AND source_kind='approval_notice' AND source_id=$2`,
      [ownerId, ref.approval_id],
    );
    expect(queued!.payload_text).toBe('');

    const sent: string[] = [];
    await runUnifiedChannelDeliveryTick(pool, {
      externalActionConfig: config,
      send: async (_ct, _o, _b, _r, text) => {
        sent.push(text);
        return {
          status: 'failed',
          failureCode: 'http_429',
          retryable: true,
          transportInvoked: true,
        };
      },
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('邮件发送待审批');
    expect(sent[0]).toContain(`/external-action-approvals/${ref.approval_id}`);
    expect(sent[0]).not.toContain('secret-recipient@example.test');
    expect(sent[0]).not.toContain('绝密邮件主题');
    expect(sent[0]).not.toContain('绝密邮件正文内容');
    expect(onlineChecks).toBe(1);

    onlineAuthorized = false;
    await pool.query(
      `UPDATE channel_deliveries SET eligible_at = clock_timestamp() - interval '1 second' WHERE id=$1`,
      [queued!.id],
    );
    let retryCalls = 0;
    await runUnifiedChannelDeliveryTick(pool, {
      externalActionConfig: config,
      send: async () => {
        retryCalls++;
        return { status: 'accepted', transportInvoked: true };
      },
    });
    expect(onlineChecks).toBe(2);
    expect(retryCalls).toBe(0);
    expect((await readDeliveryById(queued!.id)).status).toBe('skipped');
  });

  test('V10 cloud workspace archive and document notice lock serialize cleanly without deadlock', async () => {
    await withCloudWorkspaceEnv(async () => {
      const session = await seedAdmittedSession(pool, { timezoneId: 'Asia/Shanghai' });
      const ownerId = session.userId;
      const { bindingId } = await seedActiveWechatBinding(pool, ownerId);
      const wsId = randomUUID();
      const docId = randomUUID();
      const grant = cloudGrant(ownerId, wsId);
      const seedCloudFile = async (
        client: import('pg').PoolClient,
        targetWsId: string,
        label: string,
        relativePath: string,
        bytes: number,
        shaChar: string,
      ) => {
        const objId = randomUUID();
        const sha = shaChar.repeat(64);
        await client.query(
          `INSERT INTO cloud_workspaces (id, owner_id, label, status) VALUES ($1,$2,$3,'active')`,
          [targetWsId, ownerId, label],
        );
        await client.query(
          `INSERT INTO owner_storage_usage (owner_id, committed_bytes, pending_bytes, object_count)
           VALUES ($1, $2, 0, 1)
           ON CONFLICT (owner_id) DO UPDATE
           SET committed_bytes = owner_storage_usage.committed_bytes + $2,
               object_count = owner_storage_usage.object_count + 1`,
          [ownerId, bytes],
        );
        await client.query(
          `INSERT INTO stored_objects (id, owner_id, category, storage_key, content_type, byte_size, sha256, status, bound)
           VALUES ($1,$2,'workspace_file',$3,'text/markdown',$4,$5,'committed',true)`,
          [objId, ownerId, `ws/${objId}`, bytes, sha],
        );
        await client.query(
          `INSERT INTO cloud_workspace_files (id, workspace_id, owner_id, relative_path, object_id, version_sha256, byte_size)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [randomUUID(), targetWsId, ownerId, relativePath, objId, sha, bytes],
        );
      };

      const { conversationId: convId, runId } = await withOwnerTransaction(
        pool,
        ownerId,
        async (client) => {
          const seeded = await seedHarnessRunWithInvocations(client, ownerId, {
            title: 'c',
            prompt: 'c',
            frozenContext: {},
          });
          await seedCloudFile(client, wsId, 'WS', 'doc.md', 3, '3');
          await client.query(
            `INSERT INTO document_approvals (id, owner_id, conversation_id, run_id, workspace_id,
            workspace_grant, relative_path, base_read_invocation_id, base_version,
            exact_new_content, new_version, presentation_version, presentation_hash, preview)
           VALUES ($1,$2,$3,$4,$5,$6::jsonb,'doc.md',$7,$8,'new',$9,'document_replace.v1',$10,'{"before":"old","after":"new","body":"diff"}'::jsonb)`,
            [
              docId,
              ownerId,
              seeded.conversationId,
              seeded.runId,
              wsId,
              JSON.stringify(grant),
              randomUUID(),
              '3'.repeat(64),
              '4'.repeat(64),
              'e'.repeat(64),
            ],
          );
          return seeded;
        },
      );

      // Two independent connections: connA holds cloud_workspaces FOR UPDATE during archival;
      // verify via pg_blocking_pids that connB genuinely blocks on connA until connA commits.
      const connA = await pool.connect();
      const connB = await pool.connect();
      let settled = false;
      try {
        const archivePid = (await connA.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
          .rows[0]!.pid;
        const verifyPid = (await connB.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
          .rows[0]!.pid;

        await connA.query('BEGIN');
        await connA.query(`SELECT set_config('app.current_owner_id', $1, true)`, [ownerId]);
        await archiveCloudWorkspace(connA, ownerId, grant);

        await connB.query('BEGIN');
        await connB.query(`SELECT set_config('app.current_owner_id', $1, true)`, [ownerId]);
        const verifyPromise = verifyDocumentApprovalForNotice(connB, ownerId, docId, async () => ({
          canAuthorize: true,
        })).then((result) => {
          settled = true;
          return result;
        });

        expect(await waitForPgBlocker(pool, archivePid, verifyPid)).toBe(true);
        expect(settled).toBe(false);

        await connA.query('COMMIT');
        const res = await verifyPromise;
        await connB.query('COMMIT');
        expect(res).toEqual({ ok: false, failureCode: 'approval_ineligible' });
      } finally {
        await connA.query('ROLLBACK').catch(() => {});
        await connB.query('ROLLBACK').catch(() => {});
        connA.release();
        connB.release();
      }

      // Control: cloud workspace stays active — first prove target.md is eligible (ok: true),
      // then keep the workspace active and delete ONLY target.md -> skipped with 0 sends.
      const activeWsId = randomUUID();
      const activeGrant = cloudGrant(ownerId, activeWsId);
      const activePref = await upsertNotificationPreference(pool, ownerId, {
        sourceKind: 'approval_notice',
        enabled: true,
      });
      const activeDocId = await withOwnerTransaction(pool, ownerId, async (client) => {
        await seedCloudFile(client, activeWsId, 'ActiveWS', 'target.md', 6, '5');
        return enqueueDocApprovalNotice(client, {
          ownerId,
          bindingId,
          prefRevision: activePref.revision,
          conversationId: convId,
          runId,
          workspaceId: activeWsId,
          grant: activeGrant,
          relativePath: 'target.md',
          baseVersion: '5'.repeat(64),
          newVersion: '6'.repeat(64),
          presentationHash: 'f'.repeat(64),
          preview: { before: 'old', after: 'new' },
        });
      });

      // Positive control: active workspace + existing target.md must be eligible.
      const eligibleRes = await withOwnerTransaction(pool, ownerId, (client) =>
        verifyDocumentApprovalForNotice(client, ownerId, activeDocId, async () => ({
          canAuthorize: true,
        })),
      );
      expect(eligibleRes.ok).toBe(true);
      if (eligibleRes.ok === true) {
        expect(eligibleRes.payloadText).toContain(`/document-approvals/${activeDocId}`);
        expect(eligibleRes.payloadText).not.toContain('target.md');
      }

      // Delete ONLY target.md while leaving cloud_workspaces.status = 'active'.
      await withOwnerTransaction(pool, ownerId, (client) =>
        client.query(
          `DELETE FROM cloud_workspace_files WHERE owner_id=$1 AND workspace_id=$2 AND relative_path='target.md'`,
          [ownerId, activeWsId],
        ),
      );
      let missingFileCalls = 0;
      await runUnifiedChannelDeliveryTick(pool, {
        lockDocumentApprovalAuthority: async () => ({ canAuthorize: true }),
        send: async () => {
          missingFileCalls++;
          return { status: 'accepted', transportInvoked: true };
        },
      });
      expect(missingFileCalls).toBe(0);
      expect(await readDeliveryBySource(ownerId, activeDocId)).toEqual({
        status: 'skipped',
        failure_code: 'approval_ineligible',
      });
    });
  });
});
