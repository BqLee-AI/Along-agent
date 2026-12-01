import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createHostProductRoutes } from '../../src/bin/host-product-routes.js';
import {
  FormattedPersonalBotSchema,
  LegacyPersonalBotListSchema,
  LegacyPersonalBotSchema,
  PersonalBotListSchema,
} from '../../src/features/bots/schemas.js';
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
const format = 'format=avatars-v1';
const ops = new URL('../../../../docs/api/conversations/', import.meta.url);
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
      const reply = await request(product, owner, `${path}?${format}`, create);
      expect(reply.status).toBe(200);
      expected.push(FormattedPersonalBotSchema.parse(reply.payload.data).id);
    }
    const foreign = await request(product, other, `${path}?${format}`, create);
    expect(foreign.status).toBe(200);
    const botPath = `${path}/${expected[0]}`;
    const avatarBotPath = `${botPath}?${format}`;
    for (const handle of [app, product]) {
      for (const [url, body] of [
        [`${path}?${format}`, oversizedCreate],
        [avatarBotPath, `${update} `],
      ] as const) {
        const denied = await request(handle, owner, url, body);
        expect(denied).toMatchObject({
          status: 413,
          payload: { error: { code: 'PAYLOAD_TOO_LARGE' } },
        });
      }
      expect(
        FormattedPersonalBotSchema.parse(
          (await request(handle, owner, avatarBotPath)).payload.data,
        ),
      ).toMatchObject({ id: expected[0], revision: 1, config });
    }
    const saved = await request(product, owner, avatarBotPath, update);
    expect(saved.status).toBe(200);
    expect(FormattedPersonalBotSchema.parse(saved.payload.data)).toMatchObject({
      id: expected[0],
      revision: 2,
      config,
    });

    // The old client's strict DTO only accepts a complete {items} list and
    // cannot send the hidden avatar back in its whole-config update.
    const legacyConfig = { ...config, avatar: undefined };
    const legacyEdit = { ...legacyConfig, instructions: '\u0001'.repeat(16000) };
    const legacyUpdate = JSON.stringify({ ...legacyEdit, revision: 2 });
    expect(Buffer.byteLength(legacyUpdate)).toBeLessThan(limit);
    expect(Buffer.byteLength(JSON.stringify({ ...legacyEdit, avatar }))).toBeGreaterThan(limit);
    for (const handle of [app, product]) {
      expect((await request(handle, owner, path, create)).status).toBe(400);
      expect((await request(handle, owner, botPath, update)).status).toBe(400);
      const detail = await request(handle, owner, botPath);
      expect(detail.status).toBe(200);
      expect(LegacyPersonalBotSchema.parse(detail.payload.data)).toEqual({
        id: expected[0],
        revision: 2,
        config: legacyConfig,
      });
      const whole = await request(handle, owner, path);
      expect(whole.status).toBe(200);
      expect(
        LegacyPersonalBotListSchema.parse(whole.payload.data).items.map((item) => item.id),
      ).toEqual([...expected].sort());
    }
    const legacySaved = await request(app, owner, botPath, legacyUpdate);
    expect(legacySaved.status).toBe(200);
    expect(LegacyPersonalBotSchema.parse(legacySaved.payload.data)).toEqual({
      id: expected[0],
      revision: 3,
      config: legacyEdit,
    });
    expect((await request(product, owner, botPath, legacyUpdate)).status).toBe(409);
    const stillVisible = await request(product, owner, avatarBotPath);
    expect(FormattedPersonalBotSchema.parse(stillVisible.payload.data)).toMatchObject({
      id: expected[0],
      revision: 3,
      config: { ...legacyEdit, avatar },
    });

    for (const handle of [app, product]) {
      const first = await request(handle, owner, `${path}?${format}`);
      expect(first.status).toBe(200);
      expect(first.bytes).toBeLessThan(1024 * 1024);
      const before = PersonalBotListSchema.parse(first.payload.data);
      expect(before.items).toHaveLength(5);
      expect(before.next_cursor).toBe(before.items[4]?.id);
      const second = await request(handle, owner, `${path}?${format}&cursor=${before.next_cursor}`);
      expect(second.status).toBe(200);
      expect(second.bytes).toBeLessThan(1024 * 1024);
      const after = PersonalBotListSchema.parse(second.payload.data);
      expect(after.next_cursor).toBeUndefined();
      const items = [...before.items, ...after.items];
      expect(items.map((item) => item.id)).toEqual([...expected].sort());
      expect(items.every((item) => item.config.avatar === avatar)).toBe(true);
      for (const query of [
        `${format}&cursor=invalid`,
        `${format}&cursor=${before.next_cursor}&cursor=${before.next_cursor}`,
        `cursor=${before.next_cursor}`,
        `${format}&${format}`,
        'format=unknown',
        `${format}&unknown=value`,
      ]) {
        expect((await request(handle, owner, `${path}?${query}`)).status).toBe(400);
      }
    }

    // With the explicit avatar format, omission is an intentional removal.
    const removed = await request(
      product,
      owner,
      avatarBotPath,
      JSON.stringify({ ...legacyEdit, revision: 3 }),
    );
    expect(removed.status).toBe(200);
    expect(FormattedPersonalBotSchema.parse(removed.payload.data)).toEqual({
      format: 'avatars-v1',
      id: expected[0],
      revision: 4,
      config: legacyEdit,
    });
  });

  it('backs up avatars before rollback and merges them into the text edited by the old API', async () => {
    const create = JSON.stringify(config);
    async function createBot() {
      const result = await request(product, owner, `${path}?${format}`, create);
      expect(result.status).toBe(200);
      return FormattedPersonalBotSchema.parse(result.payload.data);
    }
    const kept = await createBot();
    const deleted = await createBot();
    await db.pool.query(await Bun.file(new URL('bot-avatar-rollback-prepare.sql', ops)).text());

    // The previous release's identical SQL read and strict response schema
    // can now serve every Bot, even those which had an avatar before rollback.
    const unadorned = await db.pool.query(
      'SELECT id, revision, config FROM personal_bots WHERE owner_id=$1 ORDER BY id',
      [owner.userId],
    );
    const old = LegacyPersonalBotListSchema.parse({ items: unadorned.rows }).items.find(
      (item) => item.id === kept.id,
    )!;
    expect(old.revision).toBe(kept.revision + 1);
    expect(old.config).not.toHaveProperty('avatar');
    await expect(
      db.pool.query('UPDATE personal_bots SET config=$3 WHERE owner_id=$1 AND id=$2', [
        owner.userId,
        kept.id,
        config,
      ]),
    ).rejects.toMatchObject({ constraint: 'personal_bot_avatar_rollback_no_avatar' });

    const changed = { ...old.config, name: 'Name written by the previous release' };
    const oldSave = await db.pool.query(
      `UPDATE personal_bots SET revision=revision+1, config=$3 WHERE owner_id=$1 AND id=$2
       RETURNING id, revision, config`,
      [owner.userId, old.id, changed],
    );
    expect(LegacyPersonalBotSchema.parse(oldSave.rows[0])).toEqual({
      id: kept.id,
      revision: old.revision + 1,
      config: changed,
    });
    await db.pool.query('DELETE FROM personal_bots WHERE owner_id=$1 AND id=$2', [
      owner.userId,
      deleted.id,
    ]);

    await db.pool.query(await Bun.file(new URL('bot-avatar-rollback-restore.sql', ops)).text());
    const keptPath = `${path}/${kept.id}?${format}`;
    const visible = await request(product, owner, keptPath);
    expect(FormattedPersonalBotSchema.parse(visible.payload.data)).toMatchObject({
      id: kept.id,
      revision: old.revision + 2,
      config: { ...changed, avatar },
    });
    expect(
      (
        await request(
          product,
          owner,
          keptPath,
          JSON.stringify({ ...changed, revision: old.revision + 1 }),
        )
      ).status,
    ).toBe(409);
    expect((await request(product, owner, `${path}/${deleted.id}?${format}`)).status).toBe(404);
    const archive = await db.pool.query(
      `SELECT avatar FROM personal_bot_avatar_rollback_archive
       WHERE owner_id=$1 AND bot_id=$2`,
      [owner.userId, deleted.id],
    );
    expect(archive.rows).toEqual([{ avatar }]);
  });
});
