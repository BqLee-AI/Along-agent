import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { loadTimeContext } from '../../src/features/time/public.js';
import { withTransaction } from '../../src/db/transaction.js';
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
import type { StandingOffice } from '../../src/features/standing-tasks/authority.js';
import type { Definition } from '../../src/features/standing-tasks/store.js';
import type { StandingOfficeSource } from '../../src/features/office-connectors/public.js';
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

  async function fixture(delivery: Definition['delivery'] = 'conversation') {
    const { userId: ownerId, sessionId } = await seedAdmittedSession(db.pool);
    const actor = { ownerId, sessionId };
    const botId = randomUUID();
    await db.pool.query('INSERT INTO personal_bots(id,owner_id,config) VALUES($1,$2,$3)', [
      botId,
      ownerId,
      {
        name: '核对 Bot',
        introduction: '',
        role: '',
        instructions: '',
        model_selection: null,
        tool_ids: [],
        workspace_ids: [],
      },
    ]);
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
        'INSERT INTO news_wechat_bindings(id,owner_id,platform_user_id,credential_ciphertext) VALUES($1,$2,$3,$4)',
        [wechatId, ownerId, wechatId, 'test-ciphertext'],
      );
    const state = {
      now: new Date('2026-06-01T00:00:00Z'),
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
    const service = createStandingTasksService(db.pool, {
      office,
      modelTransport,
      time: loadTimeContext('fixture-v1'),
      clock: async () => state.now,
      pauseGate: { isBackgroundPaused: async () => state.paused },
      origin: 'https://along.example.test',
      send: async (_ciphertext, owner, binding, recipient, text) => {
        expect([owner, binding, recipient]).toEqual([ownerId, wechatId, wechatId]);
        expect(text).toContain('https://along.example.test/tasks?');
        expect(text).not.toContain(state.text);
        state.sends++;
        return { status: state.sendResult };
      },
    });
    const definition: Definition = {
      title: '定期核对清单',
      scope: '项目清单',
      output: '核对截止日并给私人草稿',
      botId,
      sources: [{ kind: source.kind, id: source.id }],
      destination,
      cadence: { frequency: 'daily', time: '08:01' },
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
    return { service, state, task, definition, actor, request, trial, run, wechatId };
  }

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
  });

  test('handoff expiration records interruption without repeating external work', async () => {
    const { service, state, task, actor, run } = await fixture();
    state.now = new Date(task.next!.fireAt);
    await service.tickSchedule();
    const queued = (await service.runs(actor, task.id))[0]!;
    expect(queued.status).toBe('queued');
    await db.pool.query(
      'INSERT INTO standing_task_handoffs(owner_id,run_id,started_at,lease_until) VALUES($1,$2,$3,$4)',
      [actor.ownerId, queued.id, state.now, new Date(state.now.getTime() + 180_000)],
    );
    await service.tick();
    expect((await run(queued.id))?.status).toBe('running');
    state.now = new Date(state.now.getTime() + 181_000);
    await service.tick();
    expect(await run(queued.id)).toMatchObject({ status: 'interrupted', reason: 'lease_expired' });
    expect([state.reads, state.calls]).toEqual([0, 0]);
  });

  test('pause and shared budget gate private reads and dispatch', async () => {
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
      'budget',
      'draft',
    ]);
    expect([state.reads, state.calls]).toEqual([1, 1]);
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
    expect(projected.find(({ id }) => id === delivered)).toMatchObject({
      status: 'draft',
      draftAvailable: false,
    });
    expect(JSON.stringify(projected)).not.toContain(state.text);
  });

  test('delivery contention stays pending, then accepted or unknown without replay', async () => {
    const { service, state, task, actor, trial, run, definition } = await fixture('wechat');
    const id = await trial();
    await service.tick();
    await withTransaction(db.pool, async (client) => {
      await client.query(
        'SELECT 1 FROM standing_task_deliveries WHERE owner_id=$1 AND run_id=$2 FOR UPDATE',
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
      db.pool.query('DELETE FROM standing_task_results WHERE owner_id=$1 AND run_id=$2', [
        actor.ownerId,
        id,
      ]),
    ).rejects.toThrow('standing task history is append-only');
    expect((await run(id))?.status).toBe('draft');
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
      'UPDATE news_wechat_bindings SET revoked_at=clock_timestamp() WHERE id=$1',
      [wechatId],
    );
    await service.tickDelivery();
    expect((await run(rebound))?.delivery?.status).toBe('skipped');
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
});
