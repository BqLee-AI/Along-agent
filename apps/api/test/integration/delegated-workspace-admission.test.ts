import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { expectApplicationRejection } from '../helpers/application-error.js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT, type WorkspaceGrant } from '@along/contracts';
import { createRunDriver } from '../../src/agent/execution/driver/driver.js';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import type { ConversationDeps } from '../../src/agent/execution/contracts.js';
import type { HarnessServices } from '../../src/agent/execution/contracts.js';
import { cancelConversationRun, getRunView } from '../../src/agent/run/run-actions.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import { configuredStorage } from '../../src/platform/object-storage/index.js';
import { withOwnerRead } from '../../src/db/transaction.js';
import { DELEGATION_TOOL_IDS, R3_MEMORY_TOOL_IDS } from '../../src/agent/tools/contracts.js';
import {
  assertCurrentWorkspaceGrant,
  configureWorkspaceRegistry,
  resolveCurrentFrozenWorkspaceGrant,
  resolveAvailableWorkspaceGrants,
  workspaceBackend,
} from '../../src/features/workspaces/public.js';
import { configureTestModel, controlledModelDeps } from '../helpers/model-selection.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;
const body = {
  execution: 'harness',
  authorization_revision: 'delegation/1',
  raw_text: 'Find my managed documents.',
};

