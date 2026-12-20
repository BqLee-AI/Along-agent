import { expect, spyOn, test } from 'bun:test';
import { EnvelopeSchema } from '@along/contracts';
import { z } from 'zod';
import type { SeededSession } from '../../src/features/identity/session/seed.js';
import { createApp } from '../../src/http/app.js';
import { attachConnection } from '../../src/http/transport/metadata.js';
import { listOwnerSecurityAuditEvents } from '../../src/platform/audit/security-audit.js';
import { createIntegrationDatabase, databaseUrl, seedAdmittedSession } from './setup.js';

const integrationTest = databaseUrl ? test : test.skip;
const base = '/api/v1/office/tencent-docs';
const firstToken = 'synthetic-tencent-space-one';
const secondToken = 'synthetic-tencent-space-two';
const rejectedToken = 'synthetic-tencent-rejected';
const receipt = 'https://docs.qq.com/space/encoded-space?resourceId=Minutes1&mode=wiki_mode';
const firstSpace = { id: 'space-one', title: 'Team One' };
const secondSpace = { id: 'space-two', title: 'Team Two' };
const firstSelection = { token: firstToken, spaceId: firstSpace.id, spacePage: 1 };
const secondSelection = { token: secondToken, spaceId: secondSpace.id, spacePage: 0 };
const connectedStatus = z.object({
  connected: z.literal(true),
  revision: z.string().uuid(),
  space: z.object({ id: z.string(), title: z.string() }),
});
const disconnectedStatus = z.object({ connected: z.literal(false), revision: z.string().uuid() });
const connectionChanged = {
  status: 409,
  error: { code: 'STATE_CONFLICT', details: { reason: 'TENCENT_DOCS_CONNECTION_CHANGED' } },
};

