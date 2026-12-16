import { describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createRunDriver } from '../../src/agent/execution/driver/driver.js';
import { admitDueFollowup } from '../../src/agent/run/event-followup.js';
import { withTransaction } from '../../src/db/transaction.js';
import {
  insertAttempt,
  lockToolEffectAcceptanceBinding,
  lockToolRunBinding,
} from '../../src/features/conversations/public.js';
import { listDueFollowupEvents } from '../../src/features/followups/public.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import { createApp } from '../../src/http/app.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  seedApproval,
} from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;
const bots = '/api/v1/bots';
const conversations = '/api/v1/conversations';
const config = {
  name: 'History fixture',
  introduction: '',
  role: '',
  instructions: '',
  model_selection: null,
  tool_ids: [],
  workspace_ids: [],
};

maybe('read-only legacy conversation history', () => {
  it('projects owner-only history, rejects new mutations, and leaves worker facts frozen', async () => {
    const database = await createIntegrationDatabase();
    const { pool } = database;
    try {
      const owner = await seedAdmittedSession(pool);
      const foreign = await seedAdmittedSession(pool);
      const ownerId = owner.userId;
      const deps = { pool, tzdbVersion: 'fixture-v1' };
      const app = createApp(deps);
      async function request(path: string, body?: unknown, session = owner) {
        const headers = new Headers({
          cookie: `better-auth.session_token=${session.token}`,
          'x-csrf-token': session.csrfToken,
          'idempotency-key': randomUUID(),
        });
        if (body !== undefined) headers.set('content-type', 'application/json');
        const response = await app.handle(
          new Request(`http://localhost${path}`, {
            method: body === undefined ? 'GET' : 'POST',
            headers,
            body: JSON.stringify(body),
          }),
        );
        const payload = (await response.json()) as {
          data: { echo_text: string; task_id: string; items: Array<{ id: string }> };
        };
        return { status: response.status, payload };
      }

      const historyBot = randomUUID();
      const normalBot = randomUUID();
      const historyId = randomUUID();
      const normalId = randomUUID();
      await pool.query(
        'INSERT INTO personal_bots(id,owner_id,config) VALUES($1,$3,$4),($2,$3,$4)',
        [historyBot, normalBot, ownerId, config],
      );
      await pool.query(
        `INSERT INTO conversations(id,owner_id,bot_id,status)
        VALUES($1,$3,$4,'closed'),($2,$3,$5,'open')`,
        [historyId, normalId, ownerId, historyBot, normalBot],
      );
      const pending = await seedApproval(pool, { ownerId });
      const consumed = await seedApproval(pool, { ownerId });
      await pool.query('UPDATE approvals SET conversation_id=$1 WHERE id=ANY($2::uuid[])', [
        historyId,
        [pending.id, consumed.id],
      ]);
      const consumedPath = `/api/v1/approvals/${consumed.id}`;
      const approvalDetail = await request(consumedPath);
      expect(approvalDetail.status).toBe(200);
      const consumedBody = {
        presentation_hash: consumed.presentationHash,
        seen_content: approvalDetail.payload.data.echo_text,
        idempotency_key: randomUUID(),
      };
      const original = await request(`${consumedPath}/actions/confirm`, consumedBody);
      expect(original.status).toBe(200);
      await pool.query('INSERT INTO legacy_history_bots(owner_id,bot_id) VALUES($1,$2)', [
        ownerId,
        historyBot,
      ]);

      const legacyRun = randomUUID();
      const normalRun = randomUUID();
      const attemptId = randomUUID();
      const eventId = randomUUID();
      const insertRun = async (id: string, conversationId: string, attempt: string) => {
        await pool.query(
          `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,status,
                                  budget_max_iterations,budget_max_tokens,execution,frozen_context)
           VALUES($1,$2,$3,'history/test','chat','running',10,8000,'harness',
                  '{"execution_lifecycle":"server-owned","execution_profile":"compact-memory/1","authorization_revision":"delegation/1"}')`,
          [id, ownerId, conversationId],
        );
        await insertAttempt(pool, { attemptId: attempt, ownerId, runId: id, attemptNo: 1 });
      };
      await insertRun(legacyRun, historyId, attemptId);
      await pool.query(
        `INSERT INTO messages(id,owner_id,conversation_id,role,content)
         VALUES(gen_random_uuid(),$1,$2,'user','Archived input')`,
        [ownerId, historyId],
      );
      await pool.query(
        `INSERT INTO agent_event_inbox(id,owner_id,conversation_id,source,source_key,payload_hash)
         VALUES($1,$2,$3,'followup',$4,$5)`,
        [eventId, ownerId, historyId, randomUUID(), 'a'.repeat(64)],
      );

      const historyPath = `${conversations}/${historyId}`;
      const runPath = `${historyPath}/runs/${legacyRun}`;
      const listPath = `${bots}/${historyBot}/conversations`;
      for (const format of ['', '?format=avatars-v1']) {
        const list = await request(`${bots}${format}`);
        expect(list.status).toBe(200);
        expect(list.payload.data.items).toContainEqual(
          expect.objectContaining({ id: historyBot, read_only: true }),
        );
        expect(list.payload.data.items.find((item) => item.id === normalBot)).not.toHaveProperty(
          'read_only',
        );
        expect((await request(`${bots}/${historyBot}${format}`)).payload.data).toMatchObject({
          read_only: true,
        });
      }
      expect((await request(listPath)).payload.data.items).toContainEqual(
        expect.objectContaining({ conversation_id: historyId }),
      );
      expect((await request(historyPath)).payload.data).toMatchObject({
        read_only: true,
        status: 'closed',
      });
      expect((await request(`${conversations}/${normalId}`)).payload.data).not.toHaveProperty(
        'read_only',
      );
      expect((await request(historyPath, undefined, foreign)).status).toBe(403);
      expect((await request(`${bots}/${historyBot}`, undefined, foreign)).status).toBe(404);
      expect((await request(`${historyPath}/messages`)).payload.data.items).toContainEqual(
        expect.objectContaining({ content: 'Archived input' }),
      );
      expect((await request(runPath)).payload.data).toMatchObject({
        run_id: legacyRun,
        status: 'running',
        can_pause: false,
        can_resume: false,
      });

      const pendingPath = `/api/v1/approvals/${pending.id}/actions`;
      for (const [path, body] of [
        [listPath, {}],
        [`${bots}/${historyBot}`, { ...config, revision: 1 }],
        [`${conversations}/messages`, { conversation_id: historyId, raw_text: 'new input' }],
        [`${historyPath}/actions/compact`, {}],
        [`${runPath}/actions/compact`, {}],
        [`${runPath}/actions/cancel`, { idempotency_key: randomUUID() }],
        [`${runPath}/actions/pause`, { reason: 'user', purpose: 'none' }],
        [`${runPath}/actions/continue`, { pause_id: randomUUID() }],
        [
          `${runPath}/actions/resume`,
          { checkpoint_id: randomUUID(), idempotency_key: randomUUID() },
        ],
        [`${pendingPath}/confirm`, { ...consumedBody, idempotency_key: randomUUID() }],
        [`${pendingPath}/reject`, { idempotency_key: randomUUID() }],
        [
          `${pendingPath}/revise`,
          {
            raw_text: 'Set a reminder',
            confirmed_timezone: 'Asia/Shanghai',
            idempotency_key: randomUUID(),
          },
        ],
      ] as const) {
        expect(await request(path, body)).toMatchObject({
          status: 409,
          payload: { error: { code: 'STATE_CONFLICT', message: 'Legacy history is read-only' } },
        });
      }
      const replay = await request(`${consumedPath}/actions/confirm`, consumedBody);
      expect(replay).toMatchObject({
        status: 200,
        payload: { data: { task_id: original.payload.data.task_id, duplicate: true } },
      });
      expect(
        (await pool.query('SELECT id FROM tasks WHERE source_approval_id=$1', [pending.id]))
          .rowCount,
      ).toBe(0);
      expect(
        (
          await pool.query('SELECT 1 FROM approval_revision_requests WHERE target_approval_id=$1', [
            pending.id,
          ])
        ).rowCount,
      ).toBe(0);
      const binding = { ownerId, conversationId: historyId, runId: legacyRun, attemptId };
      for (const lock of [lockToolRunBinding, lockToolEffectAcceptanceBinding]) {
        await expect(
          withTransaction(pool, (client) => lock(client, binding)),
        ).rejects.toMatchObject({
          errorCode: 'STATE_CONFLICT',
          message: 'Legacy history is read-only',
        });
      }
      expect((await request(`${bots}/${normalBot}/conversations`, {})).status).toBe(200);
      expect(await listDueFollowupEvents(pool, 16)).not.toContain(eventId);
      const timeContext = loadTimeContext('fixture-v1');
      expect(await admitDueFollowup({ pool, timeContext }, eventId)).toEqual({ kind: 'rejected' });
      expect(
        (
          await pool.query('SELECT run_id,rejected_at FROM agent_event_inbox WHERE id=$1', [
            eventId,
          ])
        ).rows,
      ).toEqual([{ run_id: null, rejected_at: null }]);

      await insertRun(normalRun, normalId, randomUUID());
      const driver = createRunDriver(pool);
      try {
        // Ordinary orphan recovery proves the scanner actually ran against this schema.
        const deadline = Date.now() + 3000;
        let statuses: Record<string, string>;
        do {
          const { rows } = await pool.query<{ id: string; status: string }>(
            'SELECT id,status FROM agent_runs WHERE id=ANY($1::uuid[])',
            [[legacyRun, normalRun]],
          );
          statuses = Object.fromEntries(rows.map(({ id, status }) => [id, status]));
          if (statuses[normalRun] === 'failed') break;
          await delay(20);
        } while (Date.now() < deadline);
        expect(statuses).toEqual({ [legacyRun]: 'running', [normalRun]: 'failed' });
      } finally {
        await driver.shutdown();
      }
    } finally {
      await database.close();
    }
  });
});
