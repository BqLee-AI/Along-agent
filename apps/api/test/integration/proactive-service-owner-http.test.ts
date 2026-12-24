import { expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createProactiveService } from '../../src/features/proactive-service/public.js';
import { createApp } from '../../src/http/app.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { handleRequest } from '../helpers/http-app.js';
import { createIntegrationDatabase, databaseUrl, seedAdmittedSession } from './setup.js';

const run = databaseUrl ? test : test.skip;
const base = '/api/v1/proactive-service';

run(
  'signed HTTP hides a foreign matter and draft and rejects feedback without writing',
  async () => {
    const db = await createIntegrationDatabase();
    const { pool } = db;
    try {
      const owner = await seedAdmittedSession(pool);
      const other = await seedAdmittedSession(pool);
      const conversation = await createFixtureConversation(pool, owner.userId);
      const matter = randomUUID();
      const queuedReply = randomUUID();
      const stop = { id: randomUUID(), command: 'stop' };
      const binding = { provider_id: randomUUID(), model_id: 'fixture', version_id: randomUUID() };
      const policy = {
        enabled: true,
        document: true,
        calendar: false,
        memory: false,
        draft: true,
        channel: 'along',
        ordinary: 'timely',
      };
      const draft = '# 私人修订稿\n仅本人可读。\n';
      const deps = {
        pool,
        tzdbVersion: 'fixture-v1',
        proactiveService: createProactiveService(pool, undefined, {
          readBinding: async () => binding,
        }),
      };
      await pool.query(
        `INSERT INTO proactive_service_settings (owner_id,binding,policy,enabled)
       VALUES ($1,$3,$4,true),($2,$3,$4,true)`,
        [owner.userId, other.userId, binding, policy],
      );
      await pool.query(
        `INSERT INTO proactive_matters
        (owner_id,id,anchor_source_id,matter_key,bot_id,conversation_id,status,consent_id,visibility,draft_revision,result)
       SELECT c.owner_id,$2,'synthetic-source','copy-count',c.bot_id,c.id,'open',s.consent_id,'timely',1,$3
       FROM conversations c JOIN proactive_service_settings s USING (owner_id) WHERE c.id=$1`,
        [
          conversation,
          matter,
          {
            title: '私人事项',
            summary: '核对副本数量',
            whyNow: '提交以新版为准',
            citations: [],
            waitingFor: null,
            snapshot: { binding, refs: [], memory: null, botRevisions: [], officeStamps: {} },
          },
        ],
      );
      await pool.query(
        `INSERT INTO proactive_drafts(owner_id,matter_id,revision,content,digest) VALUES ($1,$2,1,$3,$4)`,
        [owner.userId, matter, Buffer.from(draft), createHash('sha256').update(draft).digest()],
      );
      await pool.query(
        `INSERT INTO proactive_feedback(owner_id,matter_id,id,command,text,consent_id)
       SELECT owner_id,id,$2,'reply','保留已排队的回复',consent_id FROM proactive_matters WHERE id=$1`,
        [matter, queuedReply],
      );
      await pool.query(
        `INSERT INTO proactive_deliveries(owner_id,matter_id,revision,binding_id,settings_revision)
       VALUES ($1,$2,1,$3,1)`,
        [owner.userId, matter, randomUUID()],
      );

      const snapshot = `SELECT
      (SELECT jsonb_agg(to_jsonb(t) ORDER BY owner_id) FROM proactive_service_settings t) AS settings,
      (SELECT jsonb_agg(to_jsonb(t) ORDER BY owner_id,id) FROM proactive_matters t) AS matters,
      (SELECT jsonb_agg(to_jsonb(t) ORDER BY owner_id,matter_id,revision) FROM proactive_drafts t) AS drafts,
      (SELECT jsonb_agg(to_jsonb(t) ORDER BY owner_id,matter_id,id) FROM proactive_feedback t) AS feedback,
      (SELECT jsonb_agg(to_jsonb(t) ORDER BY owner_id,matter_id,revision) FROM proactive_deliveries t) AS deliveries`;

      const server = createServer((req, res) => {
        void handleRequest(req, res, deps).catch((error: Error) => res.destroy(error));
      });
      const listening = once(server, 'listening');
      server.listen(0, '127.0.0.1');
      try {
        await listening;
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('HTTP address unavailable');
        const api = `http://127.0.0.1:${address.port}${base}`;
        const origin = new URL(process.env.APP_ORIGIN ?? 'http://localhost:3000').origin;
        function request(path: string, session: typeof owner, body?: object) {
          const headers = { cookie: `better-auth.session_token=${session.token}` };
          return fetch(
            `${api}${path}`,
            body
              ? {
                  method: 'POST',
                  headers: {
                    ...headers,
                    origin,
                    'x-csrf-token': session.csrfToken,
                    'content-type': 'application/json',
                  },
                  body: JSON.stringify(body),
                }
              : { headers },
          );
        }
        const detail = `/conversations/${conversation}`;
        const feedback = `${detail}/feedback`;
        const download = `/matters/${matter}/drafts/1`;
        const before = (await pool.query(snapshot)).rows;

        // Routing metadata is owner-scoped and does not depend on the matter read
        // service being mounted. The old Bot relation response remains unchanged.
        const metadata = `/api/v1/conversations/${conversation}/bot`;
        const metadataApp = createApp({ pool, tzdbVersion: deps.tzdbVersion });
        const lookup = (url: string, session: typeof owner) =>
          metadataApp.handle(
            new Request(new URL(url, api).href, {
              headers: { cookie: `better-auth.session_token=${session.token}` },
            }),
          );
        const legacyRelation = await lookup(metadata, owner);
        expect(legacyRelation.status).toBe(200);
        const { data: legacyBot } = (await legacyRelation.json()) as { data: { bot_id: string } };
        expect(legacyBot).toEqual({ bot_id: expect.any(String) });
        const relation = await lookup(`${metadata}?include_kind=1`, owner);
        expect(relation.status).toBe(200);
        expect(await relation.json()).toMatchObject({
          data: { ...legacyBot, kind: 'proactive' },
        });
        const ordinary = await createFixtureConversation(pool, owner.userId);
        const ordinaryRelation = await lookup(
          `/api/v1/conversations/${ordinary}/bot?include_kind=1`,
          owner,
        );
        expect(ordinaryRelation.status).toBe(200);
        expect(await ordinaryRelation.json()).toMatchObject({ data: { kind: 'ordinary' } });
        const foreignRelation = await lookup(`${metadata}?include_kind=1`, other);
        expect(foreignRelation.status).toBe(403);
        expect(await foreignRelation.json()).toMatchObject({ data: null });

        const ownerDetail = await request(detail, owner);
        expect(ownerDetail.status).toBe(200);
        expect(await ownerDetail.json()).toMatchObject({
          data: {
            id: matter,
            availability: 'available',
            title: '私人事项',
            draftRevision: 1,
            // A5: queued unprocessed reply feedback immediately projects pending delivery as skipped.
            delivery: 'skipped',
            replies: [{ id: queuedReply, state: 'pending' }],
          },
        });
        const ownerDraft = await request(download, owner);
        expect(ownerDraft.status).toBe(200);
        expect(ownerDraft.headers.get('content-disposition')).toBe(
          'attachment; filename="along-draft-1.md"',
        );
        expect(await ownerDraft.text()).toBe(draft);

        const foreignDetail = await request(detail, other);
        expect(foreignDetail.status).toBe(200);
        expect(await foreignDetail.json()).toMatchObject({ data: null });
        for (const [path, missing, body] of [
          [feedback, `/conversations/${randomUUID()}/feedback`, stop],
          [download, `/matters/${randomUUID()}/drafts/1`, undefined],
        ] as const) {
          const foreign = await request(path, other, body);
          const absent = await request(missing, other, body);
          expect(foreign.status).toBe(404);
          expect(absent.status).toBe(404);
          expect(foreign.headers.has('content-disposition')).toBe(false);
          type ErrorBody = { error: Record<string, unknown> };
          const { error } = (await foreign.json()) as ErrorBody;
          const { error: missingError } = (await absent.json()) as ErrorBody;
          expect(error).toMatchObject({ code: 'NOT_FOUND' });
          expect(error).toEqual({ ...missingError, request_id: expect.any(String) });
        }
        expect((await pool.query(snapshot)).rows).toEqual(before);

        const ownerStop = await request(feedback, owner, stop);
        expect(ownerStop.status).toBe(200);
        expect(await ownerStop.json()).toMatchObject({ data: { recorded: true } });
        const stopped = await request(detail, owner);
        expect(await stopped.json()).toMatchObject({
          data: { status: 'stopped', replies: [{ id: queuedReply, state: 'cancelled' }] },
        });
      } finally {
        const closed = once(server, 'close');
        server.closeAllConnections();
        server.close();
        await closed;
      }
    } finally {
      await db.close();
    }
  },
);
