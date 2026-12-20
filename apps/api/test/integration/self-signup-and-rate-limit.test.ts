import { expect, test } from 'bun:test';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createConfiguredAccountService } from '../../src/bootstrap/identity.js';
import { createSignupService, runIdentityMailTick } from '../../src/features/identity/public.js';
import { consumeIdentityQuota } from '../../src/features/identity/security/rate-limit.js';
import type { IdentityMailConfig } from '../../src/features/identity/delivery/transport.js';
import { serve } from '../../src/http/server.js';
import { consumeApiRateLimit } from '../../src/platform/rate-limit/api-rate-limit.js';
import { identityKeysFixture } from '../helpers/identity-security.js';
import { createRlsTestDatabase, createSecondaryPool } from '../helpers/pg.js';
import { createIntegrationDatabase, databaseUrl } from './setup.js';

const pgTest = databaseUrl ? test : test.skip;
pgTest(
  'PG16: signup, queued mail, admission, duplicate and concurrent verification over HTTP',
  async () => {
    const db = await createRlsTestDatabase(databaseUrl!);
    const { pool } = db;
    // The fixture connection owns DDL and mail delivery. HTTP races must use
    // separate restricted connections, not serialize through the single-client RLS fixture.
    const appPool = createSecondaryPool(db.appPool, 4);
    const origin = process.env.APP_ORIGIN ?? 'http://localhost:3000';
    const keys = identityKeysFixture();
    const secret = randomBytes(32).toString('hex');
    const sent: string[] = [];
    const mail: IdentityMailConfig = {
      origin,
      from: 'noreply@example.test',
      send: async (message) => {
        sent.push(message.text);
        return { status: 'submitted' };
      },
    };
    const accountService = createConfiguredAccountService(appPool, {
      secret,
      origin,
      keys,
      workspaceStatus: async () => ({ state: 'unconfigured', ownerIds: [] }),
    });
    const server = serve({
      port: 0,
      deps: {
        pool: appPool,
        accountService,
        signupService: createSignupService(appPool, { secret, origin, keys, mail }),
        registrationMode: 'open',
        apiRateLimitEnabled: true,
        apiRateLimitKey: keys.rateLimit.key,
      },
    });
    try {
      if (!server.listening) await once(server, 'listening');
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/auth/`;
      const post = (path: string, body: unknown) =>
        fetch(base + path, {
          method: 'POST',
          headers: { origin, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      const input = { email: 'member@example.test', password: 'correct password' };
      expect(
        (
          await post('initialize', {
            login_name: 'admin',
            display_name: 'Admin',
            password: 'test administrator',
          })
        ).status,
      ).toBe(201);
      expect(await (await fetch(base + 'status')).json()).toMatchObject({
        data: { state: 'ready', registration_mode: 'open' },
      });
      const first = await post('sign-up', input);
      expect(first.status).toBe(202);
      expect(first.headers.getSetCookie()).toEqual([]);
      expect(
        (
          await pool.query(`SELECT a.source, c.verified_at, u.auth_email, (p.password_hash IS NOT NULL) AS credential
      FROM users u JOIN auth_accounts p ON p.user_id=u.id LEFT JOIN identity_account_admissions a ON a.user_id=u.id
      LEFT JOIN identity_contacts c ON c.user_id=u.id WHERE u.id IN (SELECT user_id FROM identity_challenges WHERE purpose='signup_verify')`)
        ).rows,
      ).toEqual([
        {
          source: null,
          verified_at: null,
          auth_email: expect.stringMatching(/^[0-9a-f]{64}@local\.invalid$/),
          credential: true,
        },
      ]);
      expect((await post('sign-in', input)).status).toBe(401);
      async function receive() {
        await runIdentityMailTick(pool, { keys, mail });
        const link = sent
          .at(-1)
          ?.split('\n')
          .find((line) => line.startsWith(`${origin}/sign-up/verify#token=`));
        expect(link).toBeDefined();
        return link!.split('#token=')[1]!;
      }
      const previous = await receive();
      const replacement = { ...input, password: 'second password' };
      expect((await post('sign-up', replacement)).status).toBe(202);
      const token = await receive();
      expect(token).not.toEqual(previous);
      expect((await post('sign-up/verify', { token: previous })).status).toBe(409);
      await pool.query(`CREATE FUNCTION fail_contact() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture'; END $$;
      CREATE TRIGGER fail_contact BEFORE INSERT ON identity_contacts FOR EACH ROW EXECUTE FUNCTION fail_contact()`);
      expect((await post('sign-up/verify', { token })).status).toBe(503);
      expect(
        (
          await pool.query(`SELECT consumed_at,source FROM identity_challenges LEFT JOIN identity_account_admissions USING(user_id)
      WHERE purpose='signup_verify' AND revoked_at IS NULL`)
        ).rows,
      ).toEqual([{ consumed_at: null, source: null }]);
      await pool.query('DROP TRIGGER fail_contact ON identity_contacts');
      const outcomes = await Promise.all([
        post('sign-up/verify', { token }),
        post('sign-up/verify', { token }),
      ]);
      expect(outcomes.map((result) => result.status).sort()).toEqual([200, 409]);
      expect(
        (
          await pool.query(`SELECT a.owner_id = i.user_id AS matched
        FROM security_audit_events a JOIN identity_account_admissions i ON i.source='self_signup'
        WHERE a.event_type='auth.sign_up' AND a.metadata->>'action'='self_signup'`)
        ).rows,
      ).toEqual([{ matched: true }]);
      expect(
        (
          await pool.query(`SELECT source,verified_at,consumed_at FROM identity_challenges JOIN identity_account_admissions USING(user_id)
      JOIN identity_contacts USING(user_id) WHERE purpose='signup_verify' AND revoked_at IS NULL`)
        ).rows,
      ).toEqual([
        { source: 'self_signup', verified_at: expect.any(Date), consumed_at: expect.any(Date) },
      ]);
      expect((await post('sign-up', input)).status).toBe(202);
      await runIdentityMailTick(pool, { keys, mail });
      expect(sent).toHaveLength(2);
      expect((await post('sign-in', input)).status).toBe(401);
      const signed = await post('sign-in', replacement);
      expect(signed.status).toBe(200);
      expect(signed.headers.getSetCookie().length).toBeGreaterThan(0);
      expect((await post('sign-up', { ...input, email: 'Member@example.test' })).status).toBe(429);
    } finally {
      server.close();
      server.closeAllConnections();
      await appPool.end();
      await db.close();
    }
  },
  30000,
);

