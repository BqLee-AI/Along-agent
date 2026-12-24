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
import {
  prepareProactiveWechatDelivery,
  verifyProactiveWechatDeliverySource,
} from '../../src/features/proactive-service/delivery.js';
import { authorization } from '../../src/features/proactive-service/store.js';
import { runAssessmentTick } from '../../src/features/proactive-service/tick.js';
import { runUnifiedChannelDeliveryTick } from '../../src/worker/channel-deliveries.js';
import type { DeliverChannelOptions } from '../../src/features/channels/public.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import { seedPersonalBot } from '../helpers/bot-conversation.js';
import {
  pause as pauseOwner,
  seedShipment as seedShipmentFixture,
  shipmentDecision,
} from './proactive-service-helpers.js';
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
    const bot = await seedPersonalBot(db.pool, owner.userId, {
      config: { name: '协作助理', role: '校对申请书', tool_ids: [], workspace_ids: [] },
    });
    await seedPersonalBot(db.pool, owner.userId, {
      config: { name: '协作助理', role: '校对申请书', tool_ids: [], workspace_ids: [] },
    });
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

  const seedShipment = (deadlineIn = 3_600_000) => seedShipmentFixture(db, deadlineIn);
  const pause = (ownerId: string, expired = false) => pauseOwner(db, ownerId, expired);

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
        await db.pool.query(
          "SELECT status FROM channel_deliveries WHERE owner_id=$1 AND source_kind='proactive'",
          [fixture.actor.ownerId],
        )
      ).rows;
    expect(await pending()).toEqual([{ status: 'pending' }]);

    await pause(fixture.actor.ownerId);
    await db.pool.query(
      `UPDATE account_background_pauses SET resumed_at=clock_timestamp(),updated_at=clock_timestamp()
       WHERE owner_id=$1`,
      [fixture.actor.ownerId],
    );
    let sends = 0;
    await runUnifiedChannelDeliveryTick(db.pool, {
      proactiveService: {
        prepareWechatDelivery: (c) => prepareProactiveWechatDelivery(db.pool, auth, c),
        verifyWechatDelivery: (client, c) => verifyProactiveWechatDeliverySource(client, auth, c),
      },
      send: async () => {
        sends++;
        return { status: 'accepted' };
      },
    });
    expect(sends).toBe(0);
    expect(await pending()).toEqual([{ status: 'skipped' }]);

    const { conversation_id } = (await fixture.readMatters())[0]!;
    await service.feedback(fixture.actor, conversation_id!, { command: 'stop', id: randomUUID() });
    await runUnifiedChannelDeliveryTick(db.pool, {
      proactiveService: {
        prepareWechatDelivery: (c) => prepareProactiveWechatDelivery(db.pool, auth, c),
        verifyWechatDelivery: (client, c) => verifyProactiveWechatDeliverySource(client, auth, c),
      },
      send: async () => {
        sends++;
        return { status: 'accepted' };
      },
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
       FROM proactive_matters m
       LEFT JOIN channel_deliveries d
         ON d.owner_id=m.owner_id AND d.source_kind='proactive'
        AND d.source_id=m.id::text || ':' || m.revision::text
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
    const tick = runUnifiedChannelDeliveryTick(db.pool, {
      proactiveService: {
        prepareWechatDelivery: (c) => prepareProactiveWechatDelivery(db.pool, auth, c),
        verifyWechatDelivery: (client, c) => verifyProactiveWechatDeliverySource(client, auth, c),
      },
      send: async () => {
        sends++;
        return { status: 'accepted' };
      },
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
      "SELECT status FROM channel_deliveries WHERE owner_id=$1 AND source_kind='proactive'",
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
    const send: NonNullable<DeliverChannelOptions['send']> = async () => {
      calls++;
      started.resolve();
      await release.promise;
      return { status: 'accepted' };
    };
    const proactiveAdapter = {
      prepareWechatDelivery: (c: Parameters<typeof prepareProactiveWechatDelivery>[2]) =>
        prepareProactiveWechatDelivery(db.pool, auth, c),
      verifyWechatDelivery: (
        client: Parameters<typeof verifyProactiveWechatDeliverySource>[0],
        c: Parameters<typeof verifyProactiveWechatDeliverySource>[2],
      ) => verifyProactiveWechatDeliverySource(client, auth, c),
    };
    const tick = runUnifiedChannelDeliveryTick(db.pool, {
      proactiveService: proactiveAdapter,
      send,
    });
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
    await runUnifiedChannelDeliveryTick(db.pool, { proactiveService: proactiveAdapter, send });
    expect(calls).toBe(1);
    const { rows } = await db.pool.query(
      `SELECT status,updated_at > permitted_at AS after_permit
         FROM channel_deliveries WHERE owner_id=$1 AND source_kind='proactive'`,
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
      "SELECT updated_at AS recorded_at FROM channel_deliveries WHERE owner_id=$1 AND source_kind='proactive'",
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
    const send: NonNullable<DeliverChannelOptions['send']> = async (
      _auth,
      _owner,
      _binding,
      _recipient,
      text,
    ) => {
      sends.push(text);
      return { status: 'accepted' };
    };
    const proactiveAdapter = {
      prepareWechatDelivery: (c: Parameters<typeof prepareProactiveWechatDelivery>[2]) =>
        prepareProactiveWechatDelivery(db.pool, auth, c),
      verifyWechatDelivery: (
        client: Parameters<typeof verifyProactiveWechatDeliverySource>[0],
        c: Parameters<typeof verifyProactiveWechatDeliverySource>[2],
      ) => verifyProactiveWechatDeliverySource(client, auth, c),
    };
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const pending = await client.query(
        "SELECT status FROM channel_deliveries WHERE owner_id=$1 AND source_kind='proactive' AND status='pending' FOR UPDATE",
        [actor.ownerId],
      );
      expect(pending.rowCount).toBe(1);
      await runUnifiedChannelDeliveryTick(db.pool, { proactiveService: proactiveAdapter, send });
      expect(sends).toEqual([]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    await runUnifiedChannelDeliveryTick(db.pool, { proactiveService: proactiveAdapter, send });
    expect(sends).toHaveLength(1);
    const delivery = await db.pool.query(
      "SELECT status FROM channel_deliveries WHERE owner_id=$1 AND source_kind='proactive'",
      [actor.ownerId],
    );
    expect(delivery.rows).toEqual([{ status: 'accepted' }]);
  });
});
