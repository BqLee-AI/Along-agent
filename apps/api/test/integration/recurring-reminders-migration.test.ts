import { describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Pool, PoolClient } from 'pg';
import { createIsolatedSchemaDatabase } from '../helpers/pg.js';

const databaseUrl = process.env.DATABASE_URL;
const maybe = databaseUrl ? describe : describe.skip;
const migrations = new URL('../../../../infra/migrations/', import.meta.url);
const rule = {
  start_local_date: '2027-01-01',
  time: '09:00',
  timezone_id: 'UTC',
  frequency: 'daily',
  fold: 'ask',
};
const slot = '2027-01-01 09:00:00';

async function owner(db: Pool | PoolClient) {
  const id = randomUUID();
  await db.query(
    "INSERT INTO users(id,auth_email,display_name,timezone_id) VALUES($1,$2,'fixture','UTC')",
    [id, `${id}@along.test`],
  );
  return id;
}
async function series(db: Pool | PoolClient, ownerId: string) {
  const id = randomUUID();
  await db.query(
    "INSERT INTO recurring_reminder_series(id,owner_id,revision,note,rule,state) VALUES($1,$2,1,'note',$3,'active')",
    [id, ownerId, rule],
  );
  return id;
}
async function task(
  db: Pool | PoolClient,
  ownerId: string,
  seriesId: string | null,
  revision: number | null = 1,
  key: string | null = '1:slot:1',
  predecessor: string | null = null,
  approval: string | null = null,
) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO tasks(id,owner_id,series_id,series_revision,series_slot_key,recreated_from_task_id,source_approval_id,fire_at_utc,wall_time,timezone_id,fold,resolved_utc_offset_seconds,tzdb_version,original_note)
    VALUES($1,$2,$3,$4,$5,$6,$7,'2027-01-01T09:00:00Z',$8,'UTC',0,0,'fixture-v1','note')`,
    [id, ownerId, seriesId, revision, key, predecessor, approval, slot],
  );
  return id;
}
async function exception(db: Pool | PoolClient, ownerId: string, seriesId: string) {
  return db.query(
    "INSERT INTO recurring_reminder_exceptions(owner_id,series_id,series_revision,original_slot_wall_time,kind,status) VALUES($1,$2,1,$3,'skip','settled')",
    [ownerId, seriesId, slot],
  );
}

maybe('0087 recurring reminder database guards (PG16)', () => {
  it('upgrades historical rows unchanged, but freezes identity, time, note and predecessor', async () => {
    const db = await createIsolatedSchemaDatabase(databaseUrl!, { beforeMigration: '0087' });
    try {
      const o = await owner(db.pool);
      const legacy = randomUUID();
      await db.pool.query('ALTER TABLE tasks DISABLE TRIGGER tasks_creation_source_required');
      await db.pool.query(
        `INSERT INTO tasks(id,owner_id,fire_at_utc,wall_time,timezone_id,resolved_utc_offset_seconds,tzdb_version,original_note)
        VALUES($1,$2,'2027-01-01T09:00:00Z',$3,'UTC',0,'fixture-v1','legacy')`,
        [legacy, o, slot],
      );
      await db.pool.query('ALTER TABLE tasks ENABLE TRIGGER tasks_creation_source_required');
      const before = (
        await db.pool.query('SELECT to_jsonb(t) AS data FROM tasks t WHERE id=$1', [legacy])
      ).rows[0].data;
      await db.pool.query(
        await readFile(new URL('0087_recurring_reminders.sql', migrations), 'utf8'),
      );
      expect(
        (
          await db.pool.query(
            "SELECT to_jsonb(t)-ARRAY['series_id','series_revision','series_slot_key'] AS data FROM tasks t WHERE id=$1",
            [legacy],
          )
        ).rows[0].data,
      ).toEqual(before);
      await db.pool.query(
        "UPDATE tasks SET state='scheduled', state_version=2, schedule_receipt='scheduler' WHERE id=$1",
        [legacy],
      );
      expect(
        (
          await db.pool.query(
            'SELECT state,state_version,schedule_receipt FROM tasks WHERE id=$1',
            [legacy],
          )
        ).rows[0],
      ).toEqual({ state: 'scheduled', state_version: 2, schedule_receipt: 'scheduler' });
      const s = await series(db.pool, o);
      const id = await task(db.pool, o, s);
      await expect(
        db.pool.query('UPDATE tasks SET series_id=NULL WHERE id=$1', [id]),
      ).rejects.toMatchObject({ code: '23514', constraint: 'tasks_source_xor_check' });
      await expect(
        db.pool.query('UPDATE tasks SET series_id=$2 WHERE id=$1', [legacy, s]),
      ).rejects.toMatchObject({ code: '23514' });
      for (const mutation of [
        `owner_id='${randomUUID()}'`,
        `id='${randomUUID()}'`,
        `source_approval_id='${randomUUID()}',series_id=NULL,series_revision=NULL,series_slot_key=NULL`,
        `series_id='${randomUUID()}'`,
        'series_revision=2',
        "series_slot_key='other'",
        `recreated_from_task_id='${legacy}'`,
        "fire_at_utc='2027-01-02T09:00:00Z'",
        "wall_time='2027-01-02 09:00:00'",
        "timezone_id='Asia/Shanghai'",
        'fold=1',
        'resolved_utc_offset_seconds=3600',
        "tzdb_version='other'",
        "display_version='elapsed/1'",
        "time_basis='{}'",
        "original_note='rewritten'",
        "created_at=now()+interval '1 day'",
      ])
        await expect(
          db.pool.query(`UPDATE tasks SET ${mutation} WHERE id=$1`, [id]),
        ).rejects.toMatchObject({ code: '23514' });
      await expect(
        db.pool.query("UPDATE tasks SET original_note='new' WHERE id=$1", [legacy]),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(task(db.pool, o, null, null, null)).rejects.toMatchObject({
        code: '23514',
        constraint: 'tasks_source_xor_check',
      });
      await expect(task(db.pool, o, s, null, 'other')).rejects.toMatchObject({ code: '23514' });
      await expect(task(db.pool, o, s, 1, null)).rejects.toMatchObject({ code: '23514' });
      await expect(task(db.pool, o, s, 1, 'other', null, randomUUID())).rejects.toMatchObject({
        code: '23514',
        constraint: 'tasks_source_xor_check',
      });
    } finally {
      await db.close();
    }
  }, 30_000);

  it('enforces one slot generation and successor across competing transactions and keeps events append-only', async () => {
    // The helper excludes its upper bound; exercise the schema immediately after 0087.
    const db = await createIsolatedSchemaDatabase(databaseUrl!, { beforeMigration: '0088' });
    try {
      const o = await owner(db.pool),
        s = await series(db.pool, o);
      const a = await db.pool.connect(),
        b = await db.pool.connect();
      try {
        await a.query('BEGIN');
        const original = await task(a, o, s);
        await b.query('BEGIN');
        const competing = task(b, o, s).then(
          () => null,
          (error: unknown) => error,
        );
        const pid = (await a.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
        let blocked = false;
        // Observe PostgreSQL's real lock wait; do not assume a delay establishes contention.
        for (let attempt = 0; attempt < 100 && !blocked; attempt++) {
          blocked = (
            await db.pool.query(
              'SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS blocked',
              [pid],
            )
          ).rows[0].blocked;
          if (!blocked) await Bun.sleep(10);
        }
        await a.query('COMMIT');
        expect(blocked).toBe(true);
        expect(await competing).toMatchObject({ code: '23505' });
        await b.query('ROLLBACK');
        const replacement = await task(a, o, s, 1, '1:slot:2', original);
        await expect(task(b, o, s, 1, '1:slot:3', original)).rejects.toMatchObject({
          code: '23505',
          constraint: 'tasks_recreated_from_task_id_uniq',
        });
        await expect(
          a.query('INSERT INTO tasks SELECT * FROM tasks WHERE id=$1', [original]),
        ).rejects.toMatchObject({ code: '23505' });
        const e = randomUUID();
        await a.query(
          "INSERT INTO task_events(id,owner_id,task_id,state_version,type) VALUES($1,$2,$3,1,'created')",
          [e, o, replacement],
        );
        await expect(
          a.query(
            "INSERT INTO task_events(id,owner_id,task_id,state_version,type) VALUES($1,$2,$3,1,'recurring')",
            [randomUUID(), o, replacement],
          ),
        ).rejects.toMatchObject({ code: '23514' });
        await expect(
          a.query("UPDATE task_events SET evidence_ref='other' WHERE id=$1", [e]),
        ).rejects.toMatchObject({ code: 'P0001' });
        await expect(a.query('DELETE FROM task_events WHERE id=$1', [e])).rejects.toMatchObject({
          code: 'P0001',
        });
      } finally {
        await a.query('ROLLBACK');
        await b.query('ROLLBACK');
        a.release();
        b.release();
      }
    } finally {
      await db.close();
    }
  }, 30_000);

  it('enforces same-owner links and role privileges before and after bootstrap', async () => {
    const db = await createIsolatedSchemaDatabase(databaseUrl!, { beforeMigration: '0087' });
    try {
      const client = await db.pool.connect();
      try {
        await client.query('BEGIN');
        const bootstrap = await readFile(
          new URL('../../../../infra/db/init-roles.sql', import.meta.url),
          'utf8',
        );
        await client.query(bootstrap);
        await client.query(
          (await readFile(new URL('0087_recurring_reminders.sql', migrations), 'utf8'))
            .replace(/^\s*BEGIN;\s*$/m, '')
            .replace(/^\s*COMMIT;\s*$/m, ''),
        );
        const alice = await owner(client),
          bob = await owner(client),
          other = await series(client, bob);
        const otherTask = await task(client, bob, other);
        await exception(client, bob, other);
        await client.query("INSERT INTO recurring_reminder_requests VALUES($1,$2,'{}','{}')", [
          bob,
          randomUUID(),
        ]);
        await client.query('SET LOCAL ROLE along_app');
        await client.query("SELECT set_config('app.current_owner_id',$1,true)", [alice]);
        const own = await series(client, alice),
          ownTask = await task(client, alice, own);
        await exception(client, alice, own);
        const deny = async (sql: string, params: unknown[], code: string) => {
          await client.query('SAVEPOINT deny');
          await expect(client.query(sql, params)).rejects.toMatchObject({ code });
          await client.query('ROLLBACK TO SAVEPOINT deny');
          await client.query('RELEASE SAVEPOINT deny');
        };
        for (const table of [
          'recurring_reminder_series',
          'recurring_reminder_exceptions',
          'recurring_reminder_requests',
        ]) {
          expect(
            (await client.query(`SELECT * FROM ${table} WHERE owner_id=$1`, [bob])).rowCount,
          ).toBe(0);
          await deny(`DELETE FROM ${table} WHERE owner_id=$1`, [alice], '42501');
        }
        await deny(
          "INSERT INTO recurring_reminder_exceptions(owner_id,series_id,series_revision,original_slot_wall_time,kind,status) VALUES($1,$2,1,$3,'skip','settled')",
          [alice, other, '2027-01-02 09:00:00'],
          '23503',
        );
        await deny(
          `INSERT INTO tasks(id,owner_id,series_id,series_revision,series_slot_key,fire_at_utc,wall_time,timezone_id,resolved_utc_offset_seconds,tzdb_version)
          VALUES($1,$2,$3,1,'foreign','2027-01-02T09:00:00Z',$4,'UTC',0,'fixture-v1')`,
          [randomUUID(), alice, other, slot],
          '23503',
        );
        await deny(
          'UPDATE recurring_reminder_exceptions SET predecessor_task_id=$2 WHERE series_id=$1',
          [own, otherTask],
          '23503',
        );
        await deny(
          'UPDATE recurring_reminder_series SET current_task_id=$2 WHERE id=$1',
          [own, otherTask],
          '23503',
        );
        await deny(
          "INSERT INTO recurring_reminder_requests VALUES($1,$2,'{}','{}')",
          [bob, randomUUID()],
          '42501',
        );
        await client.query('RESET ROLE');
        await client.query(bootstrap);
        await client.query('SET LOCAL ROLE along_app');
        await deny('DELETE FROM recurring_reminder_series WHERE id=$1', [own], '42501');
        await client.query('RESET ROLE');
        await client.query('SET LOCAL ROLE along_worker');
        await client.query(
          "UPDATE recurring_reminder_series SET current_task_id=$2, state='active',updated_at=now() WHERE id=$1",
          [own, ownTask],
        );
        expect(
          (
            await client.query(
              "UPDATE recurring_reminder_exceptions SET status='materialized',task_id=$2 WHERE series_id=$1",
              [own, ownTask],
            )
          ).rowCount,
        ).toBe(1);
        await deny(
          "UPDATE recurring_reminder_series SET note='changed' WHERE id=$1",
          [own],
          '42501',
        );
        await deny('DELETE FROM recurring_reminder_series WHERE id=$1', [own], '42501');
        await deny(
          "UPDATE recurring_reminder_exceptions SET kind='restore' WHERE series_id=$1",
          [own],
          '42501',
        );
        await deny(
          "INSERT INTO recurring_reminder_requests VALUES($1,$2,'{}','{}')",
          [alice, randomUUID()],
          '42501',
        );
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    } finally {
      await db.close();
    }
  }, 30_000);
});