maybe('delegated conversation workspace admission against PostgreSQL', () => {
  let database: IntegrationDatabase;
  let deps: ConversationDeps;
  const directories: string[] = [];
  const configuredOwners = new Set<string>();

  beforeAll(async () => {
    database = await createIntegrationDatabase();
    deps = controlledModelDeps({
      pool: database.pool,
      timeContext: loadTimeContext('fixture-v1'),
      harness: {
        maxIterations: 8,
        maxTokens: 8000,
        contextPolicy: createContextPolicy({ completionCap: 512, model: 'admission-test-model' }),
        model: async function* () {
          yield {
            type: 'complete',
            reply: { message: { content: 'answer', tool_calls: [] }, usage: null },
          };
        },
      } satisfies HarnessServices,
    });
  });
  afterEach(async () => {
    await configureWorkspaceRegistry([]);
    await Promise.all(
      directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
    );
  });
  afterAll(async () => {
    await database?.close();
  });

  async function registration(ownerId: string, id: string, writable = true) {
    const root = await mkdtemp(join(tmpdir(), 'along-admission-workspace-'));
    directories.push(root);
    return {
      workspace_id: id,
      label: `Workspace ${id}`,
      owner_id: ownerId,
      root,
      readable_paths: ['memo.txt'],
      writable_paths: writable ? ['memo.txt'] : [],
    };
  }
  async function start(
    ownerId: string,
    input: typeof body & { conversation_id?: string; workspace_ids?: string[] } = body,
    key: string | null = null,
  ) {
    if (!configuredOwners.has(ownerId)) {
      await configureTestModel(database.pool, ownerId, 'admission-test-model');
      configuredOwners.add(ownerId);
    }
    const conversation_id =
      input.conversation_id ?? (await createFixtureConversation(database.pool, ownerId));
    return startConversationRun(deps, ownerId, randomUUID(), { ...input, conversation_id }, key);
  }
  async function stored(runId: string) {
    const result = await database.pool.query<{
      frozen_context: {
        workspaceGrants: WorkspaceGrant[];
        trustedExecutionContext: { workspaces: Array<{ workspace_id: string }> };
        publicWebSearchGrant?: string;
      };
      tools_allowlist: string[];
    }>('SELECT frozen_context, tools_allowlist FROM agent_runs WHERE id=$1', [runId]);
    if (!result.rows[0]) throw new Error('admitted run missing');
    return result.rows[0];
  }

  it('freezes every registration owned by the caller in stable order and exposes only summaries', async () => {
    const owner = await seedAdmittedSession(database.pool);
    const other = await seedAdmittedSession(database.pool);
    const z = await registration(owner.userId, 'zeta');
    const a = await registration(owner.userId, 'alpha', false);
    const foreign = await registration(other.userId, 'foreign');
    await configureWorkspaceRegistry([z, foreign, a]);
    const run = await start(owner.userId);
    const row = await stored(run.runId);
    expect(row.frozen_context.workspaceGrants.map((item) => item.workspace_id)).toEqual([
      'alpha',
      'zeta',
    ]);
    expect(
      row.frozen_context.trustedExecutionContext.workspaces.map((item) => item.workspace_id),
    ).toEqual(['alpha', 'zeta']);
    expect(row.tools_allowlist).toContain('workspace_read');
    expect(row.tools_allowlist).toContain('workspace_replace');
    const view = await getRunView(deps, owner.userId, run.conversationId, run.runId);
    expect(JSON.stringify(view)).not.toContain(z.root);
    expect(JSON.stringify(view)).not.toContain('registration_digest');
    expect(JSON.stringify(view)).not.toContain('foreign');
  });

  it.each([
    { name: 'implicit workspace and search', selected: false, kind: 'search' },
    { name: 'explicit workspace and search', selected: true, kind: 'search' },
    { name: 'implicit workspace and research', selected: false, kind: 'research' },
    { name: 'explicit workspace and research', selected: true, kind: 'research' },
    { name: 'workspace and direct page read', selected: true, kind: 'page' },
  ])('freezes combined capabilities: $name', async ({ selected, kind }) => {
    const owner = await seedAdmittedSession(database.pool);
    await configureWorkspaceRegistry([
      { ...(await registration(owner.userId, 'notes')), output_directories: [''] },
    ]);
    await configureTestModel(database.pool, owner.userId, 'admission-test-model');
    const conversation_id = await createFixtureConversation(database.pool, owner.userId);
    await database.pool.query(
      `UPDATE personal_bots
       SET config=jsonb_set(config,'{tool_ids}',(config->'tool_ids') || $2::jsonb)
       WHERE id=(SELECT bot_id FROM conversations WHERE id=$1)`,
      [
        conversation_id,
        JSON.stringify([CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT, 'browser_read_public_page']),
      ],
    );
    const env = {
      DEEPSEEK_SEARCH_API_KEY: kind === 'research' ? 'fixture-search-key' : '',
      WEB_SEARCH_URL: 'https://search.example.invalid/search',
      WEB_SEARCH_FREE_URL: '',
      WEB_SEARCH_BAIDU_URL: '',
      BROWSER_RUNNER_SOCKET: '/unused-for-admission',
    };
    const previous = Object.keys(env).map((key) => [key, process.env[key]] as const);
    Object.assign(process.env, env);
    const driver = createRunDriver(database.pool);
    const received =
      Promise.withResolvers<Parameters<NonNullable<ConversationDeps['runHarness']>>[0]['start']>();
    try {
      const run = await startConversationRun(
        {
          ...deps,
          runDriver: driver,
          async runHarness({ start }) {
            received.resolve(start);
          },
        },
        owner.userId,
        randomUUID(),
        {
          ...body,
          conversation_id,
          ...(selected ? { workspace_ids: ['notes'] } : {}),
          raw_text:
            kind === 'page'
              ? 'Read https://example.com/facts and save a new summary; remind me in ten minutes.'
              : 'Research public facts, save a new summary, then remind me in ten minutes.',
        },
        null,
      );
      expect(run.serverOwned).toBe(true);
      const row = await stored(run.runId);
      expect(row.frozen_context.workspaceGrants.map((grant) => grant.workspace_id)).toEqual([
        'notes',
      ]);
      const publicTool =
        kind === 'page'
          ? 'browser_read_public_page'
          : kind === 'research'
            ? 'browser_research_public_web'
            : 'browser_search_public_web';
      expect(row.tools_allowlist).toEqual(
        expect.arrayContaining([
          publicTool,
          'workspace_create',
          'workspace_read',
          'workspace_propose_replace',
          'create_reminder',
        ]),
      );
      expect(row.frozen_context.publicWebSearchGrant).toBe(
        kind === 'page' ? undefined : CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT,
      );
      const start = await received.promise;
      expect(start.tools.map((tool) => tool.name)).toEqual(
        expect.arrayContaining([
          publicTool,
          'workspace_create',
          'workspace_read',
          'create_reminder',
        ]),
      );
    } finally {
      await driver.shutdown();
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  (configuredStorage() ? it : it.skip)(
    'hybrid Run freezes distinct backends, rejects archived grants and preserves host defaults',
    async () => {
      const previous = process.env.WORKSPACE_BACKEND;
      const { userId } = await seedAdmittedSession(database.pool);
      const cloudId = randomUUID();
      const conversation_id = await createFixtureConversation(database.pool, userId);
      await configureWorkspaceRegistry([await registration(userId, 'host-notes')]);
      await database.pool.query(
        `INSERT INTO cloud_workspaces(id,owner_id,label) VALUES($1,$2,'Cloud notes')`,
        [cloudId, userId],
      );
      await database.pool.query(
        `UPDATE personal_bots SET config=jsonb_set(config,'{workspace_ids}',$2::jsonb)
       WHERE id=(SELECT bot_id FROM conversations WHERE id=$1)`,
        [conversation_id, JSON.stringify(['host-notes', cloudId])],
      );
      try {
        delete process.env.WORKSPACE_BACKEND;
        const host = await start(userId, { ...body, conversation_id });
        expect(
          (await stored(host.runId)).frozen_context.workspaceGrants.map((g) => g.workspace_id),
        ).toEqual(['host-notes']);
        await cancelConversationRun(deps, userId, conversation_id, host.runId, randomUUID(), {
          idempotency_key: randomUUID(),
        });
        process.env.WORKSPACE_BACKEND = 'hybrid';
        const run = await start(userId, { ...body, conversation_id });
        const { frozen_context } = await stored(run.runId);
        expect(frozen_context.workspaceGrants.map((g) => workspaceBackend(g).kind).sort()).toEqual([
          'cloud-object',
          'host-fs',
        ]);
        expect(JSON.stringify(frozen_context.trustedExecutionContext.workspaces)).not.toContain(
          'root_identity',
        );
        const grant = frozen_context.workspaceGrants.find((g) => g.workspace_id === cloudId)!;
        const resolve = (ids?: string[]) =>
          withOwnerRead(database.pool, userId, (client) =>
            resolveAvailableWorkspaceGrants(client, userId, ids),
          );
        expect((await resolve(['host-notes'])).grants.map((g) => g.workspace_id)).toEqual([
          'host-notes',
        ]);
        expect((await resolve([cloudId])).grants).toEqual([grant]);
        await expect(resolve([cloudId, 'absent-host'])).rejects.toMatchObject({
          errorCode: 'PERMISSION_DENIED',
        });
        await configureWorkspaceRegistry([
          await registration(userId, 'host-notes'),
          await registration(userId, cloudId),
        ]);
        await expect(resolve([cloudId])).rejects.toMatchObject({ errorCode: 'PERMISSION_DENIED' });
        expect((await resolve()).grants.map((g) => g.workspace_id)).toEqual(['host-notes']);
        await database.pool.query(`UPDATE cloud_workspaces SET status='archived' WHERE id=$1`, [
          cloudId,
        ]);
        await expect(
          withOwnerRead(database.pool, userId, (client) =>
            assertCurrentWorkspaceGrant(client, userId, grant),
          ),
        ).rejects.toMatchObject({ errorCode: 'PERMISSION_DENIED' });
      } finally {
        if (previous === undefined) delete process.env.WORKSPACE_BACKEND;
        else process.env.WORKSPACE_BACKEND = previous;
      }
    },
  );

  it('freezes output creation only for newly admitted delegated runs', async () => {
    const owner = await seedAdmittedSession(database.pool);
    const workspace = await registration(owner.userId, 'output');
    await configureWorkspaceRegistry([workspace]);
    const oldRun = await start(owner.userId);
    await configureWorkspaceRegistry([{ ...workspace, output_directories: [''] }]);
    const newRun = await start(owner.userId);
    const oldRow = await stored(oldRun.runId);
    const newRow = await stored(newRun.runId);
    expect(oldRow.tools_allowlist).not.toContain('workspace_create');
    expect(oldRow.frozen_context.workspaceGrants[0]?.output_directories).toBeUndefined();
    expect(newRow.tools_allowlist).toContain('workspace_create');
    expect(
      newRow.frozen_context.workspaceGrants[0]?.output_directories?.map((d) => d.path),
    ).toEqual(['']);
    expect(JSON.stringify(newRow.frozen_context.trustedExecutionContext.workspaces)).not.toContain(
      'identity',
    );
  });

  it('admits an output-only workspace without granting existing-file editing', async () => {
    const owner = await seedAdmittedSession(database.pool);
    const workspace = await registration(owner.userId, 'output-only', false);
    await configureWorkspaceRegistry([
      { ...workspace, readable_paths: [], output_directories: [''] },
    ]);
    const run = await start(owner.userId);
    const row = await stored(run.runId);
    expect(row.tools_allowlist).toContain('workspace_create');
    expect(row.tools_allowlist).toContain('workspace_read');
    expect(row.tools_allowlist).not.toContain('workspace_replace');
  });

  it('admits an empty collection without giving workspace tools or blocking other capabilities', async () => {
    const owner = await seedAdmittedSession(database.pool);
    await configureWorkspaceRegistry([]);
    const run = await start(owner.userId);
    const row = await stored(run.runId);
    expect(row.frozen_context.workspaceGrants).toEqual([]);
    expect(row.frozen_context.trustedExecutionContext.workspaces).toEqual([]);
    expect(row.tools_allowlist).toEqual([
      ...DELEGATION_TOOL_IDS,
      ...R3_MEMORY_TOOL_IDS,
      'learn_docs_search',
      'read_memory_source',
    ]);
    expect(row.tools_allowlist).not.toContain('workspace_read');
  });

  it('canonicalizes an explicit subset for idempotent replay and rejects changed selections', async () => {
    const owner = await seedAdmittedSession(database.pool);
    const a = await registration(owner.userId, 'alpha');
    const b = await registration(owner.userId, 'beta');
    const c = await registration(owner.userId, 'charlie');
    await configureWorkspaceRegistry([c, b, a]);
    const key = randomUUID();
    const conversation_id = await createFixtureConversation(database.pool, owner.userId);
    const run = await start(
      owner.userId,
      { ...body, conversation_id, workspace_ids: ['beta', 'alpha'] },
      key,
    );
    expect(
      (await stored(run.runId)).frozen_context.workspaceGrants.map((g) => g.workspace_id),
    ).toEqual(['alpha', 'beta']);
    await cancelConversationRun(deps, owner.userId, run.conversationId, run.runId, randomUUID(), {
      idempotency_key: randomUUID(),
    });
    await configureWorkspaceRegistry([c]);
    const replay = await start(
      owner.userId,
      { ...body, conversation_id, workspace_ids: ['alpha', 'beta'] },
      key,
    );
    expect(replay.runId).toBe(run.runId);
    expect(replay.context).toBeNull();
    expect(replay.replay?.at(-1)?.type).toBe('thread.cancelled');
    await expectApplicationRejection(
      start(owner.userId, { ...body, conversation_id, workspace_ids: ['alpha', 'charlie'] }, key),
      { status: 409 },
    );
    expect(
      (await stored(run.runId)).frozen_context.workspaceGrants.map((g) => g.workspace_id),
    ).toEqual(['alpha', 'beta']);
  });

  it('rejects foreign, missing, duplicate and revoked explicit selections before persisting a run', async () => {
    const owner = await seedAdmittedSession(database.pool);
    const other = await seedAdmittedSession(database.pool);
    const own = await registration(owner.userId, 'own');
    const foreign = await registration(other.userId, 'foreign');
    await configureWorkspaceRegistry([own, foreign]);
    const conversation_id = await createFixtureConversation(database.pool, owner.userId);
    for (const workspace_ids of [
      ['foreign'],
      ['own', 'foreign'],
      ['missing'],
      ['own', 'own'],
      [],
    ]) {
      await expect(
        start(owner.userId, { ...body, conversation_id, workspace_ids }),
      ).rejects.toThrow();
    }
    await configureWorkspaceRegistry([foreign]);
    await expect(
      start(owner.userId, { ...body, conversation_id, workspace_ids: ['own'] }),
    ).rejects.toThrow();
    const count = await database.pool.query<{ n: number }>(
      'SELECT count(*)::int n FROM agent_runs WHERE owner_id=$1',
      [owner.userId],
    );
    expect(count.rows[0]?.n).toBe(0);
  });

  it('never expands an old run when registrations are added and denies revoked or changed grants', async () => {
    const owner = await seedAdmittedSession(database.pool);
    const first = await registration(owner.userId, 'first');
    const later = await registration(owner.userId, 'later');
    await configureWorkspaceRegistry([first]);
    const run = await start(owner.userId);
    const original = (await stored(run.runId)).frozen_context.workspaceGrants;
    await configureWorkspaceRegistry([first, later]);
    const frozen = (await stored(run.runId)).frozen_context.workspaceGrants;
    expect(frozen).toEqual(original);
    const resolve = (id: string) =>
      withOwnerRead(database.pool, owner.userId, (client) =>
        resolveCurrentFrozenWorkspaceGrant(client, owner.userId, frozen, id),
      );
    await expect(resolve('later')).rejects.toThrow();
    expect(await resolve('first')).toEqual(original[0]);
    const newer = await start(owner.userId);
    expect(
      (await stored(newer.runId)).frozen_context.workspaceGrants.map((g) => g.workspace_id),
    ).toEqual(['first', 'later']);
    await configureWorkspaceRegistry([{ ...first, label: 'changed' }, later]);
    await expect(resolve('first')).rejects.toThrow();
    await configureWorkspaceRegistry([later]);
    await expect(resolve('first')).rejects.toThrow();
    expect((await stored(run.runId)).frozen_context.workspaceGrants).toEqual(original);
  });
});
