import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { EnvelopeSchema, FollowupPageSchema, FollowupViewSchema } from '@along/contracts';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunContext } from '../../src/agent/execution/contracts.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { invokeTool, reserveToolInvocation } from '../../src/agent/tools/gateway.js';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import { createApp } from '../../src/http/app.js';
import { enqueueDueFollowups } from '../../src/features/followups/public.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import { configureWorkspaceRegistry } from '../../src/features/workspaces/public.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { configureTestModel, controlledModelDeps } from '../helpers/model-selection.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;
const workspaceId = 'reports';
const path = 'reports/budget.md';
const condition = '预算有缺项';
const time = '明天上午9点';
const text = `${time}帮我复查 ${path}，只在${condition}时通知我`;
const input = { workspace_id: workspaceId, path, condition, raw_time_text: time };
const followupTools = ['register_followup', 'list_followups', 'cancel_followup'];

maybe('chat follow-up tools', () => {
  let db: IntegrationDatabase;
  const roots: string[] = [];

  beforeAll(async () => {
    db = await createIntegrationDatabase();
  });
  afterAll(async () => {
    await configureWorkspaceRegistry([]);
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
    await db?.close();
  });

  async function fixture() {
    const { pool } = db;
    const actor = await seedAdmittedSession(pool);
    const root = await mkdtemp(join(tmpdir(), 'along-followup-tools-'));
    roots.push(root);
    await mkdir(join(root, 'reports'), { mode: 0o700 });
    await writeFile(join(root, path), '预算：待填写\n', { mode: 0o600 });
    await configureWorkspaceRegistry([
      {
        workspace_id: workspaceId,
        owner_id: actor.userId,
        label: '报告',
        root,
        readable_paths: [path],
        writable_paths: [],
      },
    ]);
    await pool.query("UPDATE users SET timezone_id='Asia/Shanghai' WHERE id=$1", [actor.userId]);
    await configureTestModel(pool, actor.userId, 'followup-test');
    const deps = controlledModelDeps({
      pool,
      timeContext: loadTimeContext('fixture-v1'),
      harness: {
        binaryPath: '/unused',
        maxIterations: 24,
        maxTokens: 8000,
        contextPolicy: createContextPolicy({ completionCap: 512, model: 'followup-test' }),
        // oxlint-disable-next-line require-yield -- Tools are driven through the real invocation gateway.
        model: async function* () {
          throw new Error('unexpected model call');
        },
      },
    });
    const conversationId = await createFixtureConversation(pool, actor.userId);
    const setTools = (toolIds: string[]) =>
      pool.query(
        `UPDATE personal_bots SET config=jsonb_set(config,'{tool_ids}',$2::jsonb)
       WHERE id=(SELECT bot_id FROM conversations WHERE id=$1)`,
        [conversationId, JSON.stringify(toolIds)],
      );
    async function start(rawText: string, id = conversationId) {
      const started = await startConversationRun(
        deps,
        actor.userId,
        randomUUID(),
        {
          conversation_id: id,
          execution: 'harness',
          authorization_revision: 'delegation/1',
          workspace_ids: [workspaceId],
          raw_text: rawText,
        },
        randomUUID(),
      );
      if (!started.context) throw new Error('chat admission did not create a run');
      return started.context;
    }
    async function finish(ctx: RunContext) {
      await pool.query("UPDATE run_attempts SET status='done',ended_at=now() WHERE id=$1", [
        ctx.attemptId,
      ]);
      await pool.query("UPDATE agent_runs SET status='done',ended_at=now() WHERE id=$1", [
        ctx.runId,
      ]);
    }
    return { actor, conversationId, start, finish, setTools };
  }

  async function call(ctx: RunContext, toolId: string, args: object, step = 1) {
    const reservation = await reserveToolInvocation(db.pool, ctx, {
      toolId,
      args,
      callKey: `harness/${step}`,
    });
    return invokeTool(db.pool, ctx, { ...reservation, toolId, args });
  }

  it('registers from a real chat, exposes the persisted result, and cancels by the requested document', async () => {
    const f = await fixture();
    await f.setTools(['workspace_read', ...followupTools]);
    const registrationRun = await f.start(`${text}，复查有效期为2小时。`);
    const registered = await call(registrationRun, 'register_followup', input);
    if (registered.status !== 'ok' || registered.result.kind !== 'followup_registered')
      throw new Error(JSON.stringify(registered));
    expect(await call(registrationRun, 'register_followup', input)).toEqual({
      ...registered,
      replayed: true,
    });
    const { followup_id, due_at, expires_at } = registered.result;
    const shanghaiTomorrow = new Date(Date.parse(registrationRun.receivedAtUtc) + 32 * 3_600_000)
      .toISOString()
      .slice(0, 10);
    expect(due_at).toBe(`${shanghaiTomorrow}T01:00:00Z`);
    expect(Date.parse(expires_at) - Date.parse(due_at)).toBe(2 * 3_600_000);
    const rows = await db.pool.query(
      'SELECT source_run_id,document_path,condition,status FROM agent_followups WHERE id=$1',
      [followup_id],
    );
    expect(rows.rows).toEqual([
      {
        source_run_id: registrationRun.runId,
        document_path: path,
        condition,
        status: 'scheduled',
      },
    ]);
    await f.finish(registrationRun);

    const wrongConversation = randomUUID();
    await db.pool.query(
      `INSERT INTO conversations(id,owner_id,bot_id,title)
       SELECT $1,owner_id,bot_id,'Other conversation' FROM conversations WHERE id=$2`,
      [wrongConversation, f.conversationId],
    );
    const control = await f.start(`请取消 ${followup_id} 的复查。`, wrongConversation);
    expect(await call(control, 'list_followups', {})).toMatchObject({
      status: 'ok',
      result: { kind: 'followups_listed', followups: [] },
    });
    expect(await call(control, 'cancel_followup', { followup_id }, 2)).toMatchObject({
      status: 'ok',
      result: { kind: 'clarify', reason: 'FOLLOWUP_TARGET_UNCLEAR' },
    });
    await f.finish(control);

    const negated = await f.start(`请不要取消 ${path} 的复查。`);
    expect(await call(negated, 'cancel_followup', { followup_id })).toMatchObject({
      status: 'ok',
      result: { kind: 'clarify', reason: 'FOLLOWUP_TARGET_UNCLEAR' },
    });
    await f.finish(negated);

    const cancellationRun = await f.start(`请取消 ${path} 的复查。`);
    expect(await call(cancellationRun, 'list_followups', {})).toMatchObject({
      status: 'ok',
      result: {
        kind: 'followups_listed',
        followups: [
          {
            followup_id,
            path,
            condition,
            due_at,
            expires_at,
            status: 'scheduled',
            outcome: null,
            delivery_status: null,
            receipt_id: null,
          },
        ],
        next_cursor: null,
      },
    });
    expect(await call(cancellationRun, 'cancel_followup', { followup_id }, 2)).toMatchObject({
      status: 'ok',
      result: {
        kind: 'followup_cancelled',
        followup: { followup_id, status: 'cancelled', reason: 'cancelled_by_owner' },
      },
    });
    expect(await call(cancellationRun, 'list_followups', {}, 3)).toMatchObject({
      status: 'ok',
      result: { followups: [{ followup_id, status: 'cancelled' }] },
    });
  });

  it('stores the source predicate when the model quotes its surrounding notification clause', async () => {
    const f = await fixture();
    await f.setTools(['workspace_read', ...followupTools]);
    for (const [clause, quoted, expected] of [
      ['只在预算金额仍待补充时通知我', '只在预算金额仍待补充时通知我', '预算金额仍待补充'],
      ['如果预算金额为待补充，就通知我', '如果预算金额为待补充，就通知我', '预算金额为待补充'],
      ['如果预算金额为待补充，就通知我', '如果预算金额为待补充', '预算金额为待补充'],
    ] as const) {
      const ctx = await f.start(`请在2分钟后检查 ${path}，${clause}。`);
      const result = await call(ctx, 'register_followup', {
        ...input,
        raw_time_text: '2分钟后',
        condition: quoted,
      });
      expect(result).toMatchObject({ status: 'ok', result: { kind: 'followup_registered' } });
      const { rows } = await db.pool.query(
        'SELECT condition,due_at FROM agent_followups WHERE source_run_id=$1',
        [ctx.runId],
      );
      expect(rows).toEqual([
        { condition: expected, due_at: new Date(Date.parse(ctx.receivedAtUtc) + 120_000) },
      ]);
      await f.finish(ctx);
    }
  });

  it('asks for a new deadline when inference takes longer than the delegated interval', async () => {
    const f = await fixture();
    await f.setTools(['workspace_read', ...followupTools]);
    const rawTime = '1秒后';
    const ctx = await f.start(`${rawTime}帮我复查 ${path}，只在${condition}时通知我`);
    await db.pool.query('SELECT pg_sleep(1.1)');
    expect(
      await call(ctx, 'register_followup', { ...input, raw_time_text: rawTime }),
    ).toMatchObject({
      status: 'ok',
      result: { kind: 'clarify', reason: 'FOLLOWUP_DUE_PASSED' },
    });
    expect(
      (await db.pool.query('SELECT id FROM agent_followups WHERE source_run_id=$1', [ctx.runId]))
        .rows,
    ).toEqual([]);
  });

  it('asks which follow-up when two cancellable checks refer to the same document', async () => {
    const f = await fixture();
    await f.setTools(['workspace_read', ...followupTools]);
    const ids: string[] = [];
    for (const [rawTime, check] of [
      ['3小时后', condition],
      ['4小时后', '金额尚未确认'],
    ] as const) {
      const ctx = await f.start(`请帮我在${rawTime}检查 \`${path}\`，如果${check}就告诉我。`);
      const outcome = await call(ctx, 'register_followup', {
        ...input,
        raw_time_text: rawTime,
        condition: check,
      });
      if (outcome.status !== 'ok' || outcome.result.kind !== 'followup_registered')
        throw new Error(JSON.stringify(outcome));
      ids.push(outcome.result.followup_id);
      await f.finish(ctx);
    }
    const [first, second] = ids;
    if (!first || !second) throw new Error('expected two distinct follow-up receipts');
    const ambiguous = await f.start(`请取消 ${path} 的复查。`);
    expect(await call(ambiguous, 'cancel_followup', { followup_id: first })).toMatchObject({
      status: 'ok',
      result: { kind: 'clarify', reason: 'FOLLOWUP_TARGET_UNCLEAR' },
    });
    await f.finish(ambiguous);

    const specified = await f.start(`取消复查 ${second}。`);
    expect(await call(specified, 'cancel_followup', { followup_id: first })).toMatchObject({
      status: 'ok',
      result: { kind: 'clarify', reason: 'FOLLOWUP_TARGET_UNCLEAR' },
    });
    expect(await call(specified, 'cancel_followup', { followup_id: second }, 2)).toMatchObject({
      status: 'ok',
      result: {
        kind: 'followup_cancelled',
        followup: { followup_id: second, status: 'cancelled' },
      },
    });
    expect(await call(specified, 'list_followups', {}, 3)).toMatchObject({
      status: 'ok',
      result: {
        followups: expect.arrayContaining([
          expect.objectContaining({ followup_id: first, status: 'scheduled' }),
          expect.objectContaining({ followup_id: second, status: 'cancelled' }),
        ]),
      },
    });
  });

  it('does not accept quoted, negated, altered, or out-of-scope requests', async () => {
    const f = await fixture();
    await f.setTools(['workspace_read', ...followupTools]);
    const cases = [
      [`请解释「${text}」这句话。`, input],
      [`${time}别复查 ${path}，只在${condition}时通知我。`, input],
      [`${time}帮我复查 ${path}，只在${condition}时发邮件通知我。`, input],
      [text, { ...input, condition: '有缺项' }],
      [text, { ...input, raw_time_text: '9点' }],
      [text, { ...input, workspace_id: 'unauthorized' }],
    ] as const;
    for (const [rawText, args] of cases) {
      const ctx = await f.start(rawText);
      const outcome = await call(ctx, 'register_followup', args);
      expect(
        outcome.status === 'denied' ||
          (outcome.status === 'ok' && outcome.result.kind === 'clarify'),
      ).toBe(true);
      await f.finish(ctx);
    }
    const rows = await db.pool.query('SELECT id FROM agent_followups WHERE owner_id=$1', [
      f.actor.userId,
    ]);
    expect(rows.rows).toEqual([]);
  });

  it('allows the owner to withdraw a follow-up over HTTP while the conversation is paused', async () => {
    const f = await fixture();
    await f.setTools(['workspace_read', ...followupTools]);
    const rawTime = '3秒后';
    const ctx = await f.start(`${rawTime}帮我复查 ${path}，只在${condition}时通知我。`);
    const registered = await call(ctx, 'register_followup', { ...input, raw_time_text: rawTime });
    if (registered.status !== 'ok' || registered.result.kind !== 'followup_registered')
      throw new Error('registration receipt missing');
    const { followup_id, due_at } = registered.result;
    await db.pool.query("UPDATE agent_runs SET status='paused' WHERE id=$1", [ctx.runId]);
    const app = createApp({ pool: db.pool, timeContext: loadTimeContext('fixture-v1') });
    const url = `http://localhost/api/v1/conversations/${f.conversationId}/followups`;
    function request(actor: typeof f.actor, cancel = false, csrf = true) {
      return app.handle(
        new Request(cancel ? `${url}/${followup_id}/actions/cancel` : url, {
          method: cancel ? 'POST' : 'GET',
          headers: {
            cookie: `better-auth.session_token=${actor.token}`,
            ...(cancel ? { 'content-type': 'application/json' } : {}),
            ...(csrf ? { 'x-csrf-token': actor.csrfToken } : {}),
          },
          ...(cancel ? { body: '{}' } : {}),
        }),
      );
    }
    async function responseData(response: Response) {
      expect(response.status).toBe(200);
      return EnvelopeSchema.parse(await response.json()).data;
    }
    const other = await seedAdmittedSession(db.pool);
    expect(FollowupPageSchema.parse(await responseData(await request(other))).followups).toEqual(
      [],
    );
    expect((await request(other, true)).status).toBe(404);
    expect((await request(f.actor, true, false)).status).toBe(403);
    expect(
      FollowupPageSchema.parse(await responseData(await request(f.actor))).followups,
    ).toMatchObject([{ followup_id, status: 'scheduled' }]);
    const cancelled = await request(f.actor, true);
    const receipt = FollowupViewSchema.parse(await responseData(cancelled));
    expect(receipt).toMatchObject({ followup_id, status: 'cancelled', run_id: null });
    expect(FollowupViewSchema.parse(await responseData(await request(f.actor, true)))).toEqual(
      receipt,
    );
    await db.pool.query(
      'SELECT pg_sleep(GREATEST(0, extract(epoch FROM $1::timestamptz-clock_timestamp())))',
      [due_at],
    );
    await enqueueDueFollowups(db.pool);
    expect(
      (
        await db.pool.query('SELECT id,status FROM agent_runs WHERE conversation_id=$1', [
          f.conversationId,
        ])
      ).rows,
    ).toEqual([{ id: ctx.runId, status: 'paused' }]);
    expect(
      (
        await db.pool.query(
          "SELECT 1 FROM agent_event_inbox WHERE source='followup' AND source_key=$1",
          [followup_id],
        )
      ).rows,
    ).toEqual([]);
  });

  it('requires explicit grants in the live Bot and a frozen document read scope', async () => {
    const f = await fixture();
    await f.setTools(['register_followup', 'list_followups']);
    const withoutRead = await f.start(text);
    expect(withoutRead.allowlist).toContain('list_followups');
    expect(withoutRead.allowlist).not.toContain('register_followup');
    expect(withoutRead.allowlist).not.toContain('cancel_followup');
    await f.finish(withoutRead);

    await f.setTools(['register_followup', 'workspace_read']);
    const revoked = await f.start(text);
    await f.setTools(['register_followup']);
    expect(await call(revoked, 'register_followup', input)).toMatchObject({ status: 'denied' });
    await f.finish(revoked);

    await f.setTools(['register_followup', 'workspace_read']);
    const recent = await f.start(`3小时后帮我复查 ${path}，只在${condition}时通知我。`);
    const outcome = await call(recent, 'register_followup', { ...input, raw_time_text: '3小时后' });
    if (outcome.status !== 'ok' || outcome.result.kind !== 'followup_registered')
      throw new Error(JSON.stringify(outcome));
    expect(Date.parse(outcome.result.due_at) - Date.parse(recent.receivedAtUtc)).toBe(
      3 * 3_600_000,
    );
    expect(Date.parse(outcome.result.expires_at) - Date.parse(outcome.result.due_at)).toBe(
      24 * 3_600_000,
    );
  });
});
