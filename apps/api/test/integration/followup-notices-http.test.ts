import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { FollowupNoticesSchema } from '@along/contracts';
import { createHostProductRoutes } from '../../src/bin/host-product-routes.js';
import { insertAttempt, insertRun } from '../../src/features/conversations/public.js';
import type { SeededSession } from '../../src/features/identity/public.js';
import { createApp } from '../../src/http/app.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;
const route = '/api/v1/followup-notices';

maybe('followup notice HTTP', () => {
  let database: IntegrationDatabase;

  beforeAll(async () => {
    database = await createIntegrationDatabase();
  });
  afterAll(async () => {
    await database?.close();
  });

  // Seed committed read-model facts. Timer admission, document read, and receipt
  // creation are separate contracts and not part of this HTTP test.
  async function fixture(ownerId: string, condition: string, acceptedAt: string | null) {
    const { pool } = database;
    const conversationId = await createFixtureConversation(pool, ownerId);
    const inputMessageId = randomUUID();
    const sourceRunId = randomUUID();
    const runId = randomUUID();
    const followupId = randomUUID();
    const attemptId = randomUUID();
    const invocationId = randomUUID();
    await pool.query(
      `INSERT INTO messages(id,owner_id,conversation_id,role,content)
       VALUES ($1,$2,$3,'user','private source message')`,
      [inputMessageId, ownerId, conversationId],
    );
    for (const id of [sourceRunId, runId]) {
      await insertRun(pool, {
        runId: id,
        ownerId,
        conversationId,
        agentRevision: 'fixture',
        mode: 'chat',
        execution: 'harness',
        maxIterations: 8,
        maxTokens: 8000,
        allowlist: ['workspace_read'],
        frozenContext: {},
        inputMessageId,
      });
      if (id === runId) await insertAttempt(pool, { attemptId, ownerId, runId, attemptNo: 1 });
      await pool.query("UPDATE agent_runs SET status='done',ended_at=now() WHERE id=$1", [id]);
    }
    await pool.query(
      `INSERT INTO agent_followups(id,owner_id,conversation_id,bot_id,source_run_id,input_message_id,
          workspace_id,document_path,condition,workspace_grant,due_at,expires_at,payload_hash,status)
       SELECT $1,owner_id,id,bot_id,$3,$4,'private-workspace','private.txt',$5,'{}',now(),
          now()+interval '1 minute',repeat('0',64),'queued' FROM conversations WHERE id=$2`,
      [followupId, conversationId, sourceRunId, inputMessageId, condition],
    );
    await pool.query(
      `INSERT INTO agent_event_inbox(owner_id,conversation_id,source,source_key,payload_hash,run_id,handed_off_at)
       VALUES ($1,$2,'followup',$3,repeat('0',64),$4,now())`,
      [ownerId, conversationId, followupId, runId],
    );
    await pool.query(
      `INSERT INTO tool_invocations(invocation_id,owner_id,conversation_id,run_id,call_key,
          first_attempt_id,first_request_id,tool_id,args_hash,args_bytes,execution_kind,
          frozen_context,state,outcome_kind,result_version,accepted_result,accepted_attempt_id,
          accepted_request_id,accepted_at)
       VALUES ($1,$2,$3,$4,'fixture',$5,'fixture','workspace_read',repeat('0',64),0,'read_only',
          '{}','completed','success',1,'{"text":"private document bytes"}',$5,'fixture',now())`,
      [invocationId, ownerId, conversationId, runId, attemptId],
    );
    await pool.query(
      `INSERT INTO agent_followup_results(followup_id,run_id,outcome,read_invocation_id,delivery_status)
       VALUES ($1,$2,'condition_met',$3,$4)`,
      [followupId, runId, invocationId, acceptedAt ? 'accepted' : 'pending'],
    );
    if (!acceptedAt) return null;
    const { rows } = await pool.query<{ id: string }>(
      'INSERT INTO agent_followup_notices(followup_id,accepted_at) VALUES ($1,$2) RETURNING id',
      [followupId, acceptedAt],
    );
    return {
      notice_id: rows[0]!.id,
      conversation_id: conversationId,
      condition,
      accepted_at: acceptedAt,
    };
  }

  it('lists only the signed-in owner’s accepted receipts, newest first, on both product HTTP adapters', async () => {
    const { pool } = database;
    const owner = await seedAdmittedSession(pool);
    const other = await seedAdmittedSession(pool);
    const older = (await fixture(owner.userId, 'first condition', '2026-06-01T12:00:00.000Z'))!;
    const newest = (await fixture(owner.userId, 'second condition', '2026-06-02T12:00:00.000Z'))!;
    const foreign = (await fixture(other.userId, 'foreign condition', '2026-06-03T12:00:00.000Z'))!;
    await fixture(owner.userId, 'pending condition', null);
    await pool.query("UPDATE conversations SET status='closed' WHERE id=$1", [
      newest.conversation_id,
    ]);

    const deps = { pool, tzdbVersion: 'fixture-v1' };
    const app = createApp(deps);
    const product = createHostProductRoutes(deps);
    const request = (path: string, session?: SeededSession) =>
      new Request(`http://localhost${path}`, {
        headers: session ? { cookie: `better-auth.session_token=${session.token}` } : undefined,
      });
    const conversationPath = `/api/v1/conversations/${newest.conversation_id}`;
    const original = await app.handle(request(conversationPath, owner));
    expect(original.status).toBe(200);
    expect(await original.json()).toMatchObject({
      data: { conversation_id: newest.conversation_id, status: 'closed' },
    });
    expect((await app.handle(request(conversationPath, other))).status).toBe(403);

    for (const handle of [(req: Request) => app.handle(req), product]) {
      expect((await handle(request(route)))?.status).toBe(401);
      for (const [session, notices] of [
        [owner, [newest, older]],
        [other, [foreign]],
      ] as const) {
        const response = await handle(request(`${route}?owner_id=${owner.userId}`, session));
        expect(response?.status).toBe(200);
        expect(response?.headers.get('cache-control')).toBe('no-store');
        const body = (await response!.json()) as { data: unknown };
        expect(FollowupNoticesSchema.parse(body.data)).toEqual({ notices: [...notices] });
      }
    }
  });
});
