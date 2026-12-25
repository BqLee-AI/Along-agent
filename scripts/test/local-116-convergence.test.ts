import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { deployment, sql } from './fixtures/deployment-database.js';
import { isolatedAtRepoVersion, isolatedFromMigrationPrefix } from './fixtures/history-template.js';
import { copyMigrationsThrough } from './fixtures/migrations.js';

const connectionString = process.env.DATABASE_URL;
const databaseTests = connectionString ? describe : describe.skip;
const migrations = new URL('../../infra/migrations/', import.meta.url);
const elapsedFixture = new URL('./fixtures/0024_tasks_elapsed_basis.sql', import.meta.url);

databaseTests('0024 history convergence against isolated PostgreSQL 16', () => {
  const admin = new pg.Pool({ connectionString, max: 1 });
  let baseDirectory: string;
  let preBotDirectory: string;

  beforeAll(async () => {
    expect(
      (await admin.query("SELECT current_setting('server_version_num')::int / 10000 AS major"))
        .rows[0].major,
    ).toBe(16);
    baseDirectory = await mkdtemp(join(tmpdir(), 'convergence-0023-'));
    for (const name of (await readdir(migrations)).filter(
      (name) => name.endsWith('.sql') && name.slice(0, 4) <= '0023',
    )) {
      await copyFile(new URL(name, migrations), join(baseDirectory, name));
    }
    preBotDirectory = await mkdtemp(join(tmpdir(), 'convergence-0041-'));
    await copyMigrationsThrough(preBotDirectory, '0041');
  });
  afterAll(async () => {
    await admin.end();
    if (baseDirectory) await rm(baseDirectory, { recursive: true, force: true });
    if (preBotDirectory) await rm(preBotDirectory, { recursive: true, force: true });
  });

  async function isolated(action: (url: string) => Promise<void>) {
    const name = `convergence_${randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE DATABASE "${name}"`);
    const url = new URL(connectionString!);
    url.pathname = `/${name}`;
    url.search = '';
    try {
      await action(url.toString());
    } finally {
      await admin.query(`DROP DATABASE "${name}"`);
    }
  }

  async function isolatedAt0023(action: (url: string) => Promise<void>) {
    await isolatedFromMigrationPrefix(
      connectionString!,
      {
        migrationsDirectory: baseDirectory,
        expectedVersion: '0023',
        databasePrefix: 'convergence',
      },
      action,
    );
  }

  type History = 'main' | 'legacy';
  async function historical(url: string, history: History, ending: '\n' | '\r\n' = '\n') {
    const administrator = randomUUID();
    const ordinary = randomUUID();
    const approval = randomUUID();
    const task = randomUUID();
    await sql(url, async (client) => {
      for (const id of [administrator, ordinary]) {
        await client.query(
          "INSERT INTO users(id,auth_email,display_name,status) VALUES($1,$2,'historical user','active')",
          [id, `${id}@local.invalid`],
        );
        await client.query(
          'INSERT INTO auth_accounts(user_id,account_id,password_hash) VALUES($1::uuid,$1::uuid::text,$2)',
          [id, `${'a'.repeat(32)}:${'b'.repeat(128)}`],
        );
      }
      await client.query('INSERT INTO installation_admin(user_id) VALUES($1)', [administrator]);
      await client.query(
        "INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,'historical-session-hash',now()+interval '7 days')",
        [ordinary],
      );
      await client.query(
        `INSERT INTO approvals(id,owner_id,original_text,fire_at_utc,wall_time,timezone_id,resolved_utc_offset_seconds,tzdb_version,presentation_hash,presentation_version,expires_at)
        VALUES($1,$2,'pending historical approval','2030-11-03T01:20:00Z','2030-11-03 09:20','Asia/Shanghai',28800,'frozen-tzdb','original-presentation-hash','v1',now()+interval '7 days')`,
        [approval, ordinary],
      );
      await client.query(
        `INSERT INTO tasks(id,owner_id,source_approval_id,fire_at_utc,wall_time,timezone_id,resolved_utc_offset_seconds,tzdb_version,original_note)
        VALUES($1,$2,$3,'2030-11-03T01:20:00Z','2030-11-03 09:20','Asia/Shanghai',28800,'frozen-tzdb','original task')`,
        [task, ordinary, approval],
      );
      const source =
        history === 'main' ? new URL('0024_invited_accounts.sql', migrations) : elapsedFixture;
      await client.query(
        (await readFile(source, 'utf8')).replaceAll('\r\n', '\n').replaceAll('\n', ending),
      );
      if (history === 'legacy') {
        await client.query(
          (await readFile(new URL('0025_approval_utc_cancellation.sql', migrations), 'utf8'))
            .replaceAll('\r\n', '\n')
            .replaceAll('\n', ending),
        );
        const conversation = randomUUID(),
          invocation = randomUUID(),
          message = randomUUID();
        await client.query('INSERT INTO conversations(id,owner_id) VALUES($1,$2)', [
          conversation,
          ordinary,
        ]);
        await client.query(
          "INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user','remind me')",
          [message, ordinary, conversation],
        );
        await client.query(
          `INSERT INTO tool_invocations(invocation_id,owner_id,conversation_id,run_id,call_key,first_attempt_id,first_request_id,tool_id,args_hash,args_bytes,execution_kind,frozen_context)
          VALUES($1,$2,$3,$4,$5,$6,$7,'create_reminder',$8,2,'local','{}')`,
          [
            invocation,
            ordinary,
            conversation,
            randomUUID(),
            randomUUID(),
            randomUUID(),
            randomUUID(),
            'a'.repeat(64),
          ],
        );
        await client.query(
          `INSERT INTO tasks(id,owner_id,source_invocation_id,fire_at_utc,wall_time,timezone_id,fold,resolved_utc_offset_seconds,tzdb_version,time_basis,display_version)
          VALUES($1,$2,$3,'2030-11-03T01:21:00Z','2030-11-03 01:21:00','UTC',0,0,NULL,$4,'elapsed/1')`,
          [
            randomUUID(),
            ordinary,
            invocation,
            {
              kind: 'elapsed',
              anchor_utc: '2030-11-03T01:20:00Z',
              duration_seconds: 60,
              source_message_id: message,
              revision: 'elapsed/1',
            },
          ],
        );
      }
      // Non-default timestamps make any ledger rewrite observable.
      await client.query(
        "UPDATE schema_migrations SET applied_at='2001-02-03 04:05:06+00'::timestamptz + version::int * interval '1 second'",
      );
    });
    return { administrator, ordinary, approval, task };
  }

  async function facts(client: pg.Client, history: History) {
    const taskProjection =
      history === 'main'
        ? "to_jsonb(t)-ARRAY['time_basis','display_version','series_id','series_revision','series_slot_key']"
        : 'to_jsonb(t)';
    return (
      await client.query(
        `SELECT jsonb_build_object(
      'ledger',(SELECT jsonb_agg(to_jsonb(m) ORDER BY version) FROM schema_migrations m WHERE version <= $1),
      'users',(SELECT jsonb_agg(to_jsonb(u) - 'avatar' ORDER BY id) FROM users u),
      'credentials',(SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM auth_accounts a),
      'sessions',(SELECT jsonb_agg(to_jsonb(s) ORDER BY id) FROM sessions s),
      'admin',(SELECT jsonb_agg(to_jsonb(i) ORDER BY user_id) FROM installation_admin i),
      'tasks',(SELECT jsonb_agg(${taskProjection} ORDER BY id) FROM tasks t),
      'approvals',(SELECT jsonb_agg(jsonb_build_object('decided_at', null) || to_jsonb(a) ORDER BY id) FROM approvals a)) AS value`,
        [history === 'main' ? '0024' : '0025'],
      )
    ).rows[0].value;
  }

  it('upgrades 0073 to checkout sessions and verifies cumulative row security', async () => {
    await isolatedAtRepoVersion(
      connectionString!,
      '0073',
      async (url) => {
        await sql(url, async (client) => {
          const checkout = new URL('0081_billing_checkout_sessions.sql', migrations);
          await expect(client.query(await readFile(checkout, 'utf8'))).rejects.toThrow(
            '0080 must be applied before 0081',
          );
        });
        await deployment(url, async (db) => {
          expect(await db.classify()).toMatchObject({ kind: 'supported', version: '0073' });
          expect((await db.upgrade()).version).toBe('0098');
          expect((await db.initialize()).version).toBe('0098');
        });
        for (const [drift, restore] of [
          [
            'ALTER TABLE account_subscriptions NO FORCE ROW LEVEL SECURITY',
            'ALTER TABLE account_subscriptions FORCE ROW LEVEL SECURITY',
          ],
          [
            'ALTER TABLE billing_checkout_sessions NO FORCE ROW LEVEL SECURITY',
            'ALTER TABLE billing_checkout_sessions FORCE ROW LEVEL SECURITY',
          ],
          [
            'ALTER POLICY billing_write ON billing_checkout_sessions WITH CHECK (true)',
            "ALTER POLICY billing_write ON billing_checkout_sessions WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid AND current_setting('app.billing_write', true) = 'on')",
          ],
          [
            'ALTER TABLE news_subscriptions NO FORCE ROW LEVEL SECURITY',
            'ALTER TABLE news_subscriptions FORCE ROW LEVEL SECURITY',
          ],
          [
            'ALTER TABLE identity_rate_limits ENABLE ROW LEVEL SECURITY',
            'ALTER TABLE identity_rate_limits DISABLE ROW LEVEL SECURITY',
          ],
          [
            'ALTER TABLE worker_owner_backoffs NO FORCE ROW LEVEL SECURITY',
            'ALTER TABLE worker_owner_backoffs FORCE ROW LEVEL SECURITY',
          ],
          [
            'CREATE POLICY unexpected_audit_read ON security_audit_events FOR SELECT USING (true)',
            'DROP POLICY unexpected_audit_read ON security_audit_events',
          ],
          [
            'ALTER TABLE stored_objects NO FORCE ROW LEVEL SECURITY',
            'ALTER TABLE stored_objects FORCE ROW LEVEL SECURITY',
          ],
          [
            'ALTER TABLE owner_storage_usage DISABLE ROW LEVEL SECURITY',
            'ALTER TABLE owner_storage_usage ENABLE ROW LEVEL SECURITY',
          ],
          [
            'ALTER TABLE cloud_workspaces NO FORCE ROW LEVEL SECURITY',
            'ALTER TABLE cloud_workspaces FORCE ROW LEVEL SECURITY',
          ],
          [
            'ALTER TABLE cloud_workspace_files DISABLE ROW LEVEL SECURITY',
            'ALTER TABLE cloud_workspace_files ENABLE ROW LEVEL SECURITY',
          ],
        ]) {
          await sql(url, (client) => client.query(drift));
          await deployment(url, async (db) => {
            expect(await db.classify()).toMatchObject({
              kind: 'unknown',
              version: '0098',
              reason: 'baseline_row_security_mismatch',
            });
          });
          await sql(url, (client) => client.query(restore));
          await deployment(url, async (db) => {
            expect(await db.classify()).toMatchObject({ kind: 'supported', version: '0098' });
          });
        }
        const lookup = 'FUNCTION resolve_entitlement_override_owner(uuid)';
        await sql(url, (client) => client.query(`GRANT EXECUTE ON ${lookup} TO PUBLIC`));
        await deployment(url, async (db) => {
          expect(await db.classify()).toMatchObject({
            kind: 'unknown',
            version: '0098',
            reason: 'baseline_additional_functions_mismatch',
          });
        });
        await sql(url, (client) => client.query(`REVOKE EXECUTE ON ${lookup} FROM PUBLIC`));
        await sql(url, (client) =>
          client.query(`DROP INDEX billing_checkout_sessions_pending_owner_provider;
            CREATE INDEX billing_checkout_sessions_pending_owner_provider
            ON billing_checkout_sessions (owner_id, provider) WHERE status = 'pending'`),
        );
        await deployment(url, async (db) => {
          expect(await db.classify()).toMatchObject({
            kind: 'unknown',
            version: '0098',
            reason: 'baseline_additional_indexes_mismatch',
          });
        });
      },
      { databasePrefix: 'convergence' },
    );
  }, 90_000);

  it('initializes an empty database at the converged version', async () => {
    await isolated(async (url) => {
      await deployment(url, async (db) => {
        expect((await db.initialize()).version).toBe('0098');
        expect(await db.classify()).toMatchObject({ kind: 'supported', version: '0098' });
      });
      await sql(url, async (client) => {
        expect(
          (await client.query('SELECT count(*) FROM identity_account_admissions')).rows[0].count,
        ).toBe('0');
        expect(
          (
            await client.query(
              "SELECT version FROM schema_migrations WHERE version >= '0024' ORDER BY version",
            )
          ).rows.map((row) => row.version),
        ).toEqual([
          '0024',
          '0025',
          '0026',
          '0027',
          '0028',
          '0029',
          '0030',
          '0031',
          '0032',
          '0033',
          '0034',
          '0035',
          '0036',
          '0037',
          '0038',
          '0039',
          '0040',
          '0041',
          '0042',
          '0043',
          '0044',
          '0045',
          '0046',
          '0047',
          '0048',
          '0049',
          '0050',
          '0051',
          '0052',
          '0053',
          '0054',
          '0055',
          '0056',
          '0057',
          '0058',
          '0059',
          '0060',
          '0061',
          '0062',
          '0063',
          '0064',
          '0065',
          '0066',
          '0067',
          '0068',
          '0069',
          '0070',
          '0071',
          '0072',
          '0073',
          '0074',
          '0075',
          '0076',
          '0077',
          '0078',
          '0079',
          '0080',
          '0081',
          '0082',
          '0083',
          '0084',
          '0085',
          '0086',
          '0087',
          '0088',
          '0089',
          '0090',
          '0091',
          '0092',
          '0093',
          '0094',
          '0095',
          '0096',
          '0097',
          '0098',
        ]);
      });
    });
  }, 90_000);

  it('upgrades 0028 to the current version and rejects a weakened window constraint', async () => {
    await isolatedAtRepoVersion(
      connectionString!,
      '0028',
      async (url) => {
        await deployment(url, async (db) => {
          expect(await db.classify()).toMatchObject({ kind: 'supported', version: '0028' });
          expect((await db.upgrade()).version).toBe('0098');
          expect((await db.initialize()).version).toBe('0098');
        });
        await sql(url, async (client) => {
          await client.query(
            'ALTER TABLE model_provider_models DROP CONSTRAINT model_provider_models_context_window_tokens_check',
          );
        });
        await deployment(url, async (db) => {
          expect(await db.classify()).toMatchObject({ kind: 'unknown' });
        });
      },
      { databasePrefix: 'convergence' },
    );
  }, 90_000);

  it('upgrades provider defaults without losing facts and recognizes schema drift', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'provider-default-0037-'));
    try {
      for (const name of (await readdir(migrations)).filter(
        (name) => name.endsWith('.sql') && name.slice(0, 4) <= '0037',
      )) {
        await copyFile(new URL(name, migrations), join(directory, name));
      }
      await isolatedFromMigrationPrefix(
        connectionString!,
        {
          migrationsDirectory: directory,
          expectedVersion: '0037',
          databasePrefix: 'convergence',
        },
        async (url) => {
          const owner = randomUUID();
          const selected = randomUUID();
          const other = randomUUID();
          const selectedVersion = randomUUID();
          const otherVersion = randomUUID();
          const before = await sql(url, async (client) => {
            await client.query('BEGIN');
            await client.query(
              `INSERT INTO model_providers(id, owner_id, name, current_version_id)
             VALUES ($1, $3, 'selected', $4), ($2, $3, 'other', $5)`,
              [selected, other, owner, selectedVersion, otherVersion],
            );
            await client.query(
              `INSERT INTO model_provider_versions(id, owner_id, provider_id)
             VALUES ($1, $3, $4), ($2, $3, $5)`,
              [selectedVersion, otherVersion, owner, selected, other],
            );
            await client.query(
              `INSERT INTO model_provider_models(provider_id, model_id)
             VALUES ($1, 'chosen'), ($1, 'alternate'), ($2, 'other-only')`,
              [selected, other],
            );
            await client.query(
              'INSERT INTO model_provider_defaults(owner_id, provider_id, model_id) VALUES ($1, $2, $3)',
              [owner, selected, 'chosen'],
            );
            await client.query('COMMIT');
            return (await client.query('SELECT * FROM model_provider_defaults')).rows;
          });
          await deployment(url, async (db) => {
            expect(await db.classify()).toMatchObject({ kind: 'supported', version: '0037' });
            expect((await db.upgrade()).version).toBe('0098');
            expect(await db.classify()).toMatchObject({ kind: 'supported', version: '0098' });
          });
          await sql(url, async (client) => {
            expect((await client.query('SELECT * FROM model_provider_defaults')).rows).toEqual(
              before,
            );
            expect(
              (
                await client.query(
                  'SELECT id, default_model_id FROM model_providers WHERE owner_id=$1 ORDER BY name',
                  [owner],
                )
              ).rows,
            ).toEqual([
              { id: other, default_model_id: null },
              { id: selected, default_model_id: 'chosen' },
            ]);
            await expect(
              client.query("UPDATE model_providers SET default_model_id='other-only' WHERE id=$1", [
                selected,
              ]),
            ).rejects.toMatchObject({ code: '23503' });
            await expect(
              client.query(
                "DELETE FROM model_provider_models WHERE provider_id=$1 AND model_id='chosen'",
                [selected],
              ),
            ).rejects.toMatchObject({ code: '23503' });
            await client.query(
              "UPDATE model_providers SET default_model_id='alternate' WHERE id=$1",
              [selected],
            );
            await client.query(
              await readFile(new URL('0038_model_provider_defaults.sql', migrations), 'utf8'),
            );
            expect(
              (
                await client.query('SELECT default_model_id FROM model_providers WHERE id=$1', [
                  selected,
                ])
              ).rows[0].default_model_id,
            ).toBe('alternate');
            await client.query(
              'ALTER TABLE model_providers DROP CONSTRAINT model_providers_default_model_fk',
            );
          });
          await deployment(url, async (db) => {
            expect(await db.classify()).toMatchObject({
              kind: 'unknown',
              reason: 'baseline_additional_constraints_mismatch',
            });
          });
        },
      );
      await isolatedFromMigrationPrefix(
        connectionString!,
        {
          migrationsDirectory: directory,
          expectedVersion: '0037',
          databasePrefix: 'convergence',
        },
        async (url) => {
          await sql(url, (client) =>
            client.query('ALTER TABLE model_providers ADD COLUMN default_model_id text'),
          );
          await deployment(url, async (db) => {
            expect(await db.classify()).toMatchObject({
              kind: 'unknown',
              reason: 'baseline_unstamped_migration_objects',
            });
          });
        },
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 90_000);

  it('upgrades 0043 memories without rewriting their sources and verifies manual provenance', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'manual-memory-0043-'));
    try {
      for (const name of (await readdir(migrations)).filter(
        (name) => name.endsWith('.sql') && name.slice(0, 4) <= '0043',
      )) {
        await copyFile(new URL(name, migrations), join(directory, name));
      }
      await isolated(async (url) => {
        await deployment(
          url,
          async (db) => {
            expect((await db.initialize()).version).toBe('0043');
          },
          directory,
        );
        const owner = randomUUID();
        const id = randomUUID();
        const conversation = randomUUID();
        const messages = [randomUUID()];
        const summary = randomUUID();
        const query = `SELECT conversation_id, message_ids, source_kind, summary_id, content, revision
          FROM r3_memory_revisions WHERE owner_id=$1 AND memory_id=$2 ORDER BY revision`;
        const before = await sql(url, async (client) => {
          await client.query('BEGIN');
          await client.query(
            "INSERT INTO r3_memories (owner_id, id, current_revision, status) VALUES ($1, $2, 2, 'active')",
            [owner, id],
          );
          await client.query(
            `INSERT INTO r3_memory_revisions
              (owner_id, memory_id, revision, conversation_id, message_ids, source_kind, summary_id, content)
             VALUES ($1, $2, 1, $3, $4, 'explicit', NULL, 'explicit'),
                    ($1, $2, 2, $3, $4, 'compact', $5, 'compact')`,
            [owner, id, conversation, messages, summary],
          );
          await client.query('COMMIT');
          return (await client.query(query, [owner, id])).rows;
        });
        await deployment(url, async (db) => {
          expect(await db.classify()).toMatchObject({ kind: 'supported', version: '0043' });
          expect((await db.upgrade()).version).toBe('0098');
          expect(await db.classify()).toMatchObject({ kind: 'supported', version: '0098' });
        });
        await sql(url, async (client) => {
          expect((await client.query(query, [owner, id])).rows).toEqual(before);
          expect(
            (await client.query('SELECT DISTINCT category FROM r3_memory_revisions')).rows,
          ).toEqual([{ category: null }]);
          const insert = `INSERT INTO r3_memory_revisions
            (owner_id, memory_id, revision, source_kind, category, conversation_id, message_ids, summary_id, expires_at, content)
            VALUES ($1, $2, 3, $3, $4, $5, $6, $7, $8, 'invalid provenance')`;
          for (const fields of [
            ['manual', null, null, [], null, null],
            ['manual', 'other', null, [], null, null],
            ['manual', 'project', conversation, [], null, null],
            ['manual', 'project', null, messages, null, null],
            ['manual', 'project', null, [], summary, null],
            ['manual', 'project', null, [], null, new Date()],
            ['explicit', 'project', conversation, messages, null, null],
            ['compact', null, null, messages, summary, null],
            ['explicit', null, conversation, [], null, null],
          ]) {
            await expect(client.query(insert, [owner, id, ...fields])).rejects.toMatchObject({
              code: '23514',
            });
          }
          await client.query(
            'ALTER TABLE r3_memory_revisions DROP CONSTRAINT r3_memory_revisions_provenance_check',
          );
        });
        await deployment(url, async (db) => {
          expect(await db.classify()).toMatchObject({ kind: 'unknown' });
        });
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 90_000);

  it('upgrades 0044 through skills and avatars without rewriting existing facts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'personal-skills-0044-'));
    try {
      await copyMigrationsThrough(directory, '0044');
      await isolated(async (url) => {
        await deployment(
          url,
          async (db) => expect((await db.initialize()).version).toBe('0044'),
          directory,
        );
        const owner = randomUUID();
        const bot = randomUUID();
        const conversation = randomUUID();
        const config = {
          name: 'Existing Bot',
          introduction: '',
          role: '',
          instructions: '',
          model_selection: null,
          tool_ids: [],
          workspace_ids: [],
        };
        const updateBot = 'UPDATE personal_bots SET config=$2 WHERE id=$1';
        const withSkills = { ...config, skill_ids: [randomUUID()] };
        const avatar = 'data:image/jpeg;base64,/9j/2Q==';
        await sql(url, async (client) => {
          await client.query(
            "INSERT INTO users(id,auth_email,display_name,status) VALUES($1,$2,'owner','active')",
            [owner, `${owner}@local.invalid`],
          );
          await client.query('INSERT INTO personal_bots(id,owner_id,config) VALUES($1,$2,$3)', [
            bot,
            owner,
            config,
          ]);
          await client.query('INSERT INTO conversations(id,owner_id,bot_id) VALUES($1,$2,$3)', [
            conversation,
            owner,
            bot,
          ]);
          await client.query(
            "INSERT INTO messages(id,conversation_id,owner_id,role,content) VALUES(gen_random_uuid(),$1,$2,'user','old message')",
            [conversation, owner],
          );
        });
        await copyFile(
          new URL('0045_personal_skills.sql', migrations),
          join(directory, '0045_personal_skills.sql'),
        );
        await deployment(
          url,
          async (db) => {
            expect(await db.classify()).toMatchObject({ kind: 'supported', version: '0044' });
            expect((await db.upgrade()).version).toBe('0045');
            expect((await db.initialize()).version).toBe('0045');
          },
          directory,
        );
        await sql(url, async (client) => {
          expect(
            (await client.query('SELECT config FROM personal_bots WHERE id=$1', [bot])).rows,
          ).toEqual([{ config }]);
          expect((await client.query('SELECT content,skill FROM messages')).rows).toEqual([
            { content: 'old message', skill: null },
          ]);
          expect(
            (await client.query('SELECT count(*)::int AS count FROM personal_skills')).rows,
          ).toEqual([{ count: 0 }]);
          await client.query(updateBot, [bot, withSkills]);
          await expect(
            client.query(updateBot, [bot, { ...config, skill_ids: [42] }]),
          ).rejects.toMatchObject({ code: '23514' });
        });

        await copyFile(
          new URL('0046_model_parameters.sql', migrations),
          join(directory, '0046_model_parameters.sql'),
        );
        await copyFile(
          new URL('0047_personal_bot_avatars.sql', migrations),
          join(directory, '0047_personal_bot_avatars.sql'),
        );
        await deployment(
          url,
          async (db) => {
            expect(await db.classify()).toMatchObject({ kind: 'supported', version: '0045' });
            expect((await db.upgrade()).version).toBe('0047');
            expect((await db.initialize()).version).toBe('0047');
          },
          directory,
        );
        await sql(url, async (client) => {
          const readBot = 'SELECT config FROM personal_bots WHERE id=$1';
          expect((await client.query(readBot, [bot])).rows).toEqual([{ config: withSkills }]);
          const withAvatar = { ...withSkills, avatar };
          await client.query(updateBot, [bot, withAvatar]);
          for (const invalid of [
            { ...withAvatar, avatar: 'data:image/png;base64,/9j/2Q==' },
            { ...withAvatar, skill_ids: [42] },
          ]) {
            await expect(client.query(updateBot, [bot, invalid])).rejects.toMatchObject({
              code: '23514',
              constraint: 'personal_bot_config_shape',
            });
          }
          expect((await client.query(readBot, [bot])).rows).toEqual([{ config: withAvatar }]);
        });

        await deployment(url, async (db) => {
          expect(await db.classify()).toMatchObject({ kind: 'supported', version: '0047' });
          expect((await db.upgrade()).version).toBe('0098');
          expect((await db.initialize()).version).toBe('0098');
        });
        await sql(url, async (client) => {
          const readAvatar = 'SELECT avatar FROM users WHERE id=$1';
          const updateAvatar = 'UPDATE users SET avatar=$2 WHERE id=$1';
          expect((await client.query(readAvatar, [owner])).rows).toEqual([{ avatar: null }]);
          await client.query(updateAvatar, [owner, avatar]);
          await expect(
            client.query(updateAvatar, [owner, 'data:image/png;base64,/9j/2Q==']),
          ).rejects.toMatchObject({ code: '23514', constraint: 'users_avatar_check' });
          expect((await client.query(readAvatar, [owner])).rows).toEqual([{ avatar }]);
          await client.query('DROP TRIGGER personal_skill_state_guard ON personal_skills');
        });
        await deployment(url, async (db) => {
          expect(await db.classify()).toMatchObject({
            kind: 'unknown',
            version: '0098',
            reason: 'baseline_additional_triggers_mismatch',
          });
        });
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 90_000);

  it('adds nullable model parameters on upgrade from 0045 and rejects a weakened cap constraint', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'model-parameters-0045-'));
    try {
      await copyMigrationsThrough(directory, '0045');
      await isolated(async (url) => {
        await deployment(
          url,
          async (db) => expect((await db.initialize()).version).toBe('0045'),
          directory,
        );
        const owner = randomUUID();
        const provider = randomUUID();
        const version = randomUUID();
        await sql(url, async (client) => {
          await client.query('BEGIN');
          await client.query(
            'INSERT INTO model_providers(id,owner_id,name,current_version_id) VALUES($1,$2,$3,$4)',
            [provider, owner, 'Existing provider', version],
          );
          await client.query(
            'INSERT INTO model_provider_versions(id,owner_id,provider_id) VALUES($1,$2,$3)',
            [version, owner, provider],
          );
          await client.query(
            'INSERT INTO model_provider_models(provider_id,model_id,context_window_tokens) VALUES($1,$2,$3)',
            [provider, 'existing/model', 16384],
          );
          await client.query('COMMIT');
        });
        await deployment(url, async (db) => {
          expect(await db.classify()).toMatchObject({ kind: 'supported', version: '0045' });
          expect((await db.upgrade()).version).toBe('0098');
          expect((await db.initialize()).version).toBe('0098');
        });
        await sql(url, async (client) => {
          expect((await client.query('SELECT * FROM model_provider_models')).rows).toEqual([
            {
              provider_id: provider,
              model_id: 'existing/model',
              context_window_tokens: '16384',
              max_output_tokens: null,
              image_input: null,
              grant_revision: expect.stringMatching(
                /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i,
              ),
            },
          ]);
          for (const value of [0, Number.MAX_SAFE_INTEGER + 1]) {
            await expect(
              client.query(
                'UPDATE model_provider_models SET max_output_tokens=$1 WHERE provider_id=$2',
                [value, provider],
              ),
            ).rejects.toMatchObject({
              code: '23514',
              constraint: 'model_provider_models_max_output_tokens_check',
            });
          }
          await client.query(
            'ALTER TABLE model_provider_models DROP CONSTRAINT model_provider_models_max_output_tokens_check',
          );
        });
        await deployment(url, async (db) => {
          expect(await db.classify()).toMatchObject({
            kind: 'unknown',
            version: '0098',
            reason: 'baseline_additional_constraints_mismatch',
          });
        });
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 90_000);

  it('upgrades main 0049 through Tencent Docs and retires unscoped credentials', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'tencent-docs-from-0049-'));
    try {
      await copyMigrationsThrough(directory, '0049');
      await isolated(async (url) => {
        await deployment(
          url,
          async (db) => expect((await db.initialize()).version).toBe('0049'),
          directory,
        );
        const owner = randomUUID();
        const bot = randomUUID();
        const invocation = randomUUID();
        const oldRevision = randomUUID();
        const avatar = 'data:image/jpeg;base64,/9j/AAAA';
        const config = {
          name: 'Existing Bot',
          introduction: '',
          role: '',
          instructions: '',
          model_selection: null,
          tool_ids: [],
          workspace_ids: [],
          skill_ids: [randomUUID()],
          avatar,
        };
        await sql(url, async (client) => {
          await client.query(
            "INSERT INTO users(id,auth_email,display_name,status,avatar) VALUES($1,$2,'Existing user','active',$3)",
            [owner, `${owner}@local.invalid`, avatar],
          );
          await client.query('INSERT INTO personal_bots(id,owner_id,config) VALUES($1,$2,$3)', [
            bot,
            owner,
            config,
          ]);
          await client.query(
            'UPDATE search_budget_settings SET personal_daily_limit=23, free_daily_calls=42, paid_daily_budget_fen=123',
          );
          await client.query(
            "INSERT INTO search_budget_reservations VALUES ($1, $2, '2026-12-03', true)",
            [invocation, owner],
          );
        });

        const connectionMigration = '0050_tencent_docs_connections.sql';
        await copyFile(
          new URL(connectionMigration, migrations),
          join(directory, connectionMigration),
        );
        await deployment(
          url,
          async (db) => {
            expect(await db.classify()).toMatchObject({ kind: 'supported', version: '0049' });
            await expect(db.initialize()).rejects.toMatchObject({
              code: 'explicit_upgrade_required',
            });
            expect((await db.upgrade()).version).toBe('0050');
          },
          directory,
        );
        await sql(url, async (client) => {
          await client.query(
            `INSERT INTO tencent_docs_connections (owner_id, revision, token_ciphertext)
             VALUES ($1, $2, 'unscoped-ciphertext')`,
            [owner, oldRevision],
          );
        });
        await deployment(url, async (db) => {
          expect(await db.classify()).toMatchObject({ kind: 'supported', version: '0050' });
          expect((await db.upgrade()).version).toBe('0098');
          expect((await db.initialize()).version).toBe('0098');
        });
        await sql(url, async (client) => {
          expect(
            (await client.query('SELECT avatar FROM users WHERE id=$1', [owner])).rows,
          ).toEqual([{ avatar }]);
          expect(
            (await client.query('SELECT config FROM personal_bots WHERE id=$1', [bot])).rows,
          ).toEqual([{ config }]);
          expect((await client.query('SELECT * FROM search_budget_settings')).rows).toEqual([
            {
              singleton: true,
              personal_daily_limit: 23,
              free_daily_calls: 42,
              paid_daily_budget_fen: 123,
            },
          ]);
          expect(
            (
              await client.query(
                'SELECT invocation_id, owner_id, budget_day::text, baidu_reserved FROM search_budget_reservations',
              )
            ).rows,
          ).toEqual([
            {
              invocation_id: invocation,
              owner_id: owner,
              budget_day: '2026-12-03',
              baidu_reserved: true,
            },
          ]);
          const {
            rows: [binding],
          } = await client.query('SELECT * FROM tencent_docs_connections WHERE owner_id = $1', [
            owner,
          ]);
          expect(binding).toEqual({
            owner_id: owner,
            revision: expect.any(String),
            token_ciphertext: '',
            space_id: null,
            space_title: null,
          });
          expect(binding.revision).not.toBe(oldRevision);
          const bind = `UPDATE tencent_docs_connections
            SET token_ciphertext = 'scoped-ciphertext', space_id = 'space', space_title = 'Space'
            WHERE owner_id = $1 AND revision = $2`;
          expect((await client.query(bind, [owner, oldRevision])).rowCount).toBe(0);
          await expect(
            client.query("UPDATE tencent_docs_connections SET token_ciphertext = 'unscoped'"),
          ).rejects.toMatchObject({
            code: '23514',
            constraint: 'tencent_docs_connections_space_binding_check',
          });
          expect((await client.query(bind, [owner, binding.revision])).rowCount).toBe(1);
          await expect(
            client.query("UPDATE tencent_docs_connections SET token_ciphertext = ''"),
          ).rejects.toMatchObject({
            code: '23514',
            constraint: 'tencent_docs_connections_space_binding_check',
          });
          await client.query(
            'ALTER TABLE tencent_docs_connections DROP CONSTRAINT tencent_docs_connections_space_binding_check',
          );
        });
        await deployment(url, async (db) => {
          expect(await db.classify()).toMatchObject({
            kind: 'unknown',
            version: '0098',
            reason: 'baseline_additional_constraints_mismatch',
          });
        });
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 90_000);

  it('appends WeChat delivery storage to 0051 and verifies its pending index', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wechat-delivery-0051-'));
    try {
      await copyMigrationsThrough(directory, '0051');
      const targetDirectory = join(directory, 'target');
      await mkdir(targetDirectory);
      await copyMigrationsThrough(targetDirectory, '0052');
      await isolated(async (url) => {
        await deployment(
          url,
          async (db) => expect((await db.initialize()).version).toBe('0051'),
          directory,
        );
        const ledger = 'SELECT version, applied_at::text FROM schema_migrations ORDER BY version';
        const before = await sql(url, async (client) => (await client.query(ledger)).rows);

        await deployment(
          url,
          async (db) => {
            expect(await db.classify()).toEqual({
              kind: 'supported',
              version: '0051',
              reason: 'explicit_upgrade_required',
            });
            await expect(db.initialize()).rejects.toMatchObject({
              code: 'explicit_upgrade_required',
            });
            expect(await db.upgrade()).toEqual({
              kind: 'supported',
              version: '0052',
              reason: 'target_schema_verified',
            });
          },
          targetDirectory,
        );
        await sql(url, async (client) => {
          const after = (await client.query(ledger)).rows;
          expect(after).toEqual([...before, { version: '0052', applied_at: expect.any(String) }]);
          expect(
            (await client.query('SELECT count(*) FROM bot_run_wechat_deliveries')).rows,
          ).toEqual([{ count: '0' }]);
          await client.query('DROP INDEX bot_run_wechat_pending_idx');
        });
        await deployment(
          url,
          async (db) => {
            expect(await db.classify()).toEqual({
              kind: 'unknown',
              version: '0052',
              reason: 'baseline_additional_indexes_mismatch',
            });
          },
          targetDirectory,
        );
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 90_000);

  it('appends research permits to 0055 and refuses a weakened permit key on restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'web-research-0055-'));
    try {
      await copyMigrationsThrough(directory, '0055');
      await isolated(async (url) => {
        await deployment(
          url,
          async (db) => expect((await db.initialize()).version).toBe('0055'),
          directory,
        );
        const ledger = 'SELECT version, applied_at::text FROM schema_migrations ORDER BY version';
        const before = await sql(url, async (client) => (await client.query(ledger)).rows);
        await deployment(url, async (db) => {
          await expect(db.initialize()).rejects.toMatchObject({
            code: 'explicit_upgrade_required',
          });
          expect((await db.upgrade()).version).toBe('0098');
          expect((await db.initialize()).version).toBe('0098');
        });
        await sql(url, async (client) => {
          expect((await client.query(ledger)).rows).toEqual([
            ...before,
            { version: '0056', applied_at: expect.any(String) },
            { version: '0057', applied_at: expect.any(String) },
            { version: '0058', applied_at: expect.any(String) },
            { version: '0059', applied_at: expect.any(String) },
            { version: '0060', applied_at: expect.any(String) },
            { version: '0061', applied_at: expect.any(String) },
            { version: '0062', applied_at: expect.any(String) },
            { version: '0063', applied_at: expect.any(String) },
            { version: '0064', applied_at: expect.any(String) },
            { version: '0065', applied_at: expect.any(String) },
            { version: '0066', applied_at: expect.any(String) },
            { version: '0067', applied_at: expect.any(String) },
            { version: '0068', applied_at: expect.any(String) },
            { version: '0069', applied_at: expect.any(String) },
            { version: '0070', applied_at: expect.any(String) },
            { version: '0071', applied_at: expect.any(String) },
            { version: '0072', applied_at: expect.any(String) },
            { version: '0073', applied_at: expect.any(String) },
            { version: '0074', applied_at: expect.any(String) },
            { version: '0075', applied_at: expect.any(String) },
            { version: '0076', applied_at: expect.any(String) },
            { version: '0077', applied_at: expect.any(String) },
            { version: '0078', applied_at: expect.any(String) },
            { version: '0079', applied_at: expect.any(String) },
            { version: '0080', applied_at: expect.any(String) },
            { version: '0081', applied_at: expect.any(String) },
            { version: '0082', applied_at: expect.any(String) },
            { version: '0083', applied_at: expect.any(String) },
            { version: '0084', applied_at: expect.any(String) },
            { version: '0085', applied_at: expect.any(String) },
            { version: '0086', applied_at: expect.any(String) },
            { version: '0087', applied_at: expect.any(String) },
            { version: '0088', applied_at: expect.any(String) },
            { version: '0089', applied_at: expect.any(String) },
            { version: '0090', applied_at: expect.any(String) },
            { version: '0091', applied_at: expect.any(String) },
            { version: '0092', applied_at: expect.any(String) },
            { version: '0093', applied_at: expect.any(String) },
            { version: '0094', applied_at: expect.any(String) },
            { version: '0095', applied_at: expect.any(String) },
            { version: '0096', applied_at: expect.any(String) },
            { version: '0097', applied_at: expect.any(String) },
            { version: '0098', applied_at: expect.any(String) },
          ]);
          expect((await client.query('SELECT count(*) FROM web_research_dispatches')).rows).toEqual(
            [{ count: '0' }],
          );
          await client.query(
            'ALTER TABLE web_research_dispatches DROP CONSTRAINT web_research_dispatches_pkey',
          );
        });
        await deployment(url, async (db) => {
          expect(await db.classify()).toMatchObject({
            kind: 'unknown',
            version: '0098',
            reason: 'baseline_additional_constraints_mismatch',
          });
        });
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 90_000);

  it('preserves legacy metering and detects drift in the oversight upgrade', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'convergence-0067-'));
    const owner = randomUUID();
    const version = randomUUID();
    try {
      await copyMigrationsThrough(directory, '0067');
      await isolated(async (url) => {
        await deployment(
          url,
          async (db) => expect((await db.initialize()).version).toBe('0067'),
          directory,
        );
        await sql(url, (client) =>
          client.query(
            `INSERT INTO account_inference_calls(id,owner_id,provider_version_id,purpose,charged_tokens)
           VALUES(gen_random_uuid(),$1,$2,'memory',240)`,
            [owner, version],
          ),
        );
        await deployment(url, async (db) => {
          await expect(db.initialize()).rejects.toMatchObject({
            code: 'explicit_upgrade_required',
          });
          expect((await db.upgrade()).version).toBe('0098');
        });
        await sql(url, async (client) => {
          const legacy = await client.query(
            'SELECT charged_tokens,actual_tokens,dispatched,dispatched_at FROM account_inference_calls WHERE owner_id=$1',
            [owner],
          );
          expect(legacy.rows).toEqual([
            { charged_tokens: 240, actual_tokens: null, dispatched: null, dispatched_at: null },
          ]);
          const newCall = await client.query(
            `INSERT INTO account_inference_calls(id,owner_id,provider_version_id,purpose,charged_tokens)
             VALUES(gen_random_uuid(),$1,$2,'memory',100) RETURNING dispatched,dispatched_at`,
            [owner, version],
          );
          expect(newCall.rows).toEqual([{ dispatched: false, dispatched_at: null }]);
          await client.query('DROP INDEX proactive_assessments_activity_idx');
        });
        await deployment(url, async (db) => {
          expect(await db.classify()).toMatchObject({
            kind: 'unknown',
            version: '0098',
            reason: 'baseline_additional_indexes_mismatch',
          });
        });
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 90_000);

  it('upgrades 0068 to standing tasks without losing a persisted account pause', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'convergence-0068-'));
    const owner = randomUUID();
    try {
      await copyMigrationsThrough(directory, '0068');
      await isolated(async (url) => {
        await deployment(
          url,
          async (db) => expect((await db.initialize()).version).toBe('0068'),
          directory,
        );
        const before = await sql(url, async (client) => {
          await client.query('INSERT INTO users(id,auth_email) VALUES($1,$2)', [
            owner,
            `${owner}@local.invalid`,
          ]);
          return (
            await client.query(
              'INSERT INTO account_background_pauses(owner_id,paused_since,updated_at) VALUES($1,now(),now()) RETURNING *',
              [owner],
            )
          ).rows;
        });
        await deployment(url, async (db) => {
          expect((await db.classify()).version).toBe('0068');
          expect((await db.upgrade()).version).toBe('0098');
          expect(await db.classify()).toMatchObject({ kind: 'supported', version: '0098' });
        });
        await sql(url, async (client) => {
          expect((await client.query('SELECT * FROM account_background_pauses')).rows).toEqual(
            before,
          );
          expect(
            (await client.query('SELECT count(*)::int AS count FROM standing_tasks')).rows,
          ).toEqual([{ count: 0 }]);
        });
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 90_000);

  it('upgrades 0069 to email connector and detects constraint drift', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'convergence-0069-'));
    const owner = randomUUID();
    try {
      await copyMigrationsThrough(directory, '0069');
      await isolated(async (url) => {
        await deployment(
          url,
          async (db) => expect((await db.initialize()).version).toBe('0069'),
          directory,
        );
        await sql(url, async (client) => {
          await client.query('INSERT INTO users(id,auth_email) VALUES($1,$2)', [
            owner,
            `${owner}@local.invalid`,
          ]);
        });
        await deployment(url, async (db) => {
          expect((await db.classify()).version).toBe('0069');
          expect((await db.upgrade()).version).toBe('0098');
          expect(await db.classify()).toMatchObject({ kind: 'supported', version: '0098' });
        });
        await sql(url, async (client) => {
          // Verify DB check constraint rejects connected row with NULL credential_ciphertext.
          await expect(
            client.query(
              `INSERT INTO email_connections(owner_id,email_address,imap_host,imap_port,tls_mode,credential_ciphertext,status)
               VALUES($1,'a@example.test','imap.example.test',993,'imaps',NULL,'connected')`,
              [owner],
            ),
          ).rejects.toMatchObject({ code: '23514' });
          await client.query('DROP INDEX email_connection_folders_active_uidx');
        });
        await deployment(url, async (db) => {
          expect(await db.classify()).toMatchObject({
            kind: 'unknown',
            version: '0098',
            reason: 'baseline_additional_indexes_mismatch',
          });
        });
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 90_000);

  it('upgrades 0070 to browser extension tokens and message page contexts without losing prior facts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'convergence-0070-'));
    const owner = randomUUID();
    const bot = randomUUID();
    const conversation = randomUUID();
    const message = randomUUID();
    const config = {
      name: 'Existing Bot',
      introduction: '',
      role: '',
      instructions: '',
      model_selection: null,
      tool_ids: [],
      workspace_ids: [],
    };
    try {
      await copyMigrationsThrough(directory, '0070');
      await isolated(async (url) => {
        await deployment(
          url,
          async (db) => expect((await db.initialize()).version).toBe('0070'),
          directory,
        );
        const before = await sql(url, async (client) => {
          await client.query('INSERT INTO users(id,auth_email) VALUES($1,$2)', [
            owner,
            `${owner}@local.invalid`,
          ]);
          await client.query('INSERT INTO personal_bots(id,owner_id,config) VALUES($1,$2,$3)', [
            bot,
            owner,
            config,
          ]);
          await client.query('INSERT INTO conversations(id,owner_id,bot_id) VALUES($1,$2,$3)', [
            conversation,
            owner,
            bot,
          ]);
          await client.query(
            "INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user','existing message')",
            [message, owner, conversation],
          );
          return (await client.query('SELECT id,content FROM messages WHERE id=$1', [message]))
            .rows;
        });
        await deployment(url, async (db) => {
          expect((await db.classify()).version).toBe('0070');
          expect((await db.upgrade()).version).toBe('0098');
          expect(await db.classify()).toMatchObject({ kind: 'supported', version: '0098' });
        });
        await sql(url, async (client) => {
          expect(
            (await client.query('SELECT id,content FROM messages WHERE id=$1', [message])).rows,
          ).toEqual(before);
          expect(
            (
              await client.query<{ name: string | null }>(
                `SELECT unnest(ARRAY[
                  to_regclass('public.browser_extension_tokens')::text,
                  to_regclass('public.message_page_contexts')::text,
                  to_regclass('public.extension_standing_prefills')::text,
                  to_regclass('public.local_browser_leases')::text,
                  to_regclass('public.local_browser_commands')::text,
                  to_regprocedure('public.resolve_extension_token_owner(text)')::text
                ]) AS name`,
              )
            ).rows.every((row) => row.name === null),
          ).toBe(true);
        });
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 90_000);

  for (const history of ['main', 'legacy'] as const) {
    const target = history === 'legacy' ? '0041' : '0098';
    it(`upgrades the actual ${history} migration history without rewriting facts or granting ordinary accounts admission`, async () => {
      await isolatedAt0023(async (url) => {
        const ids = await historical(url, history);
        const before = await sql(url, (client) => facts(client, history));
        await deployment(
          url,
          async (db) => {
            expect(await db.classify()).toMatchObject({
              kind: 'supported',
              version: history === 'main' ? '0024' : '0025',
            });
            await expect(db.initialize()).rejects.toMatchObject({
              code: 'explicit_upgrade_required',
            });
            expect((await db.upgrade()).version).toBe(target);
          },
          history === 'legacy' ? preBotDirectory : undefined,
        );
        await sql(url, async (client) => {
          expect(await facts(client, history)).toEqual(before);
          if (history === 'main') {
            expect(
              (await client.query('SELECT count(*)::int AS n FROM users WHERE avatar IS NOT NULL'))
                .rows[0].n,
            ).toBe(0);
          }
          expect(
            (
              await client.query(
                'SELECT user_id,source FROM identity_account_admissions ORDER BY user_id',
              )
            ).rows,
          ).toEqual([{ user_id: ids.administrator, source: 'installation_admin' }]);
          expect(
            (
              await client.query('SELECT state,presentation_hash FROM approvals WHERE id=$1', [
                ids.approval,
              ])
            ).rows[0],
          ).toEqual({ state: 'pending', presentation_hash: 'original-presentation-hash' });
          expect(
            (
              await client.query(
                "SELECT version FROM schema_migrations WHERE version >= '0024' ORDER BY version",
              )
            ).rows.map((row) => row.version),
          ).toEqual([
            '0024',
            '0025',
            '0026',
            '0027',
            '0028',
            '0029',
            '0030',
            '0031',
            '0032',
            '0033',
            '0034',
            '0035',
            '0036',
            '0037',
            '0038',
            '0039',
            '0040',
            '0041',
            ...(history === 'legacy'
              ? []
              : [
                  '0042',
                  '0043',
                  '0044',
                  '0045',
                  '0046',
                  '0047',
                  '0048',
                  '0049',
                  '0050',
                  '0051',
                  '0052',
                  '0053',
                  '0054',
                  '0055',
                  '0056',
                  '0057',
                  '0058',
                  '0059',
                  '0060',
                  '0061',
                  '0062',
                  '0063',
                  '0064',
                  '0065',
                  '0066',
                  '0067',
                  '0068',
                  '0069',
                  '0070',
                  '0071',
                  '0072',
                  '0073',
                  '0074',
                  '0075',
                  '0076',
                  '0077',
                  '0078',
                  '0079',
                  '0080',
                  '0081',
                  '0082',
                  '0083',
                  '0084',
                  '0085',
                  '0086',
                  '0087',
                  '0088',
                  '0089',
                  '0090',
                  '0091',
                  '0092',
                  '0093',
                  '0094',
                  '0095',
                  '0096',
                  '0097',
                  '0098',
                ]),
          ]);
        });
        await deployment(
          url,
          async (db) => {
            expect((await db.initialize()).version).toBe(target);
            expect((await db.upgrade()).version).toBe(target);
          },
          history === 'legacy' ? preBotDirectory : undefined,
        );
      });
    }, 90_000);
  }

  for (const [historyEnding, nextEnding] of [
    ['\n', '\r\n'],
    ['\r\n', '\n'],
  ] as const) {
    it(`upgrades legacy functions from ${JSON.stringify(historyEnding)} to ${JSON.stringify(nextEnding)} checkout`, async () => {
      await isolatedAt0023(async (url) => {
        await historical(url, 'legacy', historyEnding);
        const before = await sql(url, async (client) => {
          const bodies = (
            await client.query(
              "SELECT proname,prosrc FROM pg_proc WHERE proname IN ('tasks_guard_elapsed_basis','approvals_guard_null_tzdb') ORDER BY proname",
            )
          ).rows;
          expect(bodies).toHaveLength(2);
          for (const body of bodies) {
            expect(body.prosrc.includes('\r\n')).toBe(historyEnding === '\r\n');
          }
          return facts(client, 'legacy');
        });
        const directory = await mkdtemp(join(tmpdir(), 'convergence-endings-'));
        try {
          for (const name of (await readdir(migrations)).filter(
            (name) => name.endsWith('.sql') && name.slice(0, 4) <= '0041',
          )) {
            const source = await readFile(new URL(name, migrations), 'utf8');
            await writeFile(
              join(directory, name),
              source.replaceAll('\r\n', '\n').replaceAll('\n', nextEnding),
            );
          }
          await deployment(
            url,
            async (db) => {
              expect(await db.classify()).toMatchObject({ kind: 'supported', version: '0025' });
              expect((await db.upgrade()).version).toBe('0041');
            },
            directory,
          );
          await sql(url, async (client) => {
            expect(await facts(client, 'legacy')).toEqual(before);
          });
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      });
    }, 90_000);
  }

  it('recognizes an installation that already applied the original 0026 without rerunning it', async () => {
    await isolatedAt0023(async (url) => {
      await historical(url, 'legacy');
      const before = await sql(url, async (client) => {
        // historical() above installs LF bodies; reconstruct the original migration with the same bytes.
        const current = (
          await readFile(new URL('0026_reconcile_0024.sql', migrations), 'utf8')
        ).replaceAll('\r\n', '\n');
        const original = current
          .replace(
            'replace(p.prosrc, chr(13) || chr(10), chr(10)) = replace($elapsed_body$',
            'p.prosrc = $elapsed_body$',
          )
          .replace('$elapsed_body$, chr(13) || chr(10), chr(10)))', '$elapsed_body$)')
          .replace(
            'replace(p.prosrc, chr(13) || chr(10), chr(10)) = replace($approval_body$',
            'p.prosrc=$approval_body$',
          )
          .replace('$approval_body$, chr(13) || chr(10), chr(10)))', '$approval_body$)');
        expect(original).not.toBe(current);
        await client.query(original);
        return {
          facts: await facts(client, 'legacy'),
          ledger: (await client.query('SELECT * FROM schema_migrations ORDER BY version')).rows,
          admission: (
            await client.query('SELECT * FROM identity_account_admissions ORDER BY user_id')
          ).rows,
        };
      });
      await deployment(
        url,
        async (db) => {
          expect(await db.classify()).toMatchObject({
            kind: 'supported',
            version: '0026',
            reason: 'explicit_upgrade_required',
          });
          expect((await db.upgrade()).version).toBe('0041');
        },
        preBotDirectory,
      );
      await sql(url, async (client) => {
        expect(await facts(client, 'legacy')).toEqual(before.facts);
        expect(
          (
            await client.query(
              "SELECT * FROM schema_migrations WHERE version <= '0026' ORDER BY version",
            )
          ).rows,
        ).toEqual(before.ledger);
        expect(
          (await client.query('SELECT * FROM identity_account_admissions ORDER BY user_id')).rows,
        ).toEqual(before.admission);
      });
    });
  }, 90_000);

  for (const object of ['elapsed', 'approval'] as const) {
    for (const drift of ['body', 'trigger'] as const) {
      it(`refuses ${object} ${drift} drift even with equivalent line endings`, async () => {
        await isolatedAt0023(async (url) => {
          await historical(url, 'legacy', '\r\n');
          const before = await sql(url, async (client) => {
            const name =
              object === 'elapsed' ? 'tasks_guard_elapsed_basis' : 'approvals_guard_null_tzdb';
            if (drift === 'body') {
              const original =
                object === 'elapsed'
                  ? await readFile(elapsedFixture, 'utf8')
                  : await readFile(
                      new URL('0025_approval_utc_cancellation.sql', migrations),
                      'utf8',
                    );
              const definition = original.match(
                new RegExp(`CREATE FUNCTION ${name}\\(\\)[\\s\\S]*?\\$function\\$;`),
              )?.[0];
              expect(definition).toBeDefined();
              await client.query(
                definition!
                  .replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION')
                  .replace('RETURN NEW;', 'RETURN NULL;'),
              );
            } else {
              await client.query(
                object === 'elapsed'
                  ? 'ALTER TABLE tasks DISABLE TRIGGER tasks_elapsed_basis_guard'
                  : 'ALTER TABLE approvals DISABLE TRIGGER approvals_null_tzdb_guard',
              );
            }
            return facts(client, 'legacy');
          });
          await deployment(url, async (db) => {
            expect((await db.classify()).kind).toBe('unknown');
            await expect(db.upgrade()).rejects.toBeDefined();
          });
          await sql(url, async (client) => {
            expect(await facts(client, 'legacy')).toEqual(before);
            expect(
              (await client.query("SELECT count(*) FROM schema_migrations WHERE version='0026'"))
                .rows[0].count,
            ).toBe('0');
          });
        });
      }, 90_000);
    }
  }

  it('rolls back an interrupted 0026 after DDL and retries without changing historical facts', async () => {
    await isolatedAt0023(async (url) => {
      await historical(url, 'legacy');
      const before = await sql(url, (client) => facts(client, 'legacy'));
      const directory = await mkdtemp(join(tmpdir(), 'convergence-interrupted-'));
      try {
        for (const name of (await readdir(migrations)).filter(
          (name) => name.endsWith('.sql') && name.slice(0, 4) <= '0041',
        )) {
          const source = await readFile(new URL(name, migrations), 'utf8');
          await writeFile(
            join(directory, name),
            name.startsWith('0026_')
              ? source.replace(
                  "  INSERT INTO schema_migrations(version) VALUES ('0026');",
                  "  RAISE EXCEPTION 'injected failure after reconciliation';\n  INSERT INTO schema_migrations(version) VALUES ('0026');",
                )
              : source,
          );
        }
        await deployment(
          url,
          async (db) => {
            await expect(db.upgrade()).rejects.toMatchObject({
              code: 'migration_failed_reconcile_before_retry',
            });
          },
          directory,
        );
        await sql(url, async (client) => {
          expect(await facts(client, 'legacy')).toEqual(before);
          expect(
            (
              await client.query(
                "SELECT to_regclass('public.identity_account_admissions') AS relation",
              )
            ).rows[0].relation,
          ).toBeNull();
          expect(
            (await client.query("SELECT count(*) FROM schema_migrations WHERE version='0026'"))
              .rows[0].count,
          ).toBe('0');
        });
        await deployment(
          url,
          async (db) => {
            expect((await db.upgrade()).version).toBe('0041');
          },
          preBotDirectory,
        );
        await sql(url, async (client) => expect(await facts(client, 'legacy')).toEqual(before));
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  }, 90_000);

  for (const anomaly of ['missing_elapsed_guard', 'mixed_identity'] as const) {
    it(`refuses ${anomaly} without changing the historical ledger or activating privileges`, async () => {
      await isolatedAt0023(async (url) => {
        await historical(url, 'legacy');
        const before = await sql(url, async (client) => {
          if (anomaly === 'missing_elapsed_guard')
            await client.query('DROP TRIGGER tasks_elapsed_basis_guard ON tasks');
          else
            await client.query(
              'CREATE TABLE identity_account_admissions (user_id uuid PRIMARY KEY)',
            );
          return facts(client, 'legacy');
        });
        await deployment(url, async (db) => {
          await expect(db.upgrade()).rejects.toBeDefined();
        });
        await sql(url, async (client) => {
          expect(await facts(client, 'legacy')).toEqual(before);
          expect(
            (await client.query("SELECT count(*) FROM schema_migrations WHERE version='0026'"))
              .rows[0].count,
          ).toBe('0');
          if (anomaly === 'mixed_identity')
            expect(
              (await client.query('SELECT count(*) FROM identity_account_admissions')).rows[0]
                .count,
            ).toBe('0');
        });
      });
    }, 90_000);
  }

  it('upgrades 0084 to 0085 preserving existing bots, cleaning historical reserved tool_ids, enforcing mcp_bindings shape, and protecting run_external_tool_exposures', async () => {
    await isolatedAtRepoVersion(
      connectionString!,
      '0084',
      async (url) => {
        const owner = randomUUID();
        const bot = randomUUID();
        const reservedBot = randomUUID();
        const conversation = randomUUID();
        const reservedConversation = randomUUID();
        const run = randomUUID();
        const reservedRun = randomUUID();
        const serverId = randomUUID();
        const skillId = randomUUID();
        const legacyConfig = {
          name: 'Legacy Bot',
          introduction: '',
          role: '',
          instructions: 'Keep existing avatar and skills intact.',
          model_selection: null,
          avatar: 'data:image/jpeg;base64,/9j/AAAA',
          tool_ids: ['workspace_read'],
          workspace_ids: [],
          skill_ids: [skillId],
        };
        // Pre-0085 personal_bot_config_shape allowed any /^[a-z][a-z0-9_]*$/ in tool_ids,
        // including strings that become reserved in 0085 (`load_skill`, `mcp__*`), while
        // `finish_goal` remains explicitly allowed for existing Bot configs & smoke contracts.
        const historicalReservedConfig = {
          name: 'Historical Reserved Tool Bot',
          introduction: 'Pre-0085 bot with reserved strings in tool_ids',
          role: 'Assistant',
          instructions: 'Preserve non-reserved tools, avatar, and skills.',
          model_selection: null,
          avatar: 'data:image/jpeg;base64,/9j/BBBB',
          tool_ids: [
            'workspace_read',
            'load_skill',
            'list_tasks',
            'finish_goal',
            'mcp__legacy_server__search',
          ],
          workspace_ids: [],
          skill_ids: [skillId],
        };
        const historicalFrozenContext = {
          execution_profile: 'compact-memory/1',
          authorization_revision: 'delegation/1',
          preserved_marker: 'must-not-change',
        };
        await sql(url, async (client) => {
          await client.query('INSERT INTO users(id,auth_email) VALUES($1,$2)', [
            owner,
            `${owner}@local.invalid`,
          ]);
          await client.query(
            'INSERT INTO personal_bots(id,owner_id,config) VALUES($1,$2,$3),($4,$2,$5)',
            [bot, owner, legacyConfig, reservedBot, historicalReservedConfig],
          );
          await client.query(
            'INSERT INTO conversations(id,owner_id,bot_id) VALUES($1,$2,$3),($4,$2,$5)',
            [conversation, owner, bot, reservedConversation, reservedBot],
          );
          await client.query(
            `INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,status,budget_max_iterations,budget_max_tokens,frozen_context)
             VALUES($1,$2,$3,'v1','chat','running',4,1000,NULL),
                   ($4,$2,$5,'v1','chat','done',4,1000,$6)`,
            [run, owner, conversation, reservedRun, reservedConversation, historicalFrozenContext],
          );
        });
        await deployment(url, async (db) => {
          expect(await db.classify()).toMatchObject({ kind: 'supported', version: '0084' });
          await expect(db.initialize()).rejects.toMatchObject({
            code: 'explicit_upgrade_required',
          });
          expect((await db.upgrade()).version).toBe('0098');
          expect(await db.classify()).toMatchObject({ kind: 'supported', version: '0098' });
        });
        await sql(url, async (client) => {
          // Clean legacy Bot stays untouched (exact config & revision 1).
          expect(
            (await client.query('SELECT revision, config FROM personal_bots WHERE id=$1', [bot]))
              .rows[0],
          ).toEqual({ revision: 1, config: legacyConfig });
          // Historical Bot with reserved tool_ids is cleaned in-place, preserving remaining tool
          // order, avatar, skills, and bumping revision so stale clients cannot silently overwrite.
          expect(
            (
              await client.query('SELECT revision, config FROM personal_bots WHERE id=$1', [
                reservedBot,
              ])
            ).rows[0],
          ).toEqual({
            revision: 2,
            config: {
              ...historicalReservedConfig,
              tool_ids: ['workspace_read', 'list_tasks', 'finish_goal'],
            },
          });
          // Historical Run frozen_context remains untouched.
          expect(
            (await client.query('SELECT frozen_context FROM agent_runs WHERE id=$1', [reservedRun]))
              .rows[0].frozen_context,
          ).toEqual(historicalFrozenContext);
          const validConfig = {
            ...legacyConfig,
            mcp_bindings: [
              {
                server_id: serverId,
                catalog_revision: 1,
                allowed_tools: ['docs_search'],
              },
            ],
          };
          await client.query('UPDATE personal_bots SET config=$2 WHERE id=$1', [bot, validConfig]);
          await expect(
            client.query('UPDATE personal_bots SET config=$2 WHERE id=$1', [
              bot,
              {
                ...legacyConfig,
                tool_ids: ['mcp__forged_tool'],
              },
            ]),
          ).rejects.toMatchObject({ code: '23514', constraint: 'personal_bot_config_shape' });
          await expect(
            client.query('UPDATE personal_bots SET config=$2 WHERE id=$1', [
              bot,
              {
                ...legacyConfig,
                mcp_bindings: [
                  { server_id: 'not-a-uuid', catalog_revision: 1, allowed_tools: ['a'] },
                ],
              },
            ]),
          ).rejects.toMatchObject({ code: '23514', constraint: 'personal_bot_config_shape' });
          await client.query(
            'INSERT INTO run_external_tool_exposures(run_id,owner_id) VALUES($1,$2)',
            [run, owner],
          );
          await expect(
            client.query(
              'UPDATE run_external_tool_exposures SET exposed_at = now() WHERE run_id = $1',
              [run],
            ),
          ).rejects.toThrow('append-only');
          await expect(
            client.query('DELETE FROM run_external_tool_exposures WHERE run_id = $1', [run]),
          ).rejects.toThrow('append-only');
          await client.query(
            'ALTER TABLE run_external_tool_exposures DISABLE TRIGGER run_external_tool_exposures_no_update_delete',
          );
        });
        await deployment(url, async (db) => {
          expect(await db.classify()).toMatchObject({
            kind: 'unknown',
            version: '0098',
            reason: 'baseline_additional_triggers_mismatch',
          });
        });
      },
      { databasePrefix: 'mcp_bot_0085' },
    );
  }, 90_000);

  it('upgrades 0084 to 0085 as a non-BYPASSRLS table owner, cleans cross-owner reserved tool_ids, and preserves FORCE RLS', async () => {
    const roleName = `migrator_0085_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const rolePass = `p_${randomUUID().replaceAll('-', '')}`;
    const dbName = `mcp_bot_0085_nobypass_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const dir0084 = await mkdtemp(join(tmpdir(), 'convergence-0084-nobypass-'));
    const admin = new pg.Client({ connectionString });
    await admin.connect();
    try {
      await copyMigrationsThrough(dir0084, '0084');
      await admin.query(
        `CREATE ROLE "${roleName}" LOGIN PASSWORD '${rolePass}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`,
      );
      await admin.query(`CREATE DATABASE "${dbName}" OWNER "${roleName}"`);

      const adminDbUrl = new URL(connectionString!);
      adminDbUrl.pathname = `/${dbName}`;
      adminDbUrl.search = '';

      // Initialize 0001..0084 cleanly, then transfer ownership of schema public and all
      // existing tables/sequences/functions to the plain NOSUPERUSER NOBYPASSRLS role.
      await deployment(
        adminDbUrl.toString(),
        async (db) => {
          expect((await db.initialize()).version).toBe('0084');
        },
        dir0084,
      );

      // Seed historical Bots with reserved tool_ids under two distinct owners, then transfer
      // object ownership in public to roleName so roleName is the real non-BYPASSRLS table owner.
      const ownerA = randomUUID();
      const ownerB = randomUUID();
      const botA = randomUUID();
      const botB = randomUUID();
      const reservedConfigA = {
        name: 'Owner A Reserved Bot',
        introduction: '',
        role: '',
        instructions: 'Keep workspace_read',
        model_selection: null,
        tool_ids: ['workspace_read', 'load_skill', 'mcp__legacy__search'],
        workspace_ids: [],
      };
      const reservedConfigB = {
        name: 'Owner B Reserved Bot',
        introduction: '',
        role: '',
        instructions: 'Keep list_tasks and finish_goal',
        model_selection: null,
        tool_ids: ['mcp__owner_b__read', 'list_tasks', 'finish_goal'],
        workspace_ids: [],
      };
      await sql(adminDbUrl.toString(), async (client) => {
        await client.query('INSERT INTO users(id,auth_email) VALUES($1,$2),($3,$4)', [
          ownerA,
          `${ownerA}@local.invalid`,
          ownerB,
          `${ownerB}@local.invalid`,
        ]);
        await client.query(
          'INSERT INTO personal_bots(id,owner_id,config) VALUES($1,$2,$3),($4,$5,$6)',
          [botA, ownerA, reservedConfigA, botB, ownerB, reservedConfigB],
        );
        await client.query(`
          DO $$
          DECLARE r record;
          BEGIN
            EXECUTE format('ALTER SCHEMA public OWNER TO %I', '${roleName}');
            FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
              EXECUTE format('ALTER TABLE public.%I OWNER TO %I', r.tablename, '${roleName}');
            END LOOP;
            FOR r IN SELECT sequencename FROM pg_sequences WHERE schemaname = 'public' LOOP
              EXECUTE format('ALTER SEQUENCE public.%I OWNER TO %I', r.sequencename, '${roleName}');
            END LOOP;
            FOR r IN
              SELECT p.oid::regprocedure AS sig
                FROM pg_proc p
                JOIN pg_namespace n ON n.oid = p.pronamespace
               WHERE n.nspname = 'public'
                 AND p.prokind = 'f'
            LOOP
              EXECUTE format('ALTER FUNCTION %s OWNER TO %I', r.sig, '${roleName}');
            END LOOP;
          END $$;
        `);
      });

      const ownerUrl = new URL(connectionString!);
      ownerUrl.username = roleName;
      ownerUrl.password = rolePass;
      ownerUrl.pathname = `/${dbName}`;
      ownerUrl.search = '';

      // Verify the migrator role is genuinely NOSUPERUSER + NOBYPASSRLS and owns personal_bots.
      await sql(ownerUrl.toString(), async (client) => {
        const roleInfo = (
          await client.query(
            `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
          )
        ).rows[0];
        expect(roleInfo).toEqual({ rolsuper: false, rolbypassrls: false });
        // Before 0085 runs, FORCE RLS is active and without app.current_owner_id the table owner sees 0 rows.
        expect((await client.query('SELECT count(*)::int AS n FROM personal_bots')).rows[0].n).toBe(
          0,
        );
      });

      // Run 0085 migration directly as the non-BYPASSRLS table owner with NO app.current_owner_id set.
      const migration0085 = await readFile(
        new URL('0085_personal_bot_mcp_bindings.sql', migrations),
        'utf8',
      );
      await sql(ownerUrl.toString(), async (client) => {
        await client.query(migration0085);
        // After 0085 completes, FORCE RLS is restored so the table owner again sees 0 rows without app.current_owner_id.
        expect((await client.query('SELECT count(*)::int AS n FROM personal_bots')).rows[0].n).toBe(
          0,
        );
      });

      // Verify full 0085 baseline classification passes (reporting explicit_upgrade_required
      // now that 0090 is the target), FORCE RLS is still enabled on personal_bots,
      // and both owners' historical Bots were cleaned in-place.
      await deployment(adminDbUrl.toString(), async (db) => {
        expect(await db.classify()).toMatchObject({
          kind: 'supported',
          version: '0085',
          reason: 'explicit_upgrade_required',
        });
      });
      await sql(adminDbUrl.toString(), async (client) => {
        const rlsState = (
          await client.query(
            `SELECT relrowsecurity, relforcerowsecurity
               FROM pg_class
              WHERE relname = 'personal_bots' AND relnamespace = 'public'::regnamespace`,
          )
        ).rows[0];
        expect(rlsState).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
        const rows = (
          await client.query(
            'SELECT id, revision, config FROM personal_bots WHERE id = ANY($1::uuid[])',
            [[botA, botB]],
          )
        ).rows;
        const byId = new Map(rows.map((r) => [r.id, r]));
        expect(byId.get(botA)).toEqual({
          id: botA,
          revision: 2,
          config: { ...reservedConfigA, tool_ids: ['workspace_read'] },
        });
        expect(byId.get(botB)).toEqual({
          id: botB,
          revision: 2,
          config: { ...reservedConfigB, tool_ids: ['list_tasks', 'finish_goal'] },
        });
      });
    } finally {
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => {});
      await admin.query(`DROP ROLE IF EXISTS "${roleName}"`).catch(() => {});
      await admin.end();
      await rm(dir0084, { recursive: true, force: true });
    }
  }, 90_000);

  it('upgrades 0089 to 0090 and verifies external action approval baseline drift', async () => {
    await isolatedAtRepoVersion(
      connectionString!,
      '0089',
      async (url) => {
        await deployment(url, async (db) => {
          expect(await db.classify()).toMatchObject({ kind: 'supported', version: '0089' });
          expect((await db.upgrade()).version).toBe('0098');
          expect((await db.initialize()).version).toBe('0098');
        });
        await sql(url, async (client) => {
          await client.query(
            'DROP TRIGGER external_action_approval_pair ON external_action_approvals',
          );
        });
        await deployment(url, async (db) => {
          expect(await db.classify()).toMatchObject({
            kind: 'unknown',
            version: '0098',
            reason: 'baseline_additional_constraints_mismatch',
          });
        });
      },
      { databasePrefix: 'external_action_upgrade' },
    );
  }, 90_000);

  it('upgrades 0085 to 0086 adding message_attachments composite FK, forced RLS, and baseline drift protection', async () => {
    await isolatedAtRepoVersion(
      connectionString!,
      '0085',
      async (url) => {
        const owner = randomUUID();
        const bot = randomUUID();
        const conversation = randomUUID();
        const message = randomUUID();
        const objectId = randomUUID();
        const objectId2 = randomUUID();
        const attachmentId = randomUUID();

        await sql(url, async (client) => {
          await client.query('INSERT INTO users(id,auth_email) VALUES($1,$2)', [
            owner,
            `${owner}@local.invalid`,
          ]);
          await client.query('INSERT INTO personal_bots(id,owner_id,config) VALUES($1,$2,$3)', [
            bot,
            owner,
            {
              name: 'Attachment Upgrade Bot',
              introduction: '',
              role: '',
              instructions: '',
              model_selection: null,
              tool_ids: [],
              workspace_ids: [],
            },
          ]);
          await client.query('INSERT INTO conversations(id,owner_id,bot_id) VALUES($1,$2,$3)', [
            conversation,
            owner,
            bot,
          ]);
          await client.query(
            `INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user','hello')`,
            [message, owner, conversation],
          );
          await client.query(
            `INSERT INTO stored_objects(id,owner_id,category,storage_key,original_filename,content_type,byte_size,sha256,status,bound)
             VALUES($1,$2,'attachment','attachments/test.pdf','test.pdf','application/pdf',128,$3,'committed',true),
                   ($4,$2,'attachment','attachments/test2.pdf','test2.pdf','application/pdf',128,$3,'committed',true)`,
            [objectId, owner, 'a'.repeat(64), objectId2],
          );
        });

        await deployment(url, async (db) => {
          expect(await db.classify()).toMatchObject({ kind: 'supported', version: '0085' });
          await expect(db.initialize()).rejects.toMatchObject({
            code: 'explicit_upgrade_required',
          });
          expect((await db.upgrade()).version).toBe('0098');
          expect(await db.classify()).toMatchObject({
            kind: 'supported',
            version: '0098',
            reason: 'target_schema_verified',
          });
        });

        await sql(url, async (client) => {
          const rlsState = (
            await client.query(
              `SELECT relrowsecurity, relforcerowsecurity
                 FROM pg_class
                WHERE relname = 'message_attachments' AND relnamespace = 'public'::regnamespace`,
            )
          ).rows[0];
          expect(rlsState).toEqual({ relrowsecurity: true, relforcerowsecurity: true });

          await client.query(
            `INSERT INTO message_attachments
              (id,owner_id,conversation_id,message_id,object_id,position,filename,content_type,byte_size,sha256,kind,parse_status,extracted_meta)
             VALUES($1,$2,$3,$4,$5,0,'test.pdf','application/pdf',128,$6,'pdf','ready','{}'::jsonb)`,
            [attachmentId, owner, conversation, message, objectId, 'a'.repeat(64)],
          );
          // Cross-conversation FK must fail against composite UNIQUE (owner_id, conversation_id, id).
          await expect(
            client.query(
              `INSERT INTO message_attachments
                (id,owner_id,conversation_id,message_id,object_id,position,filename,content_type,byte_size,sha256,kind,parse_status,extracted_meta)
               VALUES($1,$2,$3,$4,$5,1,'bad.pdf','application/pdf',128,$6,'pdf','ready','{}'::jsonb)`,
              [randomUUID(), owner, randomUUID(), message, objectId2, 'a'.repeat(64)],
            ),
          ).rejects.toMatchObject({ code: '23503' });

          await client.query('ALTER TABLE message_attachments NO FORCE ROW LEVEL SECURITY');
        });

        await deployment(url, async (db) => {
          expect(await db.classify()).toMatchObject({
            kind: 'unknown',
            version: '0098',
            reason: 'baseline_row_security_mismatch',
          });
        });
      },
      { databasePrefix: 'attachments_0086' },
    );
  }, 90_000);

  it('upgrades 0086 to 0087 and detects drift in recurring reminder isolation', async () => {
    await isolatedAtRepoVersion(
      connectionString!,
      '0086',
      async (url) => {
        await deployment(url, async (db) => {
          expect(await db.classify()).toMatchObject({
            kind: 'supported',
            version: '0086',
            reason: 'explicit_upgrade_required',
          });
          await expect(db.initialize()).rejects.toMatchObject({
            code: 'explicit_upgrade_required',
          });
          expect((await db.upgrade()).version).toBe('0098');
          expect(await db.classify()).toMatchObject({
            kind: 'supported',
            version: '0098',
            reason: 'target_schema_verified',
          });
        });
        await sql(url, async (client) => {
          await client.query(
            'ALTER TABLE recurring_reminder_exceptions NO FORCE ROW LEVEL SECURITY',
          );
        });
        await deployment(url, async (db) => {
          expect(await db.classify()).toMatchObject({
            kind: 'unknown',
            version: '0098',
            reason: 'baseline_row_security_mismatch',
          });
        });
      },
      { databasePrefix: 'recurring_0087' },
    );
  }, 90_000);

  it('upgrades 0088 to 0089, cleans inert sandbox_run under non-BYPASSRLS, and detects drift in run_artifacts RLS', async () => {
    const ownerRole = `mig0089_owner_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    try {
      await isolatedAtRepoVersion(
        connectionString!,
        '0088',
        async (url) => {
          const owner = randomUUID();
          const botId = randomUUID();
          await sql(url, async (client) => {
            await client.query('INSERT INTO users(id,auth_email) VALUES($1,$2)', [
              owner,
              `${owner}@fixture.test`,
            ]);
            await client.query(`SELECT set_config('app.current_owner_id', $1, false)`, [owner]);
            await client.query(
              'INSERT INTO personal_bots(id,owner_id,config) VALUES($1,$2,$3::jsonb)',
              [
                botId,
                owner,
                JSON.stringify({
                  name: 'Legacy Sandbox Bot',
                  introduction: '',
                  role: '',
                  instructions: '',
                  model_selection: null,
                  tool_ids: ['list_tasks', 'sandbox_run', 'get_user_prefs'],
                  workspace_ids: [],
                }),
              ],
            );
            await client.query(
              `CREATE ROLE ${ownerRole} NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS LOGIN PASSWORD 'pw'`,
            );
            await client.query(`GRANT USAGE, CREATE ON SCHEMA public TO ${ownerRole}`);
            await client.query(`ALTER TABLE personal_bots OWNER TO ${ownerRole}`);
            await client.query(`ALTER TABLE stored_objects OWNER TO ${ownerRole}`);
            await client.query(`ALTER TABLE tool_invocations OWNER TO ${ownerRole}`);
            await client.query(`ALTER TABLE schema_migrations OWNER TO ${ownerRole}`);
            await client.query(`GRANT SELECT, REFERENCES ON agent_runs TO ${ownerRole}`);
            await client.query(`GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO ${ownerRole}`);
          });
          const ownerUrl = new URL(url);
          ownerUrl.username = ownerRole;
          ownerUrl.password = 'pw';
          const { readFile } = await import('node:fs/promises');
          const migration0089 = await readFile(
            new URL('../../infra/migrations/0089_sandbox_artifacts.sql', import.meta.url),
            'utf8',
          );
          await sql(ownerUrl.toString(), async (client) => {
            await client.query(migration0089);
          });
          await deployment(url, async (db) => {
            expect(await db.classify()).toMatchObject({
              kind: 'supported',
              version: '0089',
              reason: 'explicit_upgrade_required',
            });
          });
          await sql(url, async (client) => {
            const bot = (
              await client.query('SELECT revision, config FROM personal_bots WHERE id=$1', [botId])
            ).rows[0];
            expect(bot.revision).toBe(2);
            expect(bot.config.tool_ids).toEqual(['list_tasks', 'get_user_prefs']);
            const rls = (
              await client.query(
                `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
                 WHERE relname IN ('personal_bots','run_artifacts','run_chart_inspections')
                   AND relnamespace='public'::regnamespace ORDER BY relname`,
              )
            ).rows;
            expect(rls).toEqual([
              { relname: 'personal_bots', relrowsecurity: true, relforcerowsecurity: true },
              { relname: 'run_artifacts', relrowsecurity: true, relforcerowsecurity: true },
              { relname: 'run_chart_inspections', relrowsecurity: true, relforcerowsecurity: true },
            ]);
            await client.query('ALTER TABLE run_artifacts NO FORCE ROW LEVEL SECURITY');
          });
          await deployment(url, async (db) => {
            expect(await db.classify()).toMatchObject({
              kind: 'unknown',
              version: '0089',
              reason: 'baseline_row_security_mismatch',
            });
          });
        },
        { databasePrefix: 'sandbox_0089' },
      );
    } finally {
      await sql(connectionString!, async (client) => {
        await client.query(`DROP ROLE IF EXISTS "${ownerRole}"`);
      });
    }
  }, 90_000);

  it('upgrades 0090 without backfilling skill restrictions and detects declaration column drift', async () => {
    await isolatedAtRepoVersion(
      connectionString!,
      '0090',
      async (url) => {
        const skill = randomUUID();
        await sql(url, async (client) => {
          await client.query('BEGIN');
          await client.query('INSERT INTO personal_skills(id,owner_id) VALUES($1,$2)', [
            skill,
            randomUUID(),
          ]);
          await client.query(
            "INSERT INTO personal_skill_revisions(skill_id,revision,name,description,body) VALUES($1,1,'legacy','description','original')",
            [skill],
          );
          await client.query('COMMIT');
        });
        await deployment(url, async (db) => {
          expect(await db.classify()).toMatchObject({
            kind: 'supported',
            version: '0090',
            reason: 'explicit_upgrade_required',
          });
          expect((await db.upgrade()).version).toBe('0098');
          expect((await db.initialize()).version).toBe('0098');
        });
        await sql(url, async (client) => {
          expect(
            (
              await client.query(
                'SELECT revision,body,allowed_tools FROM personal_skill_revisions WHERE skill_id=$1',
                [skill],
              )
            ).rows,
          ).toEqual([{ revision: 1, body: 'original', allowed_tools: null }]);
          await client.query('ALTER TABLE personal_skill_revisions DROP COLUMN allowed_tools');
        });
        await deployment(url, async (db) => {
          expect(await db.classify()).toMatchObject({ kind: 'unknown', version: '0098' });
        });
      },
      { databasePrefix: 'skills_0091' },
    );
  }, 90_000);
});
