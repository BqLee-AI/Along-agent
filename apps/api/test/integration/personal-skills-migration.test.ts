import { describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createIsolatedSchemaDatabase } from '../helpers/pg.js';

const databaseUrl = process.env.DATABASE_URL;
const maybe = databaseUrl ? describe : describe.skip;
const migration = new URL(
  '../../../../infra/migrations/0091_personal_skill_allowed_tools.sql',
  import.meta.url,
);
const bootstrap = new URL('../../../../infra/db/init-roles.sql', import.meta.url);

maybe('0091 immutable skill declarations (PG16)', () => {
  it('preserves historical revisions and narrows effective privileges across bootstrap', async () => {
    const db = await createIsolatedSchemaDatabase(databaseUrl!, { beforeMigration: '0091' });
    try {
      const client = await db.pool.connect();
      try {
        await client.query('BEGIN');
        // Roll back cluster role creation and grants as well as local test facts.
        const init = await readFile(bootstrap, 'utf8');
        await client.query(init);
        const skill = randomUUID();
        const owner = randomUUID();
        await client.query('INSERT INTO personal_skills(id,owner_id) VALUES($1,$2)', [
          skill,
          owner,
        ]);
        await client.query(
          "INSERT INTO personal_skill_revisions(skill_id,revision,name,description,body) VALUES($1,1,'legacy','description','original')",
          [skill],
        );
        const assertPrivileges = async () => {
          const { rows } =
            await client.query(`SELECT role, privilege, has_table_privilege(role,'personal_skill_revisions',privilege) AS granted
            FROM unnest(ARRAY['along_app','along_worker']) AS role
            CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) AS privilege
            ORDER BY role, privilege`);
          expect(
            rows.filter((row) => row.granted).map(({ role, privilege }) => [role, privilege]),
          ).toEqual([
            ['along_app', 'INSERT'],
            ['along_app', 'SELECT'],
            ['along_worker', 'SELECT'],
          ]);
        };
        // Before migration the original schema has no declaration column.
        await client.query(
          (await readFile(migration, 'utf8'))
            .replace(/^\s*BEGIN;\s*$/m, '')
            .replace(/^\s*COMMIT;\s*$/m, ''),
        );
        expect(
          (
            await client.query(
              'SELECT revision,body,allowed_tools FROM personal_skill_revisions WHERE skill_id=$1',
              [skill],
            )
          ).rows,
        ).toEqual([{ revision: 1, body: 'original', allowed_tools: null }]);
        await assertPrivileges();
        await client.query(init);
        await assertPrivileges();
        await client.query(init);
        await assertPrivileges();
        await client.query('SET LOCAL ROLE along_app');
        await client.query("SELECT set_config('app.current_owner_id',$1,true)", [owner]);
        await client.query(
          "INSERT INTO personal_skill_revisions(skill_id,revision,name,description,body,allowed_tools) VALUES($1,2,'legacy','description','new',ARRAY['search'])",
          [skill],
        );
        expect(
          (
            await client.query(
              'SELECT revision,allowed_tools FROM personal_skill_revisions WHERE skill_id=$1 ORDER BY revision',
              [skill],
            )
          ).rows,
        ).toEqual([
          { revision: 1, allowed_tools: null },
          { revision: 2, allowed_tools: ['search'] },
        ]);
        await client.query('SAVEPOINT app_denied');
        await expect(
          client.query('UPDATE personal_skill_revisions SET allowed_tools=NULL WHERE skill_id=$1', [
            skill,
          ]),
        ).rejects.toMatchObject({ code: '42501' });
        await client.query('ROLLBACK TO SAVEPOINT app_denied');
        await client.query('RESET ROLE');
        await client.query('SET LOCAL ROLE along_worker');
        expect(
          (
            await client.query(
              'SELECT revision FROM personal_skill_revisions WHERE skill_id=$1 ORDER BY revision',
              [skill],
            )
          ).rows,
        ).toEqual([{ revision: 1 }, { revision: 2 }]);
        await client.query('SAVEPOINT worker_denied');
        await expect(
          client.query(
            "INSERT INTO personal_skill_revisions(skill_id,revision,name,description,body) VALUES($1,3,'legacy','desc','body')",
            [skill],
          ),
        ).rejects.toMatchObject({ code: '42501' });
        await client.query('ROLLBACK TO SAVEPOINT worker_denied');
        await client.query('RESET ROLE');
        for (const statement of [
          'UPDATE personal_skill_revisions SET allowed_tools=NULL WHERE skill_id=$1',
          'DELETE FROM personal_skill_revisions WHERE skill_id=$1',
        ]) {
          await client.query('SAVEPOINT immutable');
          await expect(client.query(statement, [skill])).rejects.toMatchObject({ code: 'P0001' });
          await client.query('ROLLBACK TO SAVEPOINT immutable');
        }
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    } finally {
      await db.close();
    }
  }, 90_000);
});
