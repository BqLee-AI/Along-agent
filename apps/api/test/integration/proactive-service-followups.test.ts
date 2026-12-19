import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { authorization } from '../../src/features/proactive-service/store.js';
import { runAssessmentTick } from '../../src/features/proactive-service/tick.js';
import { ApplicationError, notReady } from '../../src/platform/errors.js';
import { createIntegrationDatabase, databaseUrl, type IntegrationDatabase } from './setup.js';
import { seedShipment as seedShipmentFixture } from './proactive-service-helpers.js';

const withDatabase = databaseUrl ? describe : describe.skip;
withDatabase('proactive service followups, replies, and matter identity', () => {
  let db: IntegrationDatabase;
  beforeAll(async () => {
    db = await createIntegrationDatabase();
  });
  afterAll(async () => {
    await db?.close();
  });
  const seedShipment = (deadlineIn = 3_600_000) => seedShipmentFixture(db, deadlineIn);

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
    expect(await service.listBrief(actor, { live: true })).toMatchObject([{ id, conversationId }]);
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
    expect(await service.listBrief(actor, { live: true })).toEqual([]);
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
