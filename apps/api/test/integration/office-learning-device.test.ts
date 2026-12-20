import { expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import { listOwnerSecurityAuditEvents } from '../../src/platform/audit/security-audit.js';
import { createOfficeLearning } from '../../src/features/office-connectors/public.js';
import { createOfficeLearningController } from '../../src/features/office-connectors/learning/controller.js';
import type { DeviceStart } from '../../src/features/office-connectors/learning/device-auth.js';
import {
  runAccountMemoryLearning,
  syncDefaultAccountMemoryGrant,
} from '../../src/features/memory/public.js';
import { listAccountMemory } from '../../src/features/memory/account-inspection.js';
import {
  addModel,
  createProvider,
  measureSdkContext,
  setDefault,
  updateProvider,
} from '../../src/features/model-providers/public.js';
import { createAccess } from '../../src/http/access.js';
import { createErrorHandler } from '../../src/http/errors.js';
import { createIntegrationDatabase, databaseUrl, seedAdmittedSession } from './setup.js';

const run = databaseUrl ? test : test.skip;
const origin = 'http://localhost:3000';
const base = '/api/v1/office/learning';
const config = { origin, appId: 'cli_test', secret: 'synthetic-secret', key: Buffer.alloc(32, 5) };
const verifyUrl =
  'https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=123&user_code=TEST-CODE';
const deviceCode = 'synthetic-device-code';
const documentScopes = [
  'offline_access',
  'wiki:space:retrieve',
  'wiki:node:retrieve',
  'space:document:retrieve',
  'docx:document:readonly',
  'drive:drive.metadata:readonly',
];
const calendarScopes = ['offline_access', 'calendar:calendar:readonly'];

function deviceProvider() {
  const state = {
    verificationUrl: verifyUrl,
    poll: 'authorization_pending',
    openId: 'ou_fixture',
    eventStart: Math.floor(Date.now() / 1_000) + 3_600,
    polls: 0,
    refreshes: 0,
    identityGate: null as (() => Promise<void>) | null,
    startGate: null as (() => Promise<void>) | null,
  };
  async function upstream(target: string, init?: RequestInit) {
    const url = new URL(target);
    const form = init?.body as URLSearchParams;
    const headers = new Headers(init?.headers);
    if (url.pathname === '/oauth/v1/device_authorization' || url.pathname === '/oauth/v3/token') {
      expect(url.origin).toBe('https://accounts.feishu.cn');
      expect(init?.method).toBe('POST');
      expect(init?.redirect).toBe('error');
      expect(form.get('client_id')).toBe(config.appId);
      const scopes = form.get('scope')!;
      expect(scopes.split(' ')).toEqual(
        scopes.includes('calendar:') ? calendarScopes : documentScopes,
      );
      if (url.pathname === '/oauth/v1/device_authorization') {
        expect(headers.get('authorization')).toBe(
          `Basic ${btoa(`${config.appId}:${config.secret}`)}`,
        );
        expect(form.has('client_secret')).toBe(false);
        await state.startGate?.();
        return Response.json({
          device_code: deviceCode,
          user_code: 'TEST-CODE',
          verification_uri_complete: state.verificationUrl,
          expires_in: 240,
          interval: 5,
        });
      }
      expect(form.get('client_secret')).toBe(config.secret);
      if (form.get('grant_type') === 'refresh_token') {
        expect(form.get('refresh_token')).toBe('synthetic-refresh');
        state.refreshes++;
      } else {
        expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:device_code');
        expect(form.get('device_code')).toBe(deviceCode);
        state.polls++;
        if (state.poll === 'network_failure') throw new Error('connection lost');
        if (state.poll !== 'granted' && state.poll !== 'missing_scope')
          return Response.json({ error: state.poll }, { status: 400 });
      }
      return Response.json({
        code: 0,
        access_token: state.refreshes ? 'synthetic-rotated-access' : 'synthetic-access',
        expires_in: 7_200,
        refresh_token: 'synthetic-refresh',
        refresh_token_expires_in: 604_800,
        scope: state.poll === 'missing_scope' ? 'offline_access' : scopes,
      });
    }
    if (url.pathname === '/oauth/v1/revoke') return new Response(null);
    expect(url.origin).toBe('https://open.feishu.cn');
    expect(headers.get('authorization')).toBe(
      state.refreshes ? 'Bearer synthetic-rotated-access' : 'Bearer synthetic-access',
    );
    if (url.pathname === '/open-apis/wiki/v2/spaces')
      return Response.json({
        code: 0,
        data: { has_more: false, items: [{ space_id: 'test_space', name: '团队知识库' }] },
      });
    if (url.pathname === '/open-apis/authen/v1/user_info') {
      await state.identityGate?.();
      return Response.json({ code: 0, data: { open_id: state.openId, name: '当前账号' } });
    }
    if (url.pathname === '/open-apis/calendar/v4/calendars/primary')
      return Response.json({
        code: 0,
        data: {
          calendars: [
            {
              calendar: { calendar_id: 'primary@feishu.cn', type: 'primary', summary: '我的日历' },
            },
          ],
        },
      });
    if (url.pathname.includes('/events/instance_view'))
      return Response.json({
        code: 0,
        data: {
          items: [
            {
              event_id: 'event',
              summary: '评审安排',
              status: 'confirmed',
              start_time: { timestamp: String(state.eventStart) },
              end_time: { timestamp: String(state.eventStart + 600) },
            },
          ],
        },
      });
    throw new Error(`Unexpected fixture endpoint: ${url.pathname}`);
  }
  return { state, upstream };
}

run(
  'Device HTTP flow is session-bound, redacts secrets, and persists throttling across API instances',
  async () => {
    const db = await createIntegrationDatabase();
    const restartPool = db.connect();
    try {
      const owner = await seedAdmittedSession(db.pool);
      const other = await seedAdmittedSession(db.pool);
      const sameOwner = await seedAdmittedSession(db.pool);
      await db.pool.query('UPDATE sessions SET user_id=$1 WHERE id=$2', [
        owner.userId,
        sameOwner.sessionId,
      ]);
      const { state, upstream } = deviceProvider();
      const service = createOfficeLearning(db.pool, config, upstream);
      const restarted = createOfficeLearning(restartPool, config, upstream);
      const access = createAccess({ pool: db.pool });
      const app = new Elysia()
        .onError(createErrorHandler(true, access))
        .use(createOfficeLearningController(service, access, origin));
      const startPath = '/device/start';
      const checkPath = '/device/check';
      function post(path: string, body: unknown, actor = owner, headers?: Record<string, string>) {
        return app.handle(
          new Request(`${origin}${base}${path}`, {
            method: 'POST',
            headers: {
              cookie: `better-auth.session_token=${encodeURIComponent(actor.token)}`,
              origin,
              'content-type': 'application/json',
              'x-csrf-token': actor.csrfToken,
              ...headers,
            },
            body: JSON.stringify(body),
          }),
        );
      }
      const documents = { purpose: 'documents' };
      expect(
        (await post(startPath, documents, owner, { origin: 'https://untrusted.example' })).status,
      ).toBe(403);
      expect((await post(startPath, documents, owner, { 'x-csrf-token': '' })).status).toBe(403);
      expect((await post(checkPath, { attemptId: 'not-a-uuid' })).status).toBe(400);
      state.verificationUrl = verifyUrl.replace(
        'accounts.feishu.cn',
        'accounts.feishu.cn.untrusted.example',
      );
      expect((await post(startPath, documents)).status).toBe(503);
      state.verificationUrl = `${verifyUrl}&device_code=${deviceCode}`;
      expect((await post(startPath, documents)).status).toBe(503);
      state.verificationUrl = verifyUrl;
      const response = await post(startPath, documents);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const { data } = (await response.json()) as { data: unknown };
      expect(data).toEqual({
        attemptId: expect.stringMatching(/^[0-9a-f-]{36}$/u),
        verificationUrl: verifyUrl,
        qrDataUrl: expect.stringMatching(/^data:image\/png;base64,/u),
        userCode: 'TEST-CODE',
        expiresAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/u),
        remainingMs: expect.any(Number),
        intervalSeconds: 5,
      });
      const { attemptId } = data as DeviceStart;
      const {
        rows: [stored],
      } = await db.pool.query<{ device_ciphertext: string }>(
        'SELECT device_ciphertext FROM office_learning_device_attempts WHERE attempt_id=$1',
        [attemptId],
      );
      expect(stored?.device_ciphertext).not.toContain(deviceCode);
      const viewer = { ownerId: owner.userId, sessionId: owner.sessionId };
      const check = async (actor = owner) => {
        const result = await post(checkPath, { attemptId }, actor);
        expect(result.status).toBe(200);
        const { data: resultData } = (await result.json()) as { data: unknown };
        return resultData;
      };
      expect(await check(other)).toEqual({ status: 'expired' });
      expect(await check(sameOwner)).toEqual({ status: 'expired' });
      expect(await check()).toEqual({ status: 'pending', retryAfterSeconds: expect.any(Number) });
      expect(state.polls).toBe(0);
      const advance = () =>
        db.pool.query(
          "UPDATE office_learning_device_attempts SET next_poll_at=clock_timestamp()-interval '1 second' WHERE attempt_id=$1",
          [attemptId],
        );
      await advance();
      expect(await check()).toEqual({ status: 'pending', retryAfterSeconds: 5 });
      state.poll = 'slow_down';
      await advance();
      expect(await restarted.checkDevice(viewer, attemptId)).toEqual({
        status: 'pending',
        retryAfterSeconds: 10,
      });
      state.poll = 'network_failure';
      await advance();
      expect(await check()).toEqual({ status: 'temporary_failure', retryAfterSeconds: 20 });
      expect((await restarted.checkDevice(viewer, attemptId)).status).toBe('pending');
      expect(state.polls).toBe(3);
      state.poll = 'granted';
      await advance();
      expect(await check()).toEqual({ status: 'connected' });
      expect(await check()).toEqual({ status: 'expired' });
      const connectedStatus = await restarted.status(viewer);
      expect(connectedStatus.connections.documents).toEqual({
        state: 'connected',
        name: '当前账号',
      });
      // Connecting documents auto-discovers accessible Wiki spaces immediately without manual range picking.
      expect(connectedStatus.roots).toEqual([
        expect.objectContaining({ kind: 'wiki', title: '团队知识库', status: 'pending' }),
      ]);
      await db.pool.query(
        `UPDATE office_learning_grants SET access_expires_at=clock_timestamp()
       WHERE owner_id=$1 AND purpose='documents'`,
        [owner.userId],
      );
      const { items } = await restarted.browse(viewer, 'wiki');
      expect(items[0]?.title).toBe('团队知识库');
      expect(state.refreshes).toBe(1);
      // The terminal device poll, not retries or routine access refresh, authorizes the grant.
      const { items: audit } = await listOwnerSecurityAuditEvents(db.pool, owner.userId);
      expect(
        audit.filter((item) => item.event_type === 'credential.feishu').map((item) => item.action),
      ).toEqual(['authorize']);
    } finally {
      await restartPool.end();
      await db.close();
    }
  },
);

