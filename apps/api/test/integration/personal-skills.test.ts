import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import {
  SKILL_FILE_MAX_BYTES,
  SkillDeleteResultSchema,
  SkillDetailSchema,
  SkillImportPreviewSchema,
  SkillListPageSchema,
  SkillMetadataSchema,
  SkillToolsDetailSchema,
  SkillToolsMetadataSchema,
} from '@along/contracts';
import { withTransaction } from '../../src/db/transaction.js';
import type { SeededSession } from '../../src/features/identity/public.js';
import {
  assertSkillActive,
  freezeAssignedSkillCatalog,
  listAssignedSkills,
  lockActiveSkillIds,
  readFrozenSkillRevision,
  lockAdmittedSkill,
  validateAssignedSkills,
} from '../../src/features/skills/public.js';
import { createApp } from '../../src/http/app.js';
import { seedPersonalBot } from '../helpers/bot-conversation.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;
const root = '/api/v1/skills';
const fields = {
  name: 'weekly-report',
  description: 'Organize the report',
  body: 'List evidence.',
};
const file = [
  '---',
  'name: weekly-report',
  'description: Organize the report',
  'allowed-tools: search',
  'metadata:',
  '  team: narrative',
  '---',
  'Read [reference](./reference.md) as text.',
  '',
].join('\r\n');

type Handle = (request: Request) => Response | Promise<Response>;