integrationTest(
  'protects Tencent Docs credentials and binds all work to the owner and connection revision',
  async () => {
    const database = await createIntegrationDatabase();
    const originalKey = process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
    process.env.MODEL_PROVIDER_ENCRYPTION_KEY = Buffer.alloc(32, 11).toString('base64');
    const calls: { token: string | null; name: string; args: unknown }[] = [];
    let loseReceipt = false;
    let failMarkdown = false;
    let blockedValidation: { entered: () => void; release: Promise<void> } | undefined;
    let blockedRead: { entered: () => void; release: Promise<void> } | undefined;
    const handleUpstream = async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('https://docs.qq.com/openapi/mcp');
      const token = new Headers(init?.headers).get('authorization');
      const { id, params } = JSON.parse(String(init?.body));
      calls.push({ token, name: params.name, args: params.arguments });
      if (token === rejectedToken) return new Response(rejectedToken, { status: 401 });
      let content: object;
      switch (params.name) {
        case 'query_space_list': {
          const page = params.arguments.num;
          if (token === firstToken && blockedValidation) {
            blockedValidation.entered();
            await blockedValidation.release;
          }
          const space = token === firstToken && page === 1 ? firstSpace : secondSpace;
          content = {
            spaces: [{ space_id: space.id, title: space.title }],
            has_next: token === firstToken && page === 0,
            error: '',
          };
          break;
        }
        case 'manage.search_file':
          content = {
            list: [{ file_id: 'doc-a', title: 'Quarterly meeting', ext: 'tencentdoc' }],
            next: '1',
            is_over: params.arguments.from !== 0,
            total: 2,
            error: '',
          };
          break;
        case 'manage.query_file_info':
          if (blockedRead) {
            blockedRead.entered();
            await blockedRead.release;
          }
          content = {
            file_id: params.arguments.file_id,
            space_id: params.arguments.file_id === 'doc-a' ? firstSpace.id : secondSpace.id,
            error: '',
          };
          break;
        case 'get_content':
          content = { content: 'Attendees assigned follow-up actions.', error: '' };
          break;
        case 'create_space_node':
          content = loseReceipt
            ? {}
            : {
                node_info: {
                  node_id: 'Minutes1',
                  node_type: 'wiki_file',
                  doc_type: 'word',
                  title: params.arguments.title,
                  url: receipt,
                },
                error: '',
              };
          break;
        case 'doc.insert_markdown':
          if (failMarkdown) return new Response(null, { status: 403 });
          content = { data: { version: 1, edit_result: { new_version: 1 } } };
          break;
        default:
          throw new Error('Unexpected Tencent Docs tool');
      }
      return Response.json({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(content) }] },
      });
    };
    const implementation = Object.assign(handleUpstream, {
      preconnect: globalThis.fetch.preconnect,
    });
    const upstream = spyOn(globalThis, 'fetch').mockImplementation(implementation);

    try {
      const { pool } = database;
      const owner = await seedAdmittedSession(pool);
      const other = await seedAdmittedSession(pool);
      const origin = process.env.APP_ORIGIN ?? 'http://localhost:3000';
      const app = createApp({ pool });
      async function send(
        action = '',
        body?: object,
        options: {
          session?: SeededSession | null;
          secure?: boolean;
          csrf?: boolean | string;
          origin?: string;
        } = {},
      ) {
        const {
          session = owner,
          secure = true,
          csrf = true,
          origin: requestOrigin = origin,
        } = options;
        const headers = new Headers({ origin: requestOrigin });
        if (session) {
          headers.set('cookie', `better-auth.session_token=${session.token}`);
          if (csrf)
            headers.set('x-csrf-token', typeof csrf === 'string' ? csrf : session.csrfToken);
        }
        if (body) headers.set('content-type', 'application/json');
        const request = new Request(`http://localhost${base}${action}`, {
          method: body ? 'POST' : 'GET',
          headers,
          body: JSON.stringify(body),
        });
        attachConnection(request, { encrypted: secure, remoteAddress: null, localAddress: null });
        const response = await app.handle(request);
        expect(response.headers.get('cache-control')).toBe('no-store');
        const text = await response.text();
        for (const token of [firstToken, secondToken, rejectedToken])
          expect(text).not.toContain(token);
        const { data, error } = EnvelopeSchema.parse(JSON.parse(text));
        return { status: response.status, data, error };
      }

      expect((await send('', undefined, { session: null })).status).toBe(401);
      expect((await send()).data).toEqual({
        connected: false,
        revision: null,
        ownerId: owner.userId,
      });
      expect((await send('', undefined, { session: other })).data).toEqual({
        connected: false,
        revision: null,
        ownerId: other.userId,
      });
      const initialBind = { ...firstSelection, revision: null };
      const enumeration = { token: firstToken, page: 0 };
      for (const [action, body] of [
        ['/spaces', enumeration],
        ['/connect', initialBind],
      ] as const) {
        expect((await send(action, body, { session: null })).status).toBe(401);
        expect((await send(action, body, { csrf: false })).status).toBe(403);
        expect(await send(action, body, { session: other, csrf: owner.csrfToken })).toMatchObject({
          status: 403,
          error: { details: { reason: 'CSRF_MISMATCH' } },
        });
        expect((await send(action, body, { origin: 'https://other.invalid' })).status).toBe(403);
        expect((await send(action, body, { secure: false })).status).toBe(403);
      }
      expect((await send('/spaces', { ...enumeration, page: -1 })).status).toBe(400);
      expect((await send('/connect', { token: firstToken, revision: null })).status).toBe(400);
      expect((await send('/connect', { ...initialBind, revision: 'invalid' })).status).toBe(400);
      expect(
        (await send('/connect', { ...initialBind, spaceTitle: 'Untrusted title' })).status,
      ).toBe(400);
      expect(calls).toHaveLength(0);

      expect(await send('/spaces', enumeration)).toMatchObject({
        status: 200,
        data: { spaces: [secondSpace], nextPage: 1 },
      });
      expect(await send('/spaces', { ...enumeration, page: 1 })).toMatchObject({
        status: 200,
        data: { spaces: [firstSpace], nextPage: null },
      });
      expect(await send('/spaces', { token: rejectedToken, page: 0 })).toMatchObject({
        status: 403,
        error: { details: { reason: 'TENCENT_DOCS_AUTH' } },
      });
      expect((await send('/connect', { ...initialBind, spacePage: 0 })).status).toBe(400);
      expect(
        (await send('/connect', { ...secondSelection, revision: null, spaceId: firstSpace.id }))
          .status,
      ).toBe(400);
      expect((await send()).data).toEqual({
        connected: false,
        revision: null,
        ownerId: owner.userId,
      });

      const connected = await send('/connect', initialBind);
      expect(connected.status).toBe(200);
      const { revision, space } = connectedStatus.parse(connected.data);
      expect(space).toEqual(firstSpace);
      expect(calls.at(-1)).toEqual({
        token: firstToken,
        name: 'query_space_list',
        args: { num: 1 },
      });
      const {
        rows: [saved],
      } = await pool.query<{
        token_ciphertext: string;
        space_id: string;
        space_title: string;
      }>(
        'SELECT token_ciphertext, space_id, space_title FROM tencent_docs_connections WHERE owner_id = $1',
        [owner.userId],
      );
      expect(saved?.token_ciphertext).toBeTruthy();
      expect(saved?.token_ciphertext).not.toContain(firstToken);
      expect(saved).toMatchObject({ space_id: firstSpace.id, space_title: firstSpace.title });
      const rejected = await send('/connect', {
        ...firstSelection,
        token: rejectedToken,
        revision,
      });
      expect(rejected).toMatchObject({
        status: 403,
        error: { details: { reason: 'TENCENT_DOCS_AUTH' } },
      });
      expect((await send()).data).toEqual({
        connected: true,
        revision,
        space,
        ownerId: owner.userId,
      });
      expect((await send('', undefined, { session: other })).data).toEqual({
        connected: false,
        revision: null,
        ownerId: other.userId,
      });
      const beforeScopeChecks = calls.length;
      expect(await send('/read', { revision, id: 'doc-a' }, { session: other })).toMatchObject(
        connectionChanged,
      );
      expect((await send('/search', { revision, query: 'meeting', page: -1 })).status).toBe(400);
      await pool.query(
        `INSERT INTO tencent_docs_connections (owner_id, revision, token_ciphertext, space_id, space_title)
       SELECT $1, revision, token_ciphertext, space_id, space_title
       FROM tencent_docs_connections WHERE owner_id = $2`,
        [other.userId, owner.userId],
      );
      expect((await send('/read', { revision, id: 'doc-a' }, { session: other })).status).toBe(503);
      const draft = {
        revision,
        title: 'Quarterly minutes',
        markdown: '# Minutes\n\n- [ ] Follow up\n',
      };
      for (const [action, body] of [
        ['/search', { revision, query: 'meeting' }],
        ['/read', { revision, id: 'doc-b' }],
        ['/create', draft],
      ] as const) {
        expect((await send(action, { ...body, spaceId: secondSpace.id })).status).toBe(400);
      }
      expect(calls).toHaveLength(beforeScopeChecks);
      expect(await send('/read', { revision, id: 'doc-b' })).toMatchObject({
        status: 403,
        error: { details: { reason: 'TENCENT_DOCS_SPACE_MISMATCH' } },
      });
      expect(calls.slice(beforeScopeChecks)).toEqual([
        { token: firstToken, name: 'manage.query_file_info', args: { file_id: 'doc-b' } },
      ]);
      const beforeOperations = calls.length;

      expect((await send('/search', { revision, query: 'meeting' })).data).toEqual({
        documents: [{ id: 'doc-a', title: 'Quarterly meeting' }],
        nextPage: 1,
      });
      expect((await send('/search', { revision, query: 'meeting', page: 1 })).data).toMatchObject({
        nextPage: null,
      });
      expect((await send('/read', { revision, id: 'doc-a' })).data).toEqual({
        text: 'Attendees assigned follow-up actions.',
      });
      expect((await send('/create', draft)).data).toEqual({ url: receipt });
      expect(calls.slice(beforeOperations)).toEqual([
        ...[0, 1].map((from) => ({
          token: firstToken,
          name: 'manage.search_file',
          args: {
            search_key: 'meeting',
            folder_id: firstSpace.id,
            from,
            size: 20,
            disable_ai_search: true,
          },
        })),
        { token: firstToken, name: 'manage.query_file_info', args: { file_id: 'doc-a' } },
        { token: firstToken, name: 'get_content', args: { file_id: 'doc-a' } },
        {
          token: firstToken,
          name: 'create_space_node',
          args: {
            space_id: firstSpace.id,
            node_type: 'wiki_tdoc',
            title: draft.title,
            wiki_tdoc_node: { title: draft.title, doc_type: 'word' },
          },
        },
        {
          token: firstToken,
          name: 'doc.insert_markdown',
          args: { file_id: 'Minutes1', idx: 0, markdown: draft.markdown },
        },
      ]);

      // Start the race scenarios in a fresh quota window, without disabling HTTP charging.
      await pool.query(`UPDATE identity_rate_limits SET window_started_at=window_started_at-interval '1 day',
        expires_at=expires_at-interval '1 day' WHERE action='office'`);
      const beforeReadRace = calls.length;
      const readEntered = Promise.withResolvers<void>();
      const releaseRead = Promise.withResolvers<void>();
      blockedRead = { entered: readEntered.resolve, release: releaseRead.promise };
      const admittedRead = send('/read', { revision, id: 'doc-a' });
      let newRevision: string;
      try {
        await Promise.race([
          readEntered.promise,
          admittedRead.then(() => {
            throw new Error('Read completed before its space verification');
          }),
        ]);
        const replacement = await send('/connect', { ...secondSelection, revision });
        expect(replacement.status).toBe(200);
        const bound = connectedStatus.parse(replacement.data);
        expect(bound.space).toEqual(secondSpace);
        newRevision = bound.revision;
      } finally {
        blockedRead = undefined;
        releaseRead.resolve();
        expect((await admittedRead).status).toBe(200);
      }
      expect(calls.slice(beforeReadRace)).toEqual([
        { token: firstToken, name: 'manage.query_file_info', args: { file_id: 'doc-a' } },
        { token: secondToken, name: 'query_space_list', args: { num: 0 } },
        { token: firstToken, name: 'get_content', args: { file_id: 'doc-a' } },
      ]);
      const beforeStaleOperations = calls.length;
      expect(newRevision).not.toBe(revision);
      expect((await send('/create', draft)).status).toBe(409);
      expect((await send('/disconnect', { revision })).status).toBe(409);
      expect(calls).toHaveLength(beforeStaleOperations);
      loseReceipt = true;
      const lost = await send('/create', { ...draft, revision: newRevision });
      expect(lost).toMatchObject({
        status: 502,
        error: { details: { reason: 'TENCENT_DOCS_CREATE_INDETERMINATE' } },
      });
      expect(calls).toHaveLength(beforeStaleOperations + 1);
      expect(calls.slice(beforeStaleOperations)).toMatchObject([
        { token: secondToken, name: 'create_space_node', args: { space_id: secondSpace.id } },
      ]);
      loseReceipt = false;
      failMarkdown = true;
      const beforeFailedEdit = calls.length;
      expect(await send('/create', { ...draft, revision: newRevision })).toMatchObject({
        status: 502,
        error: { details: { reason: 'TENCENT_DOCS_CREATE_INDETERMINATE' } },
      });
      expect(calls).toHaveLength(beforeFailedEdit + 2);
      expect(calls.slice(beforeFailedEdit)).toMatchObject([
        { token: secondToken, name: 'create_space_node', args: { space_id: secondSpace.id } },
        { token: secondToken, name: 'doc.insert_markdown', args: { file_id: 'Minutes1' } },
      ]);
      const beforeDisconnect = calls.length;
      const disconnected = await send('/disconnect', { revision: newRevision });
      expect(disconnected.status).toBe(200);
      const { revision: disconnectedRevision } = disconnectedStatus.parse(disconnected.data);
      expect(disconnectedRevision).not.toBe(newRevision);
      expect((await send()).data).toEqual({
        connected: false,
        revision: disconnectedRevision,
        ownerId: owner.userId,
      });
      expect(await send('/disconnect', { revision: disconnectedRevision })).toMatchObject(
        connectionChanged,
      );
      expect(await send('/read', { revision: disconnectedRevision, id: 'doc-a' })).toMatchObject(
        connectionChanged,
      );
      expect((await send('/search', { revision: newRevision, query: 'meeting' })).status).toBe(409);
      expect(calls).toHaveLength(beforeDisconnect);
      const { items: audit } = await listOwnerSecurityAuditEvents(pool, owner.userId);
      expect(
        audit
          .filter((item) => item.event_type === 'credential.tencent_docs')
          .map((item) => item.action)
          .sort(),
      ).toEqual(['connect', 'connect', 'disconnect']);

      async function whileValidating<T>(
        expectedRevision: string | null,
        change: () => Promise<T>,
        session = owner,
      ): Promise<T> {
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        blockedValidation = { entered: entered.resolve, release: release.promise };
        const pending = send(
          '/connect',
          { ...firstSelection, revision: expectedRevision },
          { session },
        );
        let result: T;
        let stale: Awaited<typeof pending>;
        try {
          await Promise.race([
            entered.promise,
            pending.then(() => {
              throw new Error('Connect completed before its upstream validation');
            }),
          ]);
          result = await change();
        } finally {
          blockedValidation = undefined;
          release.resolve();
          stale = await pending;
        }
        expect(stale).toMatchObject(connectionChanged);
        return result;
      }

      const untouched = await seedAdmittedSession(pool);
      const untouchedSession = { session: untouched };
      const afterDisconnect = await whileValidating(
        null,
        async () => {
          const winner = await send(
            '/connect',
            { ...secondSelection, revision: null },
            untouchedSession,
          );
          expect(winner.status).toBe(200);
          const { revision } = connectedStatus.parse(winner.data);
          const disconnected = await send('/disconnect', { revision }, untouchedSession);
          expect(disconnected.status).toBe(200);
          return disconnectedStatus.parse(disconnected.data).revision;
        },
        untouched,
      );
      expect((await send('', undefined, untouchedSession)).data).toEqual({
        connected: false,
        revision: afterDisconnect,
        ownerId: untouched.userId,
      });

      const winner = await whileValidating(disconnectedRevision, async () => {
        const connected = await send('/connect', {
          ...secondSelection,
          revision: disconnectedRevision,
        });
        expect(connected.status).toBe(200);
        return connectedStatus.parse(connected.data);
      });
      const beforeWinnerRead = calls.length;
      expect((await send('/read', { revision: winner.revision, id: 'doc-b' })).status).toBe(200);
      expect(calls.slice(beforeWinnerRead)).toEqual([
        { token: secondToken, name: 'manage.query_file_info', args: { file_id: 'doc-b' } },
        { token: secondToken, name: 'get_content', args: { file_id: 'doc-b' } },
      ]);

      const disconnectedDuringReplacement = await whileValidating(winner.revision, async () => {
        const response = await send('/disconnect', { revision: winner.revision });
        expect(response.status).toBe(200);
        return disconnectedStatus.parse(response.data).revision;
      });
      expect((await send()).data).toEqual({
        connected: false,
        revision: disconnectedDuringReplacement,
        ownerId: owner.userId,
      });
      const {
        rows: [removed],
      } = await pool.query<{
        token_ciphertext: string;
        space_id: string | null;
        space_title: string | null;
      }>(
        'SELECT token_ciphertext, space_id, space_title FROM tencent_docs_connections WHERE owner_id = $1',
        [owner.userId],
      );
      expect(removed).toEqual({ token_ciphertext: '', space_id: null, space_title: null });
    } finally {
      upstream.mockRestore();
      if (originalKey === undefined) delete process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
      else process.env.MODEL_PROVIDER_ENCRYPTION_KEY = originalKey;
      await database.close();
    }
  },
  15_000,
);
