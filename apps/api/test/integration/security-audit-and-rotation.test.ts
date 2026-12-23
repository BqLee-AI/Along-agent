import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { rotateCredentials } from '../../src/bin/rotate-credentials.js';
import { runWithDbOwner } from '../../src/db/rls-context.js';
import { withTransaction } from '../../src/db/transaction.js';
import { createApp } from '../../src/http/app.js';
import {
  listOwnerSecurityAuditEvents,
  ownerAuditPage,
  recordSecurityAuditEvent,
} from '../../src/platform/audit/security-audit.js';
import {
  credentialKey,
  decryptCredential,
  encryptCredential,
} from '../../src/features/model-providers/configuration/crypto.js';
import {
  createProvider,
  updateProvider,
} from '../../src/features/model-providers/configuration/service.js';
import {
  openEmailCredential,
  sealEmailCredential,
} from '../../src/features/email-connectors/crypto.js';
import { loadCredentialKey } from '../../src/features/office-connectors/learning/feishu.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const suite = databaseUrl ? describe : describe.skip;
suite('security audit and credential rotation on PG16', () => {
  let db: IntegrationDatabase;
  const saved = new Map(
    [
      'APP_CREDENTIAL_KEYRING_FILE',
      'APP_CREDENTIAL_KEYRING_JSON',
      'MODEL_PROVIDER_ENCRYPTION_KEY',
      'FEISHU_CREDENTIAL_KEY',
      'BETTER_AUTH_SECRET',
      'BETTER_AUTH_PREVIOUS_SECRETS',
    ].map((name) => [name, process.env[name]] as const),
  );
  beforeAll(async () => {
    db = await createIntegrationDatabase();
    for (const key of saved.keys()) delete process.env[key];
    process.env.BETTER_AUTH_SECRET = randomBytes(32).toString('hex');
  });
  afterAll(async () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await db?.close();
  });
  test('anonymous inserts stay private; committed evidence cannot be rewritten or removed', async () => {
    const ownerId = randomUUID();
    await recordSecurityAuditEvent(db.pool, {
      ownerId: null,
      eventType: 'auth.sign_in',
      outcome: 'failed',
    });
    await recordSecurityAuditEvent(db.pool, {
      ownerId,
      eventType: 'auth.sign_in',
      outcome: 'succeeded',
      metadata: { action: 'login', apiKey: 'private' },
    });
    const page = await listOwnerSecurityAuditEvents(db.pool, ownerId, {});
    expect(page.items.map((item) => item.outcome)).toEqual(['succeeded']);
    const id = page.items[0]!.id;
    for (const statement of [
      "UPDATE security_audit_events SET outcome='failed' WHERE id=$1",
      'DELETE FROM security_audit_events WHERE id=$1',
    ]) {
      // Trigger behavior is separate from RLS: the integration role may be
      // subject to FORCE, so authorize this test transaction to reach it.
      await expect(
        withTransaction(db.pool, async (client) => {
          await client.query("SELECT set_config('app.current_owner_id',$1,true)", [ownerId]);
          await client.query(
            'CREATE POLICY exercise_append_only ON security_audit_events FOR ALL USING (true)',
          );
          await client.query(statement, [id]);
        }),
      ).rejects.toMatchObject({ code: 'P0001' });
    }
    await withTransaction(db.pool, async (client) => {
      await client.query("SELECT set_config('app.current_owner_id',$1,true)", [ownerId]);
      expect(
        (await client.query('SELECT metadata,outcome FROM security_audit_events WHERE id=$1', [id]))
          .rows,
      ).toEqual([{ metadata: { action: 'login' }, outcome: 'succeeded' }]);
      await expect(
        recordSecurityAuditEvent(client, {
          ownerId: randomUUID(),
          eventType: 'auth.sign_in',
          outcome: 'succeeded',
        }),
      ).rejects.toThrow('audit owner mismatch');
    });
    await expect(
      runWithDbOwner(ownerId, () => listOwnerSecurityAuditEvents(db.pool, randomUUID())),
    ).rejects.toThrow('audit owner mismatch');
  });
  test('forced RLS restricts raw SELECT and INSERT independently of the owner projection', async () => {
    const ownerId = randomUUID(),
      other = randomUUID();
    for (const owner of [ownerId, other, null])
      await recordSecurityAuditEvent(db.pool, {
        ownerId: owner,
        eventType: 'auth.sign_in',
        outcome: 'failed',
      });
    // In CI the migration role bypasses RLS. Exercise an ordinary role in the
    // same schema and roll its creation back with the intentionally denied insert.
    const rollback = new Error('discard temporary role');
    await expect(
      withTransaction(db.pool, async (client) => {
        const {
          rows: [role],
        } = await client.query(
          `SELECT rolsuper OR rolbypassrls AS bypass,quote_ident(current_schema()) AS schema FROM pg_roles WHERE rolname=current_user`,
        );
        if (role.bypass) {
          const name = `audit_reader_${randomUUID().replaceAll('-', '')}`;
          await client.query(
            `CREATE ROLE ${name} NOLOGIN; GRANT USAGE ON SCHEMA ${role.schema} TO ${name}; GRANT SELECT,INSERT ON security_audit_events TO ${name}; SET LOCAL ROLE ${name}`,
          );
        }
        await client.query("SELECT set_config('app.current_owner_id',$1,true)", [ownerId]);
        expect((await client.query('SELECT owner_id FROM security_audit_events')).rows).toEqual([
          { owner_id: ownerId },
        ]);
        await client.query(
          `INSERT INTO security_audit_events(id,owner_id,event_type,outcome) VALUES(gen_random_uuid(),NULL,'auth.sign_in','failed')`,
        );
        await expect(
          client.query(
            `INSERT INTO security_audit_events(id,owner_id,event_type,outcome) VALUES(gen_random_uuid(),$1,'auth.sign_in','failed')`,
            [other],
          ),
        ).rejects.toMatchObject({ code: '42501' });
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });
  test('real signed sessions retain owner isolation and unambiguous cursors across HMAC rotation', async () => {
    const a = await seedAdmittedSession(db.pool),
      b = await seedAdmittedSession(db.pool);
    await withTransaction(db.pool, async (client) => {
      for (const ownerId of [a.userId, b.userId, a.userId])
        await recordSecurityAuditEvent(client, {
          ownerId,
          actorId: b.userId,
          eventType: 'auth.session_revoke',
          outcome: 'succeeded',
          ipAddress: '192.0.2.1',
          requestId: 'private-id',
          metadata: { action: 'revoke', note: 'private' },
        });
    });
    process.env.BETTER_AUTH_PREVIOUS_SECRETS = process.env.BETTER_AUTH_SECRET!;
    process.env.BETTER_AUTH_SECRET = randomBytes(32).toString('hex');
    const app = createApp({ pool: db.pool });
    const read = (token: string, before?: string) =>
      app.handle(
        new Request(
          `http://localhost/api/v1/me/audit-events?limit=1${before ? '&before=' + before : ''}`,
          { headers: { cookie: `better-auth.session_token=${token}` } },
        ),
      );
    const res = await read(a.token);
    expect(res.status).toBe(200);
    const response = z.object({ data: ownerAuditPage });
    const first = response.parse(await res.json()).data;
    expect(first.next_cursor).toBeString();
    const second = response.parse(await (await read(a.token, first.next_cursor!)).json()).data;
    const other = response.parse(await (await read(b.token)).json()).data;
    expect(second.next_cursor).toBeNull();
    expect(other.next_cursor).toBeNull();
    expect(new Set([first, second, other].map((p) => p.items[0]!.id)).size).toBe(3);
    expect(JSON.stringify(first)).not.toContain('private');
    expect(JSON.stringify(first)).not.toContain(b.userId);
    expect(JSON.stringify(first)).not.toContain('192.0.2.1');
    delete process.env.BETTER_AUTH_PREVIOUS_SECRETS;
    expect((await read(a.token)).status).toBe(401);
  });
  test('batch size one migrates every credential family, retains historical provider versions and skips current rows', async () => {
    const pool = db.pool;
    const { userId: owner, sessionId } = await seedAdmittedSession(pool);
    process.env.MODEL_PROVIDER_ENCRYPTION_KEY = randomBytes(32).toString('base64');
    process.env.FEISHU_CREDENTIAL_KEY = randomBytes(32).toString('base64');
    const model = credentialKey(),
      feishu = loadCredentialKey()!;
    const provider = await createProvider(pool, owner, 'synthetic');
    for (const api_key of ['first', 'second'])
      await updateProvider(pool, owner, provider.id, {
        credential: { action: 'replace', api_key },
      });
    const mail = {
      ownerId: owner,
      connectionId: randomUUID(),
      emailAddress: 'User@Example.test',
      imapHost: 'imap.example.test',
      imapPort: 993,
      tlsMode: 'imaps' as const,
    };
    await pool.query(
      `INSERT INTO email_connections(owner_id,id,email_address,imap_host,imap_port,tls_mode,credential_ciphertext) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        owner,
        mail.connectionId,
        mail.emailAddress,
        mail.imapHost,
        mail.imapPort,
        mail.tlsMode,
        sealEmailCredential(model, mail, 'mail'),
      ],
    );
    const revision = randomUUID(),
      attempt = randomUUID(),
      binding = randomUUID(),
      pairing = randomUUID(),
      channelBinding = randomUUID(),
      channelPairing = randomUUID(),
      channelInbound = randomUUID(),
      app = 'cli_test';
    const fixtures: [string, string, string, Buffer][] = [
      ['tencent_docs_connections', 'token_ciphertext', `tencent-docs/1:${revision}`, model],
      ['feishu_bot_connections', 'secret_ciphertext', `feishu-bot/${app}/secret/1`, feishu],
      [
        'office_learning_grants',
        'access_ciphertext',
        `office-learning/${app}/documents/access/1`,
        feishu,
      ],
      [
        'office_learning_grants',
        'refresh_ciphertext',
        `office-learning/${app}/documents/refresh/1`,
        feishu,
      ],
      [
        'office_learning_device_attempts',
        'device_ciphertext',
        `office-learning/${app}/documents/device/${attempt}/1`,
        feishu,
      ],
      ['news_wechat_bindings', 'credential_ciphertext', `wechat:binding:${binding}`, model],
      ['news_wechat_pairings', 'secret_ciphertext', `wechat:pairing:${pairing}`, model],
      ['channel_bindings', 'credential_ciphertext', `wechat:binding:${channelBinding}`, model],
      ['channel_pairings', 'secret_ciphertext', `wechat:pairing:${channelPairing}`, model],
      [
        'channel_inbound_messages',
        'payload_ciphertext',
        `channel:inbound:${channelInbound}`,
        model,
      ],
    ];
    const encoded = fixtures.map(([table, , purpose, key]) =>
      encryptCredential(key, owner, purpose, table),
    );
    await pool.query(
      `INSERT INTO tencent_docs_connections(owner_id,revision,token_ciphertext,space_id,space_title) VALUES ($1,$2,$3,'test','test')`,
      [owner, revision, encoded[0]],
    );
    await pool.query(
      `INSERT INTO feishu_bot_connections(owner_id,attempt_id,expires_at,app_id,bot_name,secret_ciphertext) VALUES($1,$2,now(),$3,'test',$4)`,
      [owner, attempt, app, encoded[1]],
    );
    await pool.query(
      `INSERT INTO office_learning_grants(owner_id,purpose,app_id,authorization_app_id,authorization_revision,access_ciphertext,refresh_ciphertext) VALUES($1,'documents',$2,$2,$3,$4,$5)`,
      [owner, app, attempt, encoded[2], encoded[3]],
    );
    await pool.query(
      `INSERT INTO office_learning_device_attempts(owner_id,purpose,attempt_id,session_id,grant_revision,device_ciphertext,expires_at,next_poll_at,interval_seconds) VALUES($1,'documents',$2,$3,$4,$5,now()+interval '1 hour',now(),5)`,
      [owner, attempt, sessionId, revision, encoded[4]],
    );
    await pool.query(
      `INSERT INTO office_learning_oauth(owner_id,purpose,session_id,grant_revision,state_hash,verifier,expires_at) VALUES($1,'documents',$2,$3,'test',$4,now()+interval '1 hour')`,
      [owner, sessionId, revision, randomBytes(32).toString('base64url')],
    );
    await pool.query(
      `INSERT INTO news_wechat_bindings(owner_id,id,platform_user_id,credential_ciphertext) VALUES($1,$2,'test',$3)`,
      [owner, binding, encoded[5]],
    );
    await pool.query(
      `INSERT INTO news_wechat_pairings(owner_id,id,secret_ciphertext,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')`,
      [owner, pairing, encoded[6]],
    );
    await pool.query(
      `INSERT INTO channel_bindings(id,owner_id,channel_kind,platform_user_id,credential_ciphertext,status) VALUES($1,$2,'wechat_ilink','ch-test',$3,'active')`,
      [channelBinding, owner, encoded[7]],
    );
    await pool.query(
      `INSERT INTO channel_pairings(owner_id,channel_kind,id,secret_ciphertext,expires_at) VALUES($1,'wechat_ilink',$2,$3,now()+interval '1 hour')`,
      [owner, channelPairing, encoded[8]],
    );
    await pool.query(
      `INSERT INTO channel_inbound_messages(id,owner_id,channel_kind,binding_id,external_message_id,idempotency_key,message_kind,payload_ciphertext,status,admit_deadline_at)
       VALUES($1,$2,'wechat_ilink',$3,'ext-rot',$4,'text',$5,'received',now()+interval '15 minutes')`,
      [channelInbound, owner, channelBinding, `in:${channelInbound}`, encoded[9]],
    );
    const keys = { k1: randomBytes(32).toString('base64'), k2: randomBytes(32).toString('base64') };
    const run = (apply: boolean) => rotateCredentials(pool, { apply, batchSize: 1 });
    const read = async (table: string, column: string) =>
      (await pool.query(`SELECT ${column} AS value FROM ${table} WHERE owner_id=$1`, [owner]))
        .rows[0].value as string;
    process.env.APP_CREDENTIAL_KEYRING_JSON = JSON.stringify({ active: 'k1', keys });
    const plan = await run(false);
    expect(plan.rotated).toBe(0);
    expect(plan.wouldRotate).toBe(13);
    expect(await read('tencent_docs_connections', 'token_ciphertext')).toBe(encoded[0]!);
    const before = await listOwnerSecurityAuditEvents(pool, owner);
    expect(before.items.some((item) => item.event_type === 'credential.key_rotation')).toBe(false);
    const rotations = await Promise.all([run(true), run(true)]);
    expect(rotations[0].rotated + rotations[1].rotated).toBe(plan.wouldRotate);
    delete process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
    delete process.env.FEISHU_CREDENTIAL_KEY;
    process.env.APP_CREDENTIAL_KEYRING_JSON = JSON.stringify({
      active: 'k2',
      keys: { k2: keys.k2 },
    });
    await expect(run(true)).rejects.toThrow();
    process.env.APP_CREDENTIAL_KEYRING_JSON = JSON.stringify({ active: 'k2', keys });
    expect((await run(true)).rotated).toBe(plan.wouldRotate);
    process.env.APP_CREDENTIAL_KEYRING_JSON = JSON.stringify({
      active: 'k2',
      keys: { k2: keys.k2 },
    });
    expect((await run(true)).rotated).toBe(0);
    for (const [table, column, purpose] of fixtures) {
      const value = await read(table, column);
      expect(value.startsWith('v1:k2:')).toBe(true);
      expect(decryptCredential(credentialKey(), owner, purpose, value)).toBe(table);
    }
    expect((await read('office_learning_oauth', 'verifier')).startsWith('v1:k2:')).toBe(true);
    expect(
      openEmailCredential(
        credentialKey(),
        mail,
        await read('email_connections', 'credential_ciphertext'),
      ),
    ).toBe('mail');
    const versions = await pool.query(
      'SELECT credential_ciphertext FROM model_provider_versions WHERE owner_id=$1 AND credential_ciphertext IS NOT NULL',
      [owner],
    );
    expect(
      versions.rows
        .map((row) =>
          decryptCredential(credentialKey(), owner, provider.id, row.credential_ciphertext),
        )
        .sort(),
    ).toEqual(['first', 'second']);
    const page = await listOwnerSecurityAuditEvents(pool, owner, { limit: 100 });
    expect(page.items.filter((item) => item.event_type === 'credential.key_rotation')).toHaveLength(
      2 * plan.wouldRotate,
    );
    expect(page.items.some((item) => item.event_type === 'credential.model_provider')).toBe(true);
  });
});
