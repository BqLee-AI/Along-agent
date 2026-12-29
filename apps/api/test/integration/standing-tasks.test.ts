import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { loadTimeContext } from '../../src/features/time/public.js';
import { withTransaction } from '../../src/db/transaction.js';
import { createApp } from '../../src/http/app.js';
import { updateBackgroundPause } from '../../src/features/oversight/pause.js';
import { forbidden, notReady } from '../../src/platform/errors.js';
import {
  addModel,
  createProvider,
  measureSdkContext,
  resolveSelection,
  updateProvider,
  type ModelTransportFactory,
} from '../../src/features/model-providers/public.js';
import {
  createStandingTasksService,
  listStandingTaskRunProjection,
} from '../../src/features/standing-tasks/public.js';
import { runUnifiedChannelDeliveryTick } from '../../src/worker/channel-deliveries.js';
import type { StandingOffice } from '../../src/features/standing-tasks/authority.js';
import type { Definition } from '../../src/features/standing-tasks/store.js';
import type { StandingOfficeSource } from '../../src/features/office-connectors/public.js';
import { seedPersonalBot } from '../helpers/bot-conversation.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

(databaseUrl ? describe : describe.skip)('standing tasks with PostgreSQL', () => {
  let db: IntegrationDatabase;
  beforeAll(async () => {
    db = await createIntegrationDatabase();
  });
  afterAll(async () => {
    await db?.close();
  });

  async function fixture(
    delivery: Definition['delivery'] = 'conversation',
    settings?: { now: Date; timeOfDay: string },
  ) {
    const { userId: ownerId, sessionId, token } = await seedAdmittedSession(db.pool);
    const actor = { ownerId, sessionId };
    const botId = await seedPersonalBot(db.pool, ownerId, {
      config: { name: '核对 Bot', tool_ids: [], workspace_ids: [] },
    });
    const { id: provider_id } = await createProvider(db.pool, ownerId, 'standing model');
    const model_id = 'standing-model';
    await updateProvider(db.pool, ownerId, provider_id, {
      base_url: 'https://inference.example.test/v1',
    });
    await addModel(db.pool, ownerId, provider_id, model_id);
    const destination = await withTransaction(db.pool, async (client) => {
      const { version_id } = await resolveSelection(client, ownerId, { provider_id, model_id });
      return { provider_id, model_id, version_id };
    });
    await db.pool.query(
      'INSERT INTO account_memory_settings(owner_id,binding,binding_epoch) VALUES($1,$2,$3)',
      [ownerId, destination, randomUUID()],
    );
    const wechatId = randomUUID();
    if (delivery === 'wechat')
      await db.pool.query(
        `INSERT INTO channel_bindings(id,owner_id,channel_kind,platform_user_id,credential_ciphertext,status)
         VALUES($1,$2,'wechat_ilink',$3,'test-ciphertext','active')`,
        [wechatId, ownerId, wechatId],
      );
    const state = {
      now: settings?.now ?? new Date('2026-06-01T00:00:00Z'),
      grant: randomUUID(),
      paused: false,
      reads: 0,
      calls: 0,
      unavailable: false,
      text: '截止日为 2026-06-30。',
      reviewed: [0],
      actionable: true,
      sends: 0,
      sendResult: 'accepted' as 'accepted' | 'failed' | 'unknown',
    };
    const source: StandingOfficeSource = {
      kind: 'document',
      id: randomUUID(),
      rootId: randomUUID(),
      grantRevision: state.grant,
      remoteId: 'root',
      label: '项目清单',
      directoryKind: 'drive',
      path: ['doc'],
      sourceId: 'doc',
    };
    function assertScope(owner: string, expected: StandingOfficeSource) {
      if (owner !== ownerId || expected.id !== source.id || expected.grantRevision !== state.grant)
        throw forbidden();
    }
    const office: StandingOffice = {
      async listStandingSources() {
        return [{ kind: source.kind, id: source.id, label: source.label }];
      },
      async freezeStandingSource(_client, owner, choice) {
        if (owner !== ownerId || choice.id !== source.id) throw forbidden();
        return { ...source, grantRevision: state.grant };
      },
      async assertStandingSource(_client, owner, expected) {
        assertScope(owner, expected);
      },
      async readStandingSource(owner, expected, authorize) {
        await authorize();
        assertScope(owner, expected);
        state.reads++;
        if (state.unavailable) throw notReady('source unavailable');
        return {
          material: { source: source.label, text: state.text },
          proof: { id: source.id, kind: 'document', version: 'fixture', titleDigest: 'test' },
        };
      },
      async verifyStandingSource(owner, expected, _proof, authorize) {
        await authorize?.();
        assertScope(owner, expected);
      },
      async eligibleLocalEvidence() {
        return [];
      },
      async verifyLocalEvidence() {
        return false;
      },
      async verifyEvidence() {
        return 'ineligible';
      },
    };
    const modelTransport: ModelTransportFactory = async () => ({
      measure: measureSdkContext,
      model: async function* (_, tools, _signal, authorize) {
        expect(tools).toEqual([]);
        await authorize!(() => {
          state.calls++;
        });
        yield {
          type: 'complete',
          reply: {
            message: {
              content: JSON.stringify({
                reviewed: state.reviewed,
                findings: [
                  {
                    subject: '截止日',
                    value: state.text.match(/\d{4}-\d{2}-\d{2}/)?.[0],
                    source: 0,
                    quote: state.text,
                  },
                ],
                actionable: state.actionable,
                draft: '# 私人草稿\n' + state.text,
              }),
              tool_calls: [],
            },
            usage: { total_tokens: 17 },
          },
        };
      },
    });
    const time = loadTimeContext('fixture-v1');
    function workerFor(pool = db.pool, rules = time) {
      const svc = createStandingTasksService(pool, {
        office,
        modelTransport,
        time: rules,
        clock: async () => state.now,
        ...(settings ? {} : { pauseGate: { isBackgroundPaused: async () => state.paused } }),
        origin: 'https://along.example.test',
      });
      const origTickDelivery = svc.tickDelivery.bind(svc);
      return {
        ...svc,
        async tickDelivery() {
          await origTickDelivery();
          await runUnifiedChannelDeliveryTick(pool, {
            standingTasks: svc,
            send: async (_ciphertext, owner, binding, recipient, text) => {
              expect([owner, binding, recipient]).toEqual([ownerId, wechatId, wechatId]);
              expect(text).toContain('https://along.example.test/tasks?');
              expect(text).not.toContain(state.text);
              state.sends++;
              return { status: state.sendResult };
            },
          });
        },
      };
    }
    const service = workerFor();
    const definition: Definition = {
      title: '定期核对清单',
      scope: '项目清单',
      output: '核对截止日并给私人草稿',
      botId,
      sources: [{ kind: source.kind, id: source.id }],
      destination,
      cadence: { frequency: 'daily', time: settings?.timeOfDay ?? '08:01' },
      timezone: 'Asia/Shanghai',
      fold: 'none',
      delivery,
      deliverOnlyOnChange: true,
    };
    const request = randomUUID();
    const task = await service.save(actor, request, definition);
    async function trial(requestId = randomUUID()) {
      const response = await service.act(actor, task.id, 'trial', requestId);
      if (!('runId' in response)) throw new Error('missing trial id');
      return response.runId;
    }
    async function run(id: string) {
      return (await service.runs(actor, task.id)).find((item) => item.id === id);
    }
    return {
      service,
      state,
      task,
      definition,
      actor,
      request,
      trial,
      run,
      wechatId,
      workerFor,
      time,
      token,
    };
  }

  test('downgrade blocks due slots before private reads, without removing the standing task', async () => {
    const before = process.env.BILLING_ENABLED;
    process.env.BILLING_ENABLED = 'true';
    try {
      const { service, actor, state, task, definition, request } = await fixture();
      const override = async (patch: object) =>
        db.pool.query(
          `INSERT INTO account_entitlement_overrides (id, owner_id, overrides, reason)
         VALUES (gen_random_uuid(),$1,$2,'plan change')`,
          [actor.ownerId, patch],
        );
      await override({ maxStandingTasks: 0 });
      expect(await service.save(actor, request, definition)).toEqual(task);
      await expect(service.save(actor, randomUUID(), definition)).rejects.toMatchObject({
        code: 429,
        details: { quota_key: 'maxStandingTasks' },
      });
      state.now = new Date(task.next!.fireAt);
      await service.tickSchedule();
      await service.tick();
      expect(state.reads).toBe(0);
      await override({ maxStandingTasks: 2, standingTasksEnabled: false });
      await expect(service.save(actor, randomUUID(), definition)).rejects.toMatchObject({
        code: 403,
        details: { feature_key: 'standingTasksEnabled' },
      });
      state.now = new Date((await service.get(actor, task.id)).next!.fireAt);
      await service.tickSchedule();
      await service.tick();
      expect(state.calls).toBe(0);
      expect(state.reads).toBe(0);
      await override({ standingTasksEnabled: true });
      state.now = new Date((await service.get(actor, task.id)).next!.fireAt);
      await service.tickSchedule();
      await service.tick();
      expect(state.calls).toBe(1);
      await service.act(actor, task.id, 'stop', randomUUID());
    } finally {
      if (before === undefined) delete process.env.BILLING_ENABLED;
      else process.env.BILLING_ENABLED = before;
    }
  });

  test('duplicate slot and trial requests converge without historical catch-up', async () => {
    const { service, state, task, definition, actor, request, trial } = await fixture();
    expect(await service.save(actor, request, definition)).toEqual(task);
    const trialKey = randomUUID();
    state.now = new Date(new Date(task.next!.fireAt).getTime() - 1_000);
    const trials = await Promise.all([trial(trialKey), trial(trialKey)]);
    expect(trials[0]).toBe(trials[1]);
    expect((await service.get(actor, task.id)).next).toEqual(task.next);
    state.now = new Date(task.next!.fireAt);
    // The separate trial is still eligible when both triggers race at the due time.
    await Promise.all([service.tickSchedule(), service.tickSchedule()]);
    await Promise.all([service.tick(), service.tick()]);
    const history = await service.runs(actor, task.id);
    expect(history.map(({ trigger }) => trigger).sort()).toEqual(['scheduled', 'trial']);
    expect(history.some(({ status }) => status === 'draft')).toBe(true);
    expect(state.calls).toBe(2);
    await service.tickDelivery();
    expect(
      (await service.runs(actor, task.id)).some(({ delivery }) => delivery?.status === 'recorded'),
    ).toBe(true);
    state.now = new Date('2026-06-05T08:00:00Z');
    await service.tickSchedule();
    await service.tick();
    expect(state.calls).toBe(2);
    expect((await service.runs(actor, task.id))[0]?.status).toBe('missed');
    expect((await service.get(actor, task.id)).next?.fireAt).toBe('2026-06-06T00:01:00Z');
    // A late delivery can surface an old run in Activity after its history page rolls forward.
    await db.pool.query(
      `INSERT INTO standing_task_runs
         (owner_id,standing_task_id,revision,generation,trigger_kind,slot_end,created_at,result_status,result_reason,result_recorded_at)
       SELECT owner_id,standing_task_id,revision,generation,'trial',$3,$3,'missed','trial_expired',$3
       FROM standing_task_runs CROSS JOIN generate_series(1,50)
       WHERE owner_id=$1 AND id=$2`,
      [actor.ownerId, trials[0], state.now],
    );
    const recent = await service.runs(actor, task.id);
    expect(recent).toHaveLength(50);
    expect(recent.some(({ id }) => id === trials[0])).toBe(false);
    const focused = await service.runs(actor, task.id, trials[0]);
    expect(focused).toHaveLength(50);
    expect(focused[0]?.id).toBe(trials[0]);
  });

  test('timely admission survives a long execution poll and expired rules recover without replay', async () => {
    const { service, state, task, actor, workerFor } = await fixture();
    state.now = new Date(task.next!.fireAt);
    await service.tickSchedule();
    state.now = new Date(state.now.getTime() + 65_000);
    await service.tick();
    expect((await service.runs(actor, task.id))[0]).toMatchObject({
      status: 'draft',
      slotDisplay: task.next!.display,
      startedAt: state.now.toISOString(),
    });
    expect(state.calls).toBe(1);

    const broken = workerFor(db.pool, loadTimeContext(undefined));
    state.now = new Date((await service.get(actor, task.id)).next!.fireAt);
    await broken.tickSchedule();
    expect(await service.get(actor, task.id)).toMatchObject({
      next: null,
      scheduleError: { code: 'TZDB_UNAVAILABLE' },
    });
    await service.tickSchedule();
    expect(await service.get(actor, task.id)).toMatchObject({
      scheduleError: null,
      next: { fireAt: '2026-06-03T00:01:00Z' },
    });

    state.now = new Date('2026-06-03T00:01:00Z');
    await broken.tickSchedule();
    expect(await service.act(actor, task.id, 'resume', randomUUID())).toMatchObject({
      scheduleError: null,
      next: { fireAt: '2026-06-04T00:01:00Z' },
    });
    await service.tick();
    expect(state.calls).toBe(1);
  });

  test('handoff expiration records interruption without repeating external work', async () => {
    const { service, state, task, actor, run } = await fixture();
    state.now = new Date(task.next!.fireAt);
    await service.tickSchedule();
    const queued = (await service.runs(actor, task.id))[0]!;
    expect(queued.status).toBe('queued');
    await db.pool.query(
      'UPDATE standing_task_runs SET handoff_started_at=$3,handoff_lease_until=$4 WHERE owner_id=$1 AND id=$2',
      [actor.ownerId, queued.id, state.now, new Date(state.now.getTime() + 180_000)],
    );
    await service.tick();
    expect((await run(queued.id))?.status).toBe('running');
    state.now = new Date(state.now.getTime() + 181_000);
    await service.tick();
    expect(await run(queued.id)).toMatchObject({ status: 'interrupted', reason: 'lease_expired' });
    expect([state.reads, state.calls]).toEqual([0, 0]);
  });

  test('pause gates private reads and dispatch while user-configured providers have no fixed daily call cap', async () => {
    const { service, state, task, actor, trial, run, definition } = await fixture();
    state.now = new Date(task.next!.fireAt);
    state.paused = true;
    const blocked = await trial();
    await service.tickSchedule();
    await service.tick();
    expect(await run(blocked)).toMatchObject({ status: 'blocked', reason: 'background_paused' });
    expect((await service.runs(actor, task.id)).every((item) => item.status === 'blocked')).toBe(
      true,
    );
    expect([state.reads, state.calls]).toEqual([0, 0]);
    state.paused = false;
    await db.pool.query(
      `INSERT INTO account_inference_calls(id,owner_id,provider_version_id,purpose,charged_tokens)
      SELECT gen_random_uuid(),$1,$2,'memory',0 FROM generate_series(1,63)`,
      [actor.ownerId, definition.destination.version_id],
    );
    const ids = [await trial(), await trial()];
    await Promise.all([service.tick(), service.tick()]);
    expect((await Promise.all(ids.map(run))).map((item) => item?.status).sort()).toEqual([
      'draft',
      'silent',
    ]);
    expect([state.reads, state.calls]).toEqual([2, 2]);
    await service.act(actor, task.id, 'pause', randomUUID());
    expect((await service.get(actor, task.id)).next).toBeNull();
    state.now = new Date('2026-06-07T02:00:00Z');
    await service.act(actor, task.id, 'resume', randomUUID());
    expect((await service.get(actor, task.id)).next?.fireAt).toBe('2026-06-08T00:01:00Z');
    await service.act(actor, task.id, 'stop', randomUUID());
    await expect(service.act(actor, task.id, 'resume', randomUUID())).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
    });
  });

  test('complete unchanged material is silent, partial and unavailable results remain failures', async () => {
    const { service, state, task, actor, trial, run } = await fixture();
    state.actionable = false;
    async function next() {
      const id = await trial();
      await service.tick();
      state.now = new Date(state.now.getTime() + 1_000);
      return id;
    }
    expect((await run(await next()))?.status).toBe('silent');
    state.text = '格式变更  截止日为 2026-06-30。';
    expect((await run(await next()))?.status).toBe('silent');
    state.text = '截止日为 2026-07-01。';
    const delivered = await next();
    expect((await run(delivered))?.status).toBe('draft');
    expect(await service.draft(actor, task.id, delivered)).toContain(state.text);
    state.reviewed = [];
    expect(await run(await next())).toMatchObject({
      status: 'failed',
      reason: 'accept_result_failed',
    });
    state.unavailable = true;
    expect(await run(await next())).toMatchObject({
      status: 'failed',
      reason: 'read_sources_failed',
    });
    const projected = await listStandingTaskRunProjection(db.pool, actor.ownerId);
    const projectedRun = projected.find(({ id }) => id === delivered);
    expect(projectedRun).toMatchObject({ status: 'draft' });
    expect(projectedRun).not.toHaveProperty('draftAvailable');
    expect(projectedRun).not.toHaveProperty('conversationId');
    expect(JSON.stringify(projected)).not.toContain(state.text);
  });

  test('delivery contention stays pending, then accepted or unknown without replay', async () => {
    const { service, state, task, actor, trial, run, definition } = await fixture('wechat');
    const id = await trial();
    await service.tick();
    await withTransaction(db.pool, async (client) => {
      await client.query(
        `SELECT 1 FROM channel_deliveries
          WHERE owner_id=$1 AND source_kind='standing' AND source_id=$2 FOR UPDATE`,
        [actor.ownerId, id],
      );
      await service.tickDelivery();
      expect((await run(id))?.delivery?.status).toBe('pending');
      expect(state.sends).toBe(0);
    });
    await Promise.all([service.tickDelivery(), service.tickDelivery()]);
    expect((await run(id))?.delivery?.status).toBe('accepted');
    expect(state.sends).toBe(1);
    state.sendResult = 'unknown';
    await service.save(
      actor,
      randomUUID(),
      { ...definition, deliverOnlyOnChange: false },
      { id: task.id, revision: task.revision },
    );
    const ambiguous = await trial();
    await service.tick();
    await service.tickDelivery();
    expect((await run(ambiguous))?.delivery?.status).toBe('unknown');
    await service.tickDelivery();
    expect(state.sends).toBe(2);
  });

  test('only a due evening brief carries the draft link and history stays append-only', async () => {
    const { service, state, task, actor, trial, run } = await fixture('brief');
    const id = await trial();
    await service.tick();
    await service.tickDelivery();
    expect(await service.brief(actor)).toEqual([]);
    expect((await run(id))?.delivery?.status).toBe('pending');
    state.now = new Date('2026-06-01T10:00:00Z');
    await service.tickDelivery();
    expect(await service.brief(actor)).toEqual([
      {
        taskId: task.id,
        runId: id,
        title: '定期核对清单',
        availableAt: '2026-06-01T10:00:00.000Z',
      },
    ]);
    expect((await run(id))?.delivery).toMatchObject({
      channel: 'brief',
      status: 'recorded',
      conversationId: null,
    });
    await expect(
      db.pool.query('DELETE FROM standing_task_runs WHERE owner_id=$1 AND id=$2', [
        actor.ownerId,
        id,
      ]),
    ).rejects.toThrow('standing task history is append-only');
    await expect(
      db.pool.query(
        "UPDATE standing_task_runs SET result_status='failed' WHERE owner_id=$1 AND id=$2",
        [actor.ownerId, id],
      ),
    ).rejects.toThrow('standing task history is append-only');
    await expect(
      db.pool.query('UPDATE standing_task_runs SET revision=99 WHERE owner_id=$1 AND id=$2', [
        actor.ownerId,
        id,
      ]),
    ).rejects.toThrow('standing task history is append-only');
    expect((await run(id))?.status).toBe('draft');
    await expect(
      db.pool.query('DELETE FROM standing_tasks WHERE owner_id=$1 AND id=$2', [
        actor.ownerId,
        task.id,
      ]),
    ).rejects.toThrow('standing task history is append-only');
    await expect(db.pool.query('DELETE FROM users WHERE id=$1', [actor.ownerId])).rejects.toThrow(
      'users is delete-protected',
    );
    expect(
      (await db.pool.query('SELECT FROM standing_tasks WHERE id=$1', [task.id])).rowCount,
    ).toBe(1);
  });

  test('delivery pause, WeChat rebinding and source withdrawal block new effects', async () => {
    const { service, state, task, actor, trial, run, wechatId, definition } =
      await fixture('wechat');
    const paused = await trial();
    await service.tick();
    state.paused = true;
    await service.tickDelivery();
    expect((await run(paused))?.delivery).toMatchObject({
      status: 'skipped',
      reason: 'background_paused',
    });
    state.paused = false;
    await service.save(
      actor,
      randomUUID(),
      { ...definition, deliverOnlyOnChange: false },
      { id: task.id, revision: task.revision },
    );
    const rebound = await trial();
    await service.tick();
    await db.pool.query(
      `UPDATE channel_bindings SET status='revoked',revoked_at=clock_timestamp() WHERE id=$1`,
      [wechatId],
    );
    await service.tickDelivery();
    expect((await run(rebound))?.delivery).toMatchObject({
      status: 'skipped',
      reason: 'binding_revoked',
    });
    expect(state.sends).toBe(0);
    expect(await service.draft(actor, task.id, rebound)).toContain(state.text);
    state.grant = randomUUID();
    await expect(service.draft(actor, task.id, rebound)).rejects.toMatchObject({
      errorCode: 'NOT_FOUND',
    });
    const revoked = await trial();
    await service.tick();
    expect((await run(revoked))?.status).toBe('blocked');
    expect([state.reads, state.calls]).toEqual([2, 2]);
  });

  test('persisted timed pause skips a slot after expiry, then accepts a new trial on restart', async () => {
    const {
      rows: [{ now }],
    } = await db.pool.query<{ now: Date }>('SELECT clock_timestamp() AS now');
    const due = new Date(Math.floor(now.getTime() / 60_000) * 60_000 - 120_000);
    const timeOfDay = new Date(due.getTime() + 8 * 3600_000).toISOString().slice(11, 16);
    const { service, actor, task, state, trial, workerFor, time } = await fixture('wechat', {
      now: new Date(due.getTime() - 1000),
      timeOfDay,
    });
    const pause = await updateBackgroundPause(db.pool, actor, 'two-hours', time);
    expect(pause).toMatchObject({ paused: true });
    const blockedTrial = await trial();
    // Age the actual pause row so the test can observe expiry with the PG clock.
    const expiry = new Date(due.getTime() + 10_000);
    await db.pool.query(
      `UPDATE users SET background_paused_since=$2, background_pause_updated_at=$2, background_paused_until=$3, background_resumed_at=NULL WHERE id=$1`,
      [actor.ownerId, new Date(expiry.getTime() - 7_200_000), expiry],
    );
    state.now = new Date(due.getTime() + 15_000);
    const restarted = db.connect();
    try {
      const worker = workerFor(restarted);
      await worker.tickSchedule();
      await worker.tick();
      await worker.tickDelivery();
      const history = await service.runs(actor, task.id);
      expect(history).toHaveLength(2);
      expect(history).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: blockedTrial,
            status: 'blocked',
            reason: 'background_paused',
          }),
          expect.objectContaining({
            trigger: 'scheduled',
            slotDisplay: task.next!.display,
            status: 'blocked',
            reason: 'background_paused',
          }),
        ]),
      );
      expect([state.reads, state.calls, state.sends]).toEqual([0, 0, 0]);
      const fresh = await trial();
      await worker.tick();
      await worker.tickDelivery();
      expect((await service.runs(actor, task.id)).find(({ id }) => id === fresh)).toMatchObject({
        status: 'draft',
        delivery: { status: 'accepted' },
      });
      expect([state.reads, state.calls, state.sends]).toEqual([1, 1, 1]);
    } finally {
      await restarted.end();
    }
  });

  test('a paused owner with a full batch of queued runs does not starve a healthy owner', async () => {
    const now = new Date(Date.now() - 10_000);
    const paused = await fixture('conversation', { now, timeOfDay: '08:01' });
    for (let i = 0; i < 32; ++i) await paused.trial();
    await updateBackgroundPause(db.pool, paused.actor, 'indefinite', paused.time);

    const healthy = await fixture('conversation', {
      now: new Date(now.getTime() + 1_000),
      timeOfDay: '08:01',
    });
    const admitted = await healthy.trial();
    await healthy.service.tick();
    expect(await healthy.run(admitted)).toMatchObject({ status: 'draft' });
    expect([healthy.state.reads, healthy.state.calls]).toEqual([1, 1]);
    const pending = await paused.service.runs(paused.actor, paused.task.id);
    expect(
      pending.filter(
        ({ status, reason }) => status === 'blocked' && reason === 'background_paused',
      ),
    ).toHaveLength(31);
    expect([paused.state.reads, paused.state.calls]).toEqual([0, 0]);
    // No pending rows from one case should be consumed by another fixture.
    await paused.service.tick();
  });

  test('manual resume skips queued work and delayed delivery, visible in signed oversight', async () => {
    const { service, actor, task, state, trial, run, workerFor, time, token } = await fixture(
      'wechat',
      {
        now: new Date(Date.now() - 10_000),
        timeOfDay: '08:01',
      },
    );
    const draft = await trial();
    await service.tick();
    const queued = await trial();
    expect((await run(draft))?.delivery?.status).toBe('pending');
    expect((await updateBackgroundPause(db.pool, actor, 'indefinite', time)).paused).toBe(true);
    const paused = await trial();
    const resumed = await updateBackgroundPause(db.pool, actor, 'resume', time);
    expect(resumed.paused).toBe(false);
    state.now = new Date(Date.parse(resumed.updatedAt!) + 1_000);

    const restarted = db.connect();
    try {
      const worker = workerFor(restarted);
      await worker.tick();
      await worker.tickDelivery();
      expect(await run(queued)).toMatchObject({ status: 'blocked', reason: 'background_paused' });
      expect(await run(paused)).toMatchObject({ status: 'blocked', reason: 'background_paused' });
      expect(await run(draft)).toMatchObject({
        status: 'draft',
        delivery: { status: 'skipped', reason: 'background_paused', permittedAt: null },
      });
      expect([state.reads, state.calls, state.sends]).toEqual([1, 1, 0]);

      const app = createApp({ pool: restarted, timeContext: time, standingTasks: worker });
      const request = new Request('http://localhost/api/v1/oversight', {
        headers: { cookie: `better-auth.session_token=${token}` },
      });
      const response = await app.handle(request);
      const body = (await response.json()) as {
        data: { timeline: { entries: { href?: string; recordedAt: string }[] } };
      };
      expect(response.status, JSON.stringify(body)).toBe(200);
      expect(JSON.stringify(body)).not.toContain(state.text);
      const entries = body.data.timeline.entries;
      expect(entries.some((entry) => entry.href?.includes(draft))).toBe(true);
      expect(
        entries.some(
          (entry) => entry.href?.includes(queued) && entry.recordedAt === state.now.toISOString(),
        ),
      ).toBe(true);

      state.grant = randomUUID();
      await expect(worker.draft(actor, task.id, draft)).rejects.toMatchObject({
        errorCode: 'NOT_FOUND',
      });
      const revoked = await trial();
      await worker.tick();
      expect(await run(revoked)).toMatchObject({ status: 'blocked', reason: 'authority_changed' });
      expect([state.reads, state.calls, state.sends]).toEqual([1, 1, 0]);
    } finally {
      await restarted.end();
    }
  });
});