pgTest(
  'PG16: concurrent fixed-window charges serialize, expire, and isolate subjects and scopes',
  async () => {
    const db = await createIntegrationDatabase();
    try {
      const key = randomBytes(32);
      const charge = (subject = 'member', scope = 'fixture') =>
        consumeApiRateLimit(
          db.pool,
          { scope, dimension: 'owner', subject, limit: 2, windowSeconds: 3600 },
          key,
        );
      const results = await Promise.allSettled([charge(), charge(), charge(), charge()]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
      for (const result of results)
        if (result.status === 'rejected')
          expect(result.reason).toMatchObject({
            code: 429,
            errorCode: 'RATE_LIMITED',
            details: { retry_after_seconds: expect.any(Number) },
          });
      await charge('other');
      await charge('member', 'other');
      const { rows } = await db.pool.query(
        'SELECT octet_length(subject_digest) AS bytes,count FROM identity_rate_limits ORDER BY count',
      );
      expect(rows).toEqual([
        { bytes: 32, count: 1 },
        { bytes: 32, count: 1 },
        { bytes: 32, count: 3 },
      ]);
      // Both use the same sweep, but identity keeps expired windows for another day.
      await consumeIdentityQuota(db.pool, identityKeysFixture(), 'forgot', {
        ip: '192.0.2.1',
        address: 'member@example.test',
      });
      await db.pool.query(
        "UPDATE identity_rate_limits SET window_started_at=window_started_at-interval '1 hour',expires_at=expires_at-interval '1 hour'",
      );
      await charge();
      await runIdentityMailTick(db.pool);
      expect(
        (
          await db.pool.query(
            'SELECT action,dimension,count FROM identity_rate_limits ORDER BY action,dimension',
          )
        ).rows,
      ).toEqual([
        { action: 'fixture', dimension: 'actor', count: 1 },
        { action: 'forgot', dimension: 'address', count: 1 },
        { action: 'forgot', dimension: 'ip', count: 1 },
      ]);
    } finally {
      await db.close();
    }
  },
  30000,
);