run(
  'Device completion consumes terminal attempts and cannot outlive replacements or disconnect',
  async () => {
    const db = await createIntegrationDatabase();
    try {
      const owner = await seedAdmittedSession(db.pool);
      const viewer = { ownerId: owner.userId, sessionId: owner.sessionId };
      const { state, upstream } = deviceProvider();
      const service = createOfficeLearning(db.pool, config, upstream);
      const start = async (purpose: 'calendar' | 'documents') =>
        (await service.startDevice(viewer, purpose)).attemptId;
      const check = (id: string) => service.checkDevice(viewer, id);
      async function forcePoll(id: string) {
        await db.pool.query(
          "UPDATE office_learning_device_attempts SET next_poll_at=clock_timestamp()-interval '1 second' WHERE attempt_id=$1",
          [id],
        );
      }
      async function complete(id: string) {
        await forcePoll(id);
        return check(id);
      }

      const enteredStart = Promise.withResolvers<void>();
      const releaseStart = Promise.withResolvers<void>();
      state.startGate = async () => {
        enteredStart.resolve();
        await releaseStart.promise;
      };
      const lateStart = service.startDevice(viewer, 'documents');
      await Promise.race([enteredStart.promise, lateStart]);
      let supersedingState: string;
      try {
        // Provider HTTP must not own a grant row lock. NOWAIT makes a
        // regression fail immediately instead of blocking this test barrier.
        await db.pool.query(
          `SELECT 1 FROM office_learning_grants WHERE owner_id=$1 AND purpose='documents'
           FOR UPDATE NOWAIT`,
          [owner.userId],
        );
        supersedingState = new URL(
          (await service.begin(viewer, 'documents')).authorizationUrl,
        ).searchParams.get('state')!;
      } finally {
        state.startGate = null;
        releaseStart.resolve();
      }
      await expect(lateStart).rejects.toThrow('Office learning access changed');
      expect(await service.finish(viewer, supersedingState, null, true)).toBe('denied');

      const webState = new URL(
        (await service.begin(viewer, 'documents')).authorizationUrl,
      ).searchParams.get('state')!;
      const replacedWeb = await start('documents');
      expect(await service.finish(viewer, webState, 'stale-web-code', false)).toBe('expired');
      await service.begin(viewer, 'documents');
      expect(await check(replacedWeb)).toEqual({ status: 'expired' });
      const replacedDevice = await start('documents');
      const documents = await start('documents');
      expect(await check(replacedDevice)).toEqual({ status: 'expired' });
      state.poll = 'granted';
      expect(await complete(documents)).toEqual({ status: 'connected' });

      const terminalCases = [
        ['access_denied', 'denied'],
        ['expired_token', 'expired'],
        ['missing_scope', 'permission_denied'],
      ] as const;
      for (const [error, status] of terminalCases) {
        state.poll = error;
        const attempt = await start('calendar');
        expect(await complete(attempt)).toEqual({ status });
        expect(await check(attempt)).toEqual({ status: 'expired' });
      }
      const expired = await start('calendar');
      await db.pool.query(
        "UPDATE office_learning_device_attempts SET expires_at=clock_timestamp()-interval '1 second' WHERE attempt_id=$1",
        [expired],
      );
      const { polls } = state;
      expect(await check(expired)).toEqual({ status: 'expired' });
      expect(state.polls).toBe(polls);
      state.poll = 'granted';
      state.openId = 'ou_other';
      expect(await complete(await start('calendar'))).toEqual({ status: 'wrong_identity' });
      expect((await service.status(viewer)).roots.filter((r) => r.kind === 'calendar')).toEqual([]);
      state.openId = 'ou_fixture';
      expect(await complete(await start('calendar'))).toEqual({ status: 'connected' });
      expect((await service.status(viewer)).roots).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: 'calendar', status: 'pending' })]),
      );
      for (let i = 0; i < 3; i++) {
        expect(await service.runDue()).toBeLessThanOrEqual(1);
      }
      const [event] = await service.listEvidence(owner.userId, 'calendar');
      expect(event?.title).toBe('评审安排');
      expect(await complete(await start('calendar'))).toEqual({ status: 'connected' });
      expect((await service.status(viewer)).roots).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: 'calendar', status: 'pending' })]),
      );
      expect(await service.listEvidence(owner.userId, 'calendar')).toEqual([]);

      const inFlight = await start('calendar');
      await forcePoll(inFlight);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      state.identityGate = async () => {
        entered.resolve();
        await release.promise;
      };
      const completing = check(inFlight);
      try {
        await Promise.race([
          entered.promise,
          completing.then((result) => {
            throw new Error(`Device check completed early: ${result.status}`);
          }),
        ]);
        expect((await check(inFlight)).status).toBe('pending');
        expect(await service.disconnect(viewer, 'calendar')).toEqual({ upstreamRevoked: true });
      } finally {
        release.resolve();
        await expect(completing).resolves.toEqual({ status: 'expired' });
      }
      const status = await service.status(viewer);
      expect(status.connections.documents.state).toBe('connected');
      expect(status.connections.calendar.state).toBe('disconnected');
      expect(status.roots.filter((r) => r.kind === 'calendar')).toEqual([]);
    } finally {
      await db.close();
    }
  },
);

