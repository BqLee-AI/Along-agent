import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import {
  reserveToolInvocation,
  reserveToolBatch,
  invokeTool,
} from '../../src/agent/tools/gateway.js';
import type { InvocationInput, ToolOutcome } from '../../src/agent/tools/contracts.js';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import {
  createPersonalSkill,
  updatePersonalSkill,
  disablePersonalSkill,
  enablePersonalSkill,
} from '../../src/features/skills/public.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { configureTestModel, controlledModelDeps } from '../helpers/model-selection.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';
import { readRunContextObservations } from '../../src/agent/tools/invocations/context-query.js';
import { withOwnerTransaction } from '../../src/db/transaction.js';
import { confirmDocumentApproval } from '../../src/agent/run/approvals/document-decision.js';
import {
  buildDocumentPresentation,
  documentContentVersion,
} from '../../src/features/approvals/document/document-rules.js';
import {
  configureWorkspaceRegistry,
  getWorkspaceGrant,
} from '../../src/features/workspaces/public.js';

const maybe = databaseUrl ? describe : describe.skip;
maybe('local skill gateway', () => {
  let db: IntegrationDatabase;
  beforeAll(async () => {
    db = await createIntegrationDatabase();
  });
  afterAll(async () => {
    await db?.close();
  });

  async function fixture(
    names: string[],
    declarations: (string[] | null)[],
    options?: {
      toolIds?: string[];
      beforeStart?: (ownerId: string) => Promise<void>;
    },
  ) {
    const { pool } = db;
    const owner = await seedAdmittedSession(pool);
    if (options?.beforeStart) await options.beforeStart(owner.userId);
    const actor = {
      ownerId: owner.userId,
      sessionId: owner.sessionId,
      displayName: 'Fixture Owner',
      timezoneId: 'Asia/Shanghai',
    };
    const skills = await Promise.all(
      names.map((name, i) =>
        createPersonalSkill(pool, actor, randomUUID(), {
          name,
          body: `original-${i}`,
          description: `skill ${i}`,
          allowed_tools: declarations[i] ?? null,
        }),
      ),
    );
    await configureTestModel(pool, owner.userId, 'skill-test');
    const conversationId = await createFixtureConversation(pool, owner.userId);
    await pool.query(
      `UPDATE personal_bots SET config=config || $2::jsonb WHERE id=(SELECT bot_id FROM conversations WHERE id=$1)`,
      [
        conversationId,
        JSON.stringify({
          skill_ids: skills.map(({ id }) => id),
          tool_ids: options?.toolIds ?? [
            'list_tasks',
            'get_task',
            'cancel_reminder',
            'get_user_prefs',
          ],
        }),
      ],
    );
    const result = await startConversationRun(
      controlledModelDeps({
        pool,
        timeContext: loadTimeContext('fixture-v1'),
        harness: {
          maxIterations: 24,
          maxTokens: 8000,
          contextPolicy: createContextPolicy({ completionCap: 512, model: 'skill-test' }),
          // Gateway calls bypass the model in this fixture.
          model: () => {
            throw new Error('unexpected model call');
          },
        },
      }),
      owner.userId,
      randomUUID(),
      {
        conversation_id: conversationId,
        execution: 'harness',
        authorization_revision: 'delegation/1',
        raw_text: '查看任务列表',
      },
      randomUUID(),
    );
    if (!result.context) throw new Error('fixture admission failed');
    const ctx = result.context;
    let seq = 0;
    async function reserve(toolId: string, args: unknown) {
      const slot = await reserveToolInvocation(pool, ctx, {
        toolId,
        args,
        callKey: `harness/${++seq}`,
      });
      return { ...slot, toolId, args };
    }
    const invoke = (input: InvocationInput) => invokeTool(pool, ctx, input);
    async function call(toolId: string, args: unknown) {
      return invoke(await reserve(toolId, args));
    }
    return { ctx, skills, actor, reserve, invoke, call };
  }

  it('loads frozen revisions, narrows old reservations and retains historical loader disclosure', async () => {
    const f = await fixture(['first'], [['list_tasks']]);
    expect(await f.call('list_tasks', { future_only: true })).toMatchObject({
      status: 'ok',
      result: { kind: 'list_tasks' },
    });
    const old = await f.reserve('get_user_prefs', {});
    const paginated = await f.reserve('list_tasks', { future_only: true });
    const loader = await f.reserve('load_skill', { name: 'first' });
    const [skill] = f.skills;
    await updatePersonalSkill(db.pool, f.actor, skill!.id, 1, {
      name: 'changed',
      description: 'edited',
      body: 'new',
      allowed_tools: null,
    });
    const receipt = await f.invoke(loader);
    expect(receipt).toMatchObject({
      status: 'ok',
      result: {
        kind: 'skill_loaded',
        skill: { id: skill!.id, revision: 1, name: 'first', body: 'original-0' },
      },
    });
    expect(await f.invoke(loader)).toMatchObject({ status: 'ok', replayed: true });
    // A loader no longer offered must still be restored as the immutable full observation.
    expect(
      await withOwnerTransaction(db.pool, f.ctx.ownerId, (client) =>
        readRunContextObservations(client, f.ctx, [loader.invocationId], { project: true }),
      ),
    ).toMatchObject([{ view: 'full', result: { status: 'ok', result: { kind: 'skill_loaded' } } }]);
    await expect(f.reserve('get_task', { task_id: randomUUID() })).rejects.toMatchObject({
      errorCode: 'FORBIDDEN',
    });
    // A page reserved before activation must use the skill intersection at execution.
    expect(await f.invoke(paginated)).toMatchObject({
      status: 'ok',
      result: { kind: 'clarify', reason: 'INVALID_ARGS' },
    });
    expect(await f.invoke(old)).toMatchObject({ status: 'denied', error: { code: 'TOOL_DENIED' } });
    await disablePersonalSkill(db.pool, f.actor, skill!.id, 2);
    expect(await f.invoke(loader)).toMatchObject({ status: 'denied' });
    await enablePersonalSkill(db.pool, f.actor, skill!.id, 2);
    expect(await f.invoke(loader)).toMatchObject({ ...receipt, replayed: true });
    const assignmentSql = `UPDATE personal_bots SET config=config || $2::jsonb
         WHERE id=(SELECT bot_id FROM conversations WHERE id=$1)`;
    await db.pool.query(assignmentSql, [f.ctx.conversationId, { skill_ids: [] }]);
    expect(await f.invoke(loader)).toMatchObject({ status: 'denied' });
    await db.pool.query(assignmentSql, [f.ctx.conversationId, { skill_ids: [skill!.id] }]);
    expect(await f.invoke(loader)).toMatchObject({ ...receipt, replayed: true });
  });

  it('intersects independently accepted restrictions even when no business tools remain', async () => {
    const f = await fixture(
      ['left', 'right'],
      [['load_skill', 'list_tasks', 'get_task'], ['get_user_prefs']],
    );
    const first = await f.reserve('load_skill', { name: 'left' });
    const second = await f.reserve('load_skill', { name: 'right' });
    expect(await f.invoke(first)).toMatchObject({ status: 'ok' });
    expect(await f.invoke(second)).toMatchObject({ status: 'ok' });
    for (const name of [
      'list_tasks',
      'get_task',
      'cancel_reminder',
      'get_user_prefs',
      'load_skill',
    ]) {
      await expect(f.reserve(name, {})).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    }
    const observations = await withOwnerTransaction(db.pool, f.ctx.ownerId, (client) =>
      readRunContextObservations(client, f.ctx, [first.invocationId, second.invocationId], {
        project: true,
      }),
    );
    expect(observations.map((item) => item.invocation_id)).toEqual([
      first.invocationId,
      second.invocationId,
    ]);
    const replay = await reserveToolInvocation(db.pool, f.ctx, {
      toolId: 'load_skill',
      args: { name: 'left' },
      callKey: 'harness/1',
    });
    expect(replay.invocationId).toBe(first.invocationId);
    expect(await f.invoke(first)).toMatchObject({ status: 'ok', replayed: true });
  });

  it('does not accept a loader when disable or assignment removal commits first', async () => {
    for (const revoke of ['disable', 'unassign'] as const) {
      const f = await fixture(['revocable'], [null]);
      const loader = await f.reserve('load_skill', { name: 'revocable' });
      const blocker = await db.pool.connect();
      let invoking: Promise<ToolOutcome> | undefined;
      let committed = false;
      try {
        await blocker.query('BEGIN');
        const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
          .rows[0]!.pid;
        if (revoke === 'disable') {
          await blocker.query(
            'UPDATE personal_skills SET disabled_at=clock_timestamp() WHERE id=$1',
            [f.skills[0]!.id],
          );
        } else {
          await blocker.query(
            `UPDATE personal_bots SET config=config || '{"skill_ids":[]}'::jsonb
             WHERE id=(SELECT bot_id FROM conversations WHERE id=$1)`,
            [f.ctx.conversationId],
          );
        }
        invoking = f.invoke(loader);
        // Observe the real SQL lock wait, not a presumed ordering based on a sleep.
        const deadline = Date.now() + 3000;
        let blocked = false;
        while (!blocked && Date.now() < deadline) {
          blocked = !!(
            await db.pool.query(
              'SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',
              [pid],
            )
          ).rowCount;
          if (!blocked) await delay(10);
        }
        expect(blocked).toBe(true);
        await blocker.query('COMMIT');
        committed = true;
        expect(await invoking).toMatchObject({ status: 'denied', error: { code: 'TOOL_DENIED' } });
        const accepted = await db.pool.query(
          `SELECT 1 FROM tool_invocations
           WHERE run_id=$1 AND tool_id='load_skill' AND state='completed' AND outcome_kind='success'`,
          [f.ctx.runId],
        );
        expect(accepted.rowCount).toBe(0);
      } finally {
        if (!committed) await blocker.query('ROLLBACK');
        blocker.release();
        await invoking?.catch(() => undefined);
      }
    }
  });

  it('serializes the third activation against an independently reserved fourth skill', async () => {
    const f = await fixture(['one', 'two', 'three', 'four'], [null, null, null, null]);
    expect(await f.call('load_skill', { name: 'one' })).toMatchObject({ status: 'ok' });
    expect(await f.call('load_skill', { name: 'two' })).toMatchObject({ status: 'ok' });
    const third = await f.reserve('load_skill', { name: 'three' });
    const fourth = await f.reserve('load_skill', { name: 'four' });
    const results = await Promise.all([f.invoke(third), f.invoke(fourth)]);
    expect(results.filter((result) => result.status === 'ok')).toHaveLength(1);
    expect(results.find((result) => result.status === 'denied')).toMatchObject({
      error: { code: 'TOOL_INPUT_INVALID' },
    });
    const { rows } = await db.pool.query(
      `SELECT count(*)::int AS count FROM tool_invocations
       WHERE run_id=$1 AND tool_id='load_skill' AND state='completed' AND outcome_kind='success'`,
      [f.ctx.runId],
    );
    expect(rows[0].count).toBe(3);
  });

  it('corrects ambiguous/unknown/limit errors, deduplicates accepted identities and refuses parallel loader calls', async () => {
    const f = await fixture(
      ['same', 'same', 'one', 'two', 'three', 'four'],
      [null, null, null, null, null, null],
    );
    await expect(
      reserveToolBatch(
        db.pool,
        f.ctx,
        [
          { callKey: 'harness/1', toolId: 'load_skill', args: { name: 'one' } },
          { callKey: 'harness/2', toolId: 'list_tasks', args: {} },
        ],
        { deferOnPause: true },
      ),
    ).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    for (const args of [{ name: 'same' }, { name: 'missing' }, { name: 'one', extra: true }])
      expect(await f.call('load_skill', args)).toMatchObject({
        status: 'denied',
        error: { code: 'TOOL_INPUT_INVALID' },
      });
    for (const name of ['one', 'one', 'two', 'three'])
      expect(await f.call('load_skill', { name })).toMatchObject({ status: 'ok' });
    expect(await f.call('load_skill', { name: 'four' })).toMatchObject({
      status: 'denied',
      error: { code: 'TOOL_INPUT_INVALID' },
    });
    expect(await f.call('list_tasks', {})).toMatchObject({
      status: 'ok',
      result: { kind: 'list_tasks' },
    });
  });

  it('keeps idempotent document approval replay working after loaded skill revocation while rejecting new confirms', async () => {
    const workspaceId = 'docs';
    const root = await mkdtemp(join(tmpdir(), 'along-skill-doc-'));
    try {
      const f = await fixture(['doc-skill'], [null], {
        toolIds: [
          'list_tasks',
          'get_task',
          'cancel_reminder',
          'get_user_prefs',
          'workspace_apply_replace',
        ],
        beforeStart: async (ownerId) => {
          await configureWorkspaceRegistry([
            {
              workspace_id: workspaceId,
              owner_id: ownerId,
              label: 'Docs',
              root,
              readable_paths: ['a.txt', 'b.txt'],
              writable_paths: ['a.txt', 'b.txt'],
            },
          ]);
        },
      });
      expect(await f.call('load_skill', { name: 'doc-skill' })).toMatchObject({ status: 'ok' });
      const [skill] = f.skills;
      const grant = getWorkspaceGrant(f.ctx.ownerId, workspaceId);
      const makeApproval = async (relativePath: string, nextText: string) => {
        const approvalId = randomUUID();
        const readId = randomUUID();
        const before = 'old';
        const baseVersion = documentContentVersion(before);
        const newVersion = documentContentVersion(nextText);
        const presentation = buildDocumentPresentation({
          workspace_id: workspaceId,
          relative_path: relativePath,
          base_version: baseVersion,
          new_version: newVersion,
          before,
          exact_new_content: nextText,
        });
        await db.pool.query(
          `INSERT INTO document_approvals (
            id, owner_id, conversation_id, run_id,
            workspace_id, workspace_grant, relative_path,
            base_read_invocation_id, base_version, new_version, exact_new_content,
            presentation_version, presentation_hash, preview, state
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'pending')`,
          [
            approvalId,
            f.ctx.ownerId,
            f.ctx.conversationId,
            f.ctx.runId,
            workspaceId,
            JSON.stringify(grant),
            relativePath,
            readId,
            baseVersion,
            newVersion,
            nextText,
            presentation.presentation_version,
            presentation.presentation_hash,
            JSON.stringify(presentation.preview),
          ],
        );
        return { approvalId, presentation };
      };
      const first = await makeApproval('a.txt', 'new-a');
      const second = await makeApproval('b.txt', 'new-b');
      const firstKey = randomUUID();
      const firstBody = {
        presentation_hash: first.presentation.presentation_hash,
        seen_content: first.presentation.preview.body,
        idempotency_key: firstKey,
      };
      expect(
        await confirmDocumentApproval(
          { pool: db.pool },
          f.ctx.ownerId,
          first.approvalId,
          firstBody,
        ),
      ).toMatchObject({ approval_id: first.approvalId, status: 'approved', duplicate: false });

      await disablePersonalSkill(db.pool, f.actor, skill!.id, 1);

      // Same idempotency_key must replay the original approved outcome despite skill revocation.
      expect(
        await confirmDocumentApproval(
          { pool: db.pool },
          f.ctx.ownerId,
          first.approvalId,
          firstBody,
        ),
      ).toMatchObject({ approval_id: first.approvalId, status: 'approved', duplicate: true });

      // A new pending confirmation must still fail closed.
      await expect(
        confirmDocumentApproval({ pool: db.pool }, f.ctx.ownerId, second.approvalId, {
          presentation_hash: second.presentation.presentation_hash,
          seen_content: second.presentation.preview.body,
          idempotency_key: randomUUID(),
        }),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
    } finally {
      await configureWorkspaceRegistry([]);
      await rm(root, { recursive: true, force: true });
    }
  });
});
