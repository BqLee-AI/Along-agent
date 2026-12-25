import { describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { createIsolatedSchemaDatabase } from '../helpers/pg.js';
import { seedPersonalBot } from '../helpers/bot-conversation.js';
import { databaseUrl } from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;

async function seedRunAndCheckpoint(pool: Pool) {
  const ownerId = randomUUID(),
    conversationId = randomUUID(),
    runId = randomUUID(),
    attemptId = randomUUID(),
    checkpointId = randomUUID();
  await pool.query('INSERT INTO users(id,auth_email) VALUES($1,$2)', [
    ownerId,
    `${ownerId}@along.test`,
  ]);
  const botId = await seedPersonalBot(pool, ownerId);
  await pool.query('INSERT INTO conversations(id,owner_id,bot_id) VALUES($1,$2,$3)', [
    conversationId,
    ownerId,
    botId,
  ]);
  await pool.query(
    `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,status,budget_max_iterations,budget_max_tokens)
    VALUES($1,$2,$3,'assistant/r1','chat','done',10,8000)`,
    [runId, ownerId, conversationId],
  );
  await pool.query(
    "INSERT INTO run_attempts(id,owner_id,run_id,attempt_no,status) VALUES($1,$2,$3,1,'done')",
    [attemptId, ownerId, runId],
  );
  await pool.query(
    `INSERT INTO run_checkpoints(id,owner_id,attempt_id,seq,kind,payload,stream_protocol_version)
    VALUES($1,$2,$3,1,'thread.completed',$4::jsonb,'thread/v1')`,
    [
      checkpointId,
      ownerId,
      attemptId,
      JSON.stringify({
        type: 'thread.completed',
        payload: { conversation_id: conversationId, run_id: runId, approval_id: null },
        request_id: randomUUID(),
      }),
    ],
  );
  return { ownerId, conversationId, runId, attemptId, checkpointId };
}

maybe('harness authority append-only and frozen runtime guards', () => {
  it('forbids mutating frozen agent_runs execution authority and mutating/deleting run_checkpoints', async () => {
    const database = await createIsolatedSchemaDatabase(databaseUrl!, { applyMigrations: true });
    try {
      const seeded = await seedRunAndCheckpoint(database.pool);
      await expect(
        database.pool.query("UPDATE agent_runs SET execution='harness' WHERE id=$1", [
          seeded.runId,
        ]),
      ).rejects.toMatchObject({ code: 'P0001' });
      await expect(
        database.pool.query('DELETE FROM run_checkpoints WHERE id=$1', [seeded.checkpointId]),
      ).rejects.toMatchObject({ code: 'P0001' });
      await expect(
        database.pool.query("UPDATE run_checkpoints SET payload='{}' WHERE id=$1", [
          seeded.checkpointId,
        ]),
      ).rejects.toMatchObject({ code: 'P0001' });
    } finally {
      await database.close();
    }
  });
});
