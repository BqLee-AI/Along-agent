import { admitTestUser } from './setup.js';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Pool } from 'pg';
import {
  ConversationListPageSchema,
  ConversationMessagePageSchema,
  ConversationRunPageSchema,
} from '@along/contracts';
import type {
  ConversationListItem,
  MessageHistoryItem,
  ConversationRunHistoryItem,
} from '@along/contracts';
import { seedPersonalBot } from '../helpers/bot-conversation.js';
import { createSecondaryPool } from '../helpers/pg.js';
import { handleRequest } from '../helpers/http-app.js';
import { withTransaction } from '../../src/db/transaction.js';
import { listRunResearchReceipts } from '../../src/features/conversations/public.js';
import { appendCheckpoint } from '../../src/features/conversations/run/checkpoints.js';
import { insertAttempt } from '../../src/features/conversations/run/repository.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import { createIntegrationDatabase, databaseUrl } from './setup.js';
import type { IntegrationDatabase } from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;
const timeContext = loadTimeContext('fixture-v1');
const base = '/api/v1/conversations';
interface Reply {
  status: number;
  headers: Record<string, string>;
  body: { data: unknown; error: { code: string; request_id: string } | null; request_id: string };
}

async function get(
  pool: Pool | null,
  ownerId: string | null,
  path: string,
  sessionId: string | null = null,
): Promise<Reply> {
  const reply: Reply = {
    status: 0,
    headers: {},
    body: { data: null, error: null, request_id: '' },
  };
  const req = {
    method: 'GET',
    url: path,
    headers: { 'x-request-id': 'history-contract' },
  } as unknown as IncomingMessage;
  const res = {
    writeHead(status: number, headers: Record<string, string>) {
      reply.status = status;
      reply.headers = headers;
    },
    end(body: string) {
      reply.body = JSON.parse(body);
    },
  } as unknown as ServerResponse;
  await handleRequest(req, res, {
    pool,
    timeContext,
    resolveActor: async () =>
      ownerId ? { ownerId, sessionId, displayName: 'history', timezoneId: null } : null,
  });
  expect(reply.headers['cache-control']).toBe('no-store');
  return reply;
}

