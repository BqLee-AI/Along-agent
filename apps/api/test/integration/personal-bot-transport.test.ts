import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createHostProductRoutes } from '../../src/bin/host-product-routes.js';
import { PersonalBotListSchema, PersonalBotSchema } from '../../src/features/bots/schemas.js';
import type { SeededSession } from '../../src/features/identity/public.js';
import { createApp } from '../../src/http/app.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const limit = 128 * 1024;
const path = '/api/v1/bots';
const avatar = `data:image/jpeg;base64,/9j/${'AAAA'.repeat(16_377)}`;
const config = {
  name: 'Large Bot',
  introduction: '介'.repeat(2000),
  role: '角'.repeat(4000),
  instructions: '',
  model_selection: null,
  tool_ids: [],
  workspace_ids: [],
  avatar,
};
const remaining = limit - Buffer.byteLength(JSON.stringify({ ...config, revision: 1 }));
config.instructions = '指'.repeat(Math.floor(remaining / 3)) + 'x'.repeat(remaining % 3);

const maybe = databaseUrl ? describe : describe.skip;
type Handle = (request: Request) => Response | null | Promise<Response | null>;

maybe('Bot HTTP transport boundaries', () => {
  let db: IntegrationDatabase;
  let owner: SeededSession;
  let other: SeededSession;
  let app: Handle;
  let product: Handle;

  beforeAll(async () => {
    db = await createIntegrationDatabase();
    owner = await seedAdmittedSession(db.pool);
    other = await seedAdmittedSession(db.pool);
    const deps = { pool: db.pool, tzdbVersion: 'fixture-v1' };
    const http = createApp(deps);
    app = (request) => http.handle(request);
    product = createHostProductRoutes(deps);
  });
  afterAll(async () => {
    await db?.close();
  });

  async function request(handle: Handle, actor: SeededSession, url: string, body?: string) {
    const response = await handle(
      new Request(`http://localhost${url}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          cookie: `better-auth.session_token=${actor.token}`,
          'content-type': 'application/json',
          'x-csrf-token': actor.csrfToken,
        },
        body,
      }),
    );
    if (!response) throw new Error(`route did not reach its HTTP entry: ${url}`);
    const raw = await response.text();
    return { status: response.status, bytes: Buffer.byteLength(raw), payload: JSON.parse(raw) };
  }

  it('passes a 128 KiB update, rejects the extra byte before writing, and paginates large stored configs', async () => {
    const create = JSON.stringify(config);
    const update = JSON.stringify({ ...config, revision: 1 });
    const oversizedCreate = JSON.stringify({ ...config, instructions: '指'.repeat(16000) });
    expect(Buffer.byteLength(oversizedCreate)).toBeGreaterThan(limit);
    expect(Buffer.byteLength(update)).toBe(limit);
    const expected: string[] = [];
    for (let i = 0; i < 9; i++) {
      const reply = await request(product, owner, path, create);
      expect(reply.status).toBe(200);
      expected.push(PersonalBotSchema.parse(reply.payload.data).id);
    }
    const foreign = await request(product, other, path, create);
    expect(foreign.status).toBe(200);
    const botPath = `${path}/${expected[0]}`;
    for (const handle of [app, product]) {
      for (const [url, body] of [
        [path, oversizedCreate],
        [botPath, `${update} `],
      ] as const) {
        const denied = await request(handle, owner, url, body);
        expect(denied).toMatchObject({
          status: 413,
          payload: { error: { code: 'PAYLOAD_TOO_LARGE' } },
        });
      }
      expect(PersonalBotSchema.parse((await request(handle, owner, botPath)).payload.data)).toEqual(
        {
          id: expected[0],
          revision: 1,
          config,
        },
      );
    }
    const saved = await request(product, owner, botPath, update);
    expect(saved.status).toBe(200);
    expect(PersonalBotSchema.parse(saved.payload.data)).toEqual({
      id: expected[0],
      revision: 2,
      config,
    });

    for (const handle of [app, product]) {
      const first = await request(handle, owner, path);
      expect(first.status).toBe(200);
      expect(first.bytes).toBeLessThan(1024 * 1024);
      const before = PersonalBotListSchema.parse(first.payload.data);
      expect(before.items).toHaveLength(7);
      expect(before.next_cursor).toBe(before.items[6]?.id);
      const second = await request(handle, owner, `${path}?cursor=${before.next_cursor}`);
      expect(second.status).toBe(200);
      const after = PersonalBotListSchema.parse(second.payload.data);
      expect(after.next_cursor).toBeUndefined();
      const items = [...before.items, ...after.items];
      expect(items.map((item) => item.id)).toEqual([...expected].sort());
      expect(items.every((item) => item.config.avatar === avatar)).toBe(true);
      for (const query of [
        'cursor=invalid',
        `cursor=${before.next_cursor}&cursor=${before.next_cursor}`,
        'unknown=value',
      ]) {
        expect((await request(handle, owner, `${path}?${query}`)).status).toBe(400);
      }
    }
  });
});
