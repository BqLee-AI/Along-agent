import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { listOwnerSecurityAuditEvents } from '../../src/platform/audit/security-audit.js';
import { createFeishuBotConnections } from '../../src/features/office-connectors/feishu/connections/bot.js';
import {
  createOfficeLearning,
  readActiveFeishuConnection,
  readOfficeBoundary,
} from '../../src/features/office-connectors/public.js';
import { createIntegrationDatabase, databaseUrl, seedAdmittedSession } from './setup.js';

const integrationTest = databaseUrl ? test : test.skip;
const launcher = 'https://open.feishu.cn/page/launcher?user_code=synthetic';

integrationTest(
  'pairs a bot without changing an existing user document grant',
  async () => {
    const database = await createIntegrationDatabase();
    try {
      const { pool } = database;
      const owner = await seedAdmittedSession(pool);
      const viewer = { ownerId: owner.userId, sessionId: owner.sessionId };
      const {
        rows: [other],
      } = await pool.query<{ id: string }>(
        `INSERT INTO sessions (user_id, token_hash, expires_at)
       VALUES ($1, $2, clock_timestamp() + interval '1 hour') RETURNING id`,
        [viewer.ownerId, randomUUID()],
      );
      const otherSession = { ...viewer, sessionId: other!.id };
      const legacyId = randomUUID();
      const legacy = {
        appId: 'cli_legacyfixture',
        redirectUri: 'http://localhost:3000/api/v1/office/feishu/callback',
        key: Buffer.alloc(32, 0x42),
      };
      const { rows: before } = await pool.query(
        `INSERT INTO feishu_docx_connections
         (owner_id, session_id, id, app_id, redirect_uri, phase, expires_at, secret_box)
       VALUES ($1, $2, $3, $4, $5, 'active', clock_timestamp() + interval '1 hour', $6)
       RETURNING *`,
        [
          viewer.ownerId,
          viewer.sessionId,
          legacyId,
          legacy.appId,
          legacy.redirectUri,
          'synthetic-ciphertext',
        ],
      );
      const grants: Array<
        ReturnType<typeof Promise.withResolvers<{ client_id: string; client_secret: string }>>
      > = [];
      const calls: string[] = [];
      const request = Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          calls.push(url);
          if (url.endsWith('/tenant_access_token/internal')) {
            return Response.json({
              code: 0,
              tenant_access_token: 'synthetic-bot-token',
              expire: 7200,
            });
          }
          if (
            url.endsWith('/bot/v3/info') &&
            new Headers(init?.headers).get('authorization') === 'Bearer synthetic-bot-token'
          ) {
            return Response.json({
              code: 0,
              bot: { activate_status: 2, open_id: 'synthetic-bot', app_name: 'Test Robot' },
            });
          }
          throw new Error('Unexpected Feishu endpoint');
        },
        {
          preconnect() {
            throw new Error('No external request allowed');
          },
        },
      );
      const bots = createFeishuBotConnections(
        pool,
        async (options) => {
          const grant = Promise.withResolvers<{ client_id: string; client_secret: string }>();
          grants.push(grant);
          options.onQRCodeReady({ url: launcher, expireIn: 300 });
          return grant.promise;
        },
        request,
      );
      const credentials = { client_id: 'cli_abcdefghijkl', client_secret: 'synthetic-secret' };

      const canceled = await bots.begin(viewer);
      expect(await bots.begin(viewer)).toEqual({ status: await bots.status(viewer) });
      expect(await bots.begin(otherSession)).toEqual({ status: { state: 'other_session' } });
      expect(await bots.remove(otherSession, 'pending')).toEqual({ state: 'idle' });
      grants[0]!.resolve(credentials);
      await canceled.completion;
      const accepted = await bots.begin(viewer);
      grants[1]!.resolve(credentials);
      await accepted.completion;
      expect(await bots.status(viewer)).toEqual({ state: 'connected', name: 'Test Robot' });
      expect(calls).toHaveLength(2);
      expect(await bots.remove(viewer, 'pending')).toEqual({
        state: 'connected',
        name: 'Test Robot',
      });
      expect(await bots.remove(viewer, 'connected')).toEqual({ state: 'idle' });
      const { items: audit } = await listOwnerSecurityAuditEvents(pool, viewer.ownerId);
      expect(
        audit
          .filter((item) => item.event_type === 'credential.feishu')
          .map((item) => item.action)
          .sort(),
      ).toEqual(['connect', 'disconnect']);
      const { rows: after } = await pool.query(
        'SELECT * FROM feishu_docx_connections WHERE owner_id=$1',
        [viewer.ownerId],
      );
      expect(after).toEqual(before);
      const client = await pool.connect();
      try {
        expect(await readActiveFeishuConnection(client, viewer, legacy, legacyId)).toEqual({
          id: legacyId,
        });
        expect(await readActiveFeishuConnection(client, otherSession, legacy, legacyId)).toBeNull();
      } finally {
        client.release();
      }
    } finally {
      await database.close();
    }
  },
  15_000,
);