run(
  'QR scan with a configured default model auto-discovers Feishu docs and generates memories with zero manual range picking',
  async () => {
    const db = await createIntegrationDatabase();
    const priorAppId = process.env.FEISHU_APP_ID;
    const priorSecret = process.env.FEISHU_LEARNING_APP_SECRET;
    const priorKey = process.env.FEISHU_CREDENTIAL_KEY;
    process.env.FEISHU_APP_ID = config.appId;
    process.env.FEISHU_LEARNING_APP_SECRET = config.secret;
    process.env.FEISHU_CREDENTIAL_KEY = config.key.toString('base64');
    try {
      const owner = await seedAdmittedSession(db.pool);
      const viewer = { ownerId: owner.userId, sessionId: owner.sessionId };
      const provider = await createProvider(db.pool, owner.userId, 'Default LLM');
      await updateProvider(db.pool, owner.userId, provider.id, {
        base_url: 'https://model.example.test/v1',
      });
      await addModel(db.pool, owner.userId, provider.id, 'default-chat');
      await setDefault(db.pool, owner.userId, {
        provider_id: provider.id,
        model_id: 'default-chat',
      });

      const baseProvider = deviceProvider();
      baseProvider.state.poll = 'granted';
      async function upstream(target: string, init?: RequestInit): Promise<Response> {
        const url = new URL(target);
        if (url.pathname === '/open-apis/drive/v1/files') {
          return Response.json({
            code: 0,
            data: {
              has_more: false,
              files: [
                {
                  token: 'drive_doc_1',
                  type: 'docx',
                  name: 'Q4 路线图',
                  url: 'https://test.feishu.cn/docx/drive_doc_1',
                  modified_time: '1790000000',
                },
              ],
            },
          });
        }
        if (url.pathname === '/open-apis/wiki/v2/spaces/test_space/nodes') {
          return Response.json({ code: 0, data: { has_more: false, items: [] } });
        }
        if (url.pathname === '/open-apis/docx/v1/documents/drive_doc_1') {
          return Response.json({
            code: 0,
            data: {
              document: { document_id: 'drive_doc_1', revision_id: 1, title: 'Q4 路线图' },
            },
          });
        }
        if (url.pathname === '/open-apis/docx/v1/documents/drive_doc_1/blocks') {
          return Response.json({
            code: 0,
            data: {
              has_more: false,
              items: [
                {
                  block_id: 'p1',
                  text: {
                    elements: [
                      { text_run: { content: '当前账号负责推进 Q4 飞书记忆自动同步上线。' } },
                    ],
                  },
                },
              ],
            },
          });
        }
        return baseProvider.upstream(target, init);
      }

      const service = createOfficeLearning(db.pool, config, upstream, async (ownerId) => {
        await syncDefaultAccountMemoryGrant(db.pool, ownerId, { wakeOffice: true });
      });

      const start = await service.startDevice(viewer, 'documents');
      expect(start.qrDataUrl).toStartWith('data:image/png;base64,');
      await db.pool.query(
        "UPDATE office_learning_device_attempts SET next_poll_at=clock_timestamp()-interval '1 second' WHERE attempt_id=$1",
        [start.attemptId],
      );
      expect(await service.checkDevice(viewer, start.attemptId)).toEqual({ status: 'connected' });

      const connectedStatus = await service.status(viewer);
      expect(connectedStatus.roots.map((root) => root.title)).toEqual(
        expect.arrayContaining(['我的云盘', '团队知识库']),
      );

      // Zero manual range picking: scanning + memory learning run immediately on the auto-discovered roots.
      expect(await service.runDue(10)).toBe(1);
      expect(await service.runDue(10)).toBe(1);
      const learned = await runAccountMemoryLearning(db.pool, {
        office: service,
        factory: async () => ({
          measure: measureSdkContext,
          model: async function* (_request, _tools, _signal, authorize) {
            await authorize?.(() => {});
            yield {
              type: 'complete',
              reply: {
                message: {
                  tool_calls: [],
                  content: JSON.stringify({
                    memories: [
                      {
                        key: 'q4-feishu-memory-sync',
                        category: 'project',
                        title: 'Q4 飞书记忆自动同步',
                        summary: '负责推进 Q4 飞书记忆自动同步上线。',
                        scope: 'Q4 路线图',
                        citations: [
                          {
                            paragraphId: 'p1',
                            quote: '当前账号负责推进 Q4 飞书记忆自动同步上线。',
                          },
                        ],
                      },
                    ],
                  }),
                },
                usage: { total_tokens: 70 },
              },
            };
          },
        }),
      });
      expect(learned).toBeGreaterThan(0);

      const { items } = await listAccountMemory(db.pool, owner.userId, null, service);
      expect(items).toEqual([
        expect.objectContaining({
          status: 'available',
          topic: expect.objectContaining({
            category: 'project',
            title: 'Q4 飞书记忆自动同步',
          }),
        }),
      ]);
    } finally {
      if (priorAppId === undefined) delete process.env.FEISHU_APP_ID;
      else process.env.FEISHU_APP_ID = priorAppId;
      if (priorSecret === undefined) delete process.env.FEISHU_LEARNING_APP_SECRET;
      else process.env.FEISHU_LEARNING_APP_SECRET = priorSecret;
      if (priorKey === undefined) delete process.env.FEISHU_CREDENTIAL_KEY;
      else process.env.FEISHU_CREDENTIAL_KEY = priorKey;
      await db.close();
    }
  },
);
