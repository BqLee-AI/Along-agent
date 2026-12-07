import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  FormattedPersonalBotSchema,
  LegacyPersonalBotListSchema,
  LegacyPersonalBotSchema,
  PersonalBotListSchema,
} from '../../src/features/bots/schemas.js';
import type { SeededSession } from '../../src/features/identity/public.js';
import { createApp, type App } from '../../src/http/app.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const limit = 128 * 1024;
const path = '/api/v1/bots';
const format = 'format=avatars-v1';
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

maybe('Bot HTTP transport boundaries', () => {
  let db: IntegrationDatabase;
  let owner: SeededSession;
  let other: SeededSession;
  let app: App;

  beforeAll(async () => {
    db = await createIntegrationDatabase();
    owner = await seedAdmittedSession(db.pool);
    other = await seedAdmittedSession(db.pool);
    app = createApp({ pool: db.pool, tzdbVersion: 'fixture-v1' });
  });
  afterAll(async () => {
    await db?.close();
  });

  async function request(actor: SeededSession, url: string, body?: string) {
    const response = await app.handle(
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
      const reply = await request(owner, `${path}?${format}`, create);
      expect(reply.status).toBe(200);
      expected.push(FormattedPersonalBotSchema.parse(reply.payload.data).id);
    }
    const foreign = await request(other, `${path}?${format}`, create);
    expect(foreign.status).toBe(200);
    const botPath = `${path}/${expected[0]}`;
    const avatarBotPath = `${botPath}?${format}`;
    for (const [url, body] of [
      [`${path}?${format}`, oversizedCreate],
      [avatarBotPath, `${update} `],
    ] as const) {
      const denied = await request(owner, url, body);
      expect(denied).toMatchObject({
        status: 413,
        payload: { error: { code: 'PAYLOAD_TOO_LARGE' } },
      });
    }
    expect(
      FormattedPersonalBotSchema.parse((await request(owner, avatarBotPath)).payload.data),
    ).toMatchObject({ id: expected[0], revision: 1, config });
    const saved = await request(owner, avatarBotPath, update);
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
    expect((await request(owner, path, create)).status).toBe(400);
    expect((await request(owner, botPath, update)).status).toBe(400);
    const detail = await request(owner, botPath);
    expect(detail.status).toBe(200);
    expect(LegacyPersonalBotSchema.parse(detail.payload.data)).toEqual({
      id: expected[0],
      revision: 2,
      config: legacyConfig,
    });
    const whole = await request(owner, path);
    expect(whole.status).toBe(200);
    expect(
      LegacyPersonalBotListSchema.parse(whole.payload.data).items.map((item) => item.id),
    ).toEqual([...expected].sort());
    const legacySaved = await request(owner, botPath, legacyUpdate);
    expect(legacySaved.status).toBe(200);
    expect(LegacyPersonalBotSchema.parse(legacySaved.payload.data)).toEqual({
      id: expected[0],
      revision: 3,
      config: legacyEdit,
    });
    expect((await request(owner, botPath, legacyUpdate)).status).toBe(409);
    const stillVisible = await request(owner, avatarBotPath);
    expect(FormattedPersonalBotSchema.parse(stillVisible.payload.data)).toMatchObject({
      id: expected[0],
      revision: 3,
      config: { ...legacyEdit, avatar },
    });

    const first = await request(owner, `${path}?${format}`);
    expect(first.status).toBe(200);
    expect(first.bytes).toBeLessThan(1024 * 1024);
    const before = PersonalBotListSchema.parse(first.payload.data);
    expect(before.items).toHaveLength(5);
    expect(before.next_cursor).toBe(before.items[4]?.id);
    const second = await request(owner, `${path}?${format}&cursor=${before.next_cursor}`);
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
      expect((await request(owner, `${path}?${query}`)).status).toBe(400);
    }

    // With the explicit avatar format, omission is an intentional removal.
    const removed = await request(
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
});
