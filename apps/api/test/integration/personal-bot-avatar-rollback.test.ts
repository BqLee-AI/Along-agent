import { describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { LegacyPersonalBotListSchema } from '../../src/features/bots/schemas.js';
import { databaseUrl } from './setup.js';

const root = new URL('../../../../', import.meta.url);
const migrations = new URL('infra/migrations/', root);
const ops = new URL('docs/api/conversations/', root);
const avatar = 'data:image/jpeg;base64,/9j/2Q==';
const config = {
  name: 'Before rollback',
  introduction: '',
  role: '',
  instructions: '',
  model_selection: null,
  tool_ids: [],
  workspace_ids: [],
};
const maybe = databaseUrl ? describe : describe.skip;

maybe('0048 avatar physical rollback', () => {
  it('admits only 0048, restores the 0046 layout, then merges both avatars after upgrading', async () => {
    const schema = `integration_${randomUUID().replaceAll('-', '')}`;
    const pool = new Pool({ connectionString: databaseUrl, max: 1 });
    const client = await pool.connect();
    try {
      await client.query(`CREATE SCHEMA "${schema}"`);
      await client.query(`SET search_path TO "${schema}", pg_catalog`);
      for (const name of (await readdir(migrations))
        .filter((name) => /^\d{4}_.+\.sql$/.test(name) && name.slice(0, 4) <= '0046')
        .sort()) {
        await client.query(await readFile(new URL(name, migrations), 'utf8'));
      }
      const botConstraint = `
        SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
        WHERE conrelid = 'personal_bots'::regclass AND conname = 'personal_bot_config_shape'`;
      const legacyConstraint = (await client.query(botConstraint)).rows;
      const ledger = () => client.query('SELECT max(version) AS latest FROM schema_migrations');
      const upgrade = async () => {
        for (const name of ['0047_personal_bot_avatars.sql', '0048_account_avatars.sql']) {
          await client.query(await readFile(new URL(name, migrations), 'utf8'));
        }
      };
      const prepare = await readFile(new URL('bot-avatar-rollback-prepare.sql', ops), 'utf8');
      const restore = await readFile(new URL('bot-avatar-rollback-restore.sql', ops), 'utf8');
      await upgrade();
      const ownerId = randomUUID();
      const botId = randomUUID();
      const deletedBotId = randomUUID();
      await client.query('INSERT INTO users(id, auth_email, avatar) VALUES($1, $2, $3)', [
        ownerId,
        `${ownerId}@along.test`,
        avatar,
      ]);
      await client.query(
        'INSERT INTO personal_bots(id, owner_id, config) VALUES($1,$3,$4),($2,$3,$4)',
        [botId, deletedBotId, ownerId, { ...config, avatar }],
      );
      await client.query("INSERT INTO schema_migrations(version) VALUES ('0049')");
      await expect(client.query(prepare)).rejects.toThrow(
        'avatar rollback requires the exact 0048',
      );
      await client.query('ROLLBACK');
      expect((await ledger()).rows).toEqual([{ latest: '0049' }]);
      const untouched = await client.query('SELECT avatar FROM users WHERE id=$1', [ownerId]);
      expect(untouched.rows).toEqual([{ avatar }]);
      await client.query("DELETE FROM schema_migrations WHERE version='0049'");

      await client.query(prepare);
      expect((await ledger()).rows).toEqual([{ latest: '0046' }]);
      expect((await client.query(botConstraint)).rows).toEqual(legacyConstraint);
      const avatarColumns = await client.query(`
        SELECT attname FROM pg_attribute
        WHERE attrelid = 'users'::regclass AND attname='avatar' AND NOT attisdropped`);
      expect(avatarColumns.rows).toEqual([]);
      const rows = await client.query(
        'SELECT id, revision, config FROM personal_bots WHERE owner_id=$1 ORDER BY id',
        [ownerId],
      );
      const old = LegacyPersonalBotListSchema.parse({ items: rows.rows }).items.find(
        (item) => item.id === botId,
      );
      expect(old).toEqual({ id: botId, revision: 2, config });
      await expect(
        client.query('UPDATE personal_bots SET config=$2 WHERE id=$1', [
          botId,
          { ...config, avatar },
        ]),
      ).rejects.toMatchObject({ constraint: 'personal_bot_config_shape' });

      const changed = { ...config, name: 'Edited by 0046', tool_ids: ['list_tasks'] };
      await client.query('UPDATE personal_bots SET config=$2, revision=revision+1 WHERE id=$1', [
        botId,
        changed,
      ]);
      await client.query('DELETE FROM personal_bots WHERE id=$1', [deletedBotId]);
      await client.query(
        "UPDATE users SET display_name='Edited account', status='disabled' WHERE id=$1",
        [ownerId],
      );
      await expect(client.query(restore)).rejects.toThrow('avatar restore requires the exact 0048');
      await client.query('ROLLBACK');

      await upgrade();
      await client.query("INSERT INTO schema_migrations(version) VALUES ('0049')");
      await expect(client.query(restore)).rejects.toThrow('avatar restore requires the exact 0048');
      await client.query('ROLLBACK');
      await client.query("DELETE FROM schema_migrations WHERE version='0049'");

      await client.query('UPDATE users SET avatar=$2 WHERE id=$1', [ownerId, avatar]);
      await expect(client.query(restore)).rejects.toThrow(
        'refusing to overwrite an existing account avatar',
      );
      await client.query('ROLLBACK');
      await client.query('UPDATE users SET avatar=NULL WHERE id=$1', [ownerId]);
      await client.query(restore);
      expect((await ledger()).rows).toEqual([{ latest: '0048' }]);
      const bots = await client.query(
        'SELECT id, revision, config FROM personal_bots WHERE owner_id=$1',
        [ownerId],
      );
      expect(bots.rows).toEqual([{ id: botId, revision: 4, config: { ...changed, avatar } }]);
      const accounts = await client.query(
        'SELECT display_name, status, avatar FROM users WHERE id=$1',
        [ownerId],
      );
      expect(accounts.rows).toEqual([
        { display_name: 'Edited account', status: 'disabled', avatar },
      ]);
      const deletedBots = await client.query(
        'SELECT avatar FROM personal_bot_avatar_rollback_archive WHERE bot_id=$1',
        [deletedBotId],
      );
      expect(deletedBots.rows).toEqual([{ avatar }]);
      const archivedAccounts = await client.query(
        'SELECT avatar FROM account_avatar_rollback_archive WHERE user_id=$1',
        [ownerId],
      );
      expect(archivedAccounts.rows).toEqual([{ avatar }]);
    } finally {
      try {
        await client.query('ROLLBACK');
        await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } finally {
        client.release();
        await pool.end();
      }
    }
  });
});
