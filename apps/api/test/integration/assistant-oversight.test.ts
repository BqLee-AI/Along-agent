import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { BackgroundPauseStateSchema, EnvelopeSchema } from '@along/contracts';
import { createApp, type App } from '../../src/http/app.js';
import type { SeededSession } from '../../src/features/identity/session/seed.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const path = '/api/v1/oversight';
const origin = process.env.APP_ORIGIN ?? 'http://localhost:3000';

(databaseUrl ? describe : describe.skip)('account oversight on PostgreSQL', () => {
  let db: IntegrationDatabase;
  let app: App;
  beforeAll(async () => {
    db = await createIntegrationDatabase();
    app = newApp();
  });
  afterAll(async () => db?.close());
  function newApp() {
    return createApp({ pool: db.pool, tzdbVersion: 'fixture-v1' });
  }
  async function request(
    session: SeededSession,
    body?: object,
    options?: { origin?: string; csrf?: string },
  ) {
    const headers = new Headers({ cookie: `better-auth.session_token=${session.token}` });
    if (body) {
      headers.set('content-type', 'application/json');
      headers.set('origin', options?.origin ?? new URL(origin).origin);
      headers.set('x-csrf-token', options?.csrf ?? session.csrfToken);
    }
    const response = await app.handle(
      new Request(`http://localhost${path}${body ? '/background-pause' : ''}`, {
        method: body ? 'POST' : 'GET',
        headers,
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    );
    return {
      status: response.status,
      cache: response.headers.get('cache-control'),
      ...EnvelopeSchema.parse(await response.json()),
    };
  }

  test('persists timed and indefinite pause, isolates owners, resumes at PG expiry or on request', async () => {
    const owner = await seedAdmittedSession(db.pool);
    const other = await seedAdmittedSession(db.pool);
    const timed = await request(owner, { action: 'two-hours' });
    expect(timed.status).toBe(200);
    const pause = BackgroundPauseStateSchema.parse(timed.data);
    expect(pause.paused).toBe(true);
    expect(new Date(pause.until ?? '').getTime() - new Date(pause.updatedAt ?? '').getTime()).toBe(
      7_200_000,
    );
    app = newApp();
    expect(await request(owner)).toMatchObject({
      status: 200,
      cache: 'no-store',
      data: { pause: timed.data },
    });
    expect(await request(other)).toMatchObject({ data: { pause: { paused: false, until: null } } });
    await db.pool.query(
      `UPDATE account_background_pauses SET updated_at=clock_timestamp()-interval '3 hours',
        paused_until=clock_timestamp()-interval '1 hour' WHERE owner_id=$1`,
      [owner.userId],
    );
    expect(await request(owner)).toMatchObject({ data: { pause: { paused: false, until: null } } });
    expect(await request(owner, { action: 'indefinite' })).toMatchObject({
      data: { paused: true, until: null },
    });
    app = newApp();
    expect(await request(owner)).toMatchObject({ data: { pause: { paused: true, until: null } } });
    expect(await request(owner, { action: 'resume' })).toMatchObject({
      data: { paused: false, until: null },
    });
  });

  test('rejects client-supplied owner, bad CSRF/Origin and revoked session without changing pause', async () => {
    const owner = await seedAdmittedSession(db.pool);
    const other = await seedAdmittedSession(db.pool);
    expect(await request(other, { action: 'indefinite', ownerId: owner.userId })).toMatchObject({
      status: 400,
    });
    expect(await request(owner, { action: 'indefinite' }, { csrf: 'wrong' })).toMatchObject({
      status: 403,
    });
    expect(
      await request(owner, { action: 'indefinite' }, { origin: 'http://other.invalid' }),
    ).toMatchObject({ status: 403 });
    expect(await request(owner)).toMatchObject({ data: { pause: { paused: false } } });
    await db.pool.query('UPDATE sessions SET revoked_at=clock_timestamp() WHERE id=$1', [
      owner.sessionId,
    ]);
    expect(await request(owner)).toMatchObject({ status: 401, data: null });
    expect(await request(owner, { action: 'indefinite' })).toMatchObject({
      status: 401,
      data: null,
    });
  });

  test('requires the account time zone and pauses until the next local morning', async () => {
    const owner = await seedAdmittedSession(db.pool, { timezoneId: 'Asia/Shanghai' });
    const result = await request(owner, { action: 'until-tomorrow' });
    expect(result.status).toBe(200);
    const pause = BackgroundPauseStateSchema.parse(result.data);
    const localRequest = new Date(new Date(pause.updatedAt ?? '').getTime() + 8 * 3_600_000);
    localRequest.setUTCHours(0, 0, 0, 0);
    localRequest.setUTCDate(localRequest.getUTCDate() + 1);
    expect(pause.until).toBe(localRequest.toISOString());
    await db.pool.query('UPDATE users SET timezone_id=NULL WHERE id=$1', [owner.userId]);
    expect(await request(owner, { action: 'until-tomorrow' })).toMatchObject({ status: 400 });
    expect(await request(owner)).toMatchObject({ data: { pause: result.data } });
  });

  test('does not present a failed projection as empty or disclose a response after mid-read revocation', async () => {
    const owner = await seedAdmittedSession(db.pool);
    const recordedAt = new Date().toISOString();
    const entered = Promise.withResolvers<void>();
    const gated = Promise.withResolvers<void>();
    let revoke = false;
    app = createApp({
      pool: db.pool,
      tzdbVersion: 'fixture-v1',
      activityProjections: [
        {
          label: '读取失败的来源',
          read: async () => {
            throw new Error('fixture upstream unavailable');
          },
        },
        {
          label: '独立只读来源',
          read: async () => {
            if (revoke) {
              entered.resolve();
              await gated.promise;
            }
            return [
              {
                id: 'fixture:fact',
                recordedAt,
                category: 'quiet',
                status: 'checked',
                label: '已核对',
              },
            ];
          },
        },
      ],
    });
    expect(await request(owner)).toMatchObject({
      status: 200,
      data: { timeline: { unavailable: ['读取失败的来源'], entries: [{ label: '已核对' }] } },
    });
    revoke = true;
    const pending = request(owner);
    try {
      await Promise.race([
        entered.promise,
        pending.then(() => {
          throw new Error('request ended before reaching the projection');
        }),
      ]);
      await db.pool.query('UPDATE sessions SET revoked_at=clock_timestamp() WHERE id=$1', [
        owner.sessionId,
      ]);
    } finally {
      gated.resolve();
      app = newApp();
    }
    expect(await pending).toMatchObject({ status: 401, data: null });
  });

  test('reports the known background subtotal and incomplete older metering without attributing other owners or prior days', async () => {
    const owner = await seedAdmittedSession(db.pool);
    const other = await seedAdmittedSession(db.pool);
    await db.pool.query(
      `INSERT INTO account_inference_calls(id,owner_id,provider_version_id,purpose,started_at,charged_tokens,actual_tokens)
       VALUES (gen_random_uuid(),$1,$3,'memory',now(),17,17),
              (gen_random_uuid(),$1,$3,'service',now(),200,NULL),
              (gen_random_uuid(),$1,$3,'opening',now(),7,7),
              (gen_random_uuid(),$1,$3,'memory',now()-interval '36 hours',4,4),
              (gen_random_uuid(),$2,$3,'service',now(),42,42)`,
      [owner.userId, other.userId, randomUUID()],
    );
    await db.pool.query('UPDATE account_inference_calls SET dispatched=NULL WHERE owner_id=$1', [
      owner.userId,
    ]);
    expect(await request(owner)).toMatchObject({
      status: 200,
      data: {
        boundaries: {
          usage: {
            timezone: 'UTC',
            calls: 1,
            callsComplete: false,
            callLimit: 64,
            tokenLimit: 120_000,
            estimatedTokens: 17,
            measurement: 'partial',
          },
        },
      },
    });
  });
});
