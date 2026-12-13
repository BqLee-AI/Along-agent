import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  createProactiveService,
  readProactiveActivity,
  type ProactiveServiceOptions,
} from '../../src/features/proactive-service/public.js';
import type { OfficeEvidence } from '../../src/features/office-connectors/public.js';
import { conversationMemorySources } from '../../src/features/conversations/public.js';
import { createMemoryService } from '../../src/features/memory/public.js';
import {
  addModel,
  createProvider,
  updateProvider,
} from '../../src/features/model-providers/public.js';
import { runDeliveryTick } from '../../src/features/proactive-service/delivery.js';
import { authorization } from '../../src/features/proactive-service/store.js';
import { runAssessmentTick } from '../../src/features/proactive-service/tick.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import { ApplicationError, notReady } from '../../src/platform/errors.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const withDatabase = databaseUrl ? describe : describe.skip;
withDatabase('proactive service', () => {
  let db: IntegrationDatabase;
  beforeAll(async () => {
    db = await createIntegrationDatabase();
  });
  afterAll(async () => {
    await db?.close();
  });

  it('finds existing material once across workers, serves the real draft, and closes access after revocation', async () => {
    const owner = await seedAdmittedSession(db.pool);
    const stranger = await seedAdmittedSession(db.pool);
    const bot = randomUUID();
    const second = randomUUID();
    const config = {
      name: '协作助理',
      introduction: '',
      role: '校对申请书',
      instructions: '',
      model_selection: null,
      tool_ids: [],
      workspace_ids: [],
    };
    await db.pool.query(
      'INSERT INTO personal_bots(id,owner_id,config) VALUES($1,$2,$3),($4,$2,$3)',
      [bot, owner.userId, config, second],
    );
    const a: OfficeEvidence = {
      kind: 'document',
      sourceId: 'form',
      version: 'v1',
      permissionVersion: 'p1',
      title: '申请书',
      url: null,
      observedAt: '2026-01-01T00:00:00Z',
      modifiedAt: null,
      paragraphs: [{ id: 'a', text: '需要两份副本。' }],
    };
    const b: OfficeEvidence = {
      ...a,
      sourceId: 'requirements',
      title: '提交要求',
      paragraphs: [{ id: 'b', text: '需要三份副本。' }],
    };
    const modelBinding = { provider_id: randomUUID(), model_id: 'model', version_id: randomUUID() };
    let evidence = [a, b];
    let stamp = 'first';
    let unavailable = false;
    let calls = 0;
    let reviews = 0;
    const office = {
      readSourceStamp: async () => stamp,
      verifyLocalSourceStamps: async (
        _client: unknown,
        _owner: string,
        expected: { document?: string },
      ) => expected.document === stamp,
      listEvidence: async () => {
        if (unavailable) throw new Error('Office temporarily unavailable');
        return evidence;
      },
      verifyEvidence: async (_owner: string, ref: { sourceId: string }) =>
        unavailable
          ? ('unavailable' as const)
          : evidence.some((e) => ref.sourceId === e.sourceId)
            ? ('eligible' as const)
            : ('ineligible' as const),
      verifyLocalEvidence: async (
        _client: unknown,
        _owner: string,
        refs: readonly { sourceId: string }[],
      ) => refs.every((ref) => evidence.some((e) => ref.sourceId === e.sourceId)),
    };
    const readBinding = async () => modelBinding;
    const service = createProactiveService(db.pool, office, {
      readBinding,
      infer: async (_pool, input) => {
        const material = JSON.parse(input.material);
        if (material.drafts) {
          reviews++;
          expect(
            material.drafts[0]?.citations.map((item: { quote: string }) => item.quote),
          ).toEqual(['需要两份副本。', '需要三份副本。']);
          return JSON.stringify({ verified: [material.drafts[0].index] });
        }
        calls++;
        expect(material.triggers).toContain('initial');
        expect(material.sources.map((row: { title: string }) => row.title)).toEqual([
          '申请书',
          '提交要求',
        ]);
        return JSON.stringify({
          decisions: [
            {
              key: 'copies',
              anchor: 0,
              botId: bot,
              action: 'stop',
              title: '停止核对申请书',
              whyNow: '',
              summary: '',
              delivery: 'silent',
              affectsDeadline: false,
              material: false,
              deadline: null,
              reviewAt: null,
              waitingFor: null,
              draft: null,
              citations: [{ source: 0, paragraph: 0 }],
            },
            {
              key: 'copies',
              anchor: 0,
              botId: bot,
              action: 'prepare',
              title: '修订申请书副本数量',
              whyNow: '现行要求不同',
              summary: '将申请书改为三份副本',
              delivery: 'timely',
              affectsDeadline: true,
              material: true,
              deadline: new Date(Date.now() + 3_600_000).toISOString(),
              reviewAt: null,
              waitingFor: null,
              draft: '申请书须附三份副本。',
              citations: [
                { source: 0, paragraph: 0 },
                { source: 1, paragraph: 0 },
              ],
            },
          ],
        });
      },
    });
    const actor = { ownerId: owner.userId, sessionId: owner.sessionId };
    const policy = {
      enabled: true,
      document: true,
      calendar: false,
      memory: false,
      draft: true,
      channel: 'along' as const,
      ordinary: 'timely' as const,
    };
    await expect(
      service.saveSettings(actor, {
        policy,
        destination: { ...modelBinding, version_id: randomUUID() },
      }),
    ).rejects.toThrow('模型目的地已变更');
    expect((await service.readSettings(actor)).policy.enabled).toBe(false);
    await service.saveSettings(actor, { policy, destination: modelBinding });
    await Promise.all([service.tick(), service.tick()]);
    expect(calls).toBe(1);
    expect(reviews).toBe(1);
    const { rows } = await db.pool.query<{ id: string; conversation_id: string }>(
      'SELECT id,conversation_id FROM proactive_matters WHERE owner_id=$1',
      [owner.userId],
    );
    expect(rows).toHaveLength(1);
    const matter = rows[0]!;
    const detail = await service.readConversation(actor, matter.conversation_id);
    expect(detail).toMatchObject({ id: matter.id, title: '修订申请书副本数量', draftRevision: 1 });
    expect(await service.download(actor, matter.id, 1)).toContain('申请书须附三份副本。');
    await expect(
      service.download({ ownerId: stranger.userId, sessionId: stranger.sessionId }, matter.id, 1),
    ).rejects.toThrow();
    stamp = 'second';
    unavailable = true;
    await db.pool.query('UPDATE proactive_service_settings SET probe_at=now() WHERE owner_id=$1', [
      owner.userId,
    ]);
    await service.tick();
    const progress = await db.pool.query(
      'SELECT source_stamp FROM proactive_service_settings WHERE owner_id=$1',
      [owner.userId],
    );
    expect(progress.rows[0]?.source_stamp).not.toBeNull();
    expect(calls).toBe(1);
    unavailable = false;
    evidence = [a];
    await expect(service.download(actor, matter.id, 1)).rejects.toThrow();
  });

  async function seedShipment(deadlineIn = 3_600_000) {
    const owner = await seedAdmittedSession(db.pool, { timezoneId: 'UTC' });
    const actor = { ownerId: owner.userId, sessionId: owner.sessionId };
    const bot = randomUUID();
    const wechat = randomUUID();
    const config = {
      name: '校对助理',
      introduction: '',
      role: '核对发货和收件安排',
      instructions: '',
      model_selection: null,
      tool_ids: [],
      workspace_ids: [],
    };
    await db.pool.query('INSERT INTO personal_bots(id,owner_id,config) VALUES($1,$2,$3)', [
      bot,
      owner.userId,
      config,
    ]);
    await db.pool.query(
      'INSERT INTO news_wechat_bindings(id,owner_id,platform_user_id,credential_ciphertext) VALUES($1,$2,$3,$4)',
      [wechat, owner.userId, `fixture-${wechat}`, 'fixture'],
    );
    const provider = {
      provider_id: randomUUID(),
      model_id: 'costed-model',
      version_id: randomUUID(),
    };
    const startsAt = Date.now() + deadlineIn;
    const deadline = new Date(startsAt).toISOString();
    const doc: OfficeEvidence = {
      kind: 'document',
      sourceId: 'packing',
      version: 'v1',
      permissionVersion: 'p1',
      title: '打包记录',
      url: null,
      observedAt: '2026-01-01T00:00:00Z',
      modifiedAt: null,
      paragraphs: [{ id: 'pack', text: '按新方式封箱；商务尚未确认收件地点。' }],
    };
    const event: OfficeEvidence = {
      ...doc,
      kind: 'calendar',
      sourceId: 'dispatch',
      title: '发货时间',
      event: { startsAt: deadline, endsAt: new Date(startsAt + 3_600_000).toISOString() },
      paragraphs: [{ id: 'date', text: '发货安排已经锁定。' }],
    };
    const sources = { documents: [doc], calendarVisible: true };
    const documentStamp = () =>
      sources.documents.map((d) => `${d.sourceId}:${d.version}`).join('|');
    const calendarStamp = () => (sources.calendarVisible ? event.version : 'empty');
    const deliveries: string[] = [];
    const evidenceMatches = (
      ref: Pick<OfficeEvidence, 'sourceId' | 'version' | 'permissionVersion'>,
    ) => {
      const item =
        ref.sourceId === event.sourceId
          ? sources.calendarVisible
            ? event
            : undefined
          : sources.documents.find(({ sourceId }) => sourceId === ref.sourceId);
      return item?.version === ref.version && item.permissionVersion === ref.permissionVersion;
    };
    const office: Parameters<typeof createProactiveService>[1] = {
      readSourceStamp: async (_owner, kind) =>
        kind === 'calendar' ? calendarStamp() : documentStamp(),
      verifyLocalSourceStamps: async (_client, _owner, expected) =>
        expected.document === documentStamp() && expected.calendar === calendarStamp(),
      listEvidence: async (_owner, kind) =>
        kind === 'calendar' ? (sources.calendarVisible ? [event] : []) : sources.documents,
      verifyEvidence: async (_owner, ref) => (evidenceMatches(ref) ? 'eligible' : 'ineligible'),
      verifyLocalEvidence: async (_client, _owner, refs) => refs.every(evidenceMatches),
    };
    async function start(
      infer: NonNullable<ProactiveServiceOptions['infer']>,
      time?: ProactiveServiceOptions['time'],
    ) {
      const service = createProactiveService(db.pool, office, {
        readBinding: async () => provider,
        infer,
        time,
        send: async (_auth, _owner, _binding, _recipient, text) => {
          deliveries.push(text);
          return { status: 'unknown' };
        },
      });
      await service.saveSettings(actor, {
        destination: provider,
        policy: {
          enabled: true,
          document: true,
          calendar: true,
          memory: false,
          draft: true,
          channel: 'wechat',
          ordinary: 'timely',
        },
      });
      return service;
    }
    async function wake() {
      await db.pool.query(
        'UPDATE proactive_service_settings SET probe_at=now() WHERE owner_id=$1',
        [owner.userId],
      );
    }
    async function makeCalendarDue() {
      const { rows } = await db.pool.query<{ calendar_at: Date }>(
        `UPDATE proactive_service_settings SET calendar_at=now()-interval '1 second',probe_at=now()
         WHERE owner_id=$1 RETURNING calendar_at`,
        [owner.userId],
      );
      return rows[0]!.calendar_at;
    }
    async function readCheckpoint() {
      const { rows } = await db.pool.query<{
        calendar_at: Date | null;
        probe_at: Date;
        source_stamp: string | null;
        backed_off: boolean | null;
      }>(
        `SELECT calendar_at,probe_at,source_stamp,probe_at>last_failure_at AS backed_off
         FROM proactive_service_settings WHERE owner_id=$1`,
        [owner.userId],
      );
      return rows[0]!;
    }
    async function readMatters() {
      const { rows } = await db.pool.query<{
        id: string;
        conversation_id: string | null;
        draft_revision: number | null;
      }>('SELECT id,conversation_id,draft_revision FROM proactive_matters WHERE owner_id=$1', [
        owner.userId,
      ]);
      return rows;
    }
    return {
      actor,
      bot,
      doc,
      deadline,
      deliveries,
      start,
      wake,
      makeCalendarDue,
      readMatters,
      readCheckpoint,
      sources,
      office,
      provider,
    };
  }

  async function pause(ownerId: string, expired = false) {
    await db.pool.query(
      `INSERT INTO account_background_pauses(owner_id,paused_since,paused_until,updated_at)
       VALUES($1,clock_timestamp()-interval '1 minute',
         CASE WHEN $2 THEN clock_timestamp()-interval '1 millisecond' END,clock_timestamp())`,
      [ownerId, expired],
    );
  }

  function shipmentDecision(
    fixture: { bot: string; deadline: string },
    draft: string | null = null,
  ) {
    return JSON.stringify({
      decisions: [
        {
          key: 'oversight-shipment',
          anchor: 0,
          botId: fixture.bot,
          action: 'prepare',
          title: '发货材料核对',
          whyNow: '发货日期已定',
          summary: '请核对封箱材料',
          delivery: 'timely',
          affectsDeadline: true,
          material: true,
          deadline: fixture.deadline,
          reviewAt: null,
          waitingFor: null,
          draft,
          citations: [{ source: 0, paragraph: 0 }],
        },
      ],
    });
  }

  it('serves a healthy assessment behind two paused owners in one tick', async () => {
    const paused = await seedShipment();
    const alsoPaused = await seedShipment();
    const healthy = await seedShipment();
    const calls: string[] = [];
    const reads: string[] = [];
    const office: NonNullable<typeof paused.office> = {
      ...paused.office!,
      async readSourceStamp(ownerId, kind) {
        reads.push(ownerId);
        return (ownerId === paused.actor.ownerId ? paused : healthy).office!.readSourceStamp(
          ownerId,
          kind,
        );
      },
      async listEvidence(ownerId, kind) {
        return (ownerId === paused.actor.ownerId ? paused : healthy).office!.listEvidence(
          ownerId,
          kind,
        );
      },
      async verifyEvidence(ownerId, ref) {
        return (ownerId === paused.actor.ownerId ? paused : healthy).office!.verifyEvidence(
          ownerId,
          ref,
        );
      },
      async verifyLocalEvidence(client, ownerId, refs) {
        return (ownerId === paused.actor.ownerId ? paused : healthy).office!.verifyLocalEvidence(
          client,
          ownerId,
          refs,
        );
      },
      async verifyLocalSourceStamps(client, ownerId, expected) {
        return (
          ownerId === paused.actor.ownerId ? paused : healthy
        ).office!.verifyLocalSourceStamps(client, ownerId, expected);
      },
    };
    const infer: NonNullable<ProactiveServiceOptions['infer']> = async (_pool, { ownerId }) => {
      calls.push(ownerId);
      return shipmentDecision(ownerId === paused.actor.ownerId ? paused : healthy);
    };
    await paused.start(infer);
    await alsoPaused.start(infer);
    await healthy.start(infer);
    for (const ownerId of [paused.actor.ownerId, alsoPaused.actor.ownerId]) {
      await db.pool.query(
        `UPDATE proactive_service_settings SET probe_at=clock_timestamp()-interval '1 second'
         WHERE owner_id=$1`,
        [ownerId],
      );
      await pause(ownerId);
    }
    const auth = authorization(db.pool, office, async (_client, ownerId) =>
      ownerId === paused.actor.ownerId ? paused.provider : healthy.provider,
    );

    await runAssessmentTick({ pool: db.pool, office, auth, infer });

    expect(new Set(reads)).toEqual(new Set([healthy.actor.ownerId]));
    expect(calls).toEqual([healthy.actor.ownerId]);
    expect(await paused.readMatters()).toEqual([]);
    expect(await alsoPaused.readMatters()).toEqual([]);
    expect(await healthy.readMatters()).toHaveLength(1);
  });

  it('does not review or publish an in-flight proactive result after pause and resume', async () => {
    const fixture = await seedShipment();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let calls = 0;
    const infer: NonNullable<ProactiveServiceOptions['infer']> = async (_pool, input) => {
      if (input.ownerId !== fixture.actor.ownerId) return '{"decisions":[]}';
      calls++;
      const { drafts } = JSON.parse(input.material);
      if (drafts) return JSON.stringify({ verified: [drafts[0].index] });
      started.resolve();
      await release.promise;
      return shipmentDecision(fixture, '核对收件地点。');
    };
    await fixture.start(infer);
    const auth = authorization(db.pool, fixture.office!, async () => fixture.provider);
    const tick = runAssessmentTick({ pool: db.pool, office: fixture.office!, auth, infer });
    try {
      await Promise.race([started.promise, tick]);
      await pause(fixture.actor.ownerId);
      await db.pool.query(
        `UPDATE account_background_pauses SET resumed_at=clock_timestamp(),updated_at=clock_timestamp()
         WHERE owner_id=$1`,
        [fixture.actor.ownerId],
      );
    } finally {
      release.resolve();
      await tick;
    }
    expect(calls).toBe(1);
    expect(await fixture.readMatters()).toEqual([]);
  });

  it('does not replay pending WeChat after a pause with no worker tick', async () => {
    const fixture = await seedShipment();
    const infer = async () => shipmentDecision(fixture);
    const service = await fixture.start(infer);
    const auth = authorization(db.pool, fixture.office!, async () => fixture.provider);
    await runAssessmentTick({ pool: db.pool, office: fixture.office!, auth, infer });
    const pending = async () =>
      (
        await db.pool.query('SELECT status FROM proactive_deliveries WHERE owner_id=$1', [
          fixture.actor.ownerId,
        ])
      ).rows;
    expect(await pending()).toEqual([{ status: 'pending' }]);

    await pause(fixture.actor.ownerId);
    await db.pool.query(
      `UPDATE account_background_pauses SET resumed_at=clock_timestamp(),updated_at=clock_timestamp()
       WHERE owner_id=$1`,
      [fixture.actor.ownerId],
    );
    let sends = 0;
    await runDeliveryTick(db.pool, auth, async () => {
      sends++;
      return { status: 'accepted' };
    });
    expect(sends).toBe(0);
    expect(await pending()).toEqual([{ status: 'skipped' }]);

    const { conversation_id } = (await fixture.readMatters())[0]!;
    await service.feedback(fixture.actor, conversation_id!, { command: 'stop', id: randomUUID() });
    await runDeliveryTick(db.pool, auth, async () => {
      sends++;
      return { status: 'accepted' };
    });
    expect(sends).toBe(0);
  });

  it('does not replay a missed evaluation notification after timed expiry, but a new effect can notify', async () => {
    const fixture = await seedShipment();
    let key = 'missed-notice';
    let calls = 0;
    const service = await fixture.start(async () => {
      calls++;
      const { decisions } = JSON.parse(shipmentDecision(fixture));
      const decision = decisions[0];
      return JSON.stringify({
        decisions: [{ ...decision, key, anchor: 1, citations: [{ source: 1, paragraph: 0 }] }],
      });
    });
    await db.pool.query(
      `UPDATE proactive_service_settings SET probe_at=clock_timestamp()-interval '2 seconds'
       WHERE owner_id=$1`,
      [fixture.actor.ownerId],
    );
    await pause(fixture.actor.ownerId, true);

    await service.tick();
    expect(calls).toBe(1);
    expect(await fixture.readMatters()).toMatchObject([{ conversation_id: null }]);
    expect(fixture.deliveries).toEqual([]);

    key = 'new-notice';
    fixture.sources.documents = [
      fixture.doc,
      {
        ...fixture.doc,
        sourceId: 'new-packing',
        version: 'v2',
        title: '新的封箱材料',
        observedAt: new Date().toISOString(),
      },
    ];
    await fixture.wake();
    await service.tick();
    expect(calls).toBe(2);
    expect(fixture.deliveries).toHaveLength(1);
  });

  it('announces only the new document alongside a missed review after resuming without a tick', async () => {
    const fixture = await seedShipment();
    const service = await fixture.start(async (_pool, { material }) => {
      const { sources } = JSON.parse(material) as { sources: Array<{ title: string }> };
      const {
        decisions: [decision],
      } = JSON.parse(shipmentDecision(fixture));
      return JSON.stringify({
        decisions: sources.flatMap(({ title }, source) => {
          const grounded = { ...decision, anchor: source, citations: [{ source, paragraph: 0 }] };
          if (title === fixture.doc.title)
            return [
              {
                ...grounded,
                action: fixture.sources.documents.length === 1 ? 'watch' : 'prepare',
              },
            ];
          if (title === '新的封箱材料') return [{ ...grounded, key: 'new-material', title }];
          return [];
        }),
      });
    });
    await service.tick();
    expect(await fixture.readMatters()).toMatchObject([{ conversation_id: null }]);

    const ownerId = fixture.actor.ownerId;
    await pause(ownerId);
    await db.pool.query(
      `UPDATE proactive_matters SET review_at=clock_timestamp()-interval '1 second'
       WHERE owner_id=$1`,
      [ownerId],
    );
    await db.pool.query(
      `UPDATE proactive_service_settings SET probe_at=clock_timestamp()-interval '1 second'
       WHERE owner_id=$1`,
      [ownerId],
    );
    // No cleanup tick runs while paused. The new revision is observed after resume.
    const {
      rows: [resumed],
    } = await db.pool.query<{ observed_at: string }>(
      `UPDATE account_background_pauses SET resumed_at=clock_timestamp(),updated_at=clock_timestamp()
       WHERE owner_id=$1 RETURNING
       to_char((resumed_at+interval '1 microsecond') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS observed_at`,
      [ownerId],
    );
    fixture.sources.documents.push({
      ...fixture.doc,
      sourceId: 'new-packing',
      title: '新的封箱材料',
      observedAt: resumed!.observed_at,
    });

    await service.tick();

    expect(fixture.deliveries).toHaveLength(1);
    const { rows } = await db.pool.query(
      `SELECT m.matter_key,m.status,m.visibility,d.status AS delivery
       FROM proactive_matters m LEFT JOIN proactive_deliveries d ON (d.owner_id,d.matter_id)=(m.owner_id,m.id)
       WHERE m.owner_id=$1 ORDER BY m.matter_key`,
      [ownerId],
    );
    expect(rows).toEqual([
      { matter_key: 'new-material', status: 'open', visibility: 'timely', delivery: 'unknown' },
      { matter_key: 'oversight-shipment', status: 'open', visibility: 'silent', delivery: null },
    ]);

    await db.pool.query(
      `UPDATE proactive_matters SET review_at=clock_timestamp()
       WHERE owner_id=$1 AND matter_key='oversight-shipment'`,
      [ownerId],
    );
    await fixture.wake();
    await service.tick();
    expect(fixture.deliveries).toHaveLength(1);
  });

  it('prevents a WeChat permit if pause starts while source review is delayed', async () => {
    const fixture = await seedShipment();
    const infer = async () => shipmentDecision(fixture);
    await fixture.start(infer);
    const office = fixture.office!;
    const auth = authorization(db.pool, office, async () => fixture.provider);
    await runAssessmentTick({ pool: db.pool, office, auth, infer });

    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const verify = office.verifyEvidence;
    let outboundChecks = 0;
    office.verifyEvidence = async (ownerId, ref, signal, beforeRequest?: () => Promise<void>) => {
      started.resolve();
      await release.promise;
      await beforeRequest?.();
      outboundChecks++;
      return verify(ownerId, ref, signal);
    };
    let sends = 0;
    const tick = runDeliveryTick(db.pool, auth, async () => {
      sends++;
      return { status: 'accepted' };
    });
    try {
      await Promise.race([started.promise, tick]);
      await pause(fixture.actor.ownerId);
    } finally {
      release.resolve();
      await tick;
    }
    expect(outboundChecks).toBe(0);
    expect(sends).toBe(0);
    const { rows } = await db.pool.query(
      'SELECT status FROM proactive_deliveries WHERE owner_id=$1',
      [fixture.actor.ownerId],
    );
    expect(rows).toEqual([{ status: 'skipped' }]);
  });

  it('retains the actual WeChat result in flight and permits foreground stop during pause', async () => {
    const fixture = await seedShipment();
    const infer = async () => shipmentDecision(fixture);
    const service = await fixture.start(infer);
    const office = fixture.office!;
    const auth = authorization(db.pool, office, async () => fixture.provider);
    await runAssessmentTick({ pool: db.pool, office, auth, infer });

    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let calls = 0;
    const send: NonNullable<ProactiveServiceOptions['send']> = async () => {
      calls++;
      started.resolve();
      await release.promise;
      return { status: 'accepted' };
    };
    const tick = runDeliveryTick(db.pool, auth, send);
    const { conversation_id } = (await fixture.readMatters())[0]!;
    try {
      await Promise.race([started.promise, tick]);
      await pause(fixture.actor.ownerId);
      await service.feedback(fixture.actor, conversation_id!, {
        command: 'stop',
        id: randomUUID(),
      });
      expect(await service.readConversation(fixture.actor, conversation_id!)).toMatchObject({
        status: 'stopped',
        availability: 'unavailable',
      });
    } finally {
      release.resolve();
      await tick;
    }
    await runDeliveryTick(db.pool, auth, send);
    expect(calls).toBe(1);
    const { rows } = await db.pool.query(
      `SELECT status,recorded_at > permitted_at AS after_permit FROM proactive_deliveries WHERE owner_id=$1`,
      [fixture.actor.ownerId],
    );
    expect(rows).toEqual([{ status: 'accepted', after_permit: true }]);
  });

  it('projects real proactive facts read-only and masks protected content after verification fails or is revoked', async () => {
    const fixture = await seedShipment(2 * 3_600_000);
    const office = fixture.office!;
    let eligibility: 'eligible' | 'unavailable' | 'ineligible' = 'eligible';
    let workerChecks = 0;
    const verify = office.verifyEvidence;
    office.verifyEvidence = async (...args) => {
      workerChecks++;
      return verify(...args);
    };
    office.verifyEvidenceReadOnly = async () => eligibility;
    const service = await fixture.start(async (_pool, input) =>
      JSON.parse(input.material).drafts
        ? '{"verified":[0]}'
        : shipmentDecision(fixture, '核对封箱材料。'),
    );
    await service.tick();
    await fixture.wake();
    await service.tick();
    office.readSourceStamp = async () => {
      throw new Error('fixture source failure');
    };
    await fixture.wake();
    await service.tick();

    const {
      rows: [delivery],
    } = await db.pool.query<{ recorded_at: Date }>(
      'SELECT recorded_at FROM proactive_deliveries WHERE owner_id=$1',
      [fixture.actor.ownerId],
    );
    const query = { ...fixture.actor, limit: 20 };
    const read = () => readProactiveActivity(db.pool, query, office, async () => fixture.provider);
    const before = workerChecks;
    const first = await read();
    const draft = first.find(({ status }) => status === 'draft')!;
    expect(draft).toMatchObject({
      category: 'proactive',
      detail: '发货材料核对',
      href: expect.stringContaining('/conversations?'),
    });
    expect(first).toContainEqual(expect.objectContaining({ category: 'quiet', status: 'checked' }));
    expect(first).toContainEqual(
      expect.objectContaining({ category: 'proactive', status: 'unverifiable' }),
    );
    expect(first).toContainEqual(
      expect.objectContaining({
        category: 'delivery',
        status: 'unknown',
        recordedAt: delivery!.recorded_at.toISOString(),
      }),
    );
    expect(await read()).toEqual(first);
    expect(workerChecks).toBe(before);
    expect(fixture.deliveries).toHaveLength(1);

    for (const [result, status] of [
      ['unavailable', 'unverifiable'],
      ['ineligible', 'revoked'],
    ] as const) {
      eligibility = result;
      const masked = (await read()).find(({ id }) => id === draft.id)!;
      expect(masked.status).toBe(status);
      expect(masked).not.toHaveProperty('detail');
      expect(masked).not.toHaveProperty('href');
    }
    const stranger = await seedAdmittedSession(db.pool);
    await expect(
      readProactiveActivity(
        db.pool,
        {
          ...query,
          sessionId: stranger.sessionId,
        },
        office,
        async () => fixture.provider,
      ),
    ).rejects.toThrow();
  });

  it('does not disclose a historical proactive draft after its supporting memory is forgotten', async () => {
    const fixture = await seedShipment(2 * 3_600_000);
    const { ownerId, sessionId } = fixture.actor;
    const office = fixture.office!;
    office.verifyEvidenceReadOnly = office.verifyEvidence;
    const { id: provider_id } = await createProvider(
      db.pool,
      ownerId,
      'Proactive test destination',
    );
    await updateProvider(db.pool, ownerId, provider_id, {
      base_url: 'https://provider.example.test/v1',
    });
    await addModel(db.pool, ownerId, provider_id, 'test');
    const memory = createMemoryService({ pool: db.pool, sources: conversationMemorySources });
    const { binding } = await memory.account.saveSettings(ownerId, {
      expectedRevision: 0,
      chat: false,
      office: false,
      model: { provider_id, model_id: 'test' },
    });
    const supporting = await memory.account.create(ownerId, randomUUID(), {
      category: 'preference',
      title: '记住发货前的私人联络人',
      summary: '演练项目的发货推迟需要经本人同意。',
      scope: '发货',
    });
    const service = createProactiveService(db.pool, office, {
      infer: async (_pool, input) => {
        expect(input.material).toContain('演练项目的发货推迟需要经本人同意。');
        return JSON.parse(input.material).drafts
          ? '{"verified":[0]}'
          : shipmentDecision(fixture, '核对本人同意后再发货。');
      },
    });
    await service.saveSettings(fixture.actor, {
      destination: binding,
      policy: {
        enabled: true,
        document: true,
        calendar: true,
        memory: true,
        draft: true,
        channel: 'along',
        ordinary: 'timely',
      },
    });
    await service.tick();
    const read = () => readProactiveActivity(db.pool, { ownerId, sessionId, limit: 20 }, office);
    const draft = (await read()).find(({ status }) => status === 'draft')!;
    expect(draft.href).toContain('/conversations?');

    await memory.account.change(ownerId, supporting, null);

    const masked = (await read()).find(({ id }) => id === draft.id)!;
    expect(masked.status).toBe('revoked');
    expect(masked).not.toHaveProperty('detail');
    expect(masked).not.toHaveProperty('href');
  });

  it.each([null, 'Asia/Shanghai'] as const)(
    'publishes timely work and retries the same batch if brief scheduling is unavailable (%s)',
    async (timezone) => {
      const { actor, bot, deadline, deliveries, start, wake, readCheckpoint } =
        await seedShipment();
      await db.pool.query('UPDATE users SET timezone_id=$2 WHERE id=$1', [actor.ownerId, timezone]);
      const service = await start(async () => {
        const decision = {
          anchor: 0,
          botId: bot,
          action: 'prepare',
          whyNow: '发货日期已定',
          summary: '请核对封箱材料',
          material: true,
          reviewAt: null,
          waitingFor: null,
          draft: null,
          citations: [{ source: 0, paragraph: 0 }],
        };
        return JSON.stringify({
          decisions: [
            {
              ...decision,
              key: 'ordinary-shipment',
              title: '准备发货记录',
              delivery: 'brief',
              affectsDeadline: false,
              deadline: null,
            },
            {
              ...decision,
              key: 'urgent-shipment',
              title: '发货材料核对',
              delivery: 'timely',
              affectsDeadline: true,
              deadline,
            },
          ],
        });
      }, loadTimeContext(undefined));
      const readPlacement = async () =>
        (
          await db.pool.query(
            'SELECT matter_key, visibility FROM proactive_matters WHERE owner_id=$1 ORDER BY matter_key',
            [actor.ownerId],
          )
        ).rows;

      await service.tick();
      expect(await readPlacement()).toEqual([
        { matter_key: 'urgent-shipment', visibility: 'timely' },
      ]);
      expect((await readCheckpoint()).source_stamp).toBeNull();
      expect(deliveries).toHaveLength(1);

      await db.pool.query("UPDATE users SET timezone_id='UTC' WHERE id=$1", [actor.ownerId]);
      await wake();
      await service.tick();
      expect(await readPlacement()).toEqual([
        { matter_key: 'ordinary-shipment', visibility: 'brief' },
        { matter_key: 'urgent-shipment', visibility: 'timely' },
      ]);
      expect((await readCheckpoint()).source_stamp).not.toBeNull();
      expect(deliveries).toHaveLength(1);
    },
  );

  it('makes a brief available in Along if the next slot misses the deadline', async () => {
    const { actor, bot, start, readMatters, deliveries } = await seedShipment();
    const {
      rows: [clock],
    } = await db.pool.query<{ now: Date }>('SELECT clock_timestamp() AS now');
    const now = clock!.now;
    // Keep the next evening slot beyond the deadline even if CI runs just before 18:00 UTC.
    if (now.getUTCHours() === 17)
      await db.pool.query("UPDATE users SET timezone_id='Asia/Shanghai' WHERE id=$1", [
        actor.ownerId,
      ]);
    const deadline = new Date(+now + 60_000);
    const service = await start(
      async () =>
        JSON.stringify({
          decisions: [
            {
              key: 'before-deadline',
              anchor: 0,
              botId: bot,
              action: 'prepare',
              title: '核对发货材料',
              whyNow: '收件人要求装箱前核对数量',
              summary: '核对封签数量',
              delivery: 'brief',
              affectsDeadline: false,
              material: true,
              deadline: deadline.toISOString(),
              reviewAt: null,
              waitingFor: null,
              draft: null,
              citations: [{ source: 0, paragraph: 0 }],
            },
          ],
        }),
      loadTimeContext('fixture-v1'),
    );
    await service.tick();
    const [matter] = await readMatters();
    expect(await service.listBrief(actor)).toMatchObject([{ id: matter!.id }]);
    expect(deliveries).toEqual([]);
  });

  it('leaves a contested WeChat delivery pending and sends it after the claim rolls back', async () => {
    const { actor, bot, deadline, office, provider, start } = await seedShipment();
    const infer = async () =>
      JSON.stringify({
        decisions: [
          {
            key: 'shipment',
            anchor: 0,
            botId: bot,
            action: 'prepare',
            title: '发货材料核对',
            whyNow: '发货日期已定',
            summary: '请核对封箱材料',
            delivery: 'timely',
            affectsDeadline: true,
            material: true,
            deadline,
            reviewAt: null,
            waitingFor: null,
            draft: null,
            citations: [{ source: 0, paragraph: 0 }],
          },
        ],
      });
    await start(infer);
    const auth = authorization(db.pool, office!, async () => provider);
    await runAssessmentTick({ pool: db.pool, office: office!, auth, infer });
    const sends: string[] = [];
    const send: NonNullable<ProactiveServiceOptions['send']> = async (
      _auth,
      _owner,
      _binding,
      _recipient,
      text,
    ) => {
      sends.push(text);
      return { status: 'accepted' };
    };
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const pending = await client.query(
        "SELECT status FROM proactive_deliveries WHERE owner_id=$1 AND status='pending' FOR UPDATE",
        [actor.ownerId],
      );
      expect(pending.rowCount).toBe(1);
      await runDeliveryTick(db.pool, auth, send);
      expect(sends).toEqual([]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    await runDeliveryTick(db.pool, auth, send);
    expect(sends).toHaveLength(1);
    const delivery = await db.pool.query(
      'SELECT status FROM proactive_deliveries WHERE owner_id=$1',
      [actor.ownerId],
    );
    expect(delivery.rows).toEqual([{ status: 'accepted' }]);
  });

  it.each(['document change', 'calendar revocation'] as const)(
    'keeps failed calendar checkpoints and dispatches the recovered matter once after %s',
    async (race) => {
      const {
        actor,
        bot,
        doc,
        deadline,
        deliveries,
        makeCalendarDue,
        readCheckpoint,
        readMatters,
        sources,
        start,
        wake,
      } = await seedShipment(62 * 60_000);
      const nextNode = new Date(Date.parse(deadline) - 3_600_000);
      let attempt: 'budget' | 'truncated' | 'stale' | 'healthy' = 'budget';
      const nodesBeforeInference: (Date | null)[] = [];
      const triggers: string[][] = [];
      const service = await start(async (_pool, input) => {
        const material = JSON.parse(input.material) as { triggers: string[] };
        triggers.push(material.triggers);
        if (attempt === 'budget') {
          nodesBeforeInference.push((await readCheckpoint()).calendar_at);
          throw new ApplicationError(429, 'BUDGET_EXCEEDED', 'test model budget exhausted');
        }
        if (attempt === 'truncated') return '{"decisions":[';
        if (attempt === 'stale') {
          if (race === 'document change') {
            // The cited versions still match, but the document collection changed.
            sources.documents = [doc, { ...doc, sourceId: 'warehouse-confirmation' }];
          } else {
            sources.calendarVisible = false;
          }
        }
        return JSON.stringify({
          decisions: [
            {
              key: 'shipment',
              anchor: 0,
              botId: bot,
              action: 'prepare',
              title: '发货材料核对',
              whyNow: '发货日期已定',
              summary: '请核对封箱材料',
              delivery: material.triggers.includes('initial') ? 'timely' : 'brief',
              affectsDeadline: true,
              material: true,
              deadline,
              reviewAt: null,
              waitingFor: null,
              draft: null,
              citations: [
                { source: 0, paragraph: 0 },
                { source: 1, paragraph: 0 },
              ],
            },
          ],
        });
      });

      await service.tick();
      expect(nodesBeforeInference).toEqual([nextNode]);
      const firstFailure = await readCheckpoint();
      expect(firstFailure).toMatchObject({ calendar_at: nextNode, source_stamp: null });
      expect(+firstFailure.probe_at).toBeLessThanOrEqual(+nextNode);

      attempt = 'truncated';
      const dueNode = await makeCalendarDue();
      await service.tick();
      const dueFailure = await readCheckpoint();
      expect(dueFailure).toMatchObject({
        calendar_at: dueNode,
        source_stamp: null,
        backed_off: true,
      });
      await service.tick();
      expect(triggers).toEqual([['initial'], ['initial', 'approaching']]);
      expect(await readMatters()).toEqual([]);
      expect(deliveries).toEqual([]);

      attempt = 'stale';
      await wake();
      await service.tick();
      expect(triggers).toHaveLength(3);
      expect(await readMatters()).toEqual([]);
      expect(deliveries).toEqual([]);

      sources.calendarVisible = true;
      attempt = 'healthy';
      await wake();
      await Promise.all([service.tick(), service.tick()]);
      const recovered = await readMatters();
      expect(recovered).toHaveLength(1);
      const { id, conversation_id: conversationId } = recovered[0]!;
      expect(conversationId).not.toBeNull();
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]).toContain(conversationId!);
      expect(await service.readConversation(actor, conversationId!)).toMatchObject({
        id,
        delivery: 'unknown',
      });

      // Rechecking the same calendar anchor/key must not create a new thread or send again.
      await makeCalendarDue();
      await service.tick();
      expect(triggers).toEqual([
        ['initial'],
        ['initial', 'approaching'],
        ['initial', 'approaching'],
        ['initial', 'approaching'],
        ['approaching'],
      ]);
      expect(await readMatters()).toEqual(recovered);
      const placement = await db.pool.query(
        'SELECT visibility,brief_at FROM proactive_matters WHERE owner_id=$1 AND id=$2',
        [actor.ownerId, id],
      );
      expect(placement.rows).toEqual([{ visibility: 'timely', brief_at: null }]);
      expect(deliveries).toHaveLength(1);
    },
  );

  it('rechecks the same matter on the clock, follows a partial correction, and does not replay an unknown send', async () => {
    const {
      actor,
      bot,
      doc,
      deadline,
      deliveries,
      makeCalendarDue,
      readCheckpoint,
      readMatters,
      sources,
      start,
      wake,
    } = await seedShipment();
    let rejectDraft = true;
    const triggers: string[][] = [];
    let invalidPreference = true;
    const service = await start(async (_pool, input) => {
      const material = JSON.parse(input.material);
      if (material.drafts) {
        const draft = material.drafts[0];
        if (draft.draft.includes('已采用新版'))
          expect(draft.replies).toEqual([
            '第一处按新版，第二处等商务确认。以后普通改动放晚报，只有影响发货日期才及时提醒。',
          ]);
        return rejectDraft ? '{"verified":[]}' : '{"verified":[0]}';
      }
      if (material.reply && !material.triggers)
        return JSON.stringify({
          mode: 'draft',
          ordinaryPreference: 'evening',
          interruptionPreference: invalidPreference
            ? '只要正文有日期就及时提醒'
            : '只有影响发货日期才及时提醒',
        });
      triggers.push(material.triggers);
      const watch = material.triggers.includes('initial');
      const reply = material.reply;
      const confirmed = material.triggers.includes('changed');
      if (reply) expect(material.target.draft).toContain('地点：待确认');
      const newDocument = sources.documents.length === 2;
      if (newDocument) {
        expect(reply).toBeUndefined();
        expect(material.prior[0]?.draft).toContain('已采用新版。地点：待商务确认。');
      } else if (confirmed) {
        // Replacing a cited version invalidates the old draft, even for the same matter.
        expect(material.prior[0]?.draft).toBeUndefined();
      }
      if (confirmed) {
        expect(material.acceptedReplies[0]?.text).toContain('第一处按新版');
        expect(material.interruptWhen).toBe('只有影响发货日期才及时提醒');
      }
      return JSON.stringify({
        decisions: [
          {
            priorIndex: reply ? undefined : material.prior[0]?.priorIndex,
            key: reply ? 'shipment-rewritten' : 'shipment',
            anchor: reply ? null : 0,
            botId: reply ? undefined : bot,
            action: watch ? 'watch' : 'prepare',
            title: '发货材料核对',
            whyNow: '发货日期已定',
            summary: confirmed ? '地点已由商务确认' : '收件地点仍待商务确认',
            delivery: watch ? 'silent' : confirmed || reply ? 'brief' : 'timely',
            affectsDeadline: !watch && !reply && !confirmed,
            material: true,
            deadline,
            reviewAt: null,
            waitingFor: confirmed ? null : '等待商务在打包记录确认地点',
            draft: watch
              ? null
              : confirmed
                ? '按新版封箱，送至滨江仓。'
                : reply
                  ? '已采用新版。地点：待商务确认。'
                  : '封箱：按新方式。地点：待确认。',
            citations: [
              { source: 0, paragraph: 0 },
              {
                source: newDocument ? 2 : 1,
                paragraph: 0,
              },
            ],
          },
        ],
      });
    });
    await service.tick();
    expect((await readCheckpoint()).calendar_at).toBeInstanceOf(Date);
    await makeCalendarDue();
    await service.tick();
    expect((await readMatters())[0]?.conversation_id).toBeNull();
    expect(deliveries).toEqual([]);
    rejectDraft = false;
    await makeCalendarDue();
    await service.tick();
    const [item] = await readMatters();
    expect(triggers).toEqual([['initial'], ['approaching'], ['approaching']]);
    const { id, conversation_id, draft_revision } = item!;
    const conversationId = conversation_id!;
    const revision = draft_revision!;
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toContain(conversationId);
    expect(deliveries[0]).not.toContain('收件');
    expect(await service.readConversation(actor, conversationId)).toMatchObject({
      delivery: 'unknown',
    });
    const reply = {
      id: randomUUID(),
      command: 'reply' as const,
      text: '第一处按新版，第二处等商务确认。以后普通改动放晚报，只有影响发货日期才及时提醒。',
    };
    await service.feedback(actor, conversationId, reply);
    await service.feedback(actor, conversationId, reply);
    await service.tick();
    expect(await service.readConversation(actor, conversationId)).toMatchObject({
      id,
      draftRevision: revision,
      replies: [{ id: reply.id, state: 'pending' }],
    });
    expect((await service.readSettings(actor)).policy.ordinary).toBe('timely');
    invalidPreference = false;
    await wake();
    await service.tick();
    expect(await service.readConversation(actor, conversationId)).toMatchObject({
      id,
      status: 'waiting',
      draftRevision: revision + 1,
      replies: [{ id: reply.id, state: 'processed' }],
    });
    expect(await service.download(actor, id, revision + 1)).toContain(
      '已采用新版。地点：待商务确认。',
    );
    expect((await service.readSettings(actor)).policy).toMatchObject({
      ordinary: 'evening',
      interruptWhen: '只有影响发货日期才及时提醒',
    });
    expect(triggers.at(-1)).toEqual(['unresolved']);
    sources.documents = [
      doc,
      {
        ...doc,
        sourceId: 'written-confirmation',
        title: '商务确认',
        paragraphs: [{ id: 'confirmation', text: '商务确认送至滨江仓。' }],
      },
    ];
    await wake();
    await service.tick();
    expect(await readMatters()).toEqual([
      { id, conversation_id: conversationId, draft_revision: revision + 2 },
    ]);
    const revisedDraft = await service.download(actor, id, revision + 2);
    expect(revisedDraft).toContain('按新版封箱，送至滨江仓。');
    expect(revisedDraft).toContain('商务确认 · 版本 v1 · 段落 confirmation');
    sources.documents = [
      {
        ...doc,
        version: 'v2',
        paragraphs: [{ id: 'pack', text: '按新方式封箱，商务确认送至滨江仓。' }],
      },
    ];
    await wake();
    await service.tick();
    expect(triggers.at(-1)).toEqual(['changed']);
    expect(await service.download(actor, id, revision + 3)).toContain('按新版封箱，送至滨江仓。');
    expect(await service.listBrief(actor)).toEqual([]);
    const publication = await db.pool.query<{ brief_at: Date }>(
      "UPDATE proactive_matters SET brief_at=now()-interval '1 second' WHERE owner_id=$1 RETURNING brief_at",
      [actor.ownerId],
    );
    const availableAt = publication.rows[0]!.brief_at.toISOString();
    // A full first page shares a timestamp and fails live source verification.
    // The valid, older matter must still appear in the owner's brief.
    await db.pool.query(
      `WITH fixtures AS (
         INSERT INTO conversations(id,owner_id,bot_id)
         SELECT gen_random_uuid(),$1,$3 FROM generate_series(1,12) RETURNING id
       )
       INSERT INTO proactive_matters
         (owner_id,anchor_source_id,matter_key,bot_id,conversation_id,status,consent_id,visibility,brief_at,result)
       SELECT m.owner_id,m.anchor_source_id,f.id::text,m.bot_id,f.id,'open',m.consent_id,'brief',
         m.brief_at+interval '1 microsecond',
         jsonb_set(m.result,'{snapshot,refs,0,sourceId}','"revoked-source"')
       FROM proactive_matters m CROSS JOIN fixtures f WHERE m.owner_id=$1 AND m.id=$2`,
      [actor.ownerId, id, bot],
    );
    expect(await service.listBrief(actor)).toEqual([
      expect.objectContaining({ id, conversationId, availableAt }),
    ]);
    await db.pool.query('DELETE FROM proactive_matters WHERE owner_id=$1 AND id<>$2', [
      actor.ownerId,
      id,
    ]);
    sources.documents = [{ ...sources.documents[0]!, version: 'v3' }];
    await wake();
    await service.tick();
    expect(await service.download(actor, id, revision + 4)).toContain('按新版封箱');
    expect(await service.listBrief(actor)).toMatchObject([{ id, conversationId, availableAt }]);
    await service.feedback(actor, conversationId, { id: randomUUID(), command: 'later' });
    expect(await service.listBrief(actor)).toEqual([]);
    expect(deliveries).toHaveLength(1);
    await service.feedback(actor, conversationId, {
      ...reply,
      id: randomUUID(),
      text: '先别发，我还有修改。',
    });
    await service.feedback(actor, conversationId, { id: randomUUID(), command: 'stop' });
    await service.tick();
    expect(await service.readConversation(actor, conversationId)).toMatchObject({
      status: 'stopped',
      availability: 'unavailable',
      replies: [{ state: 'processed' }, { state: 'cancelled' }],
    });
    expect(await service.listBrief(actor)).toEqual([]);
  });

  it('applies a waiting and reminder patch on the original matter after a failed reply lets discovery proceed', async () => {
    const { actor, bot, doc, deadline, readMatters, readCheckpoint, sources, start, wake } =
      await seedShipment();
    let valid = false;
    const service = await start(async (_pool, input) => {
      const material = JSON.parse(input.material);
      if (material.reply) {
        if (material.triggers) throw new Error('A waiting update must not request a full decision');
        return valid
          ? JSON.stringify({
              mode: 'patch',
              waitingFor: '等待司机确认接驳时间',
              ordinaryPreference: 'evening',
              interruptionPreference: '只有影响出行日期的变化才及时找我',
            })
          : '{"mode":"unhandled"}';
      }
      if (material.drafts) return '{"verified":[0]}';
      if (material.triggers.includes('changed')) return '{"decisions":[]}';
      return JSON.stringify({
        decisions: [
          {
            key: 'travel',
            anchor: 1,
            botId: bot,
            action: 'prepare',
            title: '核对接驳',
            whyNow: '时间临近',
            summary: '核对接驳时间',
            delivery: 'timely',
            affectsDeadline: true,
            material: true,
            deadline,
            reviewAt: null,
            waitingFor: null,
            draft: '保留现有方案。',
            citations: [{ source: 1, paragraph: 0 }],
          },
        ],
      });
    });
    await service.tick();
    const [original] = await readMatters();
    const conversationId = original!.conversation_id!;
    const detail = await service.readConversation(actor, conversationId);
    const reply = {
      id: randomUUID(),
      command: 'reply' as const,
      text: '接驳时间还等司机确认。以后普通改动放晚报，只有影响出行日期的变化才及时找我。',
    };
    await service.feedback(actor, conversationId, reply);
    await service.tick();
    expect(await service.readConversation(actor, conversationId)).toMatchObject({
      replies: [{ id: reply.id, state: 'pending' }],
    });
    const previousStamp = (await readCheckpoint()).source_stamp;
    sources.documents = [doc, { ...doc, sourceId: 'unrelated', title: '其他事项' }];
    await wake();
    await service.tick();
    expect((await readCheckpoint()).source_stamp).not.toBe(previousStamp);
    valid = true;
    await wake();
    await service.tick();
    expect(await readMatters()).toEqual([original]);
    expect(await service.readConversation(actor, conversationId)).toMatchObject({
      ...detail,
      status: 'waiting',
      waitingFor: '等待司机确认接驳时间',
      replies: [{ id: reply.id, state: 'processed' }],
    });
    expect(await service.download(actor, original!.id, original!.draft_revision!)).toContain(
      '保留现有方案。',
    );
    expect((await service.readSettings(actor)).policy).toMatchObject({
      ordinary: 'evening',
      interruptWhen: '只有影响出行日期的变化才及时找我',
    });
  });

  it('stops retrying the same rejected reply and can process a new reply', async () => {
    const { actor, bot, start, wake, readMatters } = await seedShipment();
    let rejected = 0;
    const service = await start(async (_pool, input) => {
      const material = JSON.parse(input.material);
      if (material.reply) {
        if (material.reply === '按原计划执行。')
          return '{"mode":"patch","waitingFor":"等待原计划回执"}';
        rejected++;
        return '{"mode":"unhandled"}';
      }
      return JSON.stringify({
        decisions: [
          {
            key: 'reply-cap',
            anchor: 0,
            botId: bot,
            action: 'prepare',
            title: '核对发货',
            whyNow: '发货日期已定',
            summary: '等待材料',
            delivery: 'brief',
            affectsDeadline: false,
            material: true,
            deadline: null,
            reviewAt: null,
            waitingFor: null,
            draft: null,
            citations: [{ source: 0, paragraph: 0 }],
          },
        ],
      });
    });
    await service.tick();
    const conversation = (await readMatters())[0]!.conversation_id!;
    const id = randomUUID();
    await service.feedback(actor, conversation, { id, command: 'reply', text: '未知计划。' });
    for (let i = 0; i < 4; i++) {
      await wake();
      await service.tick();
    }
    expect(rejected).toBe(3);
    expect(await service.readConversation(actor, conversation)).toMatchObject({
      replies: [{ id, state: 'cancelled' }],
    });
    const next = randomUUID();
    await service.feedback(actor, conversation, {
      id: next,
      command: 'reply',
      text: '按原计划执行。',
    });
    await service.tick();
    expect(await service.readConversation(actor, conversation)).toMatchObject({
      waitingFor: '等待原计划回执',
      replies: [
        { id, state: 'cancelled' },
        { id: next, state: 'processed' },
      ],
    });
  });

  it('reuses evidence-backed matter identity across anchor and key changes while keeping distinct work', async () => {
    const { actor, bot, doc, deadline, readMatters, sources, start, wake } = await seedShipment();
    sources.calendarVisible = false;
    const confirmation = {
      ...doc,
      sourceId: `${doc.sourceId}-confirmation`,
      title: '仓库确认',
      paragraphs: [{ id: 'receipt', text: '库区确认下午收货，封箱标签还需核对。' }],
    };
    sources.documents = [doc, confirmation];
    let pass = 0;
    const service = await start(async (_pool, input) => {
      const { prior } = JSON.parse(input.material);
      const first = {
        key: pass < 2 ? 'check-receiving' : 'receiving-time',
        anchor: pass === 0 ? 0 : 1,
        botId: bot,
        action: 'prepare',
        title: pass === 0 ? '初次核对收货安排' : '发货前核对',
        whyNow: '收货时间和标签都关系到交付',
        summary: pass < 3 ? '核对仓库的下午收货时间。' : '和仓库核准实际签收时间。',
        delivery: 'brief',
        affectsDeadline: false,
        material: true,
        deadline: pass === 0 ? new Date(Date.parse(deadline) + 3_600_000).toISOString() : deadline,
        reviewAt: null,
        waitingFor: null,
        draft: null,
        citations: [
          { source: 0, paragraph: 0 },
          ...(pass === 0 ? [] : [{ source: 1, paragraph: 0 }]),
        ],
        ...(pass === 3 ? { priorIndex: prior[0].priorIndex } : {}),
      };
      const second = {
        ...first,
        priorIndex: undefined,
        key: 'check-labels',
        summary: '核对每个封箱的标签。',
      };
      return JSON.stringify({ decisions: pass === 3 ? [first, second] : [first] });
    });
    await service.tick();
    const [original] = await readMatters();
    const conversationId = original!.conversation_id!;
    for (pass = 1; pass < 4; pass++) {
      sources.documents = [doc, { ...confirmation, version: `v${pass + 1}` }];
      await wake();
      await service.tick();
      const rows = await readMatters();
      expect(rows.find(({ id }) => id === original!.id)).toEqual(original);
      expect(rows).toHaveLength(pass === 3 ? 2 : 1);
    }
    expect(await service.readConversation(actor, conversationId)).toMatchObject({
      id: original!.id,
      summary: '和仓库核准实际签收时间。',
    });
    const distinct = (await readMatters()).find(({ id }) => id !== original!.id)!;
    expect(await service.readConversation(actor, distinct.conversation_id!)).toMatchObject({
      summary: '核对每个封箱的标签。',
    });
  });
  it('publishes fresh evidence on the same matter when its old frozen memory cannot be verified', async () => {
    const { actor, bot, doc, deadline, office, provider, readMatters, sources, start, wake } =
      await seedShipment();
    const oldTitle = '仅用于旧事项的标题';
    const oldDraft = '仅用于旧事项且不该进入新推理的草稿';
    const decision = {
      key: 'shipment',
      anchor: 0,
      botId: bot,
      action: 'prepare',
      title: oldTitle,
      whyNow: '确认交接',
      summary: '旧的计划',
      delivery: 'brief',
      affectsDeadline: false,
      material: true,
      deadline,
      reviewAt: null,
      waitingFor: '等待承运方回单',
      draft: oldDraft,
      citations: [{ source: 1, paragraph: 0 }],
    };
    const service = await start(async (_pool, input) =>
      JSON.parse(input.material).drafts
        ? '{"verified":[0]}'
        : JSON.stringify({ decisions: [decision] }),
    );
    await service.tick();
    const [original] = await readMatters();
    const frozen = { botId: bot, refs: [{ id: randomUUID(), revision: 1 }] };
    await db.pool.query(
      `UPDATE proactive_matters SET result=jsonb_set(result,'{snapshot,memory}',$3::jsonb) WHERE owner_id=$1 AND id=$2`,
      [actor.ownerId, original!.id, JSON.stringify(frozen)],
    );
    sources.documents = [
      doc,
      {
        ...doc,
        sourceId: 'written-receipt',
        title: '承运方回单',
        paragraphs: [{ id: 'approved', text: '承运方已完成交接，实物已接收。' }],
      },
    ];
    await wake();
    const auth = authorization(db.pool, office, async () => provider);
    const verify = auth.live;
    await runAssessmentTick({
      pool: db.pool,
      office,
      auth: {
        ...auth,
        live: async (owner, snapshot) => {
          if (snapshot.memory?.refs.some(({ id }) => id === frozen.refs[0]!.id))
            throw notReady('Frozen memory temporarily unavailable');
          await verify(owner, snapshot);
        },
      },
      infer: async (_pool, input) => {
        expect(input.material).not.toContain(oldTitle);
        expect(input.material).not.toContain(oldDraft);
        expect(input.material).not.toContain('旧的计划');
        const material = JSON.parse(input.material);
        const old = material.prior[0];
        return JSON.stringify({
          decisions: [
            {
              ...decision,
              priorIndex: old.priorIndex,
              action: 'resolve',
              title: '交接已完成',
              summary: '承运方已完成交接，实物已接收。',
              waitingFor: null,
              draft: null,
              citations: [{ source: 2, paragraph: 0 }],
            },
          ],
        });
      },
    });
    expect(await readMatters()).toEqual([{ ...original!, draft_revision: null }]);
    expect(await service.readConversation(actor, original!.conversation_id!)).toMatchObject({
      id: original!.id,
      status: 'resolved',
      availability: 'available',
      waitingFor: null,
      citations: [{ paragraph: 'approved', quote: '承运方已完成交接，实物已接收。' }],
    });
    await expect(
      service.download(actor, original!.id, original!.draft_revision!),
    ).rejects.toThrow();
  });
});
