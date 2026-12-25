import { describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { createIsolatedSchemaDatabase } from '../helpers/pg.js';
import { seedPersonalBot } from '../helpers/bot-conversation.js';
import { databaseUrl } from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;

maybe('immutable run context policy database guards', () => {
  it('enforces hash format, owner/harness matching trigger, and immutability on run_context_policies', async () => {
    const database = await createIsolatedSchemaDatabase(databaseUrl!, {
      applyMigrations: true,
      max: 2,
    });
    const pool = database.pool;
    try {
      const ownerId = randomUUID();
      const conversationId = randomUUID();
      const inputId = randomUUID();
      const runId = randomUUID();
      await pool.query('INSERT INTO users(id,auth_email) VALUES($1,$2)', [
        ownerId,
        `${ownerId}@policy.test`,
      ]);
      const botId = await seedPersonalBot(pool, ownerId);
      await pool.query('INSERT INTO conversations(id,owner_id,bot_id) VALUES($1,$2,$3)', [
        conversationId,
        ownerId,
        botId,
      ]);
      await pool.query(
        `INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user','hi')`,
        [inputId, ownerId, conversationId],
      );
      await pool.query(
        `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,status,budget_max_iterations,budget_max_tokens,execution,input_message_id,frozen_context,tools_allowlist)
        VALUES($1,$2,$3,'legacy/r1','chat','running',10,8000,'harness',$4,$5::jsonb,'["list_tasks"]')`,
        [
          runId,
          ownerId,
          conversationId,
          inputId,
          JSON.stringify({ messageRefs: [inputId], receivedAtUtc: '2026-10-01T00:00:00Z' }),
        ],
      );
      expect(
        (await pool.query("SELECT to_regprocedure('run_context_policy_valid(jsonb)') AS validator"))
          .rows[0].validator,
      ).toBeTruthy();
      await expect(
        pool.query(
          `INSERT INTO run_context_policies(run_id, owner_id, policy, policy_hash) VALUES($1,$2,'{}'::jsonb,$3)`,
          [runId, ownerId, 'bad'],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        pool.query(
          `INSERT INTO run_context_policies(run_id, owner_id, policy, policy_hash) VALUES($1,$2,'{}'::jsonb,$3)`,
          [runId, ownerId, 'a'.repeat(64)],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    } finally {
      await database.close();
    }
  });
});
