import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { createProactiveService } from '../../src/features/proactive-service/public.js';
import type { OfficeEvidence } from '../../src/features/office-connectors/public.js';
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
          ).toEqual(['两份副本', '三份副本']);
          return '{"verified":[0]}';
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
                { source: 0, paragraph: 'a', quote: '两份副本' },
                { source: 1, paragraph: 'b', quote: '三份副本' },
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

  it('rechecks the same matter on the clock, follows a partial correction, and does not replay an unknown send', async () => {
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
      [wechat, owner.userId, 'fixture-recipient', 'fixture'],
    );
    const provider = {
      provider_id: randomUUID(),
      model_id: 'costed-model',
      version_id: randomUUID(),
    };
    const deadline = new Date(Date.now() + 3_600_000).toISOString();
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
      event: { startsAt: deadline, endsAt: new Date(Date.now() + 7_200_000).toISOString() },
      paragraphs: [{ id: 'date', text: '发货安排已经锁定。' }],
    };
    let current = doc;
    let rejectDraft = true;
    const triggers: string[][] = [];
    const deliveries: string[] = [];
    const evidenceCurrent = (ref: { sourceId: string; version: string }) =>
      [current, event].some(
        (item) => item.sourceId === ref.sourceId && item.version === ref.version,
      );
    const service = createProactiveService(
      db.pool,
      {
        readSourceStamp: async (_owner, kind) =>
          kind === 'calendar' ? event.version : current.version,
        verifyLocalSourceStamps: async (_client, _owner, expected) =>
          expected.document === current.version && expected.calendar === event.version,
        listEvidence: async (_owner, kind) => (kind === 'calendar' ? [event] : [current]),
        verifyEvidence: async (_owner, ref) => (evidenceCurrent(ref) ? 'eligible' : 'ineligible'),
        verifyLocalEvidence: async (_client, _owner, refs) => refs.every(evidenceCurrent),
      },
      {
        readBinding: async () => provider,
        send: async (_auth, _owner, _binding, _recipient, text) => {
          deliveries.push(text);
          return { status: 'unknown' };
        },
        infer: async (_pool, input) => {
          const material = JSON.parse(input.material);
          if (material.drafts) return rejectDraft ? '{"verified":[]}' : '{"verified":[0]}';
          triggers.push(material.triggers);
          const watch = material.triggers.includes('initial');
          const reply = material.replies[0];
          const confirmed = material.triggers.includes('changed');
          if (reply) expect(material.currentDraft?.body).toContain('地点：待确认');
          if (confirmed) {
            expect(material.acceptedReplies[0]?.text).toContain('第一处按新版');
            expect(material.interruptWhen).toBe('只有影响发货日期才及时提醒');
          }
          return JSON.stringify({
            ...(reply
              ? {
                  ordinaryPreference: 'evening',
                  interruptionPreference: {
                    replyId: reply.id,
                    condition: '只有影响发货日期才及时提醒',
                  },
                }
              : {}),
            decisions: [
              {
                matterId: material.prior[0]?.id,
                key: 'shipment',
                anchor: 0,
                botId: bot,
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
                  { source: 0, paragraph: 'date', quote: '发货安排已经锁定' },
                  {
                    source: 1,
                    paragraph: 'pack',
                    quote: confirmed ? '商务确认送至滨江仓' : '商务尚未确认收件地点',
                  },
                ],
                ...(reply ? { handledReplies: [reply.id] } : {}),
              },
            ],
          });
        },
      },
    );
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
    await service.tick();
    const tickDue = 'UPDATE proactive_service_settings SET probe_at=now() WHERE owner_id=$1';
    const calendarDue =
      "UPDATE proactive_service_settings SET calendar_at=now()-interval '1 second',probe_at=now() WHERE owner_id=$1";
    const matters =
      'SELECT id,conversation_id,draft_revision FROM proactive_matters WHERE owner_id=$1';
    const due = await db.pool.query(
      'SELECT calendar_at FROM proactive_service_settings WHERE owner_id=$1',
      [owner.userId],
    );
    expect(due.rows[0]?.calendar_at).toBeInstanceOf(Date);
    await db.pool.query(calendarDue, [owner.userId]);
    await service.tick();
    expect((await db.pool.query(matters, [owner.userId])).rows[0]?.conversation_id).toBeNull();
    expect(deliveries).toEqual([]);
    rejectDraft = false;
    await db.pool.query(calendarDue, [owner.userId]);
    await service.tick();
    const {
      rows: [item],
    } = await db.pool.query<{ id: string; conversation_id: string; draft_revision: number }>(
      matters,
      [owner.userId],
    );
    expect(triggers).toEqual([['initial'], ['approaching'], ['approaching']]);
    const { id, conversation_id: conversationId, draft_revision: revision } = item!;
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
    current = {
      ...doc,
      version: 'v2',
      paragraphs: [{ id: 'pack', text: '按新方式封箱，商务确认送至滨江仓。' }],
    };
    await db.pool.query(tickDue, [owner.userId]);
    await service.tick();
    expect(triggers.at(-1)).toEqual(['changed']);
    expect(await service.download(actor, id, revision + 2)).toContain('按新版封箱，送至滨江仓。');
    expect(await service.listBrief(actor)).toEqual([]);
    await db.pool.query(
      "UPDATE proactive_matters SET brief_at=now()-interval '1 second' WHERE owner_id=$1",
      [owner.userId],
    );
    expect(await service.listBrief(actor)).toMatchObject([{ id, conversationId }]);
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
});