maybe('personal text skills over HTTP', () => {
  let db: IntegrationDatabase;
  let owner: SeededSession;
  let other: SeededSession;
  let app: Handle;

  beforeAll(async () => {
    db = await createIntegrationDatabase();
    owner = await seedAdmittedSession(db.pool);
    other = await seedAdmittedSession(db.pool);
    const deps = { pool: db.pool, tzdbVersion: 'fixture-v1' };
    const http = createApp(deps);
    app = (request) => http.handle(request);
  });

  afterAll(async () => {
    await db?.close();
  });

  async function send(
    handle: Handle,
    path: string,
    options: {
      session?: SeededSession | null;
      method?: string;
      key?: string;
      body?: unknown;
      file?: string | Uint8Array<ArrayBuffer>;
      csrf?: boolean;
    } = {},
  ) {
    const { session = owner, method = 'GET', key, file, body, csrf = true } = options;
    const headers = new Headers({ 'x-request-id': 'skills-contract' });
    if (session) {
      headers.set('cookie', `better-auth.session_token=${session.token}`);
      if (csrf) headers.set('x-csrf-token', session.csrfToken);
    }
    if (key) headers.set('Idempotency-Key', key);
    if (file !== undefined) headers.set('content-type', 'text/markdown');
    else if (body !== undefined) headers.set('content-type', 'application/json');
    const reply = await handle(
      new Request(`http://localhost${path}`, {
        method,
        headers,
        body: file ?? JSON.stringify(body),
      }),
    );
    expect(reply.headers.get('cache-control')).toBe('no-store');
    expect(reply.headers.get('x-request-id')).toBe('skills-contract');
    const { data, error } = (await reply.json()) as { data: unknown; error: unknown };
    return { status: reply.status, data, error };
  }

  it('authenticates both reads and writes and checks CSRF before parsing', async () => {
    expect((await send(app, root, { session: null })).status).toBe(401);
    for (const [method, path] of [
      ['POST', root],
      ['POST', `${root}/actions/preview-import`],
      ['PATCH', `${root}/${randomUUID()}`],
      ['POST', `${root}/${randomUUID()}/actions/disable`],
      ['POST', `${root}/${randomUUID()}/actions/enable`],
      ['POST', `${root}/${randomUUID()}/actions/delete`],
    ] as const) {
      const invalid = new Uint8Array([0xff]);
      expect((await send(app, path, { method, file: invalid, session: null })).status).toBe(401);
      expect(await send(app, path, { method, file: invalid, csrf: false })).toMatchObject({
        status: 403,
        error: { code: 'FORBIDDEN', details: { reason: 'CSRF_MISMATCH' } },
      });
    }
  });

  it('previews and saves the same raw file, preserves the body, and does not persist extras', async () => {
    const session = await seedAdmittedSession(db.pool);
    const preview = `${root}/actions/preview-import`;
    const options = { session, method: 'POST', file };
    const result = await send(app, preview, options);
    expect(result.status).toBe(200);
    expect(SkillImportPreviewSchema.parse(result.data)).toEqual({
      name: fields.name,
      description: fields.description,
      body: 'Read [reference](./reference.md) as text.\r\n',
      extras: { 'allowed-tools': 'search', metadata: { team: 'narrative' } },
    });
    expect((await send(app, root, { session })).data).toEqual({ items: [], next_cursor: null });

    const key = randomUUID();
    const saved = await send(app, root, { ...options, key });
    expect(saved.status).toBe(200);
    const skill = SkillDetailSchema.parse(saved.data);
    expect(skill.body).toBe('Read [reference](./reference.md) as text.\r\n');
    expect((await send(app, root, { ...options, key })).data).toEqual(skill);
    expect((await send(app, root, { ...options, key, file: `${file}\r\n` })).status).toBe(409);

    const listed = SkillListPageSchema.parse((await send(app, root, { session })).data);
    expect(listed).toEqual({
      items: [
        {
          id: skill.id,
          revision: skill.revision,
          name: skill.name,
          description: skill.description,
          disabled_at: skill.disabled_at,
        },
      ],
      next_cursor: null,
    });
  });

  it('versions declarations and retains strict legacy response shapes', async () => {
    const session = await seedAdmittedSession(db.pool);
    const format = '?format=tools-v1';
    const key = randomUUID();
    const allowed_tools = ['search', 'load_skill', 'mcp__source__read'];
    const create = {
      session,
      method: 'POST',
      key,
      body: { ...fields, allowed_tools: [...allowed_tools, 'search'] },
    };
    const first = await send(app, root + format, create);
    expect(first).toMatchObject({ status: 200, data: { allowed_tools, revision: 1 } });
    const { id } = SkillToolsDetailSchema.parse(first.data);
    const detail = `${root}/${id}`;
    expect(SkillDetailSchema.safeParse((await send(app, detail, { session })).data).success).toBe(
      true,
    );
    expect((await send(app, root + format, { session })).data).toMatchObject({
      items: [{ id, allowed_tools }],
    });
    expect((await send(app, detail + format, { session })).data).toEqual(first.data);
    const bot = await seedPersonalBot(db.pool, session.userId, {
      config: { tool_ids: [], skill_ids: [id] },
    });
    const botPath = `/api/v1/bots/${bot}/skills`;
    expect((await send(app, botPath + format, { session })).data).toEqual({
      items: [
        SkillToolsMetadataSchema.parse({
          id,
          name: fields.name,
          description: fields.description,
          disabled_at: null,
          revision: 1,
          allowed_tools,
        }),
      ],
    });
    expect((await send(app, botPath, { session })).data).toEqual({
      items: [
        SkillMetadataSchema.parse({
          id,
          name: fields.name,
          description: fields.description,
          disabled_at: null,
          revision: 1,
        }),
      ],
    });
    expect(
      (await send(app, root + format, { ...create, body: { ...fields, allowed_tools } })).data,
    ).toEqual(first.data);
    expect(
      (
        await send(app, root + format, {
          ...create,
          body: { ...fields, allowed_tools: ['search'] },
        })
      ).status,
    ).toBe(409);
    const patch = { session, method: 'PATCH', body: { ...fields, expected_revision: 1 } };
    expect(await send(app, detail + format, patch)).toMatchObject({
      status: 200,
      data: { allowed_tools, revision: 2 },
    });
    expect(
      await send(app, `${detail}/actions/disable${format}`, {
        session,
        method: 'POST',
        body: { expected_revision: 2 },
      }),
    ).toMatchObject({ status: 200, data: { allowed_tools } });
    expect(
      await send(app, `${detail}/actions/enable${format}`, {
        session,
        method: 'POST',
        body: { expected_revision: 2 },
      }),
    ).toMatchObject({ status: 200, data: { allowed_tools } });
    expect(
      await send(app, detail + format, {
        ...patch,
        body: { ...fields, expected_revision: 2, allowed_tools: [] },
      }),
    ).toMatchObject({ status: 200, data: { allowed_tools: null, revision: 3 } });
    expect((await send(app, root + format, create)).data).toEqual(first.data);
    await withTransaction(db.pool, async (client) => {
      expect(await lockActiveSkillIds(client, session.userId, [id, randomUUID()])).toEqual(
        new Set([id]),
      );
      expect(await freezeAssignedSkillCatalog(client, session.userId, [id])).toEqual([
        {
          id,
          revision: 3,
          name: fields.name,
          description: fields.description,
          allowed_tools: null,
        },
      ]);
      expect(await readFrozenSkillRevision(client, session.userId, id, 1)).toEqual({
        id,
        revision: 1,
        name: fields.name,
        description: fields.description,
        body: fields.body,
        allowed_tools,
      });
      expect(await freezeAssignedSkillCatalog(client, other.userId, [id])).toEqual([]);
    });
    const unrestrictedKey = randomUUID();
    const unrestricted = { session, method: 'POST', key: unrestrictedKey, body: fields };
    const old = await send(app, root, unrestricted);
    expect(old.status).toBe(200);
    expect(
      await send(app, root + format, { ...unrestricted, body: { ...fields, allowed_tools: [] } }),
    ).toMatchObject({
      status: 200,
      data: { ...SkillDetailSchema.parse(old.data), allowed_tools: null },
    });
    expect(
      (
        await db.pool.query(
          "SELECT request_hash FROM idempotency_keys WHERE owner_id=$1 AND scope='personal_skill' AND idempotency_key=$2",
          [session.userId, unrestrictedKey],
        )
      ).rows,
    ).toEqual([
      {
        request_hash: createHash('sha256')
          .update(JSON.stringify([fields.name, fields.description, fields.body]))
          .digest('hex'),
      },
    ]);
    expect(
      (
        await db.pool.query(
          'SELECT revision, allowed_tools FROM personal_skill_revisions WHERE skill_id=$1 ORDER BY revision',
          [id],
        )
      ).rows,
    ).toEqual([
      { revision: 1, allowed_tools },
      { revision: 2, allowed_tools },
      { revision: 3, allowed_tools: null },
    ]);
  });

  it('replays historical raw files before applying stricter declaration parsing', async () => {
    const session = await seedAdmittedSession(db.pool);
    const id = randomUUID();
    const key = randomUUID();
    const invalid = file.replace('allowed-tools: search', 'allowed-tools: read*');
    const requestHash = createHash('sha256').update('file\0').update(invalid).digest('hex');
    await withTransaction(db.pool, async (client) => {
      await client.query('INSERT INTO personal_skills(id,owner_id) VALUES($1,$2)', [
        id,
        session.userId,
      ]);
      await client.query(
        'INSERT INTO personal_skill_revisions(skill_id,revision,name,description,body) VALUES($1,1,$2,$3,$4)',
        [id, fields.name, fields.description, fields.body],
      );
      await client.query(
        `INSERT INTO idempotency_keys(owner_id,scope,idempotency_key,request_hash,payload)
         VALUES($1,'personal_skill',$2,$3,jsonb_build_object('skill_id',$4::text))`,
        [session.userId, key, requestHash, id],
      );
    });
    expect(
      await send(app, `${root}?format=tools-v1`, { session, method: 'POST', file: invalid, key }),
    ).toMatchObject({
      status: 200,
      data: { id, revision: 1, allowed_tools: null, body: fields.body },
    });
    expect(
      await send(app, `${root}?format=tools-v1`, {
        session,
        method: 'POST',
        file: invalid,
        key: randomUUID(),
      }),
    ).toMatchObject({ status: 422 });
    expect(
      await send(app, `${root}?format=tools-v1`, {
        session,
        method: 'POST',
        file: `${invalid}\n`,
        key,
      }),
    ).toMatchObject({ status: 409 });
  });

  it('uses the same normalized declaration for file preview and creation', async () => {
    const session = await seedAdmittedSession(db.pool);
    const format = '?format=tools-v1';
    const options = { session, method: 'POST', file };
    expect(await send(app, `${root}/actions/preview-import${format}`, options)).toMatchObject({
      status: 200,
      data: { allowed_tools: ['search'] },
    });
    expect(await send(app, root + format, { ...options, key: randomUUID() })).toMatchObject({
      status: 200,
      data: { allowed_tools: ['search'] },
    });
  });

  it('rejects unsafe or invalid import and field text without creating any skill', async () => {
    const session = await seedAdmittedSession(db.pool);
    const invalidFiles = [
      new Uint8Array([0xff]),
      file.replace('description: Organize the report', 'name: second-name\ndescription: report'),
      file.replace('  team: narrative', '  team: &label narrative\n  alias: *label'),
      file.replace('weekly-report', 'weekly--report'),
      file.replace('Organize the report', '"   "'),
      file.replace('Read [reference](./reference.md) as text.', '界'.repeat(5462)),
      `${file}${' '.repeat(SKILL_FILE_MAX_BYTES)}`,
    ];
    for (const invalid of invalidFiles) {
      const options = { session, method: 'POST', file: invalid };
      expect((await send(app, `${root}/actions/preview-import`, options)).status).toBe(422);
      expect((await send(app, root, { ...options, key: randomUUID() })).status).toBe(422);
    }
    expect(
      await send(app, root, {
        session,
        method: 'POST',
        key: randomUUID(),
        body: { ...fields, name: 'Invalid', body: '\u0000' },
      }),
    ).toMatchObject({
      status: 422,
      error: { details: { fields: { name: expect.any(String), body: expect.any(String) } } },
    });
    expect((await send(app, root, { session })).data).toEqual({ items: [], next_cursor: null });
  });

  it('scopes creation replays, history, terminal disable and optimistic concurrency to the owner', async () => {
    const key = randomUUID();
    const create = { method: 'POST', key, body: fields };
    const [first, replay] = await Promise.all([send(app, root, create), send(app, root, create)]);
    expect(first.status).toBe(200);
    expect(replay.status).toBe(200);
    expect(replay.data).toEqual(first.data);
    const skill = SkillDetailSchema.parse(first.data);
    const detail = `${root}/${skill.id}`;
    const disable = `${detail}/actions/disable`;
    const enable = `${detail}/actions/enable`;
    const remove = `${detail}/actions/delete`;
    const foreign = SkillDetailSchema.parse(
      (await send(app, root, { ...create, session: other })).data,
    );
    expect(foreign.id).not.toBe(skill.id);
    expect(
      (await send(app, root, { ...create, body: { ...fields, body: 'Different content' } })).status,
    ).toBe(409);

    const patch = { method: 'PATCH', body: { ...fields, expected_revision: 1 } };
    const stop = { method: 'POST', body: { expected_revision: 1 } };
    for (const [path, options] of [
      [detail, {}],
      [detail, patch],
      [disable, stop],
      [enable, stop],
      [remove, stop],
    ] as const) {
      const foreignResult = await send(app, path, { ...options, session: other });
      expect(foreignResult.status).toBe(404);
      expect(foreignResult).toEqual(await send(app, path.replace(skill.id, randomUUID()), options));
    }

    const versions = await Promise.all([
      send(app, detail, { ...patch, body: { ...patch.body, body: 'First edit' } }),
      send(app, detail, { ...patch, body: { ...patch.body, body: 'Second edit' } }),
    ]);
    expect(versions.map(({ status }) => status).sort()).toEqual([200, 409]);
    const updated = SkillDetailSchema.parse(versions.find(({ status }) => status === 200)?.data);
    expect(updated.revision).toBe(2);
    expect((await send(app, disable, stop)).status).toBe(409);
    expect((await send(app, enable, { ...stop, body: { expected_revision: 2 } })).status).toBe(409);
    const disabled = SkillDetailSchema.parse(
      (await send(app, disable, { ...stop, body: { expected_revision: 2 } })).data,
    );
    expect(disabled).toEqual({ ...updated, disabled_at: expect.any(String) });
    expect((await send(app, detail)).data).toEqual(disabled);
    expect(
      (await send(app, detail, { ...patch, body: { ...patch.body, expected_revision: 2 } })).status,
    ).toBe(409);

    // Re-enable restores editability at the same revision without mutating immutable revisions.
    expect((await send(app, enable, stop)).status).toBe(409);
    const reenabled = SkillDetailSchema.parse(
      (await send(app, enable, { ...stop, body: { expected_revision: 2 } })).data,
    );
    expect(reenabled).toEqual({ ...updated, disabled_at: null });
    const editedAfterEnable = SkillDetailSchema.parse(
      (
        await send(app, detail, {
          ...patch,
          body: { ...fields, body: 'Third edit', expected_revision: 2 },
        })
      ).data,
    );
    expect(editedAfterEnable.revision).toBe(3);

    // Soft-delete hides the skill from reads and further writes while retaining immutable revisions.
    expect((await send(app, remove, { ...stop, body: { expected_revision: 2 } })).status).toBe(409);
    const deleted = SkillDeleteResultSchema.parse(
      (await send(app, remove, { ...stop, body: { expected_revision: 3 } })).data,
    );
    expect(deleted).toEqual({ id: skill.id, deleted: true });
    expect((await send(app, detail)).status).toBe(404);
    expect((await send(app, enable, { ...stop, body: { expected_revision: 3 } })).status).toBe(404);
    expect((await send(app, remove, { ...stop, body: { expected_revision: 3 } })).status).toBe(404);
    const afterDeleteList = SkillListPageSchema.parse((await send(app, root)).data);
    expect(afterDeleteList.items.some((item) => item.id === skill.id)).toBe(false);
    await expect(
      db.pool.query('UPDATE personal_skills SET disabled_at=NULL WHERE id=$1', [skill.id]),
    ).rejects.toThrow('invalid personal skill transition');

    expect((await send(app, root, create)).data).toEqual(skill);
    expect(
      (
        await db.pool.query(
          'SELECT revision, body FROM personal_skill_revisions WHERE skill_id=$1 ORDER BY revision',
          [skill.id],
        )
      ).rows,
    ).toEqual([
      { revision: 1, body: fields.body },
      { revision: 2, body: updated.body },
      { revision: 3, body: editedAfterEnable.body },
    ]);
    await expect(
      db.pool.query('UPDATE personal_skill_revisions SET body=$2 WHERE skill_id=$1', [
        skill.id,
        'tampered',
      ]),
    ).rejects.toThrow('immutable');
  });

  it('freezes the first twenty active assigned revisions in assignment order, without bodies', async () => {
    const session = await seedAdmittedSession(db.pool);
    const ids = Array.from({ length: 23 }, () => randomUUID());
    // The first candidate is disabled and the fourth is foreign; neither consumes a catalog slot.
    await withTransaction(db.pool, async (client) => {
      for (const [index, id] of ids.entries()) {
        await client.query(
          'INSERT INTO personal_skills(id,owner_id,disabled_at) VALUES($1,$2,CASE WHEN $3 THEN now() END)',
          [id, index === 3 ? other.userId : session.userId, index === 0],
        );
        await client.query(
          'INSERT INTO personal_skill_revisions(skill_id,revision,name,description,body,allowed_tools) VALUES($1,1,$2,$3,$4,$5)',
          [id, fields.name, fields.description, fields.body, ['search']],
        );
      }
      const catalog = await freezeAssignedSkillCatalog(client, session.userId, ids);
      expect(catalog).toEqual(
        ids
          .filter((_, index) => index !== 0 && index !== 3)
          .slice(0, 20)
          .map((id) => ({
            id,
            revision: 1,
            name: fields.name,
            description: fields.description,
            allowed_tools: ['search'],
          })),
      );
    });
  });

  it('paginates owner-scoped metadata without duplicating IDs or exposing bodies', async () => {
    const session = await seedAdmittedSession(db.pool);
    for (let i = 0; i < 3; i++) {
      expect(
        (await send(app, root, { session, method: 'POST', key: randomUUID(), body: fields }))
          .status,
      ).toBe(200);
    }
    const first = SkillListPageSchema.parse((await send(app, `${root}?limit=2`, { session })).data);
    expect(first.items).toHaveLength(2);
    expect(first.next_cursor).not.toBeNull();
    const page = `${root}?limit=2&cursor=${first.next_cursor}`;
    const second = SkillListPageSchema.parse((await send(app, page, { session })).data);
    expect(second.items).toHaveLength(1);
    expect(second.next_cursor).toBeNull();
    const ids = [...first.items, ...second.items].map(({ id }) => id);
    expect(new Set(ids).size).toBe(3);
    expect(ids).toEqual([...ids].sort());
    expect((await send(app, page, { session: other })).status).toBe(400);
    expect((await send(app, `${root}?limit=1&limit=2`, { session })).status).toBe(400);
  });

  it('freezes a selected active revision and allows retaining but not newly assigning a disabled skill', async () => {
    const created = await send(app, root, { method: 'POST', key: randomUUID(), body: fields });
    const { id, revision, name, body } = SkillDetailSchema.parse(created.data);
    const selection = { id, revision };
    await withTransaction(db.pool, async (client) => {
      await validateAssignedSkills(client, owner.userId, [id]);
      expect(await lockAdmittedSkill(client, owner.userId, selection)).toEqual({
        id,
        revision,
        name,
        body,
        allowed_tools: null,
      });
      expect(await listAssignedSkills(client, other.userId, [id])).toEqual([]);
    });
    expect(
      (
        await send(app, `${root}/${id}`, {
          method: 'PATCH',
          body: { ...fields, body: 'second', expected_revision: revision },
        })
      ).status,
    ).toBe(200);
    await withTransaction(db.pool, async (client) => {
      await assertSkillActive(client, owner.userId, id);
      await expect(lockAdmittedSkill(client, owner.userId, selection)).rejects.toMatchObject({
        code: 400010,
      });
      expect(await listAssignedSkills(client, owner.userId, [id])).toMatchObject([
        { id, revision: 2 },
      ]);
    });
    expect(
      (
        await send(app, `${root}/${id}/actions/disable`, {
          method: 'POST',
          body: { expected_revision: 2 },
        })
      ).status,
    ).toBe(200);
    await withTransaction(db.pool, async (client) => {
      await validateAssignedSkills(client, owner.userId, [id], [id]);
      await expect(validateAssignedSkills(client, owner.userId, [id])).rejects.toMatchObject({
        code: 400010,
      });
      await expect(assertSkillActive(client, owner.userId, id)).rejects.toMatchObject({
        code: 400010,
      });
      expect(await listAssignedSkills(client, owner.userId, [id])).toEqual([]);
    });

    // Soft-deleting a disabled skill still keeps existing Bot configs savable while blocking new assignments and Runs.
    expect(
      (
        await send(app, `${root}/${id}/actions/delete`, {
          method: 'POST',
          body: { expected_revision: 2 },
        })
      ).status,
    ).toBe(200);
    await withTransaction(db.pool, async (client) => {
      await validateAssignedSkills(client, owner.userId, [id], [id]);
      await expect(validateAssignedSkills(client, owner.userId, [id])).rejects.toMatchObject({
        code: 404,
      });
      await expect(assertSkillActive(client, owner.userId, id)).rejects.toMatchObject({
        code: 400010,
      });
      await expect(
        lockAdmittedSkill(client, owner.userId, { id, revision: 2 }),
      ).rejects.toMatchObject({
        code: 400010,
      });
      expect(await listAssignedSkills(client, owner.userId, [id])).toEqual([]);
    });
  });
});
