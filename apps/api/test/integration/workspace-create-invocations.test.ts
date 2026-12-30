import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import type { HarnessServices } from '../../src/agent/execution/contracts.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import type { ToolContext } from '../../src/agent/tools/contracts.js';
import { invokeTool, reserveToolInvocation } from '../../src/agent/tools/gateway.js';
import { configureWorkspaceRegistry } from '../../src/features/workspaces/public.js';
import { readRunGoalDocumentEvidence } from '../../src/agent/tools/evidence/run-evidence.js';
import { configureTestModel, controlledModelDeps } from '../helpers/model-selection.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const maybe = databaseUrl && process.platform === 'linux' ? describe : describe.skip;
maybe('workspace create once permit', () => {
  let database: IntegrationDatabase;
  const roots: string[] = [];
  beforeAll(async () => {
    database = await createIntegrationDatabase();
  });
  afterAll(async () => {
    await configureWorkspaceRegistry([]);
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
    await database?.close();
  });
  async function startWorkspaceRun(ownerId: string, rawText: string) {
    const started = await startConversationRun(
      controlledModelDeps({
        pool: database.pool,
        timeContext: loadTimeContext('fixture-v1'),
        harness: {
          maxIterations: 24,
          maxTokens: 8000,
          contextPolicy: createContextPolicy({ completionCap: 512, model: 'test' }),
          // oxlint-disable-next-line require-yield -- Failure-only provider intentionally emits no events.
          model: async function* () {
            throw new Error('model not used');
          },
        } satisfies HarnessServices,
      }),
      ownerId,
      randomUUID(),
      {
        conversation_id: await createFixtureConversation(database.pool, ownerId),
        execution: 'harness',
        authorization_revision: 'delegation/1',
        raw_text: rawText,
        idempotency_key: randomUUID(),
      },
      null,
    );
    if (!started.context) throw new Error('missing context');
    return started.context;
  }

  it('allows a later Run to discover and read creations only under current owner authority', async () => {
    const { userId: owner } = await seedAdmittedSession(database.pool);
    const { userId: other } = await seedAdmittedSession(database.pool);
    await configureTestModel(database.pool, owner, 'test');
    await configureTestModel(database.pool, other, 'test');
    const root = await mkdtemp(join(tmpdir(), 'along-created-read-'));
    roots.push(root);
    const output = join(root, 'out');
    const path = 'out/report.txt';
    const content = 'report marker';
    await mkdir(output);
    await mkdir(join(root, 'other'));
    await writeFile(join(output, 'existing.txt'), 'private marker');
    const register = (ownerId: string, outputDirectories: string[]) =>
      configureWorkspaceRegistry([
        {
          workspace_id: 'docs',
          owner_id: ownerId,
          label: 'Docs',
          root,
          readable_paths: [],
          writable_paths: [],
          output_directories: outputDirectories,
        },
      ]);
    const call = async (ctx: ToolContext, toolId: string, args: Record<string, unknown>) => {
      const params = { toolId, args: { workspace_id: 'docs', ...args } };
      const reserved = await reserveToolInvocation(database.pool, ctx, {
        callKey: randomUUID(),
        ...params,
      });
      return invokeTool(database.pool, ctx, { ...reserved, ...params });
    };
    const startReader = (ownerId = owner) => startWorkspaceRun(ownerId, 'Find the saved report');
    const read = (ctx: ToolContext) => call(ctx, 'workspace_read', { path });

    await register(owner, ['out']);
    const older = await startReader();
    const creator = await startWorkspaceRun(owner, 'Create a report');
    expect(
      await call(creator, 'workspace_create', {
        output_directory: 'out',
        filename: 'report.txt',
        content,
      }),
    ).toMatchObject({ status: 'ok', result: { kind: 'create_applied', path } });
    expect(await read(older)).toMatchObject({ status: 'denied' });

    // A new registration still covering the original output need not be identical.
    await register(owner, ['out', 'other']);
    const later = await startReader();
    const readable = { status: 'ok', result: { kind: 'read', content } };
    expect(await read(later)).toMatchObject(readable);
    expect(await call(later, 'workspace_list', { path: 'out' })).toMatchObject({
      status: 'ok',
      result: { kind: 'list', entries: [{ path, kind: 'file' }] },
    });
    expect(await call(later, 'workspace_grep', { path: 'out', literal: 'marker' })).toMatchObject({
      status: 'ok',
      result: { kind: 'search', matches: [{ path, line: 1, text: content }] },
    });
    expect(await call(later, 'workspace_read', { path: 'out/existing.txt' })).toMatchObject({
      status: 'denied',
    });

    await register(other, ['out']);
    expect(await read(await startReader(other))).toMatchObject({ status: 'denied' });
    await register(owner, ['other']);
    expect(await read(await startReader())).toMatchObject({ status: 'denied' });

    await register(owner, ['out']);
    const reader = await startReader();
    expect(await read(reader)).toMatchObject(readable);
    const file = join(root, path);
    await writeFile(file, 'changed contents, same file');
    expect(await read(reader)).toMatchObject({ status: 'denied' });
    await writeFile(file, content);

    const saved = join(root, 'original-report.txt');
    await rename(file, saved);
    await writeFile(file, content);
    expect(await read(await startReader())).toMatchObject({ status: 'denied' });

    // Return the same inode and bytes to the same path under a different parent.
    await rename(output, join(root, 'old-out'));
    await mkdir(output);
    await rename(saved, file);
    await register(owner, ['out']);
    expect(await read(await startReader())).toMatchObject({ status: 'denied' });
  });

  it('freezes the grant and bytes, replays a completed slot and never dispatches an unknown slot', async () => {
    const actor = await seedAdmittedSession(database.pool, {});
    await configureTestModel(database.pool, actor.userId, 'test');
    const root = await mkdtemp(join(tmpdir(), 'along-create-once-'));
    roots.push(root);
    await mkdir(join(root, 'out'));
    await mkdir(join(root, 'out', 'nested'));
    await configureWorkspaceRegistry([
      {
        workspace_id: 'docs',
        owner_id: actor.userId,
        label: 'Docs',
        root,
        readable_paths: [],
        writable_paths: [],
        output_directories: ['out'],
      },
    ]);
    const ctx = await startWorkspaceRun(actor.userId, 'Create a file');
    const args = {
      workspace_id: 'docs',
      output_directory: 'out/nested',
      filename: 'a.txt',
      content: '\uFEFF中\u0000文\r\n',
    };
    const input = { callKey: 'one', toolId: 'workspace_create', args };
    const reserved = await reserveToolInvocation(database.pool, ctx, input);
    await expect(
      reserveToolInvocation(database.pool, ctx, {
        callKey: 'traversal',
        toolId: 'workspace_create',
        args: { ...args, filename: '../escape.txt' },
      }),
    ).rejects.toThrow();
    await expect(
      reserveToolInvocation(database.pool, ctx, {
        callKey: 'unfrozen',
        toolId: 'workspace_create',
        args: { ...args, output_directory: 'other' },
      }),
    ).rejects.toThrow();
    await expect(
      reserveToolInvocation(
        database.pool,
        { ...ctx, allowlist: ctx.allowlist.filter((id) => id !== 'workspace_create') },
        {
          callKey: 'old-run',
          toolId: 'workspace_create',
          args,
        },
      ),
    ).rejects.toThrow();
    const first = await invokeTool(database.pool, ctx, { ...reserved, toolId: input.toolId, args });
    expect(first).toMatchObject({
      status: 'ok',
      result: { kind: 'create_applied', path: 'out/nested/a.txt' },
    });
    expect(JSON.stringify(first)).not.toContain('file_identity');
    const createdLedger = await database.pool.query(
      'SELECT accepted_result FROM tool_invocations WHERE invocation_id=$1',
      [reserved.invocationId],
    );
    expect(typeof createdLedger.rows[0].accepted_result.file_identity).toBe('string');
    expect(await readFile(join(root, 'out', 'nested', 'a.txt'), 'utf8')).toBe(args.content);
    const replay = await invokeTool(database.pool, ctx, {
      ...reserved,
      toolId: input.toolId,
      args,
    });
    expect(replay).toMatchObject({
      status: 'ok',
      replayed: true,
      result: { kind: 'create_applied' },
    });
    await expect(
      reserveToolInvocation(database.pool, ctx, {
        ...input,
        args: { ...args, content: 'changed' },
      }),
    ).rejects.toThrow();
    const readArgs = { workspace_id: 'docs', path: 'out/nested/a.txt' };
    const read = await reserveToolInvocation(database.pool, ctx, {
      callKey: 'read',
      toolId: 'workspace_read',
      args: readArgs,
    });
    expect(
      await invokeTool(database.pool, ctx, { ...read, toolId: 'workspace_read', args: readArgs }),
    ).toMatchObject({ status: 'ok', result: { kind: 'read', content: args.content } });
    expect(
      await invokeTool(database.pool, ctx, { ...read, toolId: 'workspace_read', args: readArgs }),
    ).toMatchObject({
      status: 'ok',
      replayed: true,
      result: { kind: 'read', content: args.content },
    });
    const stored = await database.pool.query(
      'SELECT accepted_result FROM tool_invocations WHERE invocation_id=$1',
      [read.invocationId],
    );
    expect(stored.rows[0].accepted_result.encoding).toBe('json-base64/1');
    expect(
      JSON.parse(Buffer.from(stored.rows[0].accepted_result.data, 'base64').toString('utf8')).result
        .content,
    ).toBe(args.content);
    const pageArgs = {
      source_invocation_id: read.invocationId,
      field: 'content',
      offset: 0,
      limit: 128,
    };
    const page = await reserveToolInvocation(database.pool, ctx, {
      callKey: 'page',
      toolId: 'read_run_observation',
      args: pageArgs,
    });
    expect(
      await invokeTool(database.pool, ctx, {
        ...page,
        toolId: 'read_run_observation',
        args: pageArgs,
      }),
    ).toMatchObject({ status: 'ok', result: { kind: 'context_slice', content: args.content } });
    expect(
      await invokeTool(database.pool, ctx, {
        ...page,
        toolId: 'read_run_observation',
        args: pageArgs,
      }),
    ).toMatchObject({
      status: 'ok',
      replayed: true,
      result: { kind: 'context_slice', content: args.content },
    });
    const client = await database.pool.connect();
    try {
      expect((await readRunGoalDocumentEvidence(client, ctx)).effects).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            invocation_id: reserved.invocationId,
            status: 'verified',
            read_invocation_id: read.invocationId,
          }),
        ]),
      );
    } finally {
      client.release();
    }
    const unknownArgs = { ...args, filename: 'unknown.txt' };
    const unknown = await reserveToolInvocation(database.pool, ctx, {
      callKey: 'unknown',
      toolId: input.toolId,
      args: unknownArgs,
    });
    await database.pool.query(`
      CREATE FUNCTION fail_create_acceptance() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.state = 'unknown' AND NEW.state = 'completed' THEN
          RAISE EXCEPTION 'injected acceptance failure';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER fail_create_acceptance BEFORE UPDATE ON tool_invocations
        FOR EACH ROW EXECUTE FUNCTION fail_create_acceptance();
    `);
    const lost = await invokeTool(database.pool, ctx, {
      ...unknown,
      toolId: input.toolId,
      args: unknownArgs,
    });
    expect(lost).toMatchObject({ status: 'unknown' });
    expect(await readFile(join(root, 'out', 'nested', 'unknown.txt'), 'utf8')).toBe(args.content);
    await database.pool.query('DROP TRIGGER fail_create_acceptance ON tool_invocations');
    expect(
      await invokeTool(database.pool, ctx, { ...unknown, toolId: input.toolId, args: unknownArgs }),
    ).toMatchObject({ status: 'unknown', replayed: true });
    await expect(
      reserveToolInvocation(database.pool, ctx, {
        callKey: 'after-unknown',
        toolId: input.toolId,
        args: { ...args, filename: 'other.txt' },
      }),
    ).rejects.toThrow();
  });
});
