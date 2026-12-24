import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { withTransaction } from '../../src/db/transaction.js';
import {
  freezeRunWechat,
  readRunWechatStatus,
} from '../../src/features/run-result-wechat/public.js';
import { runUnifiedChannelDeliveryTick } from '../../src/worker/channel-deliveries.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const suite = databaseUrl ? describe : describe.skip;
suite('Bot Run WeChat delivery on PostgreSQL (unified channels)', () => {
  let db: IntegrationDatabase;
  beforeAll(async () => {
    db = await createIntegrationDatabase();
  });
  afterAll(async () => {
    await db?.close();
  });

  async function seedRun(ownerId: string) {
    const conversationId = await createFixtureConversation(db.pool, ownerId);
    const runId: string = randomUUID();
    await db.pool.query(
      `WITH input AS (
         INSERT INTO messages (id,owner_id,conversation_id,role,content)
         VALUES (gen_random_uuid(),$2,$3,'user','Fixture request')
         RETURNING id
       )
       INSERT INTO agent_runs (id,owner_id,conversation_id,agent_revision,mode,
         budget_max_iterations,budget_max_tokens,execution,input_message_id,frozen_context)
       SELECT $1,$2,$3,'fixture','chat',8,8000,'harness',id,
         '{"authorization_revision":"delegation/1","execution_lifecycle":"server-owned"}'::jsonb
       FROM input`,
      [runId, ownerId, conversationId],
    );
    return { ownerId, runId, conversationId };
  }

  async function bind(ownerId: string, recipient = randomUUID()) {
    const bindingId = randomUUID();
    await db.pool.query(
      `INSERT INTO channel_bindings (id,owner_id,channel_kind,platform_user_id,credential_ciphertext,status)
       VALUES ($1,$2,'wechat_ilink',$3,'fixture-credential','active')`,
      [bindingId, ownerId, recipient],
    );
    return { bindingId, recipient };
  }

  async function finish({ runId, ownerId }: { runId: string; ownerId: string }) {
    await db.pool.query(
      `UPDATE agent_runs SET status='done',ended_at=clock_timestamp()
       WHERE id=$1 AND owner_id=$2 AND status='running'`,
      [runId, ownerId],
    );
  }

  async function unexpected(): Promise<never> {
    throw new Error('unexpected result preparation');
  }

  it('does not prepare a Run without a request and does not backfill an unbound request', async () => {
    const { userId } = await seedAdmittedSession(db.pool);
    const unbound = await seedRun(userId);
    await withTransaction(db.pool, (client) =>
      freezeRunWechat(client, { ...unbound, botName: 'Original Bot' }),
    );
    await bind(userId);
    await withTransaction(db.pool, (client) =>
      freezeRunWechat(client, { ...unbound, botName: 'Renamed Bot' }),
    );
    const noRequest = await seedRun(userId);
    await finish(unbound);
    await finish(noRequest);
    await runUnifiedChannelDeliveryTick(db.pool, { projectReply: unexpected });
    expect(await readRunWechatStatus(db.pool, noRequest)).toBeNull();
    expect(await readRunWechatStatus(db.pool, unbound)).toBe('unbound');
  });

  it('skips when the frozen binding is revoked during preparation even if its recipient is rebound', async () => {
    const { userId } = await seedAdmittedSession(db.pool);
    const run = await seedRun(userId);
    const old = await bind(userId);
    await withTransaction(db.pool, (client) =>
      freezeRunWechat(client, { ...run, botName: 'Original Bot' }),
    );
    await finish(run);
    const sends: string[] = [];
    await runUnifiedChannelDeliveryTick(db.pool, {
      projectReply: async () => {
        await db.pool.query(
          `UPDATE channel_bindings SET status='revoked',revoked_at=clock_timestamp() WHERE id=$1`,
          [old.bindingId],
        );
        await bind(userId, old.recipient);
        return 'A result';
      },
      send: async (_credential, _owner, id) => {
        sends.push(id);
        return { status: 'accepted' };
      },
    });
    expect(sends).toEqual([]);
    expect(await readRunWechatStatus(db.pool, run)).toBe('skipped');
  });

  it('enforces Run and binding ownership and skips delivery for a disabled account', async () => {
    const { userId } = await seedAdmittedSession(db.pool);
    const { userId: otherId } = await seedAdmittedSession(db.pool);
    const run = await seedRun(userId);
    const foreign = await bind(otherId);
    await expect(
      withTransaction(db.pool, (client) =>
        freezeRunWechat(client, { ownerId: otherId, runId: run.runId, botName: 'Other Bot' }),
      ),
    ).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
    expect(
      (
        await db.pool.query(
          `SELECT count(*)::int AS count FROM channel_deliveries WHERE owner_id=$1 AND source_id=$2`,
          [otherId, run.runId],
        )
      ).rows[0].count,
    ).toBe(0);
    await expect(
      db.pool.query(
        `INSERT INTO bot_run_wechat_deliveries (run_id,owner_id,binding_id,bot_name,status)
         VALUES ($1,$2,$3,'Other Bot','pending')`,
        [run.runId, otherId, foreign.bindingId],
      ),
    ).rejects.toMatchObject({ code: '23503', constraint: 'bot_run_wechat_run_fk' });
    await expect(
      db.pool.query(
        `INSERT INTO bot_run_wechat_deliveries (run_id,owner_id,binding_id,bot_name,status)
         VALUES ($1,$2,$3,'Other Bot','pending')`,
        [run.runId, userId, foreign.bindingId],
      ),
    ).rejects.toMatchObject({ code: '23503', constraint: 'bot_run_wechat_binding_fk' });
    await bind(userId);
    await withTransaction(db.pool, (client) =>
      freezeRunWechat(client, { ...run, botName: 'Original Bot' }),
    );
    expect(await readRunWechatStatus(db.pool, { ...run, ownerId: otherId })).toBeNull();
    await db.pool.query("UPDATE users SET status='disabled' WHERE id=$1", [userId]);
    await finish(run);
    await runUnifiedChannelDeliveryTick(db.pool, { projectReply: unexpected });
    expect(await readRunWechatStatus(db.pool, run)).toBe('skipped');
  });

  it('commits a single permit and preserves its frozen name even when completion is observed repeatedly', async () => {
    const { userId } = await seedAdmittedSession(db.pool);
    const run = await seedRun(userId);
    const { bindingId, recipient } = await bind(userId);
    await withTransaction(db.pool, (client) =>
      freezeRunWechat(client, { ...run, botName: 'Original Bot' }),
    );
    // Non-terminal run must not be selected or prepared.
    await runUnifiedChannelDeliveryTick(db.pool, { projectReply: unexpected });
    expect(await readRunWechatStatus(db.pool, run)).toBe('pending');
    await withTransaction(db.pool, (client) =>
      freezeRunWechat(client, { ...run, botName: 'Renamed Bot' }),
    );
    await finish(run);
    const sent: string[][] = [];
    const projectReply = async (_client: unknown, binding: typeof run, botName: string) => {
      expect(binding).toEqual(run);
      return `${botName} · Result`;
    };
    const send = async (
      credential: string,
      owner: string,
      id: string,
      to: string,
      text: string,
      clientId: string,
    ) => {
      sent.push([credential, owner, id, to, text]);
      expect(clientId).toMatch(/^along-dlv-/);
      expect(await readRunWechatStatus(db.pool, run)).toBe('sending');
      return { status: 'accepted' as const };
    };
    const otherWorker = db.connect();
    try {
      await Promise.all([
        runUnifiedChannelDeliveryTick(db.pool, { projectReply, send }),
        runUnifiedChannelDeliveryTick(otherWorker, { projectReply, send }),
      ]);
      await finish(run);
      await runUnifiedChannelDeliveryTick(otherWorker, { projectReply: unexpected, send });
    } finally {
      await otherWorker.end();
    }
    expect(sent).toEqual([
      ['fixture-credential', userId, bindingId, recipient, 'Original Bot · Result'],
    ]);
    expect(await readRunWechatStatus(db.pool, run)).toBe('accepted');
  });

  it('records ambiguous and refused sends independently and never replays a committed permit after restart', async () => {
    const { userId } = await seedAdmittedSession(db.pool);
    await bind(userId);
    const ambiguous = await seedRun(userId);
    const refused = await seedRun(userId);
    const interrupted = await seedRun(userId);
    for (const run of [ambiguous, refused, interrupted]) {
      await withTransaction(db.pool, (client) =>
        freezeRunWechat(client, { ...run, botName: run.runId }),
      );
      await finish(run);
    }
    await db.pool.query(
      `UPDATE channel_deliveries SET status='sending',permitted_at=clock_timestamp()-interval '6 minutes'
       WHERE source_kind='bot_run' AND source_id=$1`,
      [interrupted.runId],
    );
    const sent: string[] = [];
    await runUnifiedChannelDeliveryTick(db.pool, {
      projectReply: async (_client, _binding, botName) => botName,
      send: async (_credential, _owner, _id, _recipient, text) => {
        sent.push(text);
        if (text === ambiguous.runId) return { status: 'unknown' };
        return { status: 'failed', retryable: false };
      },
    });
    const restartedWorker = db.connect();
    try {
      await runUnifiedChannelDeliveryTick(restartedWorker, { projectReply: unexpected });
    } finally {
      await restartedWorker.end();
    }
    expect(sent.sort()).toEqual([ambiguous.runId, refused.runId].sort());
    expect(await readRunWechatStatus(db.pool, ambiguous)).toBe('unknown');
    expect(await readRunWechatStatus(db.pool, refused)).toBe('failed');
    expect(await readRunWechatStatus(db.pool, interrupted)).toBe('unknown');
  });
});
