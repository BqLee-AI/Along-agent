import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  createChannelBindings,
  sealWechatIlinkPairing,
} from '../../src/features/channels/public.js';
import { readEdition } from '../../src/features/news-briefings/public.js';
import { dailySlot } from '../../src/features/news-briefings/schedule.js';
import { runNewsTick } from '../../src/features/news-briefings/worker.js';
import { runUnifiedChannelDeliveryTick } from '../../src/worker/channel-deliveries.js';
import { listOwnerSecurityAuditEvents } from '../../src/platform/audit/security-audit.js';
import { loadTimeContext } from '../../src/features/time/public.js';
import { createIntegrationDatabase, databaseUrl, seedAdmittedSession } from './setup.js';

const time = loadTimeContext('fixture-v1');

describe('daily news schedule', () => {
  it('uses local date and the new UTC offset after a DST transition', () => {
    expect(dailySlot(new Date('2026-03-07T13:30:00Z'), 'America/New_York', time)).toEqual({
      date: '2026-03-07',
      cutoff: new Date('2026-03-07T13:00:00Z'),
    });
    expect(dailySlot(new Date('2026-03-08T12:30:00Z'), 'America/New_York', time)).toEqual({
      date: '2026-03-08',
      cutoff: new Date('2026-03-08T12:00:00Z'),
    });
    expect(dailySlot(new Date('2026-03-08T04:30:00Z'), 'America/New_York', time)?.date).toBe(
      '2026-03-07',
    );
  });
});

