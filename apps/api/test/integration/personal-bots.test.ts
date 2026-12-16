import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConversationListPageSchema } from '@along/contracts';
import type { PersonalBotConfig } from '../../src/features/bots/public.js';
import { PersonalBotSchema } from '../../src/features/bots/schemas.js';
import type { SeededSession } from '../../src/features/identity/public.js';
import {
  createCancelTaskApproval,
  createTaskApproval,
} from '../../src/features/approvals/public.js';
import { withTransaction } from '../../src/db/transaction.js';
import { configureWorkspaceRegistry } from '../../src/features/workspaces/public.js';
import { createApp } from '../../src/http/app.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;
const base = '/api/v1/bots';
const baseline = {
  name: 'Research',
  introduction: 'Independent purpose',
  role: 'Review source material',
  instructions: 'Cite original documents',
  model_selection: null,
  tool_ids: ['list_tasks'],
  workspace_ids: [],
} satisfies PersonalBotConfig;

type Handle = (request: Request) => Response | Promise<Response>;

maybe('owner-scoped personal Bots over HTTP', () => {
  let db: IntegrationDatabase;
  let root: string;
  let owner: SeededSession;
  let other: SeededSession;
  let app: Handle;
  const workspace = 'owned-research';
  const foreignWorkspace = randomUUID();

  beforeAll(async () => {
    db = await createIntegrationDatabase();
    owner = await seedAdmittedSession(db.pool);
    other = await seedAdmittedSession(db.pool);
    root = await mkdtemp(join(tmpdir(), 'along-bot-registry-'));
    const workspaceRoot = await realpath(root);
    const foreignRoot = join(workspaceRoot, 'foreign');
    const ownedRoot = join(workspaceRoot, 'owned');
    await Promise.all([mkdir(foreignRoot), mkdir(ownedRoot)]);
    expect(
      await configureWorkspaceRegistry([
        {
          workspace_id: workspace,
          owner_id: owner.userId,
          label: 'Owned',
          root: ownedRoot,
          readable_paths: [],
          writable_paths: [],
        },
        {
          workspace_id: foreignWorkspace,
          owner_id: other.userId,
          label: 'Foreign',
          root: foreignRoot,
          readable_paths: [],
          writable_paths: [],
        },
      ]),
    ).toMatchObject({ accepted: 2 });
    const deps = { pool: db.pool, tzdbVersion: 'fixture-v1' };
    const http = createApp(deps);
    app = (request) => http.handle(request);
  });
  afterAll(async () => {
    await configureWorkspaceRegistry([]);
    if (root) await rm(root, { recursive: true, force: true });
    await db?.close();
  });

  async function request(
    handle: Handle,
    session: SeededSession | null,
    path: string,
    body?: unknown,
    options: { csrf?: boolean; key?: string; malformed?: boolean } = {},
  ) {
    const headers = new Headers({ 'x-request-id': 'personal-bot-contract' });
    if (session) {
      headers.set('cookie', `better-auth.session_token=${session.token}`);
      if (options.csrf !== false) headers.set('x-csrf-token', session.csrfToken);
    }
    if (options.key) headers.set('Idempotency-Key', options.key);
    if (body !== undefined || options.malformed) headers.set('content-type', 'application/json');
    const response = await handle(
      new Request(`http://localhost${path}`, {
        method: body === undefined && !options.malformed ? 'GET' : 'POST',
        headers,
        body: options.malformed ? '{' : JSON.stringify(body),
      }),
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-request-id')).toBe('personal-bot-contract');
    return {
      status: response.status,
      payload: (await response.json()) as { data: unknown; error: unknown },
    };
  }

  it('auth and CSRF precede malformed payloads, and foreign config is not returned or changed', async () => {
    expect((await request(app, null, base, undefined, { malformed: true })).status).toBe(401);
    expect(
      await request(app, owner, base, undefined, { csrf: false, malformed: true }),
    ).toMatchObject({
      status: 403,
      payload: { error: { code: 'FORBIDDEN', details: { reason: 'CSRF_MISMATCH' } } },
    });
    const own = await request(app, owner, base, baseline);
    const bot = PersonalBotSchema.parse(own.payload.data);
    const detail = `${base}/${bot.id}`;
    expect((await request(app, other, detail)).status).toBe(404);
    expect(
      (await request(app, other, detail, { revision: bot.revision, ...baseline })).status,
    ).toBe(404);
    expect((await request(app, other, base)).payload.data).toEqual({ items: [] });
    expect((await request(app, owner, detail)).payload.data).toEqual(bot);
  });

  it('saves a complete revision atomically and rejects foreign grant references without modifying it', async () => {
    const first = PersonalBotSchema.parse((await request(app, owner, base, baseline)).payload.data);
    const second = PersonalBotSchema.parse(
      (await request(app, owner, base, { ...baseline, name: 'Other job' })).payload.data,
    );
    const provider = randomUUID();
    const version = randomUUID();
    const foreignProvider = randomUUID();
    const foreignVersion = randomUUID();
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      for (const [id, ver, uid] of [
        [provider, version, owner.userId],
        [foreignProvider, foreignVersion, other.userId],
      ]) {
        await client.query(
          'INSERT INTO model_providers (id,owner_id,name,current_version_id) VALUES ($1,$2,$3,$4)',
          [id, uid, id, ver],
        );
        await client.query(
          'INSERT INTO model_provider_versions (id,owner_id,provider_id,base_url) VALUES ($1,$2,$3,$4)',
          [ver, uid, id, 'https://provider.example.test/v1'],
        );
        await client.query(
          "INSERT INTO model_provider_models (provider_id,model_id) VALUES ($1,'fixture')",
          [id],
        );
      }
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    const path = `${base}/${first.id}`;
    const config = {
      ...baseline,
      role: 'Updated',
      model_selection: { provider_id: provider, model_id: 'fixture' },
      workspace_ids: [workspace],
    };
    const saved = { id: first.id, revision: first.revision + 1, config };
    expect(
      (await request(app, owner, path, { revision: first.revision, ...config })).payload.data,
    ).toEqual(saved);
    expect(
      (await request(app, owner, path, { revision: first.revision, ...baseline })).status,
    ).toBe(409);
    expect(
      (
        await request(app, owner, path, {
          revision: saved.revision,
          ...config,
          workspace_ids: [foreignWorkspace],
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app, owner, path, {
          revision: saved.revision,
          ...config,
          model_selection: { provider_id: foreignProvider, model_id: 'fixture' },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app, owner, path, {
          revision: saved.revision,
          ...config,
          api_key: 'not-a-config-key',
        })
      ).status,
    ).toBe(400);
    expect((await request(app, owner, path)).payload.data).toEqual(saved);
    expect((await request(app, owner, `${base}/${second.id}`)).payload.data).toEqual(second);
  });

  it('replays concurrent creation, scopes pages and direct links, and never starts execution', async () => {
    const first = PersonalBotSchema.parse((await request(app, owner, base, baseline)).payload.data);
    const second = PersonalBotSchema.parse(
      (await request(app, owner, base, baseline)).payload.data,
    );
    const ownPath = `${base}/${first.id}/conversations`;
    const otherPath = `${base}/${second.id}/conversations`;
    const key = randomUUID();
    expect((await request(app, owner, ownPath, {})).status).toBe(400);
    expect((await request(app, other, ownPath, {}, { key })).status).toBe(404);
    const [a, b] = await Promise.all([
      request(app, owner, ownPath, {}, { key }),
      request(app, owner, ownPath, {}, { key }),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(a.status);
    expect(b.payload.data).toEqual(a.payload.data);
    const { conversation_id: cid } = a.payload.data as { conversation_id: string };
    expect((await request(app, owner, otherPath, {}, { key })).status).toBe(409);
    expect(
      (await request(app, owner, ownPath, { bot_id: second.id }, { key: randomUUID() })).status,
    ).toBe(400);
    expect((await request(app, owner, ownPath, {}, { key: randomUUID() })).status).toBe(200);
    const page = ConversationListPageSchema.parse(
      (await request(app, owner, `${ownPath}?limit=1`)).payload.data,
    );
    expect(page.items).toHaveLength(1);
    expect(page.next_cursor).not.toBeNull();
    expect((await request(app, owner, `${otherPath}?cursor=${page.next_cursor}`)).status).toBe(400);
    expect((await request(app, other, ownPath)).status).toBe(404);
    const opening = (await request(app, owner, `${base}/${second.id}/opening`)).payload.data as {
      conversation_id: string;
    };
    const secondPage = ConversationListPageSchema.parse(
      (await request(app, owner, otherPath)).payload.data,
    );
    expect(secondPage.items.map((item) => item.conversation_id)).toEqual([opening.conversation_id]);
    expect(secondPage.next_cursor).toBeNull();
    const tail = ConversationListPageSchema.parse(
      (await request(app, owner, `${ownPath}?cursor=${page.next_cursor}`)).payload.data,
    );
    expect([...page.items, ...tail.items].map((item) => item.conversation_id)).toContain(cid);
    expect((await request(app, owner, `/api/v1/conversations/${cid}/bot`)).payload.data).toEqual({
      bot_id: first.id,
    });
    expect((await request(app, other, `/api/v1/conversations/${cid}/bot`)).status).toBe(403);
    expect(
      (
        await db.pool.query(
          `SELECT bot_id, anchor_received_at_utc, title,
        (SELECT count(*)::int FROM messages WHERE conversation_id=c.id) AS messages,
        (SELECT count(*)::int FROM agent_runs WHERE conversation_id=c.id) AS runs,
        (SELECT count(*)::int FROM approvals WHERE conversation_id=c.id) AS approvals
       FROM conversations c WHERE id=$1`,
          [cid],
        )
      ).rows[0],
    ).toEqual({
      bot_id: first.id,
      anchor_received_at_utc: null,
      title: '',
      messages: 0,
      runs: 0,
      approvals: 0,
    });
    await expect(
      db.pool.query('UPDATE conversations SET bot_id=$2 WHERE id=$1', [cid, second.id]),
    ).rejects.toThrow('conversation Bot ownership is immutable');
    await expect(
      db.pool.query(
        'INSERT INTO conversations (id,owner_id,bot_id) VALUES (gen_random_uuid(),$1,$2)',
        [other.userId, first.id],
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('revoking a Bot tool blocks a pending reminder confirmation while preserving accepted receipts', async () => {
    const botConfig = { ...baseline, tool_ids: ['propose_task', 'request_cancel_task'] };
    const bot = PersonalBotSchema.parse((await request(app, owner, base, botConfig)).payload.data);
    const { payload } = await request(
      app,
      owner,
      `${base}/${bot.id}/conversations`,
      {},
      { key: randomUUID() },
    );
    const { conversation_id } = payload.data as { conversation_id: string };
    async function seedHistoricalOrigin(
      client: import('pg').PoolClient,
      toolId: 'propose_task' | 'request_cancel_task',
      approvalId: string,
      rawText: string,
    ) {
      const msgId = randomUUID();
      const runId = randomUUID();
      const attemptId = randomUUID();
      const reqId = randomUUID();
      await client.query(
        `INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user',$4)`,
        [msgId, owner.userId, conversation_id, rawText],
      );
      await client.query(
        `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,status,
           budget_max_iterations,budget_max_tokens,execution,tools_allowlist,frozen_context,input_message_id)
         VALUES($1,$2,$3,'legacy','chat','done',8,8000,'business',$4::jsonb,'{}'::jsonb,$5)`,
        [runId, owner.userId, conversation_id, JSON.stringify([toolId]), msgId],
      );
      await client.query(
        `INSERT INTO run_attempts(id,owner_id,run_id,attempt_no,status,ended_at)
         VALUES($1,$2,$3,1,'done',now())`,
        [attemptId, owner.userId, runId],
      );
      await client.query(
        `INSERT INTO tool_invocations(invocation_id,owner_id,conversation_id,run_id,call_key,
           first_attempt_id,first_request_id,tool_id,args_hash,args_bytes,execution_kind,
           frozen_context,state,outcome_kind,result_version,approval_id,accepted_result,
           accepted_attempt_id,accepted_request_id,accepted_at)
         VALUES($1,$2,$3,$4,'legacy/1',$5,$6,$7,repeat('0',64),2,'local',
           '{}'::jsonb,'completed','approval_pending',1,$8,$9::jsonb,$5,$6,now())`,
        [
          randomUUID(),
          owner.userId,
          conversation_id,
          runId,
          attemptId,
          reqId,
          toolId,
          approvalId,
          JSON.stringify({ status: 'ok', result: { kind: 'approval', approval: { approvalId } } }),
        ],
      );
    }
    async function proposeCreate(raw_text: string): Promise<string> {
      return withTransaction(db.pool, async (client) => {
        const created = await createTaskApproval(client, {
          ownerId: owner.userId,
          conversationId: conversation_id,
          originalText: raw_text,
          wallTime: '2027-11-02 09:20',
          timezoneId: 'Asia/Shanghai',
          fold: 0,
          foldChoice: 'none',
          offsetSeconds: 28800,
          fireAtUtc: '2027-11-02T01:20:00Z',
          tzdbVersion: 'fixture-v1',
        });
        await seedHistoricalOrigin(client, 'propose_task', created.approvalId, raw_text);
        return created.approvalId;
      });
    }
    async function proposeCancel(taskId: string): Promise<string> {
      return withTransaction(db.pool, async (client) => {
        const created = await createCancelTaskApproval(client, {
          ownerId: owner.userId,
          conversationId: conversation_id,
          targetTaskId: taskId,
          expectedStateVersion: 1,
          originalText: `取消任务 ${taskId}`,
          wallTime: '2027-11-02 09:20',
          timezoneId: 'Asia/Shanghai',
          fold: 0,
          offsetSeconds: 28800,
          fireAtUtc: '2027-11-02T01:20:00Z',
          tzdbVersion: 'fixture-v1',
        });
        await seedHistoricalOrigin(
          client,
          'request_cancel_task',
          created.approvalId,
          `取消任务 ${taskId}`,
        );
        return created.approvalId;
      });
    }
    async function confirmation(approval: string) {
      const url = `/api/v1/approvals/${approval}`;
      const { payload } = await request(app, owner, url);
      const detail = payload.data as { presentation_hash: string; echo_text: string };
      const body = {
        presentation_hash: detail.presentation_hash,
        seen_content: detail.echo_text,
        idempotency_key: randomUUID(),
      };
      return () => request(app, owner, `${url}/actions/confirm`, body);
    }
    const accepted = await confirmation(await proposeCreate('明天 9:20 提醒我喝水'));
    const first = await accepted();
    expect(first.status).toBe(200);
    const { task_id } = first.payload.data as { task_id: string };
    const cancelId = await proposeCancel(task_id);
    const pendingCancel = await confirmation(cancelId);
    const pendingCreateId = await proposeCreate('明天 10:20 提醒我整理资料');
    const pendingCreate = await confirmation(pendingCreateId);
    expect(
      (
        await request(app, owner, `${base}/${bot.id}`, {
          ...botConfig,
          revision: bot.revision,
          tool_ids: [],
        })
      ).status,
    ).toBe(200);
    expect((await pendingCancel()).status).toBe(403);
    expect((await pendingCreate()).status).toBe(403);
    expect((await accepted()).payload.data).toMatchObject({ task_id, duplicate: true });
    expect(
      (
        await db.pool.query(
          'SELECT id, state FROM approvals WHERE id=ANY($1::uuid[]) ORDER BY id',
          [[cancelId, pendingCreateId]],
        )
      ).rows,
    ).toEqual([cancelId, pendingCreateId].sort().map((id) => ({ id, state: 'pending' })));
  });
});
