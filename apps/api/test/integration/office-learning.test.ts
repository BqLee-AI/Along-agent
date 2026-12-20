import { expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import { forbidden } from '../../src/platform/errors.js';
import { listOwnerSecurityAuditEvents } from '../../src/platform/audit/security-audit.js';
import { withTransaction } from '../../src/db/transaction.js';
import { createAccess } from '../../src/http/access.js';
import { createErrorHandler } from '../../src/http/errors.js';
import {
  createOfficeLearning,
  readOfficeBoundary,
} from '../../src/features/office-connectors/public.js';
import {
  BackgroundPausedError,
  isBackgroundOpportunitySkipped,
} from '../../src/features/oversight/public.js';
import { createOfficeLearningController } from '../../src/features/office-connectors/learning/controller.js';
import { digest } from '../../src/features/office-connectors/learning/feishu.js';
import { encryptCredential } from '../../src/features/model-providers/public.js';
import { officeGrantPurpose } from '../../src/features/office-connectors/credential-bindings.js';
import { createIntegrationDatabase, databaseUrl, seedAdmittedSession } from './setup.js';

const run = databaseUrl ? test : test.skip;
const origin = 'http://localhost:3000';
const base = '/api/v1/office/learning';
const config = {
  origin,
  appId: 'cli_test_office',
  secret: 'synthetic-app-secret',
  key: Buffer.alloc(32, 5),
};
const ok = (data: unknown) => Response.json({ code: 0, data });
const docUrl = 'https://test.feishu.cn/docx/doc_1';

run(
  'signed OAuth and paginated Wiki discovery survive restart; evidence changes and revocation fail closed',
  async () => {
    const { pool, close, connect } = await createIntegrationDatabase();
    const workerPool = connect();
    try {
      const owner = await seedAdmittedSession(pool);
      const other = await seedAdmittedSession(pool);
      const viewer = { ownerId: owner.userId, sessionId: owner.sessionId };
      let version = 1;
      let membership = true;
      let denied = false;
      let temporary = false;
      let loseRevisionOnSecondBlock = false;
      let changeDuringBlock: (() => Promise<void>) | null = null;
      let refreshGate: (() => Promise<void>) | null = null;
      let calledBlocks = 0;
      let nodeCalls = 0;
      let afterNodeRequest: (() => Promise<void>) | null = null;
      let rejectNodeToken = false;
      let expectedChallenge: string | null = null;
      let exchanges = 0;
      let refreshes = 0;
      let refreshRevoked = false;
      let refreshValue = 'synthetic-refresh-0';
      const revoked: string[] = [];
      const wikiNode = (
        token: string,
        object: string,
        obj_type: string,
        has_child = false,
        node_type = 'origin',
      ) => ({
        node_token: token,
        obj_token: object,
        obj_type,
        title: token,
        has_child,
        node_type,
        obj_edit_time: '1790000000',
      });
      async function upstream(target: string, init?: RequestInit): Promise<Response> {
        const url = new URL(target);
        const headers = new Headers(init?.headers);
        if (url.pathname === '/oauth/v3/token') {
          expect(url.hostname).toBe('accounts.feishu.cn');
          const form = init?.body as URLSearchParams;
          expect(form.get('scope')?.split(' ')).not.toContain('calendar:calendar:readonly');
          if (form.get('grant_type') === 'authorization_code') {
            expect(form.get('redirect_uri')).toBe(`${origin}${base}/callback`);
            expect(digest(form.get('code_verifier')!)).toBe(expectedChallenge!);
            exchanges++;
          } else {
            expect(form.get('refresh_token')).toBe(refreshValue);
            if (refreshRevoked)
              return Response.json({ code: 20064, error: 'invalid_grant' }, { status: 400 });
            refreshValue = `synthetic-refresh-${++refreshes}`;
            await refreshGate?.();
          }
          return Response.json({
            code: 0,
            access_token: `synthetic-access-${refreshes}`,
            expires_in: 7_200,
            refresh_token: refreshValue,
            refresh_token_expires_in: 604_800,
            scope: form.get('scope'),
          });
        }
        if (url.pathname === '/oauth/v1/revoke') {
          revoked.push((init!.body as URLSearchParams).get('token')!);
          return new Response(null, { status: 200 });
        }
        expect(url.hostname).toBe('open.feishu.cn');
        expect(headers.get('authorization')).toBe(`Bearer synthetic-access-${refreshes}`);
        if (url.pathname === '/open-apis/authen/v1/user_info')
          return ok({ open_id: 'ou_fixture', name: '本人' });
        if (url.pathname === '/open-apis/wiki/v2/spaces')
          return url.searchParams.has('page_token')
            ? ok({ has_more: false, page_token: '', items: [{ space_id: 'chosen', name: 'Team' }] })
            : ok({
                has_more: true,
                page_token: 'spaces-2',
                items: [{ space_id: 'outside', name: 'Outside' }],
              });
        if (url.pathname === '/open-apis/wiki/v2/spaces/chosen/nodes') {
          nodeCalls++;
          await afterNodeRequest?.();
          if (rejectNodeToken) {
            rejectNodeToken = false;
            return Response.json({ code: 99991663 });
          }
          if (temporary) return Response.json({ code: 99991400 }, { status: 429 });
          if (url.searchParams.has('parent_node_token'))
            return ok({
              has_more: false,
              items: membership ? [wikiNode('Node', 'doc_1', 'docx')] : [],
            });
          if (url.searchParams.has('page_token'))
            return ok({
              has_more: false,
              page_token: '',
              items: [
                wikiNode('Sheet', 'sheet1', 'sheet'),
                wikiNode('OutsideShortcut', 'outside', 'docx', true, 'shortcut'),
                wikiNode('Parent', 'parent', 'file', true),
              ],
            });
          return ok({ has_more: true, page_token: 'nodes-2', items: [] });
        }
        if (url.pathname === '/open-apis/docx/v1/documents/doc_1')
          return denied
            ? Response.json({ code: 1770032 })
            : ok({
                document: { document_id: 'doc_1', revision_id: version, title: 'Scoped plan' },
              });
        if (url.pathname === '/open-apis/docx/v1/documents/doc_1/blocks') {
          const second = url.searchParams.has('page_token');
          const text = second ? `Owner ${version}` : `Project version ${version}`;
          calledBlocks++;
          if (second && loseRevisionOnSecondBlock) version++;
          if (!second) await changeDuringBlock?.();
          return ok({
            has_more: !second,
            ...(second ? {} : { page_token: 'doc-2' }),
            items: [
              {
                block_id: second ? 'b2' : 'b1',
                text: { elements: [{ text_run: { content: text } }] },
              },
            ],
          });
        }
        if (url.pathname === '/open-apis/drive/v1/metas/batch_query')
          return ok({ metas: [{ doc_token: 'Node', url: docUrl }] });
        throw new Error(`unexpected fixture endpoint: ${url.pathname}`);
      }
      const service = createOfficeLearning(pool, config, upstream);
      const access = createAccess({ pool });
      const app = new Elysia()
        .onError(createErrorHandler(true, access))
        .use(createOfficeLearningController(service, access, origin));
      const worker = createOfficeLearning(workerPool, config, upstream);
      function request(path: string, actor = owner, body?: unknown, csrf = true) {
        return new Request(`${origin}${base}${path}`, {
          method: body ? 'POST' : 'GET',
          headers: {
            cookie: `better-auth.session_token=${encodeURIComponent(actor.token)}`,
            ...(body
              ? {
                  origin,
                  'content-type': 'application/json',
                  ...(csrf ? { 'x-csrf-token': actor.csrfToken } : {}),
                }
              : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
      }
      async function authorize(actor = owner) {
        const response = await app.handle(request('/authorize', actor, { purpose: 'documents' }));
        expect(response.status).toBe(200);
        const { data } = (await response.json()) as { data: { authorizationUrl: string } };
        const url = new URL(data.authorizationUrl);
        expect(url.searchParams.get('code_challenge_method')).toBe('S256');
        expectedChallenge = url.searchParams.get('code_challenge');
        return `/callback?state=${encodeURIComponent(url.searchParams.get('state')!)}&code=example`;
      }
      expect(
        (await app.handle(request('/authorize', owner, { purpose: 'documents' }, false))).status,
      ).toBe(403);
      const callback = await authorize();
      expect((await app.handle(request(callback, other))).headers.get('location')).toEndWith(
        'office_oauth=expired',
      );
      expect(exchanges).toBe(0);
      const accepted = await app.handle(request(callback));
      expect(accepted.status).toBe(303);
      expect(accepted.headers.get('location')).toBe(
        '/connectors?app=feishu&office_oauth=connected',
      );
      expect((await app.handle(request(callback))).headers.get('location')).toEndWith(
        'office_oauth=expired',
      );
      expect(exchanges).toBe(1);
      const boundary = await readOfficeBoundary(pool, owner.userId, config.appId);
      expect(boundary.connections).toContainEqual({
        label: '飞书文档',
        state: 'connected',
        href: '/connectors?app=feishu',
      });
      // OAuth auto-discovers accessible Wiki spaces so learning is immediately enabled without manual picking.
      expect(boundary.learning).toContainEqual({
        label: '飞书文档',
        state: 'enabled',
        href: '/connectors?app=feishu',
      });
      const initialRoots = (await service.status(viewer)).roots;
      expect(initialRoots.map((root) => root.title)).toEqual(
        expect.arrayContaining(['Outside', 'Team']),
      );
      // Users can still remove any auto-discovered space; remove both here to exercise explicit scoping & add-root checks.
      for (const root of initialRoots) {
        expect((await app.handle(request('/remove-root', owner, { id: root.id }))).status).toBe(
          200,
        );
      }
      expect(await worker.runDue()).toBe(0);
      expect((await readOfficeBoundary(pool, owner.userId, config.appId)).learning).toContainEqual({
        label: '飞书文档',
        state: 'disabled',
        href: '/connectors?app=feishu',
      });
      const spacesResponse = await app.handle(request('/roots?kind=wiki'));
      const { data: spaces } = (await spacesResponse.json()) as { data: { next: string } };
      const { data: chosen } = (await (
        await app.handle(request(`/roots?kind=wiki&page=${spaces.next}`))
      ).json()) as { data: { items: { selection: string }[] } };
      const selection = chosen.items[0]!.selection;
      expect((await app.handle(request('/add-root', other, { selection }))).status).toBe(400);
      const billing = process.env.BILLING_ENABLED;
      process.env.BILLING_ENABLED = 'true';
      try {
        await pool.query(
          `INSERT INTO account_entitlement_overrides(id,owner_id,overrides,reason)
          VALUES(gen_random_uuid(),$1,'{"maxFeishuLearningRoots":0}','test')`,
          [owner.userId],
        );
        const blocked = await app.handle(request('/add-root', owner, { selection }));
        expect(blocked.status).toBe(429);
        expect(await blocked.json()).toMatchObject({
          error: { details: { quota_key: 'maxFeishuLearningRoots', current: 0 } },
        });
        expect((await service.status(viewer)).roots).toEqual([]);
      } finally {
        if (billing === undefined) delete process.env.BILLING_ENABLED;
        else process.env.BILLING_ENABLED = billing;
      }
      expect((await app.handle(request('/add-root', owner, { selection }))).status).toBe(200);
      const selectedStamp = await worker.readSourceStamp(owner.userId);
      expect((await readOfficeBoundary(pool, owner.userId, config.appId)).learning).toContainEqual({
        label: '飞书文档',
        state: 'enabled',
        href: '/connectors?app=feishu',
      });
      await pool.query(
        `INSERT INTO feishu_bot_connections(owner_id,attempt_id,expires_at,app_id,bot_name)
         VALUES($1,gen_random_uuid(),now(),'bot-fixture','private bot name')`,
        [other.userId],
      );
      await pool.query(
        `INSERT INTO tencent_docs_connections(owner_id,revision,token_ciphertext,space_id,space_title)
         VALUES($1,gen_random_uuid(),'private credential','space-fixture','private space title')`,
        [other.userId],
      );
      const otherBoundary = await readOfficeBoundary(pool, other.userId, config.appId);
      expect(otherBoundary.connections).toEqual([
        { label: '飞书机器人', state: 'connected', href: '/connectors?app=feishu' },
        { label: '腾讯文档', state: 'connected', href: '/connectors?app=tencent-docs' },
        { label: '飞书文档', state: 'disconnected', href: '/connectors?app=feishu' },
        { label: '飞书日历', state: 'disconnected', href: '/connectors?app=feishu' },
      ]);
      expect(otherBoundary.learning.every(({ state }) => state === 'disabled')).toBe(true);
      expect(
        (await readOfficeBoundary(pool, owner.userId, config.appId)).connections.slice(0, 2),
      ).toEqual(boundary.connections.slice(0, 2));
      const pause = () =>
        pool.query(
          `INSERT INTO account_background_pauses(owner_id,paused_since,updated_at)
           VALUES($1,clock_timestamp(),clock_timestamp())
           ON CONFLICT(owner_id) DO UPDATE SET paused_since=clock_timestamp(),updated_at=clock_timestamp(),resumed_at=NULL`,
          [owner.userId],
        );
      const resume = () =>
        pool.query(
          'UPDATE account_background_pauses SET resumed_at=clock_timestamp() WHERE owner_id=$1',
          [owner.userId],
        );
      const otherViewer = { ownerId: other.userId, sessionId: other.sessionId };
      expect(
        (await app.handle(request(await authorize(other), other))).headers.get('location'),
      ).toEndWith('office_oauth=connected');
      for (const root of (await service.status(otherViewer)).roots) {
        if (root.title === 'Outside') await service.removeRoot(otherViewer, root.id);
      }
      const otherPage = await service.browse(otherViewer, 'wiki', undefined, 'spaces-2');
      await service.addRoot(otherViewer, otherPage.items[0]!.selection);
      await pause();
      const beforePausedScan = nodeCalls;
      expect(await worker.runDue(1)).toBe(1);
      expect(nodeCalls).toBe(beforePausedScan + 1);
      expect((await service.status(viewer)).roots[0]?.status).toBe('pending');
      const otherRoot = (await service.status(otherViewer)).roots[0]!;
      expect(otherRoot.status).toBe('scanning');
      await service.removeRoot(otherViewer, otherRoot.id);
      expect((await app.handle(request('/roots?kind=wiki'))).status).toBe(200);
      expect(await worker.runDue(1)).toBe(0);
      expect(nodeCalls).toBe(beforePausedScan + 1);
      await resume();
      expect(await worker.runDue(1)).toBe(1);
      expect(await worker.listEvidence(owner.userId)).toEqual([]);
      // Each tick processes one root page for this owner; finish the three-page walk.
      const finishWalk = async () => {
        for (let i = 0; i < 3; i++) {
          expect(await worker.runDue(10)).toBeLessThanOrEqual(1);
        }
      };
      await finishWalk();
      const [first] = await service.listEvidence(owner.userId, 'document');
      expect(first?.paragraphs).toEqual([
        { id: 'b1', text: 'Project version 1' },
        { id: 'b2', text: 'Owner 1' },
      ]);
      expect(first?.url).toBe(docUrl);
      const {
        rows: [observation],
      } = await pool.query<{ observed_at: string }>(
        `SELECT to_char(e.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS observed_at
         FROM office_learning_evidence e JOIN office_learning_roots r ON r.id=e.root_id
         WHERE r.owner_id=$1 AND e.source_id=$2`,
        [owner.userId, first!.sourceId],
      );
      expect(first?.observedAt).toBe(observation!.observed_at);
      expect(await worker.readEvidence(owner.userId, first!)).toEqual(first);
      expect(
        await worker.verifyEvidence(owner.userId, first!, undefined, async () => {
          throw new Error('unexpected admission failure');
        }),
      ).toBe('unavailable');
      const withdrawn = forbidden('fixture authorization withdrawn');
      await expect(
        worker.verifyEvidence(owner.userId, first!, undefined, async () => {
          throw withdrawn;
        }),
      ).rejects.toBe(withdrawn);
      expect(await service.listEvidence(other.userId)).toEqual([]);
      expect(await service.verifyEvidence(other.userId, first!)).toBe('ineligible');
      expect(await worker.readEvidence(other.userId, first!)).toBeNull();
      expect(
        await withTransaction(pool, (client) =>
          service.verifyLocalEvidence(client, owner.userId, [first!]),
        ),
      ).toBe(true);
      const initialStamp = await worker.readSourceStamp(owner.userId);
      expect(initialStamp).not.toBe(selectedStamp);
      expect((await service.status(viewer)).roots[0]?.coverage).toContainEqual({
        format: 'sheet',
        state: 'unsupported',
        count: 1,
      });

      const due = () =>
        pool.query(`UPDATE office_learning_roots SET due_at=clock_timestamp() WHERE owner_id=$1`, [
          owner.userId,
        ]);
      await due();
      await finishWalk();
      expect(await worker.readSourceStamp(owner.userId)).toBe(initialStamp);
      expect(calledBlocks).toBe(2);
      await due();
      const beforeInterruptedScan = nodeCalls;
      afterNodeRequest = async () => {
        afterNodeRequest = null;
        await pause();
        await resume();
      };
      await worker.runDue(1);
      expect(nodeCalls).toBe(beforeInterruptedScan + 1);
      expect(await worker.readSourceStamp(owner.userId)).toBe(initialStamp);
      expect((await service.status(viewer)).roots[0]?.status).toBe('ready');
      await finishWalk();
      expect(nodeCalls).toBeGreaterThan(beforeInterruptedScan + 1);
      temporary = true;
      expect(await service.verifyEvidence(owner.userId, first!)).toBe('unavailable');
      await expect(worker.readEvidence(owner.userId, first!)).rejects.toThrow('temporary_failure');
      await expect(service.listEvidence(owner.userId)).rejects.toThrow('temporary_failure');
      await due();
      await worker.runDue(1);
      expect((await service.status(viewer)).roots[0]?.status).toBe('temporary_failure');
      expect(await worker.readSourceStamp(owner.userId)).toBe(initialStamp);
      temporary = false;
      const { rows: backoffs } = await pool.query(
        `SELECT consecutive_failures,last_error_code FROM worker_owner_backoffs
         WHERE owner_id=$1 AND worker_kind='office-learning'`,
        [owner.userId],
      );
      expect(backoffs).toEqual([{ consecutive_failures: 1, last_error_code: 'HTTP_429' }]);
      await due();
      const beforeBackoff = nodeCalls;
      expect(await worker.runDue(10)).toBe(0);
      expect(nodeCalls).toBe(beforeBackoff);
      await pool.query(
        `UPDATE worker_owner_backoffs SET backoff_until=clock_timestamp()
         WHERE owner_id=$1 AND worker_kind='office-learning'`,
        [owner.userId],
      );

      version = 2;
      expect(await service.verifyEvidence(owner.userId, first!)).toBe('ineligible');
      expect(await worker.readEvidence(owner.userId, first!)).toBeNull();
      const beforeInterruptedBlocks = calledBlocks;
      changeDuringBlock = async () => {
        changeDuringBlock = null;
        await pause();
        await resume();
      };
      await due();
      await finishWalk();
      expect(calledBlocks - beforeInterruptedBlocks).toBe(1);
      expect(await worker.readSourceStamp(owner.userId)).toBe(initialStamp);
      expect(
        (
          await pool.query(
            `SELECT 1 FROM worker_owner_backoffs WHERE owner_id=$1 AND worker_kind='office-learning'`,
            [owner.userId],
          )
        ).rowCount,
      ).toBe(0);
      loseRevisionOnSecondBlock = true;
      await due();
      await finishWalk();
      expect(await service.listEvidence(owner.userId)).toEqual([]);
      loseRevisionOnSecondBlock = false;
      await due();
      await finishWalk();
      const [third] = await service.listEvidence(owner.userId);
      expect(third?.version).toBe('3');
      expect(third?.permissionVersion).toBe(first!.permissionVersion);
      expect(await worker.readSourceStamp(owner.userId)).not.toBe(initialStamp);
      membership = false;
      expect(await service.verifyEvidence(owner.userId, third!)).toBe('ineligible');
      await due();
      await finishWalk();
      membership = true;
      await due();
      await finishWalk();
      const [restored] = await service.listEvidence(owner.userId);
      expect(restored?.permissionVersion).not.toBe(third!.permissionVersion);
      await pause();
      expect(await service.readEvidence(owner.userId, restored!)).toEqual(restored);
      expect(await service.verifyEvidenceReadOnly!(owner.userId, restored!)).toBe('eligible');
      await resume();
      const {
        rows: [attempt],
      } = await pool.query<{ started: string }>('SELECT clock_timestamp()::text AS started');
      const beforeGuardedRead = nodeCalls;
      afterNodeRequest = async () => {
        afterNodeRequest = null;
        await pause();
        await resume();
      };
      await expect(
        service.listEvidence(owner.userId, 'document', async () => {
          if (await isBackgroundOpportunitySkipped(pool, owner.userId, attempt!.started))
            throw new BackgroundPausedError();
        }),
      ).rejects.toBeInstanceOf(BackgroundPausedError);
      expect(nodeCalls - beforeGuardedRead).toBe(1);
      expect(await service.verifyEvidence(owner.userId, restored!)).toBe('eligible');

      await pool.query(
        `UPDATE office_learning_grants SET access_expires_at=clock_timestamp() WHERE owner_id=$1`,
        [owner.userId],
      );
      expect(await service.verifyEvidenceReadOnly!(owner.userId, restored!)).toBe('unavailable');
      expect(refreshes).toBe(0);
      expect(
        await Promise.all([
          service.verifyEvidence(owner.userId, restored!),
          worker.verifyEvidence(owner.userId, restored!),
        ]),
      ).toEqual(['eligible', 'eligible']);
      expect(refreshes).toBe(1);

      // A credential rotation between token acquisition and an upstream
      // rejection changes its envelope, not the rejected access token. The
      // next attempt must refresh it instead of retrying the same credential.
      afterNodeRequest = async () => {
        afterNodeRequest = null;
        const reencrypted = encryptCredential(
          config.key,
          owner.userId,
          officeGrantPurpose(config.appId, 'documents', 'access'),
          `synthetic-access-${refreshes}`,
        );
        await pool.query(
          `UPDATE office_learning_grants SET access_ciphertext=$2
           WHERE owner_id=$1 AND purpose='documents'`,
          [owner.userId, reencrypted],
        );
        rejectNodeToken = true;
      };
      expect(await service.verifyEvidence(owner.userId, restored!)).toBe('eligible');
      expect(refreshes).toBe(2);
      denied = true;
      expect(await service.verifyEvidence(owner.userId, restored!)).toBe('ineligible');
      denied = false;
      await pool.query(
        `UPDATE office_learning_grants SET access_expires_at=clock_timestamp() WHERE owner_id=$1`,
        [owner.userId],
      );
      refreshRevoked = true;
      expect(await service.verifyEvidence(owner.userId, restored!)).toBe('ineligible');
      expect((await service.status(viewer)).connections.documents.state).toBe('reconnect');

      const reconnect = await authorize();
      expect((await app.handle(request(reconnect))).headers.get('location')).toEndWith(
        'office_oauth=connected',
      );
      const root = (await service.status(viewer)).roots[0]!;
      changeDuringBlock = () => service.removeRoot(viewer, root.id);
      const beforeBlocks = calledBlocks;
      await finishWalk();
      expect(calledBlocks - beforeBlocks).toBe(1);
      expect(await service.listEvidence(owner.userId)).toEqual([]);
      const previouslyStored = [`synthetic-access-${refreshes}`, refreshValue].toSorted();
      await pool.query(
        `UPDATE office_learning_grants SET access_expires_at=clock_timestamp() WHERE owner_id=$1`,
        [owner.userId],
      );
      refreshRevoked = false;
      const enteredRefresh = Promise.withResolvers<void>();
      const releaseRefresh = Promise.withResolvers<void>();
      refreshGate = async () => {
        enteredRefresh.resolve();
        await releaseRefresh.promise;
      };
      const lateRead = worker.browse(viewer, 'wiki');
      await Promise.race([enteredRefresh.promise, lateRead]);
      try {
        await pool.query(
          `SELECT 1 FROM office_learning_grants WHERE owner_id=$1 AND purpose='documents'
           FOR UPDATE NOWAIT`,
          [owner.userId],
        );
        expect(await service.disconnect(viewer, 'documents')).toEqual({ upstreamRevoked: true });
      } finally {
        releaseRefresh.resolve();
      }
      await expect(lateRead).rejects.toThrow('Office learning access changed');
      expect(revoked.toSorted()).toEqual(previouslyStored);
      expect((await service.status(viewer)).connections.documents.state).toBe('disconnected');
      const { items: audit } = await listOwnerSecurityAuditEvents(pool, owner.userId);
      expect(
        audit
          .filter((item) => item.event_type === 'credential.feishu')
          .map((item) => item.action)
          .sort(),
      ).toEqual(['authorize', 'authorize', 'disconnect']);
      expect((await readOfficeBoundary(pool, owner.userId, config.appId)).learning).toContainEqual({
        label: '飞书文档',
        state: 'disabled',
        href: '/connectors?app=feishu',
      });
    } finally {
      await workerPool.end();
      await close();
    }
  },
);

run(
  'Drive pagination and independently authorized primary-calendar evidence remain isolated',
  async () => {
    const db = await createIntegrationDatabase();
    try {
      const owner = await seedAdmittedSession(db.pool);
      const viewer = { ownerId: owner.userId, sessionId: owner.sessionId };
      let cancelEvent = false;
      let missingRoot = false;
      let driveVersion = 5;
      let driveBlocks = 0;
      let continuation = false;
      let oversizedText = false;
      let duringBlocks: (() => Promise<void>) | undefined;
      let wrongIdentity = false;
      let narrowCalendar = false;
      const firstStart = Math.floor(Date.now() / 1_000) + 3600;
      const secondStart = firstStart + 3600;
      async function upstream(target: string, init?: RequestInit) {
        const url = new URL(target);
        const token = new Headers(init?.headers).get('authorization');
        if (url.pathname === '/oauth/v3/token') {
          const form = init?.body as URLSearchParams;
          const scopes = form.get('scope')!;
          const purpose = form.get('code')!;
          if (purpose === 'calendar')
            expect(scopes.split(' ').toSorted()).toEqual([
              'calendar:calendar:readonly',
              'offline_access',
            ]);
          else expect(scopes).not.toContain('calendar:');
          return Response.json({
            code: 0,
            access_token: `access-${purpose}`,
            refresh_token: `refresh-${purpose}`,
            expires_in: 7_200,
            refresh_token_expires_in: 604_800,
            scope: scopes,
          });
        }
        if (url.pathname === '/oauth/v1/revoke') return new Response(null, { status: 200 });
        if (url.pathname === '/open-apis/authen/v1/user_info')
          return ok({ open_id: wrongIdentity ? 'ou_other' : 'ou_same', name: '本账号' });
        if (url.pathname === '/open-apis/calendar/v4/calendars/primary') {
          expect(token).toBe('Bearer access-calendar');
          expect(init?.method).toBe('POST');
          return ok({
            calendars: [
              {
                calendar: {
                  calendar_id: 'primary@feishu.cn',
                  type: 'primary',
                  summary: '我的日历',
                },
              },
            ],
          });
        }
        if (url.pathname.includes('/events/instance_view')) {
          if (narrowCalendar) return Response.json({ code: 99991679 }, { status: 403 });
          expect(url.pathname).toBe(
            '/open-apis/calendar/v4/calendars/primary%40feishu.cn/events/instance_view',
          );
          expect(token).toBe('Bearer access-calendar');
          const startTime = Number(url.searchParams.get('start_time'));
          const endTime = Number(url.searchParams.get('end_time'));
          return ok({
            items: [firstStart, secondStart]
              .filter((start) => start >= startTime && start < endTime)
              .map((start) => ({
                event_id: 'same-repeating-event',
                summary: '评审安排',
                description: '周计划',
                status: cancelEvent && start === firstStart ? 'cancelled' : 'confirmed',
                start_time: { timestamp: String(start) },
                end_time: { timestamp: String(start + 1200) },
              })),
          });
        }
        expect(token).toBe('Bearer access-documents');
        if (url.pathname === '/open-apis/drive/v1/files') {
          const folder = url.searchParams.get('folder_token');
          if (folder === '')
            return ok({
              has_more: false,
              files: [{ token: 'Parent', type: 'folder', name: '外层目录' }],
            });
          if (folder === 'Parent') {
            return url.searchParams.has('page_token')
              ? ok({
                  has_more: false,
                  files: [{ token: 'Root', type: 'folder', name: '明确选择' }],
                })
              : ok({
                  has_more: true,
                  next_page_token: 'p2',
                  files: [{ token: 'Outside', type: 'docx', name: '范围外文档' }],
                });
          }
          if (folder === 'Depth16')
            return ok({
              has_more: false,
              files: [{ token: 'TooDeep', type: 'folder', name: 'Too deep' }],
            });
          if (folder === 'Root')
            return missingRoot
              ? new Response(null, { status: 404 })
              : ok({
                  has_more: continuation,
                  ...(continuation ? { next_page_token: 'other-page' } : {}),
                  files: [
                    {
                      token: 'DriveDoc',
                      type: 'docx',
                      name: '计划',
                      url: 'https://tenant.feishu.cn/docx/DriveDoc',
                    },
                    { token: 'NotDoc', type: 'bitable', name: '表' },
                  ],
                });
        }
        if (url.pathname === '/open-apis/docx/v1/documents/DriveDoc')
          return ok({
            document: { document_id: 'DriveDoc', revision_id: driveVersion, title: '计划' },
          });
        if (url.pathname === '/open-apis/docx/v1/documents/DriveDoc/blocks') {
          driveBlocks++;
          await duringBlocks?.();
          return ok({
            has_more: !!duringBlocks,
            page_token: duringBlocks ? 'late-page' : undefined,
            items: [
              {
                block_id: 'b1',
                text: {
                  elements: [
                    {
                      text_run: {
                        // Raw UTF-8 is 180_000 bytes; JSON escaping makes this too large.
                        content: oversizedText ? '汉"\\'.repeat(36_000) : '搬迁计划',
                      },
                    },
                  ],
                },
              },
            ],
          });
        }
        throw new Error(`unexpected fixture endpoint: ${url.pathname}`);
      }
      const service = createOfficeLearning(db.pool, config, upstream);
      const authorize = async (purpose: 'documents' | 'calendar') =>
        new URL((await service.begin(viewer, purpose)).authorizationUrl).searchParams.get('state')!;
      expect(await service.finish(viewer, await authorize('documents'), 'documents', false)).toBe(
        'connected',
      );
      // Personal Drive root is auto-mounted on initial connect; remove it to test narrow subfolder isolation below.
      const autoDriveRoots = (await service.status(viewer)).roots;
      expect(autoDriveRoots).toContainEqual(
        expect.objectContaining({ kind: 'drive', title: '我的云盘' }),
      );
      for (const root of autoDriveRoots) await service.removeRoot(viewer, root.id);
      const rootPicker = await service.browse(viewer, 'drive');
      const parent = rootPicker.items[0]!.id;
      const firstPage = await service.browse(viewer, 'drive', parent);
      expect(firstPage.items).toEqual([]);
      const { items } = await service.browse(viewer, 'drive', parent, firstPage.next!);
      await service.addRoot(viewer, items[0]!.selection);
      expect(await service.listEvidence(owner.userId, 'calendar')).toEqual([]);
      wrongIdentity = true;
      expect(await service.finish(viewer, await authorize('calendar'), 'calendar', false)).toBe(
        'wrong_identity',
      );
      wrongIdentity = false;
      expect(await service.finish(viewer, await authorize('calendar'), 'calendar', false)).toBe(
        'connected',
      );
      expect(await service.runDue(10)).toBe(1);
      expect(await service.runDue(10)).toBe(1);
      const [doc] = await service.listEvidence(owner.userId, 'document');
      expect(doc?.paragraphs[0]?.text).toBe('搬迁计划');
      expect(
        (await service.status(viewer)).roots.find((root) => root.kind === 'drive')?.coverage,
      ).toContainEqual({ format: 'bitable', state: 'unsupported', count: 1 });
      const calendar = await service.listEvidence(owner.userId, 'calendar');
      expect(new Set(calendar.map((evidence) => evidence.sourceId)).size).toBe(2);
      const startingFirst = calendar.find(
        (evidence) => Date.parse(evidence.event!.startsAt) === firstStart * 1_000,
      )!;
      cancelEvent = true;
      expect(await service.verifyEvidence(owner.userId, startingFirst)).toBe('ineligible');
      const docStamp = await service.readSourceStamp(owner.userId, 'document');
      const calendarStamp = await service.readSourceStamp(owner.userId, 'calendar');
      const matchesStamps = (expected: { document?: string; calendar?: string }) =>
        withTransaction(db.pool, (client) =>
          service.verifyLocalSourceStamps(client, owner.userId, expected),
        );
      expect(await matchesStamps({ document: docStamp, calendar: calendarStamp })).toBe(true);
      narrowCalendar = true;
      expect(await service.verifyEvidence(owner.userId, calendar[0]!)).toBe('ineligible');
      expect((await service.status(viewer)).connections.calendar.state).toBe('permission_denied');
      expect(await service.readSourceStamp(owner.userId, 'calendar')).not.toBe(calendarStamp);
      expect(await matchesStamps({ document: docStamp, calendar: calendarStamp })).toBe(false);
      expect(await matchesStamps({ document: docStamp })).toBe(true);
      expect(await service.readSourceStamp(owner.userId, 'document')).toBe(docStamp);
      expect(
        await withTransaction(db.pool, (client) =>
          service.verifyLocalEvidence(client, owner.userId, calendar),
        ),
      ).toBe(false);
      narrowCalendar = false;
      expect(await service.finish(viewer, await authorize('calendar'), 'calendar', false)).toBe(
        'connected',
      );
      const reconnectedStamp = await service.readSourceStamp(owner.userId, 'calendar');
      expect(await service.disconnect(viewer, 'calendar')).toEqual({ upstreamRevoked: true });
      expect(await service.readSourceStamp(owner.userId, 'calendar')).not.toBe(reconnectedStamp);
      expect(await service.readSourceStamp(owner.userId, 'document')).toBe(docStamp);
      expect(await service.verifyEvidence(owner.userId, doc!)).toBe('eligible');
      const root = (await service.status(viewer)).roots[0]!;
      const due = () =>
        db.pool.query(`UPDATE office_learning_roots SET due_at=clock_timestamp() WHERE id=$1`, [
          root.id,
        ]);
      const grantExpiry = (offset: number) =>
        db.pool.query(
          `UPDATE office_learning_grants SET refresh_expires_at=clock_timestamp()+$2*interval '1 second'
         WHERE owner_id=$1 AND purpose='documents'`,
          [owner.userId, offset],
        );
      await due();
      await grantExpiry(-1);
      expect(await service.runDue()).toBe(0);
      expect((await service.status(viewer)).roots[0]?.status).toBe('ready');
      await grantExpiry(3600);

      driveVersion++;
      const beforeLeaseLoss = driveBlocks;
      duringBlocks = async () => {
        await db.pool.query(
          `UPDATE office_learning_roots SET lease_until=clock_timestamp() WHERE id=$1`,
          [root.id],
        );
      };
      expect(await service.runDue(1)).toBe(1);
      expect(driveBlocks - beforeLeaseLoss).toBe(1);
      expect(await service.readSourceStamp(owner.userId, 'document')).toBe(docStamp);

      duringBlocks = undefined;
      oversizedText = true;
      expect(await service.runDue(1)).toBe(1);
      expect((await service.status(viewer)).roots[0]).toMatchObject({
        status: 'partial',
        coverage: expect.arrayContaining([{ format: 'docx', state: 'too_large', count: 1 }]),
      });
      expect(await service.listEvidence(owner.userId, 'document')).toEqual([]);
      const beforeRescan = driveBlocks;
      await due();
      await service.runDue(1);
      expect(driveBlocks).toBe(beforeRescan);
      driveVersion++;
      oversizedText = false;
      continuation = true;
      // Start just before the persisted scan budget to exercise completion
      // without walking 120 unrelated pages in this fixture.
      await db.pool.query(
        `UPDATE office_learning_roots SET due_at=clock_timestamp(),scan_cursor=$2 WHERE id=$1`,
        [root.id, JSON.stringify({ queue: [[]], pages: [], visitedPages: 119, partial: false })],
      );
      expect(await service.runDue(4)).toBe(1);
      expect((await service.status(viewer)).roots[0]?.status).toBe('partial');
      expect((await service.listEvidence(owner.userId, 'document'))[0]?.version).toBe(
        String(driveVersion),
      );

      const deepestFolder = Array.from({ length: 16 }, (_, i) => `Depth${i + 1}`);
      await db.pool.query(
        `UPDATE office_learning_roots SET due_at=clock_timestamp(),scan_cursor=$2 WHERE id=$1`,
        [root.id, JSON.stringify({ queue: [deepestFolder], pages: [], partial: false })],
      );
      expect(await service.runDue(4)).toBe(1);
      expect((await service.status(viewer)).roots[0]?.status).toBe('partial');
      expect((await service.listEvidence(owner.userId, 'document'))[0]?.version).toBe(
        String(driveVersion),
      );

      missingRoot = true;
      await due();
      expect(await service.runDue()).toBe(1);
      expect((await service.status(viewer)).roots[0]?.status).toBe('permission_denied');
      expect(await service.listEvidence(owner.userId, 'document')).toEqual([]);
    } finally {
      await db.close();
    }
  },
);