const withDatabase = databaseUrl ? describe : describe.skip;
withDatabase('news delivery on PostgreSQL', () => {
  let db: Awaited<ReturnType<typeof createIntegrationDatabase>>;
  beforeAll(async () => {
    db = await createIntegrationDatabase();
  });
  afterAll(async () => {
    await db?.close();
  });

  it('records a completed WeChat binding once across repeated status polls', async () => {
    const owner = (await seedAdmittedSession(db.pool)).userId;
    const id = randomUUID();
    const original = process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
    const response = spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({
        msgs: [
          {
            from_user_id: 'recipient',
            message_type: 1,
            context_token: 'activation',
            item_list: [{ type: 1, text_item: { text: '绑定' } }],
          },
        ],
      }),
    );
    try {
      process.env.MODEL_PROVIDER_ENCRYPTION_KEY = Buffer.alloc(32, 11).toString('base64');
      const ciphertext = sealWechatIlinkPairing(owner, id, {
        status: 'activation_required',
        cursor: '',
        credential: {
          origin: 'https://ilinkai.weixin.qq.com',
          token: 'synthetic',
          botId: 'fixture',
          recipient: 'recipient',
        },
      });
      await db.pool.query(
        `INSERT INTO channel_pairings(owner_id,channel_kind,id,secret_ciphertext,expires_at)
        VALUES($1,'wechat_ilink',$2,$3,now()+interval '1 hour')`,
        [owner, id, ciphertext],
      );
      const bindings = createChannelBindings(db.pool);
      for (let i = 0; i < 2; i++)
        expect(await bindings.poll(owner, id)).toEqual({ status: 'bound', binding_id: id });
      const page = await listOwnerSecurityAuditEvents(db.pool, owner);
      expect(page.items).toEqual([
        expect.objectContaining({
          event_type: 'credential.wechat',
          outcome: 'succeeded',
          action: 'bind',
        }),
      ]);
    } finally {
      response.mockRestore();
      if (original === undefined) delete process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
      else process.env.MODEL_PROVIDER_ENCRYPTION_KEY = original;
    }
  });

  it('claims once, retains the published issue, and does not replay an uncertain send', async () => {
    const owner = (await seedAdmittedSession(db.pool)).userId;
    const other = (await seedAdmittedSession(db.pool)).userId;
    const binding = randomUUID();
    await db.pool.query("UPDATE users SET timezone_id='Asia/Shanghai' WHERE id=$1", [owner]);
    await db.pool.query(
      `INSERT INTO channel_bindings(id,owner_id,channel_kind,platform_user_id,credential_ciphertext,status)
       VALUES ($1,$2,'wechat_ilink',$3,'test-credential','active')`,
      [binding, owner, 'test-platform-user'],
    );
    await db.pool.query(
      `INSERT INTO news_subscriptions VALUES ($1,$2,ARRAY['科技'],NULL,true,'2026-03-07')`,
      [owner, binding],
    );
    const messages: string[] = [];
    const article = {
      section: 'topic' as const,
      summary: '科技新闻摘录',
      sources: [{ name: '来源', url: 'https://example.org/article' }],
    };
    const dependencies = {
      resolveSlot: () => ({ date: '2026-03-08', cutoff: new Date('2026-03-08T00:00:00Z') }),
      collect: async () => ({ coverage: 'complete' as const, items: [article] }),
    };
    const send = async (
      _secret: string,
      _owner: string,
      _id: string,
      _recipient: string,
      text: string,
    ) => {
      messages.push(text);
      return { status: 'unknown' as const };
    };
    await Promise.all([
      runNewsTick(db.pool, time, dependencies),
      runNewsTick(db.pool, time, dependencies),
    ]);
    await Promise.all([
      runUnifiedChannelDeliveryTick(db.pool, { send }),
      runUnifiedChannelDeliveryTick(db.pool, { send }),
    ]);
    await db.pool.query("UPDATE news_editions SET lease_until='2026-03-08' WHERE owner_id=$1", [
      owner,
    ]);
    await runNewsTick(db.pool, time, dependencies);
    await runUnifiedChannelDeliveryTick(db.pool, { send });
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain(article.sources[0]!.url);
    const { rows } = await db.pool.query<{ id: string }>(
      'SELECT id FROM news_editions WHERE owner_id=$1',
      [owner],
    );
    expect(rows).toHaveLength(1);
    const id = rows[0]!.id;
    expect(await readEdition(db.pool, owner, id)).toMatchObject({
      items: [article],
      delivery: 'unknown',
    });
    await expect(readEdition(db.pool, other, id)).rejects.toThrow('news edition not found');
  });

  it('retains the edition without sending when the binding is revoked during collection', async () => {
    const owner = (await seedAdmittedSession(db.pool)).userId;
    const binding = randomUUID();
    await db.pool.query("UPDATE users SET timezone_id='Asia/Shanghai' WHERE id=$1", [owner]);
    await db.pool.query(
      `INSERT INTO channel_bindings(id,owner_id,channel_kind,platform_user_id,credential_ciphertext,status)
       VALUES ($1,$2,'wechat_ilink','revoked-recipient','test-credential','active')`,
      [binding, owner],
    );
    await db.pool.query(
      `INSERT INTO news_subscriptions VALUES ($1,$2,ARRAY['科技'],NULL,true,'2026-03-07')`,
      [owner, binding],
    );
    await runNewsTick(db.pool, time, {
      resolveSlot: () => ({ date: '2026-03-08', cutoff: new Date('2026-03-08T00:00:00Z') }),
      collect: async () => {
        const bindings = createChannelBindings(db.pool);
        await bindings.remove(owner);
        await bindings.remove(owner);
        return { coverage: 'complete', items: [] };
      },
    });
    await runUnifiedChannelDeliveryTick(db.pool, {
      send: async () => {
        throw new Error('revoked binding received a send permit');
      },
    });
    const { rows } = await db.pool.query<{ id: string }>(
      'SELECT id FROM news_editions WHERE owner_id=$1',
      [owner],
    );
    expect(rows).toHaveLength(1);
    expect(await readEdition(db.pool, owner, rows[0]!.id)).toMatchObject({
      coverage: 'complete',
      items: [],
      delivery: 'skipped',
    });
    const { items: audit } = await listOwnerSecurityAuditEvents(db.pool, owner);
    expect(
      audit.filter((item) => item.event_type === 'credential.wechat').map((item) => item.action),
    ).toEqual(['unbind']);
  });

  it('uses the current account zone and resumes a published edition after its lease expires', async () => {
    const owner = (await seedAdmittedSession(db.pool)).userId;
    const binding = randomUUID();
    const edition = randomUUID();
    const now = new Date('2026-03-08T12:30:00Z');
    const newYork = dailySlot(now, 'America/New_York', time)!;
    await db.pool.query("UPDATE users SET timezone_id='Asia/Shanghai' WHERE id=$1", [owner]);
    await db.pool.query(
      `INSERT INTO channel_bindings(id,owner_id,channel_kind,platform_user_id,credential_ciphertext,status)
       VALUES ($1,$2,'wechat_ilink','recovery-recipient','test-credential','active')`,
      [binding, owner],
    );
    await db.pool.query(
      `INSERT INTO news_subscriptions VALUES ($1,$2,ARRAY['科技'],NULL,true,'2026-03-07')`,
      [owner, binding],
    );
    const items = [
      {
        section: 'topic',
        summary: '已保存的新闻摘要',
        sources: [{ name: '来源', url: 'https://example.org/frozen' }],
      },
    ];
    const delivered: string[] = [];
    const dependencies = {
      resolveSlot: (_clock: Date, zone: string) =>
        dailySlot(now, zone, time)?.cutoff.getTime() === newYork.cutoff.getTime() ? newYork : null,
      collect: async () => {
        throw new Error('published edition was collected again');
      },
    };
    const send = async (
      _secret: string,
      _owner: string,
      _id: string,
      _recipient: string,
      text: string,
    ) => {
      delivered.push(text);
      return { status: 'accepted' as const };
    };
    await db.pool.query(
      `INSERT INTO news_editions
         (id,owner_id,binding_id,local_date,timezone_id,cutoff_at,topics,claim_id,lease_until,coverage,items)
       VALUES ($1,$2,$3,$4,'America/New_York',$5,ARRAY['科技'],gen_random_uuid(),
         '2026-03-08','partial',$6)`,
      [edition, owner, binding, newYork.date, newYork.cutoff, JSON.stringify(items)],
    );
    await runNewsTick(db.pool, time, dependencies);
    await runUnifiedChannelDeliveryTick(db.pool, { send });
    expect(delivered).toEqual([]);

    await db.pool.query("UPDATE users SET timezone_id='America/New_York' WHERE id=$1", [owner]);
    await db.pool.query(
      "UPDATE news_editions SET lease_until=clock_timestamp()+interval '5 minutes' WHERE id=$1",
      [edition],
    );
    await runNewsTick(db.pool, time, dependencies);
    await runUnifiedChannelDeliveryTick(db.pool, { send });
    expect(delivered).toEqual([]);

    await db.pool.query("UPDATE news_editions SET lease_until='2026-03-08' WHERE id=$1", [edition]);
    await runNewsTick(db.pool, time, dependencies);
    await runUnifiedChannelDeliveryTick(db.pool, { send });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain(items[0]!.sources[0]!.url);
    expect(await readEdition(db.pool, owner, edition)).toMatchObject({
      coverage: 'partial',
      items,
      delivery: 'accepted',
    });
  });
});
