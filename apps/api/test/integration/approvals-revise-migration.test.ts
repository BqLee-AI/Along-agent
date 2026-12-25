import { describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { createIntegrationDatabase, databaseUrl, seedApproval } from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;

maybe('approval revision request database constraints', () => {
  it('enforces hash format, non-self successor, foreign keys, uniqueness, and RESTRICT deletes', async () => {
    const database = await createIntegrationDatabase();
    const pool = database.pool;
    try {
      const old = await seedApproval(pool, {});
      const next = await seedApproval(pool, { ownerId: old.ownerId });
      const insert = `INSERT INTO approval_revision_requests(owner_id,idempotency_key,target_approval_id,request_hash,successor_approval_id) VALUES($1,$2,$3,$4,$5)`;
      await expect(
        pool.query(insert, [old.ownerId, randomUUID(), old.id, 'INVALID', null]),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        pool.query(insert, [old.ownerId, randomUUID(), old.id, 'a'.repeat(64), old.id]),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        pool.query(insert, [old.ownerId, randomUUID(), randomUUID(), 'a'.repeat(64), null]),
      ).rejects.toMatchObject({ code: '23503' });
      const key = randomUUID();
      await pool.query(insert, [old.ownerId, key, old.id, 'a'.repeat(64), next.id]);
      await expect(
        pool.query(insert, [old.ownerId, key, next.id, 'b'.repeat(64), null]),
      ).rejects.toMatchObject({ code: '23505' });
      await expect(
        pool.query(insert, [old.ownerId, randomUUID(), old.id, 'b'.repeat(64), next.id]),
      ).rejects.toMatchObject({ code: '23505' });
      await expect(pool.query('DELETE FROM approvals WHERE id=$1', [old.id])).rejects.toMatchObject(
        { code: '23503' },
      );
      await expect(
        pool.query('DELETE FROM approvals WHERE id=$1', [next.id]),
      ).rejects.toMatchObject({ code: '23503' });
    } finally {
      await database.close();
    }
  });
});