async function user(pool: Pool): Promise<string> {
  const id = randomUUID();
  await pool.query("INSERT INTO users(id,auth_email,display_name) VALUES ($1,$2,'history')", [
    id,
    `${id}@history.test`,
  ]);
  await admitTestUser(pool, id);
  await seedPersonalBot(pool, id, {
    id,
    config: { name: 'History', tool_ids: [], workspace_ids: [] },
  });
  return id;
}
async function conversation(
  pool: Pool,
  owner: string,
  at = '2026-10-28T09:00:00.123456Z',
  id = randomUUID(),
): Promise<string> {
  await pool.query(
    'INSERT INTO conversations(id,owner_id,bot_id,title,created_at) VALUES ($1,$2,$2,$3,$4)',
    [id, owner, 'do not use stored title', at],
  );
  return id;
}
async function message(
  pool: Pool,
  owner: string,
  cid: string,
  content: string,
  at: string,
  role = 'user',
  id = randomUUID(),
): Promise<string> {
  await pool.query(
    'INSERT INTO messages(id,owner_id,conversation_id,role,content,created_at) VALUES ($1,$2,$3,$4,$5,$6)',
    [id, owner, cid, role, content, at],
  );
  return id;
}
async function run(
  pool: Pool,
  owner: string,
  cid: string,
  at: string,
  input: string | null = null,
  id = randomUUID(),
): Promise<string> {
  await pool.query(
    `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,status,budget_max_iterations,budget_max_tokens,execution,input_message_id,created_at)
    VALUES ($1,$2,$3,'history/test','chat','running',10,8000,'business',$4,$5)`,
    [id, owner, cid, input, at],
  );
  return id;
}
async function reference(
  pool: Pool,
  owner: string,
  cid: string,
  rid: string,
  mid: string | null,
): Promise<void> {
  await pool.query(
    `INSERT INTO idempotency_keys(owner_id,scope,idempotency_key,request_hash,payload,expires_at)
    VALUES ($1,'conversation_run',$2,'history',jsonb_build_object('conversation_id',$3::text,'run_id',$4::text,'user_message_id',$5::text),now()-interval '1 day')`,
    [owner, randomUUID(), cid, rid, mid],
  );
}
function paged(path: string, cursor: string | null, limit = 2): string {
  return `${path}?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
}

maybe('owner-scoped read-only conversation history HTTP', () => {
  let database: IntegrationDatabase;
  let pool: Pool;
  beforeAll(async () => {
    database = await createIntegrationDatabase();
    pool = database.pool;
  });
  afterAll(async () => {
    await database?.close();
  });

  it('discovers only owned conversations, derives Unicode titles and factual activities, and filters system/private data', async () => {
    const owner = await user(pool);
    const other = await user(pool);
    const cid = await conversation(pool, owner);
    const empty = await conversation(pool, owner, '2026-10-28T08:00:00.000001Z');
    await conversation(pool, other);
    const raw = ` \n \t${'😀'.repeat(41)}\n original tail \t`;
    const mid = await message(pool, owner, cid, raw, '2026-10-28T09:00:00.123457Z');
    await message(pool, owner, cid, 'private system', '2026-10-29T00:00:00.000000Z', 'system');
    await message(pool, other, cid, 'wrong owner row', '2026-10-29T00:00:00.000000Z');
    await message(
      pool,
      owner,
      cid,
      'archived assistant',
      '2026-10-28T09:00:00.123458Z',
      'assistant',
    );
    const rid = await run(pool, owner, cid, '2026-10-28T09:00:00.123459Z', mid);
    await pool.query(
      "UPDATE agent_runs SET status='done',ended_at='2026-10-28T09:00:00.123460Z' WHERE id=$1",
      [rid],
    );
    const list = ConversationListPageSchema.parse((await get(pool, owner, base)).body.data);
    expect(list.items.map((item) => item.conversation_id)).toEqual([cid, empty]);
    expect(list.items[0]).toMatchObject({
      title: `${'😀'.repeat(40)}…`,
      title_message_id: mid,
      created_at: '2026-10-28T09:00:00.123456Z',
      last_activity_at: '2026-10-28T09:00:00.123460Z',
    });
    expect(list.items[1]).toMatchObject({
      title: `会话 ${empty.slice(0, 8)}`,
      title_message_id: null,
      last_activity_at: null,
    });
    expect(
      ConversationMessagePageSchema.parse(
        (await get(pool, owner, `${base}/${empty}/messages`)).body.data,
      ),
    ).toEqual({ items: [], next_cursor: null });
    expect(
      ConversationRunPageSchema.parse((await get(pool, owner, `${base}/${empty}/runs`)).body.data),
    ).toEqual({ items: [], next_cursor: null });
    expect(
      ConversationListPageSchema.parse((await get(pool, await user(pool), base)).body.data),
    ).toEqual({ items: [], next_cursor: null });
    const messages = ConversationMessagePageSchema.parse(
      (await get(pool, owner, `${base}/${cid}/messages`)).body.data,
    );
    expect(messages.items.map((item) => item.content)).toEqual([raw, 'archived assistant']);
    expect(JSON.stringify({ list, messages })).not.toContain('private system');
    expect((await get(pool, other, `${base}/${cid}/messages`)).status).toBe(403);
    expect((await get(pool, owner, `${base}/${randomUUID()}/runs`)).status).toBe(404);
    expect((await get(pool, owner, `${base}/not-a-uuid/messages`)).status).toBe(404);
  });

  it('traverses all microsecond/tie pages with an immutable first upper while new facts and old state change', async () => {
    const owner = await user(pool);
    const cids: string[] = [];
    for (let i = 1; i <= 7; i++) {
      cids.push(
        await conversation(
          pool,
          owner,
          `2026-10-28T09:00:00.12345${Math.floor(i / 2)}Z`,
          `10000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        ),
      );
    }
    const first = ConversationListPageSchema.parse(
      (await get(pool, owner, paged(base, null))).body.data,
    );
    const later = await conversation(pool, owner, '2026-10-28T09:00:00.123499Z');
    const oldRun = await run(pool, owner, cids[0]!, '2026-10-28T09:00:00.123451Z');
    await pool.query("UPDATE agent_runs SET status='done',ended_at=now() WHERE id=$1", [oldRun]);
    const items: ConversationListItem[] = [...first.items];
    let cursor = first.next_cursor;
    while (cursor) {
      const page = ConversationListPageSchema.parse(
        (await get(pool, owner, paged(base, cursor))).body.data,
      );
      items.push(...page.items);
      cursor = page.next_cursor;
    }
    expect(items.map((item) => item.conversation_id)).toEqual([...cids].reverse());
    expect(new Set(items.map((item) => item.conversation_id)).size).toBe(7);
    expect(
      ConversationListPageSchema.parse((await get(pool, owner, base)).body.data).items[0]
        ?.conversation_id,
    ).toBe(later);

    const cid = cids[0]!;
    const mids: string[] = [];
    const rids: string[] = [oldRun];
    for (let i = 1; i <= 7; i++) {
      const at = `2026-10-28T09:00:00.12346${Math.floor(i / 2)}Z`;
      mids.push(
        await message(
          pool,
          owner,
          cid,
          `message ${i}`,
          at,
          i % 2 ? 'user' : 'assistant',
          `20000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        ),
      );
      rids.push(
        await run(
          pool,
          owner,
          cid,
          at,
          null,
          `30000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        ),
      );
    }
    const mp = `${base}/${cid}/messages`;
    const rp = `${base}/${cid}/runs`;
    const mf = ConversationMessagePageSchema.parse(
      (await get(pool, owner, paged(mp, null))).body.data,
    );
    const rf = ConversationRunPageSchema.parse((await get(pool, owner, paged(rp, null))).body.data);
    await message(pool, owner, cid, 'after upper', '2026-10-28T09:00:00.123499Z');
    await run(pool, owner, cid, '2026-10-28T09:00:00.123499Z');
    const allMessages: MessageHistoryItem[] = [...mf.items];
    cursor = mf.next_cursor;
    while (cursor) {
      const p = ConversationMessagePageSchema.parse(
        (await get(pool, owner, paged(mp, cursor))).body.data,
      );
      allMessages.push(...p.items);
      cursor = p.next_cursor;
    }
    const allRuns: ConversationRunHistoryItem[] = [...rf.items];
    cursor = rf.next_cursor;
    while (cursor) {
      const p = ConversationRunPageSchema.parse(
        (await get(pool, owner, paged(rp, cursor))).body.data,
      );
      allRuns.push(...p.items);
      cursor = p.next_cursor;
    }
    expect(allMessages.map((m) => m.message_id)).toEqual(mids);
    expect(allRuns.map((r) => r.run_id)).toEqual(rids);
    expect((await get(pool, owner, paged(rp, mf.next_cursor))).status).toBe(400);
    expect(
      (await get(pool, owner, paged(`${base}/${cids[1]}/messages`, mf.next_cursor))).status,
    ).toBe(400);
    expect((await get(pool, await user(pool), paged(base, first.next_cursor))).status).toBe(400);
    const decoded = JSON.parse(Buffer.from(mf.next_cursor!, 'base64url').toString('utf8'));
    for (const patch of [
      { v: '2' },
      { kind: 'other' },
      { last_at: '2026-10-29T00:00:00.000000Z' },
      { extra: 'bad' },
    ]) {
      const invalid = Buffer.from(JSON.stringify({ ...decoded, ...patch })).toString('base64url');
      expect((await get(pool, owner, paged(mp, invalid))).status).toBe(400);
    }
  });

  it('continues beyond the maximum collection page size without truncating any collection', async () => {
    const owner = await user(pool);
    await pool.query(
      `INSERT INTO conversations(id,owner_id,bot_id,created_at)
      SELECT gen_random_uuid(),$1,$1,'2026-10-28T09:00:00Z'::timestamptz+g*interval '1 microsecond' FROM generate_series(1,51) g`,
      [owner],
    );
    const first = ConversationListPageSchema.parse(
      (await get(pool, owner, `${base}?limit=50`)).body.data,
    );
    expect(first.items).toHaveLength(50);
    expect(first.next_cursor).not.toBeNull();
    const last = ConversationListPageSchema.parse(
      (await get(pool, owner, paged(base, first.next_cursor, 50))).body.data,
    );
    expect(last.items).toHaveLength(1);
    expect(last.next_cursor).toBeNull();
    expect(new Set([...first.items, ...last.items].map((item) => item.conversation_id)).size).toBe(
      51,
    );
    const cid = first.items[0]!.conversation_id;
    await pool.query(
      `INSERT INTO messages(id,owner_id,conversation_id,role,content,created_at)
      SELECT gen_random_uuid(),$1,$2,'user',g::text,'2026-10-28T09:00:00Z'::timestamptz+g*interval '1 microsecond' FROM generate_series(1,51) g`,
      [owner, cid],
    );
    await pool.query(
      `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,status,budget_max_iterations,budget_max_tokens,created_at)
      SELECT gen_random_uuid(),$1,$2,'history/test','chat','done',10,8000,'2026-10-28T09:00:00Z'::timestamptz+g*interval '1 microsecond' FROM generate_series(1,51) g`,
      [owner, cid],
    );
    const mp = `${base}/${cid}/messages`;
    const rp = `${base}/${cid}/runs`;
    const mf = ConversationMessagePageSchema.parse(
      (await get(pool, owner, `${mp}?limit=50`)).body.data,
    );
    const ml = ConversationMessagePageSchema.parse(
      (await get(pool, owner, paged(mp, mf.next_cursor, 50))).body.data,
    );
    expect(mf.items).toHaveLength(50);
    expect(ml.items).toHaveLength(1);
    expect(ml.next_cursor).toBeNull();
    expect([...mf.items, ...ml.items].map((item) => item.content)).toEqual(
      Array.from({ length: 51 }, (_, i) => String(i + 1)),
    );
    const rf = ConversationRunPageSchema.parse(
      (await get(pool, owner, `${rp}?limit=50`)).body.data,
    );
    const rl = ConversationRunPageSchema.parse(
      (await get(pool, owner, paged(rp, rf.next_cursor, 50))).body.data,
    );
    expect(rf.items).toHaveLength(50);
    expect(rl.items).toHaveLength(1);
    expect(rl.next_cursor).toBeNull();
    expect(new Set([...rf.items, ...rl.items].map((item) => item.run_id)).size).toBe(51);
  });

  it('returns the WeChat receipt only in the requested run and history formats', async () => {
    const owner = await user(pool);
    const cid = await conversation(pool, owner);
    const rid = await run(pool, owner, cid, '2026-10-28T09:00:00.123456Z');
    const dlvId1 = randomUUID();
    await pool.query(
      `INSERT INTO channel_deliveries(id,owner_id,channel_kind,binding_id,source_kind,source_id,idempotency_key,client_id,status,payload_text,metadata_json)
       VALUES ($1,$2,'wechat_ilink',NULL,'bot_run',$3,$4,$5,'unbound','','{"bot_name":"History"}'::jsonb)`,
      [dlvId1, owner, rid, `bot_run:${rid}:wechat_ilink`, `along-dlv-${dlvId1}`],
    );
    await withTransaction(pool, (client) =>
      insertAttempt(client, { ownerId: owner, runId: rid, attemptId: randomUUID(), attemptNo: 1 }),
    );
    const path = `${base}/${cid}/runs`;
    for (const format of ['', '?format=wechat-v1']) {
      const list = await get(pool, owner, path + format);
      const status = await get(pool, owner, `${path}/${rid}${format}`);
      expect([list.status, status.status]).toEqual([200, 200]);
      const { items } = ConversationRunPageSchema.parse(list.body.data);
      for (const item of [items[0], status.body.data]) {
        if (format) expect(item).toHaveProperty('wechat_delivery', 'unbound');
        else expect(item).not.toHaveProperty('wechat_delivery');
      }
    }
  });

  it('discovers a delayed commit at an already-passed position only on explicit refresh', async () => {
    const owner = await user(pool);
    const known: string[] = [];
    for (const digit of [0, 2, 4, 6])
      known.push(await conversation(pool, owner, `2026-10-28T09:00:00.12346${digit}Z`));
    const delayed = await pool.connect();
    const lateId = randomUUID();
    try {
      await delayed.query('BEGIN');
      await delayed.query(
        `INSERT INTO conversations(id,owner_id,bot_id,created_at) VALUES ($1,$2,$2,'2026-10-28T09:00:00.123465Z')`,
        [lateId, owner],
      );
      const first = ConversationListPageSchema.parse(
        (await get(pool, owner, paged(base, null))).body.data,
      );
      expect(first.items.map((item) => item.conversation_id)).toEqual([known[3], known[2]]);
      await delayed.query('COMMIT');
      const second = ConversationListPageSchema.parse(
        (await get(pool, owner, paged(base, first.next_cursor))).body.data,
      );
      expect(second.items.map((item) => item.conversation_id)).toEqual([known[1], known[0]]);
      expect(second.next_cursor).toBeNull();
      const refreshed = ConversationListPageSchema.parse((await get(pool, owner, base)).body.data);
      expect(refreshed.items.map((item) => item.conversation_id)).toEqual([
        known[3],
        lateId,
        known[2],
        known[1],
        known[0],
      ]);
    } finally {
      await delayed.query('ROLLBACK');
      delayed.release();
    }
  });

  it('returns exact-run deep links and trustworthy originals, distinguishing legacy and corrupt references', async () => {
    const owner = await user(pool);
    const other = await user(pool);
    const cid = await conversation(pool, owner);
    const foreignCid = await conversation(pool, other);
    const at = '2026-10-28T09:00:00.123456Z';
    const mid = await message(pool, owner, cid, ' \n original\t ', at);
    const second = await message(pool, owner, cid, 'second original', at);
    const foreign = await message(pool, other, foreignCid, 'foreign', at);
    const system = await message(pool, owner, cid, 'system', at, 'system');
    const direct = await run(pool, owner, cid, at, mid);
    await reference(pool, owner, cid, direct, second);
    const fallback = await run(pool, owner, cid, at);
    await reference(pool, owner, cid, fallback, second);
    await reference(pool, owner, cid, fallback, second);
    const legacy = await run(pool, owner, cid, at);
    const corrupt = await run(pool, owner, cid, at, foreign);
    await reference(pool, owner, cid, corrupt, mid);
    const systemRef = await run(pool, owner, cid, at, system);
    const ambiguous = await run(pool, owner, cid, at);
    await reference(pool, owner, cid, ambiguous, mid);
    await reference(pool, owner, cid, ambiguous, second);
    const nullReference = await run(pool, owner, cid, at);
    await reference(pool, owner, cid, nullReference, null);
    const mismatch = await run(pool, owner, cid, at);
    await reference(pool, other, foreignCid, mismatch, foreign);
    for (const [rid, original] of [
      [
        direct,
        {
          state: 'available',
          source: 'input_message',
          message: { message_id: mid, content: ' \n original\t ', created_at: at },
        },
      ],
      [
        fallback,
        {
          state: 'available',
          source: 'idempotency_reference',
          message: { message_id: second, content: 'second original', created_at: at },
        },
      ],
      [legacy, { state: 'legacy_unavailable' }],
      [nullReference, { state: 'legacy_unavailable' }],
      ...[corrupt, systemRef, ambiguous, mismatch].map(
        (rid) => [rid, { state: 'invalid_reference' }] as const,
      ),
    ] as const) {
      const page = ConversationRunPageSchema.parse(
        (await get(pool, owner, `${base}/${cid}/runs?run_id=${rid}`)).body.data,
      );
      expect(page.items).toHaveLength(1);
      expect(page.next_cursor).toBeNull();
      expect(page.items[0]?.original).toEqual(original);
    }
    expect((await get(pool, owner, `${base}/${cid}/runs?run_id=${randomUUID()}`)).status).toBe(404);
    expect(
      (
        await get(
          pool,
          owner,
          `${base}/${cid}/runs?run_id=${await run(pool, other, foreignCid, at)}`,
        )
      ).status,
    ).toBe(404);
    expect((await get(pool, owner, `${base}/${cid}/runs?run_id=${direct}&cursor=abc`)).status).toBe(
      400,
    );
  });

  it('negotiates frozen accepted skill and MCP usage without exposing candidate bodies or raw results', async () => {
    const owner = await user(pool);
    const other = await user(pool);
    const cid = await conversation(pool, owner);
    const at = '2026-10-28T09:00:00.123456Z';
    const mid = await message(pool, owner, cid, 'history tool facts', at);
    const runId = randomUUID();
    const tool = 'mcp__history__search';
    const unusedTool = 'mcp__history__unused';
    const first = {
      id: randomUUID(),
      revision: 2,
      name: 'accepted-skill',
      description: 'accepted steps',
      allowed_tools: null,
    };
    const unused = {
      id: randomUUID(),
      revision: 1,
      name: 'unused-skill',
      description: 'never loaded',
      allowed_tools: null,
    };
    const serverId = randomUUID();
    const mapping = (model_name: string, original_name: string) => ({
      model_name,
      original_name,
      server_id: serverId,
      server_slug: 'history',
      catalog_revision: 1,
      grant_revision: 1,
      catalog_sha256: 'a'.repeat(64),
      description: 'private catalog description',
      input_schema: { type: 'object' },
      classification: 'read_only',
    });
    await pool.query(
      `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,status,budget_max_iterations,budget_max_tokens,execution,tools_allowlist,frozen_context,input_message_id,created_at)
       VALUES ($1,$2,$3,'assistant/r1','chat','running',10,8000,'harness',$4,$5,$6,$7)`,
      [
        runId,
        owner,
        cid,
        JSON.stringify(['load_skill', tool, unusedTool]),
        {
          execution_profile: 'compact-memory/skills/1',
          authorization_revision: 'delegation/1',
          skillCatalog: [first, unused],
          mcpTools: [mapping(tool, 'search'), mapping(unusedTool, 'unused')],
        },
        mid,
        at,
      ],
    );
    const attempt = randomUUID();
    let slot = 0;
    const insert = async (toolId: string, accepted: unknown, outcome: string | null) => {
      const id = randomUUID();
      await pool.query(
        `INSERT INTO tool_invocations(invocation_id,owner_id,conversation_id,run_id,call_key,
          first_attempt_id,first_request_id,tool_id,args_hash,args_bytes,execution_kind,frozen_context,
          state,outcome_kind,result_version,accepted_result,accepted_attempt_id,accepted_request_id,accepted_at)
         VALUES($1,$2,$3,$4,$5,$6,'history',$7,repeat('c',64),1,$8,'{}',
           CASE WHEN $9::jsonb IS NULL THEN 'reserved' ELSE 'completed' END,
           $10,CASE WHEN $9::jsonb IS NOT NULL THEN 1 END,$9::jsonb,
           CASE WHEN $9::jsonb IS NOT NULL THEN $6::uuid END,
           CASE WHEN $9::jsonb IS NOT NULL THEN 'history' END,
           CASE WHEN $9::jsonb IS NOT NULL THEN now() END)`,
        [
          id,
          owner,
          cid,
          runId,
          `harness/${++slot}`,
          attempt,
          toolId,
          toolId === 'load_skill' ? 'local' : 'read_only',
          accepted,
          outcome,
        ],
      );
      return id;
    };
    const loaded = await insert(
      'load_skill',
      {
        status: 'ok',
        result: {
          kind: 'skill_loaded',
          skill: {
            id: first.id,
            name: first.name,
            revision: first.revision,
            body: 'PRIVATE SKILL BODY',
          },
        },
      },
      'success',
    );
    const called = await insert(
      tool,
      {
        status: 'ok',
        result: {
          kind: 'remote_mcp_result',
          source: {
            server_id: serverId,
            server_slug: 'history',
            catalog_revision: 1,
            tool_name: 'search',
            model_name: tool,
          },
          fetched_at: '2026-10-28T09:00:00.000Z',
          content: [{ type: 'text', text: 'PRIVATE RAW MCP RESULT' }],
        },
      },
      'success',
    );
    const failed = await insert(
      tool,
      { status: 'failed', error: { code: 'REMOTE_MCP_SERVICE_FAILED', message: 'PRIVATE ERROR' } },
      'failed',
    );
    await insert(unusedTool, null, null);
    await insert(
      'load_skill',
      { status: 'denied', error: { code: 'TOOL_INPUT_INVALID', message: 'PRIVATE ARGUMENT' } },
      'denied',
    );
    const path = `${base}/${cid}/runs`;
    for (const query of ['', '?format=wechat-v1', '?format=research-v1']) {
      const response = await get(pool, owner, path + query);
      expect(response.status).toBe(200);
      expect(JSON.stringify(response.body)).not.toContain('tool_usage');
    }
    const result = await get(pool, owner, `${path}?format=tools-v1`);
    expect(result.status).toBe(200);
    expect(result.body.data).toMatchObject({
      items: [
        {
          run_id: runId,
          tool_usage: [
            { kind: 'skill_loaded', invocation_id: loaded, name: first.name, revision: 2 },
            { kind: 'remote_mcp', invocation_id: called, model_name: tool, outcome: 'success' },
            { kind: 'remote_mcp', invocation_id: failed, model_name: tool, outcome: 'failed' },
          ],
        },
      ],
    });
    const raw = JSON.stringify(result.body);
    for (const secret of ['PRIVATE', unused.name, unusedTool, 'private catalog description']) {
      expect(raw).not.toContain(secret);
    }
    expect((await get(pool, other, `${path}?format=tools-v1`)).status).toBe(403);
  });

  it('projects only accepted in-scope DeepSeek evidence without exposing private tool data', async () => {
    const owner = await user(pool);
    const stranger = await user(pool);
    const cid = await conversation(pool, owner);
    const at = '2026-10-28T09:00:00.123456Z';
    const rid = await run(pool, owner, cid, at);
    const legacy = await run(pool, owner, cid, at);
    const attempt = randomUUID();
    const search = randomUUID();
    const read = randomUUID();
    const item = (index: number, name: string) => ({
      source_id: `${search}:${index}`,
      url: `https://example.org/${name}`,
      title: name,
      snippet: `Summary of ${name}`,
      page: null,
    });
    const selected = item(1, 'selected');
    const unavailable = item(2, 'unavailable');
    const unselected = item(3, 'unselected');
    const result = (action: 'search' | 'read', items: unknown[]) => ({
      status: 'ok',
      result: { kind: 'browser_research_public_web', provider: 'deepseek', action, items },
    });
    const fixture = async (
      invocation: string,
      action: 'search' | 'read',
      targets: string[],
      accepted: { status: string; error?: { message: string }; result?: unknown } | null,
    ) => {
      await pool.query(
        `INSERT INTO tool_invocations(invocation_id,owner_id,conversation_id,run_id,call_key,
          first_attempt_id,first_request_id,tool_id,args_hash,args_bytes,execution_kind,frozen_context,
          state,outcome_kind,result_version,accepted_result,accepted_attempt_id,accepted_request_id,accepted_at)
         VALUES($1,$2,$3,$4,$1::uuid::text,$5,'history','browser_research_public_web',repeat('e',64),1,
           'read_only','{}',CASE WHEN $6::jsonb IS NULL THEN 'reserved' ELSE 'completed' END,
           CASE $6::jsonb->>'status' WHEN 'ok' THEN 'success' ELSE $6::jsonb->>'status' END,
           CASE WHEN $6::jsonb IS NOT NULL THEN 1 END,$6::jsonb,
           CASE WHEN $6::jsonb IS NOT NULL THEN $5::uuid END,
           CASE WHEN $6::jsonb IS NOT NULL THEN 'history' END,
           CASE WHEN $6::jsonb IS NOT NULL THEN now() END)`,
        [invocation, owner, cid, rid, attempt, accepted],
      );
      await pool.query(
        `INSERT INTO web_research_dispatches(run_id,invocation_id,action,target_hash)
         SELECT $1,$2,$3,target_hash FROM unnest($4::text[]) AS permits(target_hash)`,
        [
          rid,
          invocation,
          action,
          targets.map((target) => createHash('sha256').update(target).digest('hex')),
        ],
      );
    };
    await fixture(
      search,
      'search',
      ['public topic'],
      result('search', [selected, unavailable, unselected]),
    );
    await fixture(randomUUID(), 'search', ['public topic retry'], {
      status: 'failed',
      error: { message: 'private tool failure detail' },
    });
    await fixture(randomUUID(), 'search', ['new public topic'], null);
    await fixture(
      read,
      'read',
      [selected.url, unavailable.url],
      result('read', [
        {
          ...selected,
          page: {
            url: 'https://example.org/read',
            title: 'Read page',
            text: 'raw provider page body',
            truncated: true,
          },
        },
        unavailable,
      ]),
    );
    await fixture(
      randomUUID(),
      'read',
      ['https://example.org/different-permit'],
      result('read', [
        {
          ...unselected,
          page: {
            url: 'https://example.org/unpermitted-read',
            title: 'Unpermitted read',
            text: 'must not establish page evidence',
            truncated: false,
          },
        },
      ]),
    );
    await fixture(randomUUID(), 'read', [], { status: 'denied' });
    await pool.query(
      `INSERT INTO web_research_dispatches(run_id,invocation_id,action,target_hash)
       VALUES ($1,$2,'search',repeat('0',64))`,
      [legacy, search],
    );
    await pool.query("UPDATE agent_runs SET status='done',ended_at=now() WHERE id=$1", [rid]);
    const dlvId1 = randomUUID();
    await pool.query(
      `INSERT INTO channel_deliveries(id,owner_id,channel_kind,binding_id,source_kind,source_id,idempotency_key,client_id,status,payload_text,metadata_json)
       VALUES ($1,$2,'wechat_ilink',NULL,'bot_run',$3,$4,$5,'unbound','','{"bot_name":"History"}'::jsonb)`,
      [dlvId1, owner, rid, `bot_run:${rid}:wechat_ilink`, `along-dlv-${dlvId1}`],
    );

    const path = `${base}/${cid}/runs`;
    for (const query of ['', '?format=wechat-v1']) {
      const response = await get(pool, owner, path + query);
      expect(response.status).toBe(200);
      expect(JSON.stringify(response.body)).not.toContain('public_web_research');
    }
    const researchPath = `${path}?format=research-v1`;
    const response = await get(pool, owner, researchPath);
    expect(response.status).toBe(200);
    const page = ConversationRunPageSchema.parse(response.body.data);
    expect(page.items.find(({ run_id }) => run_id === legacy)?.public_web_research).toBeUndefined();
    const current = page.items.find(({ run_id }) => run_id === rid);
    const excerpt = {
      url: 'https://example.org/read',
      title: 'Read page',
      snippet: selected.snippet,
      evidence: 'page_excerpt' as const,
    };
    const summary = ({ url, title, snippet }: typeof selected) => ({
      url,
      title,
      snippet,
      evidence: 'search_summary' as const,
    });
    expect(current?.wechat_delivery).toBe('unbound');
    expect(current?.public_web_research).toEqual({
      provider: 'deepseek',
      search_attempts: 3,
      searches_completed: 1,
      searches_failed: 1,
      read_attempts: 3,
      pages_read: 1,
      page_reads_failed: 1,
      sources: [excerpt, summary(unavailable), summary(unselected)],
    });
    const raw = JSON.stringify(response.body);
    for (const privateValue of [
      'raw provider page body',
      'private tool failure detail',
      search,
      read,
      'unpermitted-read',
    ]) {
      expect(raw).not.toContain(privateValue);
    }
    expect((await get(pool, stranger, researchPath)).status).toBe(403);

    // The adapter runs these projections inside its existing transaction.
    await withTransaction(pool, async (client) => {
      const searchOnly = await listRunResearchReceipts(
        client,
        owner,
        cid,
        [rid],
        new Set([search]),
      );
      expect(searchOnly.get(rid)).toMatchObject({
        read_attempts: 0,
        pages_read: 0,
        sources: [summary(selected), summary(unavailable), summary(unselected)],
      });
      const readOnly = await listRunResearchReceipts(client, owner, cid, [rid], new Set([read]));
      expect(readOnly.get(rid)).toMatchObject({
        search_attempts: 0,
        pages_read: 1,
        sources: [excerpt],
      });
      const foreignPermit = await listRunResearchReceipts(
        client,
        owner,
        cid,
        [legacy],
        new Set([search]),
      );
      expect(foreignPermit.size).toBe(0);
    });
  });

  it('pages every externally visible event for one Run across attempts without snapshots or other Runs', async () => {
    const owner = await user(pool);
    const cid = await conversation(pool, owner);
    const rid = await run(pool, owner, cid, '2026-10-28T09:00:00.123456Z');
    const other = await run(pool, owner, cid, '2026-10-28T09:00:00.123457Z');
    await withTransaction(pool, async (client) => {
      for (const [runId, n] of [
        [rid, 1],
        [rid, 2],
        [other, 1],
      ] as const) {
        const attemptId = randomUUID();
        await insertAttempt(client, { ownerId: owner, runId, attemptId, attemptNo: n });
        for (let i = 1; i <= (runId === rid ? 251 : 3); i++) {
          await appendCheckpoint(client, {
            ownerId: owner,
            attemptId,
            seq: i,
            kind: 'message.delta',
            payloadJson: JSON.stringify({
              type: 'message.delta',
              payload: { conversation_id: cid, run_id: runId, delta: `${n}:${i}` },
              request_id: 'history',
            }),
            protocol: 'v2',
          });
        }
        await appendCheckpoint(client, {
          ownerId: owner,
          attemptId,
          seq: 999,
          kind: 'thinking',
          payloadJson: JSON.stringify({
            type: 'thinking',
            payload: { private: 'snapshot' },
            request_id: 'history',
          }),
          protocol: 'v2',
        });
      }
    });
    const pageSizes: number[] = [];
    const deltas: string[] = [];
    let after: number | null = null;
    do {
      const response = await get(
        pool,
        owner,
        `${base}/${cid}?run_id=${rid}&limit=200${after === null ? '' : `&after_seq=${after}`}`,
      );
      expect(response.status).toBe(200);
      const data = response.body.data as {
        events: { seq: number; type: string; payload: { run_id: string; delta: string } }[];
        next_after_seq: number | null;
      };
      pageSizes.push(data.events.length);
      for (const event of data.events) {
        expect(event.type).toBe('message.delta');
        expect(event.payload.run_id).toBe(rid);
        deltas.push(event.payload.delta);
      }
      after = data.next_after_seq;
    } while (after !== null);
    expect(pageSizes).toEqual([200, 200, 102, 0]);
    expect(deltas).toHaveLength(502);
    expect(new Set(deltas).size).toBe(502);
    const defaultPage = (await get(pool, owner, `${base}/${cid}`)).body.data as {
      events: unknown[];
    };
    expect(defaultPage.events).toHaveLength(200);
    expect((await get(pool, owner, `${base}/${cid}?limit=500`)).body.data).toMatchObject({
      conversation_id: cid,
    });
    expect((await get(pool, owner, `${base}/${cid}?run_id=${randomUUID()}`)).status).toBe(404);
  });

  it('rejects strict malformed queries, preserves error categories and performs no historical writes', async () => {
    const owner = await user(pool);
    const cid = await conversation(pool, owner);
    const mid = await message(pool, owner, cid, 'read only', '2026-10-28T09:00:00.123456Z');
    const rid = await run(pool, owner, cid, '2026-10-28T09:00:00.123456Z', mid);
    await reference(pool, owner, cid, rid, mid);
    for (const path of [base, `${base}/${cid}/messages`, `${base}/${cid}/runs`]) {
      for (const query of [
        'limit=0',
        'limit=51',
        'limit=1e1',
        'limit=1&limit=2',
        'cursor=a&cursor=b',
        'cursor=',
        'owner_id=x',
        'cursor=not-json',
      ]) {
        const response = await get(pool, owner, `${path}?${query}`);
        expect(response.status).toBe(400);
        expect(response.body.error?.code).toBe('VALIDATION_ERROR');
      }
      expect((await get(null, owner, path)).status).toBe(503);
      expect((await get(pool, null, path)).status).toBe(401);
    }
    for (const query of [
      `run_id=${rid}&run_id=${rid}`,
      'run_id=no',
      'limit=501',
      'after_seq=1&after_seq=2',
      'unknown=x',
    ]) {
      expect((await get(pool, owner, `${base}/${cid}?${query}`)).status).toBe(400);
    }
    const snapshot = async () =>
      (
        await pool.query(`SELECT
      (SELECT count(*) FROM messages) AS messages,(SELECT count(*) FROM agent_runs) AS runs,
      (SELECT count(*) FROM run_attempts) AS attempts,(SELECT count(*) FROM run_checkpoints) AS checkpoints,
      (SELECT count(*) FROM approvals) AS approvals,(SELECT count(*) FROM idempotency_keys) AS idempotency,
      (SELECT count(*) FROM tool_calls) AS audits,(SELECT count(*) FROM tool_invocations) AS invocations`)
      ).rows;
    const before = await snapshot();
    for (let i = 0; i < 3; i++) {
      await get(pool, owner, base);
      await get(pool, owner, `${base}/${cid}/messages`);
      await get(pool, owner, `${base}/${cid}/runs`);
      await get(pool, owner, `${base}/${cid}?run_id=${rid}`);
    }
    expect(await snapshot()).toEqual(before);
    const readOnlyUrl = new URL(database.connectionString);
    readOnlyUrl.searchParams.set(
      'options',
      `${readOnlyUrl.searchParams.get('options') ?? ''} -cdefault_transaction_read_only=on`,
    );
    const readPool = createSecondaryPool(readOnlyUrl.toString(), 4);
    const sessionId = randomUUID();
    await pool.query(
      `INSERT INTO sessions (id,user_id,token_hash,expires_at)
       VALUES ($1,$2,$3,now()+interval '1 hour')`,
      [sessionId, owner, createHash('sha256').update(sessionId).digest('hex')],
    );
    try {
      for (const path of [
        base,
        `${base}/${cid}/messages`,
        `${base}/${cid}/runs`,
        `${base}/${cid}/runs?format=research-v1`,
        `${base}/${cid}?run_id=${rid}`,
      ])
        expect((await get(readPool, owner, path, sessionId)).status).toBe(200);
      await pool.query('UPDATE sessions SET revoked_at=now() WHERE id=$1', [sessionId]);
      expect((await get(readPool, owner, `${base}/${cid}/runs`, sessionId)).status).toBe(401);
    } finally {
      await readPool.end();
    }
    const broken = database.connect();
    await broken.query(`SET search_path TO pg_catalog`);
    try {
      const response = await get(broken, owner, base);
      expect(response.status).toBe(500);
      expect(response.body.error?.code).toBe('INTERNAL_ERROR');
      expect(JSON.stringify(response.body)).not.toContain('relation');
    } finally {
      await broken.end();
    }
  });
});
