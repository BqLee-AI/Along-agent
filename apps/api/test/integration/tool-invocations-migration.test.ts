import { describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { createIsolatedSchemaDatabase } from '../helpers/pg.js';
import { seedPersonalBot } from '../helpers/bot-conversation.js';
import { databaseUrl, createIntegrationDatabase } from './setup.js';
import {
  executeLocalInvocation,
  reserveInvocation,
} from '../../src/agent/tools/invocations/invocations.js';
import { seedContext } from './tool-invocations-probe.js';

const maybe = databaseUrl ? describe : describe.skip;

async function seedToolCall(pool: Pool) {
  const ownerId = randomUUID(),
    conversationId = randomUUID(),
    runId = randomUUID(),
    attemptId = randomUUID(),
    auditId = randomUUID();
  await pool.query(
    "INSERT INTO users(id,auth_email,display_name,timezone_id) VALUES($1,$2,'fixture','Asia/Shanghai')",
    [ownerId, `${ownerId}@along.test`],
  );
  const botId = await seedPersonalBot(pool, ownerId);
  await pool.query('INSERT INTO conversations(id,owner_id,bot_id) VALUES($1,$2,$3)', [
    conversationId,
    ownerId,
    botId,
  ]);
  await pool.query(
    "INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,budget_max_iterations,budget_max_tokens) VALUES($1,$2,$3,'migration','chat',1,100)",
    [runId, ownerId, conversationId],
  );
  await pool.query('INSERT INTO run_attempts(id,owner_id,run_id,attempt_no) VALUES($1,$2,$3,1)', [
    attemptId,
    ownerId,
    runId,
  ]);
  await pool.query(
    "INSERT INTO tool_calls(id,owner_id,run_id,attempt_id,tool_id,args_hash,decision) VALUES($1,$2,$3,$4,'get_user_prefs',$5,'allow')",
    [auditId, ownerId, runId, attemptId, 'a'.repeat(64)],
  );
  return { ownerId, runId, attemptId, auditId };
}

maybe('durable tool invocations and append-only tool_calls guards', () => {
  it('allows repeated args_hash audit rows and rejects UPDATE/DELETE on tool_calls', async () => {
    const database = await createIsolatedSchemaDatabase(databaseUrl!, { applyMigrations: true });
    try {
      const seeded = await seedToolCall(database.pool);
      await database.pool.query(
        "INSERT INTO tool_calls(id,owner_id,run_id,attempt_id,tool_id,args_hash,decision) VALUES($1,$2,$3,$4,'get_user_prefs',$5,'allow')",
        [randomUUID(), seeded.ownerId, seeded.runId, seeded.attemptId, 'a'.repeat(64)],
      );
      await expect(
        database.pool.query("UPDATE tool_calls SET decision='deny' WHERE id=$1", [seeded.auditId]),
      ).rejects.toMatchObject({ code: 'P0001' });
      await expect(
        database.pool.query('DELETE FROM tool_calls WHERE id=$1', [seeded.auditId]),
      ).rejects.toMatchObject({ code: 'P0001' });
    } finally {
      await database.close();
    }
  });

  it('preserves accepted invocation results and correlated audit in the current schema', async () => {
    const database = await createIntegrationDatabase();
    try {
      const original = await seedContext(database.pool);
      const ctx = { ...original, allowlist: ['get_user_prefs'] };
      const input = { toolId: 'get_user_prefs', args: {} };
      const { invocationId } = await reserveInvocation(database.pool, ctx, {
        ...input,
        callKey: 'completed',
        executionKind: 'read_only',
      });
      const outcome = await executeLocalInvocation(
        database.pool,
        ctx,
        { ...input, invocationId },
        async (client) => {
          const read = await client.query<{ timezone_id: string | null }>(
            'SELECT timezone_id FROM users WHERE id=$1',
            [ctx.ownerId],
          );
          return {
            status: 'ok',
            result: {
              kind: 'prefs',
              timezone_id: read.rows[0]?.timezone_id ?? null,
              alias_version: 'v1',
              quiet_hours: null,
              locale: null,
            },
          };
        },
      );
      expect(outcome.status).toBe('ok');
      const accepted = (
        await database.pool.query('SELECT * FROM tool_invocations WHERE invocation_id=$1', [
          invocationId,
        ])
      ).rows[0];
      expect(accepted).toMatchObject({ state: 'completed', outcome_kind: 'success' });
    } finally {
      await database.close();
    }
  });
});
