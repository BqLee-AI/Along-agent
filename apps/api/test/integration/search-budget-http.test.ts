import {
  EnvelopeSchema,
  SEARCH_BUDGET_MAX_SETTING,
  SearchBudgetViewSchema,
} from '@along/contracts';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { createHostAccount } from '../../src/bin/host-account.js';
import { loadTimeContext } from '../../src/features/time/public.js';
import { withTransaction } from '../../src/db/transaction.js';
import type { SeededSession } from '../../src/features/identity/public.js';
import { reserveBaiduSearch } from '../../src/features/search-budget/public.js';
import { createApp, type App } from '../../src/http/app.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const suite = databaseUrl ? describe : describe.skip;
const personalPath = '/api/v1/me/search-budget';
const adminPath = '/api/v1/admin/search-budget';

suite('search budget HTTP', () => {
  let database: IntegrationDatabase;
  let app: App;
  let admin: SeededSession;
  let member: SeededSession;

  beforeAll(async () => {
    database = await createIntegrationDatabase();
    admin = await seedAdmittedSession(database.pool, { displayName: 'Budget admin' });
    member = await seedAdmittedSession(database.pool, { displayName: 'Budget member' });
    await database.pool.query('INSERT INTO installation_admin(user_id) VALUES($1)', [admin.userId]);
    app = createApp({ pool: database.pool });
  });

  afterAll(async () => {
    await database?.close();
  });

  function request(path: string, options: RequestInit = {}, session?: SeededSession) {
    const headers = new Headers(options.headers);
    if (session)
      headers.set('cookie', `better-auth.session_token=${encodeURIComponent(session.token)}`);
    return app.handle(new Request(`http://localhost${path}`, { ...options, headers }));
  }

  function put(body: unknown, session?: SeededSession, csrf = session?.csrfToken) {
    return request(
      adminPath,
      {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          ...(csrf ? { 'x-csrf-token': csrf } : {}),
          'x-owner-id': admin.userId,
        },
        body: JSON.stringify(body),
      },
      session,
    );
  }

  test('native host account capability exposes both exact paths and requires CSRF for edits', async () => {
    const account = createHostAccount({
      pool: database.pool,
      timeContext: loadTimeContext('2024a'),
    });
    const headers = { cookie: `better-auth.session_token=${encodeURIComponent(admin.token)}` };
    const read = await account(new Request(`http://localhost${personalPath}`, { headers }));
    expect(read?.status).toBe(200);
    expect(
      SearchBudgetViewSchema.parse(EnvelopeSchema.parse(await read!.json()).data),
    ).toHaveProperty('admin');
    const write = await account(
      new Request(`http://localhost${adminPath}`, {
        method: 'PUT',
        headers: { ...headers, 'content-type': 'application/json' },
        body: '{}',
      }),
    );
    expect(write?.status).toBe(403);
  });

  test('exposes only the authenticated owner’s usage and limits writes to a valid administrator session', async () => {
    const settings = { personalDailyLimit: 0, freeDailyCalls: 2, paidDailyBudgetFen: 4 };
    expect((await request(personalPath)).status).toBe(401);
    expect((await put(settings)).status).toBe(401);
    const nonAdminWrite = await put(settings, member);
    expect(nonAdminWrite.status).toBe(403);
    expect(EnvelopeSchema.parse(await nonAdminWrite.json()).error?.code).toBe('FORBIDDEN');

    const wrongCsrf = await put(settings, admin, member.csrfToken);
    expect(wrongCsrf.status).toBe(403);
    expect(EnvelopeSchema.parse(await wrongCsrf.json()).error?.details).toMatchObject({
      reason: 'CSRF_MISMATCH',
    });

    const invalidBodies = [
      { ...settings, personalDailyLimit: -1 },
      { ...settings, freeDailyCalls: SEARCH_BUDGET_MAX_SETTING + 1 },
      { ...settings, paidDailyBudgetFen: 4.5 },
      { ...settings, paidDailyBudgetFen: '4' },
      { ...settings, ownerId: member.userId },
      { ...settings, admin: true },
      { personalDailyLimit: 0, freeDailyCalls: 2 },
      [settings],
    ];
    for (const body of invalidBodies) {
      const response = await put(body, admin);
      expect(response.status).toBe(400);
      expect(EnvelopeSchema.parse(await response.json()).error?.code).toBe('VALIDATION_ERROR');
    }

    expect(
      await withTransaction(database.pool, (client) =>
        reserveBaiduSearch(client, member.userId, randomUUID()),
      ),
    ).toBe('all');

    const updated = await put(settings, admin);
    expect(updated.status).toBe(200);
    expect(updated.headers.get('cache-control')).toBe('no-store');
    const expected = {
      backend: 'unavailable' as const,
      dailyUsage: expect.any(Array),
      personal: { used: 0, limit: 0, remaining: 0 },
      resetsAt: expect.any(String),
      resetsAtDisplay: expect.stringMatching(/00:00$/),
      admin: { ...settings, used: 1, limit: 3, remaining: 2, estimatedPaidMilliYuan: 0 },
    };
    expect(SearchBudgetViewSchema.parse(EnvelopeSchema.parse(await updated.json()).data)).toEqual(
      expected,
    );

    const adminRead = await request(personalPath, {}, admin);
    expect(adminRead.status).toBe(200);
    expect(SearchBudgetViewSchema.parse(EnvelopeSchema.parse(await adminRead.json()).data)).toEqual(
      expected,
    );

    const memberRead = await request(
      `${personalPath}?ownerId=${admin.userId}&admin=true`,
      { headers: { 'x-owner-id': admin.userId } },
      member,
    );
    expect(memberRead.status).toBe(200);
    expect(
      SearchBudgetViewSchema.parse(EnvelopeSchema.parse(await memberRead.json()).data),
    ).toEqual({
      backend: 'unavailable' as const,
      dailyUsage: expect.any(Array),
      personal: { used: 1, limit: 0, remaining: 0 },
      resetsAt: expect.any(String),
      resetsAtDisplay: expect.stringMatching(/00:00$/),
    });

    const upperBound = await put({ ...settings, freeDailyCalls: SEARCH_BUDGET_MAX_SETTING }, admin);
    expect(upperBound.status).toBe(200);
  });

  test('counts only the viewer’s completed searches and successful page reads by Beijing day', async () => {
    const hit = { page: { text: 'Page text' } };
    const miss = { page: null };
    const search = 'browser_search_public_web';
    const read = 'browser_read_public_page';
    const research = 'browser_research_public_web';
    for (const [ownerId, tool, outcome, daysAgo, items, action] of [
      [member.userId, search, 'success', 0, [hit, hit, miss]],
      [member.userId, search, 'success', 0, []],
      [member.userId, read, 'success', 1, []],
      [member.userId, search, 'failed', 0, []],
      [member.userId, search, 'success', 7, [hit]],
      [admin.userId, search, 'success', 0, [hit]],
      [member.userId, research, 'success', 0, [miss, miss], 'search'],
      [member.userId, research, 'success', 0, [], 'search'],
      [member.userId, research, 'success', 0, [hit, miss], 'read'],
      [member.userId, research, 'failed', 0, [], 'search'],
      [admin.userId, research, 'success', 0, [hit], 'read'],
    ] as const) {
      await database.pool.query(
        `INSERT INTO tool_invocations
         (invocation_id, owner_id, conversation_id, run_id, call_key, first_attempt_id,
          first_request_id, tool_id, args_hash, args_bytes, execution_kind, frozen_context,
          state, outcome_kind, result_version, accepted_result, accepted_attempt_id,
          accepted_request_id, accepted_at)
         VALUES (gen_random_uuid(), $1, gen_random_uuid(), gen_random_uuid(), 'search-usage',
          gen_random_uuid(), 'usage', $2, repeat('0', 64), 0, 'read_only', '{}',
          'completed', $3, 1, $4::jsonb, gen_random_uuid(), 'usage',
          (((now() AT TIME ZONE 'Asia/Shanghai')::date - $5::integer)::timestamp
           AT TIME ZONE 'Asia/Shanghai'))`,
        [ownerId, tool, outcome, JSON.stringify({ result: { items, action } }), daysAgo],
      );
    }
    const result = await request(personalPath, {}, member);
    expect(result.status).toBe(200);
    const { dailyUsage } = SearchBudgetViewSchema.parse(
      EnvelopeSchema.parse(await result.json()).data,
    );
    expect(dailyUsage.map(({ searches, pages }) => [searches, pages])).toEqual([
      [4, 3],
      [0, 1],
      [0, 0],
      [0, 0],
      [0, 0],
      [0, 0],
      [0, 0],
    ]);
  });
});
