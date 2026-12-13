import { expect, test } from 'bun:test';
import { withTransaction } from '../../src/db/transaction.js';
import { conversationMemorySources } from '../../src/features/conversations/public.js';
import { createMemoryService } from '../../src/features/memory/public.js';
import {
  addModel,
  createProvider,
  removeModel,
  updateProvider,
} from '../../src/features/model-providers/public.js';
import { createOfficeLearning } from '../../src/features/office-connectors/public.js';
import { createStandingAuthority } from '../../src/features/standing-tasks/authority.js';
import { seedFixtureBot } from '../helpers/bot-conversation.js';
import { createIntegrationDatabase, databaseUrl, seedAdmittedSession } from './setup.js';

const run = databaseUrl ? test : test.skip;
const config = {
  origin: 'http://localhost:3000',
  appId: 'standing_fixture_app',
  secret: 'fixture-secret',
  key: Buffer.alloc(32, 3),
};
const ok = (data: unknown) => Response.json({ code: 0, data });

run(
  'standing authority reads only the confirmed document, freshly, and cannot revive revoked grants',
  async () => {
    const { pool, close } = await createIntegrationDatabase();
    try {
      const session = await seedAdmittedSession(pool);
      const owner = session.userId;
      const viewer = { ownerId: owner, sessionId: session.sessionId };
      const botId = await seedFixtureBot(pool, owner);
      const { id: provider_id } = await createProvider(pool, owner, 'Approved destination');
      await updateProvider(pool, owner, provider_id, {
        base_url: 'https://provider.example.test/v1',
      });
      const model_id = 'standing-model';
      await addModel(pool, owner, provider_id, model_id);
      await createMemoryService({ pool, sources: conversationMemorySources }).account.saveSettings(
        owner,
        {
          expectedRevision: 0,
          chat: false,
          office: false,
          model: { provider_id, model_id },
        },
      );

      let version = 1;
      let visible = true;
      let unavailable = false;
      const documents = [
        {
          token: 'Approved',
          type: 'docx',
          name: '批准的材料',
          url: 'https://tenant.feishu.cn/docx/Approved',
        },
        {
          token: 'Outside',
          type: 'docx',
          name: '未选材料',
          url: 'https://tenant.feishu.cn/docx/Outside',
        },
      ];
      const reads: string[] = [];
      const office = createOfficeLearning(pool, config, async (target, init) => {
        const url = new URL(target);
        if (url.pathname === '/oauth/v3/token') {
          return Response.json({
            code: 0,
            access_token: 'fixture-access',
            refresh_token: 'fixture-refresh',
            expires_in: 7200,
            refresh_token_expires_in: 604_800,
            scope: init?.body instanceof URLSearchParams ? init.body.get('scope') : null,
          });
        }
        if (url.pathname === '/open-apis/authen/v1/user_info')
          return ok({ open_id: 'standing-office-account', name: 'Office Owner' });
        if (url.pathname === '/open-apis/drive/v1/files') {
          const folder = url.searchParams.get('folder_token');
          return ok({
            has_more: false,
            files:
              folder === ''
                ? [{ token: 'ApprovedRoot', type: 'folder', name: '本人选定目录' }]
                : documents.filter(({ token }) => visible || token !== 'Approved'),
          });
        }
        const match = /^\/open-apis\/docx\/v1\/documents\/(Approved|Outside)(\/blocks)?$/.exec(
          url.pathname,
        );
        if (!match) throw new Error(`unexpected fixture endpoint ${url.pathname}`);
        const [, document, blocks] = match;
        reads.push(`${document}${blocks ?? ''}`);
        if (!blocks)
          return ok({
            document: {
              document_id: document,
              revision_id: version,
              title: documents.find(({ token }) => token === document)!.name,
            },
          });
        if (unavailable) return new Response(null, { status: 503 });
        return ok({
          has_more: false,
          items: [
            {
              block_id: 'body',
              text: {
                elements: [{ text_run: { content: `${document} version ${version}` } }],
              },
            },
          ],
        });
      });
      const { authorizationUrl } = await office.begin(viewer, 'documents');
      const state = new URL(authorizationUrl).searchParams.get('state')!;
      expect(await office.finish(viewer, state, 'fixture-code', false)).toBe('connected');
      const [root] = (await office.browse(viewer, 'drive')).items;
      await office.addRoot(viewer, root!.selection);
      await office.runDue(4);

      const authority = createStandingAuthority(pool, office);
      const options = () => withTransaction(pool, (client) => authority.options(client, owner));
      const freeze = async () => {
        const available = await options();
        const source = available.sources.find(({ url }) => url === documents[0]!.url)!;
        const snapshot = await withTransaction(pool, (client) =>
          authority.freeze(client, owner, {
            botId,
            delivery: 'conversation',
            destination: available.destination!,
            sources: [source],
          }),
        );
        return { source, snapshot };
      };
      expect((await options()).sources.filter(({ kind }) => kind === 'document')).toHaveLength(2);
      const { source, snapshot } = await freeze();
      const allow = async () => {};
      const verifyLocal = (binding = snapshot) =>
        withTransaction(pool, (client) => authority.assertLocal(client, owner, binding));

      // A fresh provider revision must reach the model-facing material even before the indexed cache updates.
      reads.length = 0;
      version = 2;
      const { material, proof } = await authority.read(owner, snapshot, allow);
      expect(material).toEqual([{ source: '批准的材料', text: '批准的材料\nApproved version 2' }]);
      expect(reads).toEqual(['Approved', 'Approved/blocks', 'Approved']);
      await authority.verifyLive(owner, snapshot, proof);
      await withTransaction(pool, (client) =>
        authority.verifyLocal(client, owner, snapshot, proof),
      );
      version = 3;
      await expect(authority.verifyLive(owner, snapshot, proof)).rejects.toMatchObject({
        kind: 'access',
      });
      unavailable = true;
      await expect(authority.read(owner, snapshot, allow)).rejects.toMatchObject({
        kind: 'unavailable',
      });
      unavailable = false;
      const fresh = await authority.read(owner, snapshot, allow);
      expect(fresh.material[0]?.text).toContain('Approved version 3');

      // A live move/denial is durable even if the same path comes back before a scan.
      visible = false;
      reads.length = 0;
      await expect(authority.verifyLive(owner, snapshot, fresh.proof)).rejects.toMatchObject({
        kind: 'access',
      });
      visible = true;
      await expect(verifyLocal()).rejects.toMatchObject({ kind: 'access' });
      await expect(authority.read(owner, snapshot, allow)).rejects.toMatchObject({
        kind: 'access',
      });
      expect(reads).toEqual([]);
      await pool.query(
        `UPDATE office_learning_roots SET due_at=clock_timestamp() WHERE owner_id=$1`,
        [owner],
      );
      await office.runDue(4);
      const restored = await freeze();
      expect(restored.source.id).not.toBe(source.id);
      await verifyLocal(restored.snapshot);

      // Removing and recreating the model name leaves the destination triple unchanged but not its grant.
      await removeModel(pool, owner, provider_id, model_id);
      await addModel(pool, owner, provider_id, model_id);
      expect((await options()).destination).toEqual(restored.snapshot.destination);
      await expect(verifyLocal(restored.snapshot)).rejects.toMatchObject({ kind: 'access' });
      await verifyLocal((await freeze()).snapshot);
    } finally {
      await close();
    }
  },
);