integrationTest(
  'unified Feishu bot pairing persists encrypted secret and powers personal document learning with zero FEISHU_* env vars',
  async () => {
    const database = await createIntegrationDatabase();
    const priorAppId = process.env.FEISHU_APP_ID;
    const priorSecret = process.env.FEISHU_LEARNING_APP_SECRET;
    const priorFeishuKey = process.env.FEISHU_CREDENTIAL_KEY;
    const priorModelKey = process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
    delete process.env.FEISHU_APP_ID;
    delete process.env.FEISHU_LEARNING_APP_SECRET;
    delete process.env.FEISHU_CREDENTIAL_KEY;
    process.env.MODEL_PROVIDER_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64');
    try {
      const { pool } = database;
      const owner = await seedAdmittedSession(pool);
      const viewer = { ownerId: owner.userId, sessionId: owner.sessionId };
      let requestedScopes: string[] = [];

      const botRequest = Object.assign(
        async (input: string | URL | Request) => {
          const url = String(input);
          if (url.endsWith('/tenant_access_token/internal')) {
            return Response.json({ code: 0, tenant_access_token: 'bot-token', expire: 7200 });
          }
          if (url.endsWith('/bot/v3/info')) {
            return Response.json({
              code: 0,
              bot: { activate_status: 2, open_id: 'ou_bot', app_name: 'Unified Bot' },
            });
          }
          throw new Error(`Unexpected bot endpoint: ${url}`);
        },
        { preconnect() {} },
      );

      const bots = createFeishuBotConnections(
        pool,
        async (options) => {
          requestedScopes = options.addons?.scopes?.user ?? [];
          options.onQRCodeReady({ url: launcher, expireIn: 300 });
          return { client_id: 'cli_unified123456', client_secret: 'unified-bot-secret' };
        },
        botRequest,
      );

      // Before pairing bot, personal learning is not configured.
      const upstream = async (target: string, init?: RequestInit): Promise<Response> => {
        const url = new URL(target);
        const form = init?.body as URLSearchParams | undefined;
        if (url.pathname === '/oauth/v1/device_authorization') {
          expect(form?.get('client_id')).toBe('cli_unified123456');
          expect(new Headers(init?.headers).get('authorization')).toBe(
            `Basic ${btoa('cli_unified123456:unified-bot-secret')}`,
          );
          return Response.json({
            device_code: 'unified-device-code',
            user_code: 'UNI-CODE',
            verification_uri_complete:
              'https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=123&user_code=UNI-CODE',
            expires_in: 240,
            interval: 5,
          });
        }
        if (url.pathname === '/oauth/v3/token') {
          expect(form?.get('client_id')).toBe('cli_unified123456');
          expect(form?.get('client_secret')).toBe('unified-bot-secret');
          return Response.json({
            code: 0,
            access_token: 'unified-access',
            expires_in: 7200,
            refresh_token: 'unified-refresh',
            refresh_token_expires_in: 604800,
            scope: form?.get('scope'),
          });
        }
        if (url.pathname === '/open-apis/authen/v1/user_info') {
          return Response.json({ code: 0, data: { open_id: 'ou_owner', name: '本人' } });
        }
        if (url.pathname === '/open-apis/drive/v1/files') {
          return Response.json({ code: 0, data: { has_more: false, files: [] } });
        }
        if (url.pathname === '/open-apis/wiki/v2/spaces') {
          return Response.json({
            code: 0,
            data: { has_more: false, items: [{ space_id: 'sp_1', name: '个人知识库' }] },
          });
        }
        throw new Error(`Unexpected upstream endpoint: ${url.pathname}`);
      };

      const learning = createOfficeLearning(pool, null, upstream);
      expect((await learning.status(viewer)).configured).toBe(false);

      // Pair unified bot via QR.
      const started = await bots.begin(viewer);
      await started.completion;
      expect(requestedScopes).toEqual(
        expect.arrayContaining([
          'wiki:space:retrieve',
          'docx:document:readonly',
          'drive:drive.metadata:readonly',
          'calendar:calendar:readonly',
        ]),
      );

      // Immediately after bot pairing, office-learning automatically reuses the bot's app_id & secret!
      expect((await learning.status(viewer)).configured).toBe(true);
      const challenge = await learning.startDevice(viewer, 'documents');
      expect(challenge.qrDataUrl).toStartWith('data:image/png;base64,');
      await pool.query(
        "UPDATE office_learning_device_attempts SET next_poll_at=clock_timestamp()-interval '1 second' WHERE attempt_id=$1",
        [challenge.attemptId],
      );
      expect(await learning.checkDevice(viewer, challenge.attemptId)).toEqual({
        status: 'connected',
      });

      const status = await learning.status(viewer);
      expect(status.connections.documents).toEqual({ state: 'connected', name: '本人' });
      expect(status.roots.map((root) => root.title)).toEqual(
        expect.arrayContaining(['我的云盘', '个人知识库']),
      );

      const boundary = await readOfficeBoundary(pool, owner.userId);
      expect(boundary.connections).toContainEqual({
        label: '飞书机器人',
        state: 'connected',
        href: '/connectors?app=feishu',
      });
      expect(boundary.learning).toContainEqual({
        label: '飞书文档',
        state: 'enabled',
        href: '/connectors?app=feishu',
      });

      // Disconnecting the bot fails closed for personal learning.
      await bots.remove(viewer, 'connected');
      expect((await learning.status(viewer)).configured).toBe(false);
    } finally {
      if (priorAppId === undefined) delete process.env.FEISHU_APP_ID;
      else process.env.FEISHU_APP_ID = priorAppId;
      if (priorSecret === undefined) delete process.env.FEISHU_LEARNING_APP_SECRET;
      else process.env.FEISHU_LEARNING_APP_SECRET = priorSecret;
      if (priorFeishuKey === undefined) delete process.env.FEISHU_CREDENTIAL_KEY;
      else process.env.FEISHU_CREDENTIAL_KEY = priorFeishuKey;
      if (priorModelKey === undefined) delete process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
      else process.env.MODEL_PROVIDER_ENCRYPTION_KEY = priorModelKey;
      await database.close();
    }
  },
  20_000,
);
