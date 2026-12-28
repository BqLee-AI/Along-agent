import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { configureTestModel } from '../helpers/model-selection.js';
import { expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ThreadEvent } from '@along/stream-protocol';
import { ApplicationError } from '../../src/platform/errors.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { getConversationRuns } from '../../src/features/conversations/history/history-service.js';
import { getRunView, resumeConversationRun } from '../../src/agent/run/run-actions.js';
import {
  listRunEvents,
  listConversationEvents,
} from '../../src/features/conversations/run/checkpoints.js';
import { lockRun } from '../../src/features/conversations/run/repository.js';
import { rejectApproval } from '../../src/features/approvals/reminder/confirm.js';
import {
  confirmDocumentApproval,
  rejectDocumentApproval,
} from '../../src/agent/run/approvals/document-decision.js';
import { seedAdmittedSession as seedSession } from './setup.js';
import {
  deleteProvider,
  isRunSelectionUsable,
  updateProvider,
} from '../../src/features/model-providers/public.js';
import {
  executeLocalInvocation,
  executeNonTransactionalInvocation,
  reserveInvocation,
  ToolExecutionError,
  executeReadOnlyInvocation,
} from '../../src/agent/tools/invocations/invocations.js';
import { readSnapshot } from '../../src/agent/runtime/restore-snapshot.js';
import { executeRuntimeLoop } from '../../src/agent/runtime/runtime-loop.js';
import { RuntimeState } from '../../src/agent/runtime/runtime-state.js';
import { configureWorkspaceRegistry } from '../../src/features/workspaces/public.js';
import { readWorkspaceFile } from '../../src/features/workspaces/read/files.js';
import { DELEGATION_TOOL_IDS } from '../../src/agent/tools/contracts.js';
import {
  createHarnessSession,
  defineAuthoritySuite,
  doneGoal,
  idReply,
  makeV4Snapshot,
  readUnit,
  startMessages,
  type Fixture,
} from './harness-authority-helpers.js';

defineAuthoritySuite('harness durable authority against PostgreSQL', (ctx) => {
  const { createdDirs, fresh, request, acceptModelAnswer, invoke, waiting, legacyWaiting, resume } =
    ctx;

  function readProposal(args = '{}') {
    return ctx.scriptedModel([
      {
        type: 'complete',
        reply: {
          message: {
            content: null,
            tool_calls: ['list_tasks', 'get_user_prefs'].map((name, i) => ({
              id: `read-${i}`,
              type: 'function',
              function: { name, arguments: i ? '{}' : args },
            })),
          },
          usage: { total_tokens: 20 },
        },
      },
    ]);
  }

  it('classifies malformed accepted batch arguments as a proposal conflict', async () => {
    const fixture = await readProposal('{');
    try {
      await fixture.session.call(fixture.frame(8000));
      await fixture.session.operations.pauseProbe({});
      await expect(
        fixture.session.operations.reserveToolBatch([
          { call_key: 'harness/1', tool_id: 'list_tasks', args: {} },
          { call_key: 'harness/2', tool_id: 'get_user_prefs', args: {} },
        ]),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
    } finally {
      await fixture.session.close();
    }
  });

  it('checkpoints the full batch and finishes TOOL_ERROR when a failed read commits before its peer preflight', async () => {
    const fixture = await readProposal();
    const { start, operations } = fixture.session;
    const { pool } = ctx.database;
    const committed = Promise.withResolvers<void>();
    try {
      await executeRuntimeLoop(
        new RuntimeState(start),
        start,
        {
          ...operations,
          async invokeTool(input, accept, ...rest) {
            // Commit a real domain failure before the peer enters the session.
            // Both deliveries still go through the session and the gateway (first by replay).
            if (input.tool_id === 'list_tasks') {
              try {
                await executeLocalInvocation(
                  pool,
                  fixture.context,
                  {
                    invocationId: input.invocation_id,
                    toolId: input.tool_id,
                    args: input.args,
                  },
                  async () => {
                    throw new ToolExecutionError();
                  },
                );
              } finally {
                committed.resolve();
              }
            } else await committed.promise;
            await operations.invokeTool(input, accept, ...rest);
          },
        },
        { toolPolicyContext: fixture.context },
      );
      const rows = (
        await pool.query(
          'SELECT invocation_id,state,outcome_kind FROM tool_invocations WHERE run_id=$1 ORDER BY call_key',
          [fixture.context.runId],
        )
      ).rows;
      expect(rows).toMatchObject([
        { state: 'completed', outcome_kind: 'failed' },
        { state: 'completed', outcome_kind: 'success' },
      ]);
      const checkpoints = (
        await pool.query(
          "SELECT payload FROM run_checkpoints WHERE attempt_id=$1 AND kind='harness_snapshot'",
          [fixture.context.attemptId],
        )
      ).rows;
      expect(checkpoints).toEqual([
        {
          payload: expect.objectContaining({
            tool_refs: rows.map((row) => row.invocation_id),
            next_call_no: 3,
          }),
        },
      ]);
      expect(fixture.events.at(-1)).toMatchObject({
        type: 'thread.failed',
        payload: { error: { code: 'TOOL_ERROR' } },
      });
      expect(fixture.calls()).toBe(1);
    } finally {
      await fixture.session.close();
    }
  });

  it('binds one safe-point permit to the complete ordered model proposal', async () => {
    const first = { call_key: 'harness/1', tool_id: 'list_tasks', args: { limit: 3 } };
    const second = { call_key: 'harness/2', tool_id: 'get_user_prefs', args: {} };
    const inputs = [first, second];
    const fixture = await ctx.scriptedModel([
      {
        type: 'complete',
        reply: {
          message: {
            content: null,
            tool_calls: inputs.map(({ tool_id, args }, i) => ({
              id: `read-${i}`,
              type: 'function',
              function: { name: tool_id, arguments: JSON.stringify(args) },
            })),
          },
          usage: { total_tokens: 20 },
        },
      },
    ]);
    const ops = fixture.session.operations;
    try {
      await fixture.session.call(fixture.frame(8000));
      await ops.pauseProbe({});
      await expect(ops.reserveTool(first)).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
      for (const invalid of [
        [first],
        [second, first],
        [first, { ...second, call_key: 'harness/3' }],
        [{ ...first, args: { limit: 4 } }, second],
        [first, { ...second, tool_id: 'list_tasks' }],
      ]) {
        await ops.pauseProbe({});
        await expect(ops.reserveToolBatch(invalid)).rejects.toMatchObject({
          errorCode: 'STATE_CONFLICT',
        });
        await expect(ops.reserveToolBatch(inputs)).rejects.toMatchObject({
          errorCode: 'STATE_CONFLICT',
        });
      }
      expect(
        (
          await ctx.database.pool.query('SELECT 1 FROM tool_invocations WHERE run_id=$1', [
            fixture.context.runId,
          ])
        ).rowCount,
      ).toBe(0);
      await ops.pauseProbe({});
      const results = await Promise.allSettled([
        ops.reserveToolBatch(inputs),
        ops.reserveToolBatch(inputs),
      ]);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((result) => result.status === 'rejected')).toMatchObject([
        { reason: { errorCode: 'STATE_CONFLICT' } },
      ]);
      expect(
        (
          await ctx.database.pool.query(
            'SELECT call_key,tool_id FROM tool_invocations WHERE run_id=$1 ORDER BY call_key',
            [fixture.context.runId],
          )
        ).rows,
      ).toEqual(inputs.map(({ call_key, tool_id }) => ({ call_key, tool_id })));
    } finally {
      await fixture.session.close();
    }
  });

  it('reconstructs trusted input/grant/limits and rejects owner, cross-Run, and unknown-tool references without effects', async () => {
    const first = await fresh();
    const other = await fresh();
    const forged = await createHarnessSession(
      ctx.deps,
      {
        ...first.context,
        inputText: 'injected',
        allowlist: ['arbitrary_effect'],
        maxTokens: 999999,
      },
      async () => true,
      new AbortController().signal,
    );
    expect(startMessages(forged.start)[0]?.content).toBe(first.context.inputText);
    expect(forged.start.tools.map((tool) => tool.name)).not.toContain('arbitrary_effect');
    expect(forged.start.budget.max_tokens).toBe(8000);
    await expect(
      createHarnessSession(
        ctx.deps,
        { ...first.context, ownerId: other.actor.userId },
        async () => true,
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(ApplicationError);
    const reserved = idReply.parse(
      await other.frame(
        request('reserve', { call_key: 'harness/1', tool_id: 'list_tasks', args: {} }),
      ),
    );
    await expect(
      first.frame(
        request('invoke', {
          invocation_id: reserved.invocation_id,
          tool_id: 'list_tasks',
          args: {},
        }),
      ),
    ).rejects.toBeInstanceOf(ApplicationError);
    await expect(
      first.frame(
        request('reserve', { call_key: 'harness/1', tool_id: 'arbitrary_effect', args: {} }),
      ),
    ).rejects.toBeInstanceOf(ApplicationError);
    expect(
      (
        await ctx.database.pool.query('SELECT count(*)::int n FROM approvals WHERE owner_id=$1', [
          first.actor.userId,
        ])
      ).rows[0]?.n,
    ).toBe(0);
    await ctx.database.pool.query("UPDATE users SET status='disabled' WHERE id=$1", [
      first.actor.userId,
    ]);
    await expect(
      first.frame(request('answer', { delta: 'not authorized' })),
    ).rejects.toBeInstanceOf(ApplicationError);
    expect(await listRunEvents(ctx.database.pool, first.actor.userId, first.context.runId)).toEqual(
      [],
    );
  });

  it('freezes visible message references when a new Run is accepted, before execution or later backdated messages', async () => {
    const first = await fresh('accepted first answer');
    await acceptModelAnswer(first, 'accepted first answer');
    expect(
      await first.frame(
        request('finish_goal', {
          goal_result: doneGoal('accepted first answer'),
          usage: { iterations: 1, tokens: null },
        }),
      ),
    ).toEqual({ accepted: true });
    const second = await startConversationRun(
      ctx.deps,
      first.actor.userId,
      randomUUID(),
      {
        execution: 'harness',
        conversation_id: first.context.conversationId,
        raw_text: 'What did you just say?',
        idempotency_key: randomUUID(),
      },
      null,
    );
    if (!second.context?.userMessageId) throw new Error('second accepted user context missing');
    const lateId = randomUUID();
    await ctx.database.pool.query(
      `INSERT INTO messages(id,owner_id,conversation_id,role,content,created_at)
       VALUES ($1,$2,$3,'assistant','late visible content',now()-interval '1 day')`,
      [lateId, first.actor.userId, first.context.conversationId],
    );
    const session = await createHarnessSession(
      ctx.deps,
      second.context,
      async () => true,
      new AbortController().signal,
    );
    expect(startMessages(session.start).map(({ role, content }) => ({ role, content }))).toEqual([
      { role: 'user', content: first.context.inputText },
      { role: 'assistant', content: 'accepted first answer' },
      { role: 'user', content: second.context.inputText },
    ]);
    const snapshot = makeV4Snapshot(session.start);
    await session.call(request('snapshot', { context: snapshot }));
    const baseCtx = snapshot.context;
    const historyIds = baseCtx.manifest.message_ids;
    for (const tampered of [
      {
        ...snapshot,
        original_manifest: { message_ids: [] },
        context: { ...baseCtx, manifest: { message_ids: [] }, messages: [] },
      },
      {
        ...snapshot,
        original_manifest: { message_ids: [lateId, ...historyIds] },
        context: {
          ...baseCtx,
          manifest: { message_ids: [lateId, ...historyIds] },
          messages: [
            { message_id: lateId, role: 'assistant' as const, content: 'late visible content' },
            ...baseCtx.messages,
          ],
        },
      },
      {
        ...snapshot,
        original_manifest: { message_ids: [...historyIds].reverse() },
        context: {
          ...baseCtx,
          manifest: { message_ids: [...historyIds].reverse() },
          messages: [...baseCtx.messages].reverse(),
        },
      },
    ])
      await expect(
        session.call(
          request('snapshot', {
            context: tampered,
          }),
        ),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
  });

  it('resumes a bound Run with only its frozen input even after later visible turns', async () => {
    const fixture = await waiting();
    const laterText = 'A later turn must not join the old approval context.';
    await expect(
      startConversationRun(
        ctx.deps,
        fixture.actor.userId,
        randomUUID(),
        {
          execution: 'harness',
          conversation_id: fixture.context.conversationId,
          raw_text: laterText,
          idempotency_key: randomUUID(),
        },
        null,
      ),
    ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
    await ctx.database.pool.query(
      `INSERT INTO messages(id,owner_id,conversation_id,role,content)
       VALUES (gen_random_uuid(),$1,$2,'user',$3)`,
      [fixture.actor.userId, fixture.context.conversationId, laterText],
    );
    await confirmDocumentApproval(ctx.deps, fixture.actor.userId, fixture.approvalId, {
      presentation_hash: fixture.receipt.presentation_hash,
      seen_content: fixture.receipt.preview.body,
      idempotency_key: randomUUID(),
    });
    const resumed = await resume(fixture);
    if (!resumed.context) throw new Error('resumed context missing');
    const session = await createHarnessSession(
      ctx.deps,
      resumed.context,
      async () => true,
      new AbortController().signal,
    );
    expect(startMessages(session.start)).toEqual([
      {
        message_id: fixture.context.userMessageId,
        role: 'user',
        content: fixture.context.inputText,
      },
    ]);
    expect(session.start.snapshot?.original_manifest.message_ids).toEqual([]);
    expect(session.start.approval).toMatchObject({
      kind: 'document',
      approval_id: fixture.approvalId,
      status: 'approved',
      apply_invocation_id: null,
    });
    expect(session.start.observations.map((observation) => observation.invocation_id)).toEqual([
      fixture.readInvocationId,
      fixture.invocationId,
    ]);
  });

  it('rejects unresolved effects as done and atomically rolls back terminal message/checkpoint/attempt/Run on a real trigger failure', async () => {
    const fixture = await fresh();
    await fixture.frame(
      request('reserve', { call_key: 'harness/1', tool_id: 'list_tasks', args: {} }),
    );
    await expect(
      fixture.frame(request('finish', { outcome: 'done', usage: { iterations: 1, tokens: null } })),
    ).rejects.toBeInstanceOf(ApplicationError);
    await acceptModelAnswer(fixture, 'answer');
    expect(
      await fixture.frame(
        request('finish_goal', {
          goal_result: doneGoal('answer'),
          usage: { iterations: 1, tokens: null },
        }),
      ),
    ).toMatchObject({ accepted: false, code: 'INVALID_GOAL_RESULT' });
    const pendingRoot = await mkdtemp(join(tmpdir(), 'along-pending-doc-'));
    createdDirs.push(pendingRoot);
    await writeFile(join(pendingRoot, 'brief.txt'), 'Original brief.\n');
    const pendingActor = await seedSession(ctx.database.pool, {});
    await configureTestModel(ctx.database.pool, pendingActor.userId, 'authority-test-model');
    await configureWorkspaceRegistry([
      {
        workspace_id: 'pending-doc',
        label: 'Pending Doc',
        owner_id: pendingActor.userId,
        root: pendingRoot,
        readable_paths: ['brief.txt'],
        writable_paths: ['brief.txt'],
      },
    ]);
    const pendingStarted = await startConversationRun(
      ctx.deps,
      pendingActor.userId,
      randomUUID(),
      {
        conversation_id: await createFixtureConversation(ctx.database.pool, pendingActor.userId),
        execution: 'harness',
        workspace_ids: ['pending-doc'],
        raw_text: 'Replace Original with Updated.',
        idempotency_key: randomUUID(),
      },
      null,
    );
    if (!pendingStarted.context?.userMessageId) throw new Error('pending context missing');
    const pendingContext = {
      ...pendingStarted.context,
      userMessageId: pendingStarted.context.userMessageId,
    };
    const pendingSession = await createHarnessSession(
      ctx.deps,
      pendingContext,
      async () => true,
      new AbortController().signal,
    );
    const pendingFixture: Fixture = {
      actor: pendingActor,
      started: pendingStarted,
      context: pendingContext,
      events: [],
      session: pendingSession,
      frame: (op) => pendingSession.call(op),
    };
    const pendingReadArgs = { workspace_id: 'pending-doc', path: 'brief.txt' };
    const pendingRead = idReply.parse(
      await pendingFixture.frame(
        request('reserve', {
          call_key: 'harness/1',
          tool_id: 'workspace_read',
          args: pendingReadArgs,
        }),
      ),
    );
    await executeReadOnlyInvocation(
      ctx.database.pool,
      { ...pendingContext, workspaceGrant: pendingContext.workspaceGrants![0]! },
      { invocationId: pendingRead.invocation_id, toolId: 'workspace_read', args: pendingReadArgs },
      async () => ({
        status: 'ok',
        result: {
          ...(await readWorkspaceFile(
            pendingActor.userId,
            pendingContext.workspaceGrants![0]!,
            'brief.txt',
          )),
          workspace_id: 'pending-doc',
        },
      }),
    );
    await invoke(
      pendingFixture,
      'workspace_propose_replace',
      {
        read_invocation_id: pendingRead.invocation_id,
        change: { kind: 'literal', old_text: 'Original', new_text: 'Updated' },
      },
      'harness/2',
    );
    await expect(acceptModelAnswer(pendingFixture, 'answer')).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
    });
    await expect(
      pendingFixture.frame(
        request('finish_goal', {
          goal_result: doneGoal('answer'),
          usage: { iterations: 0, tokens: 0 },
        }),
      ),
    ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
    const clean = await fresh('accepted visible delta');
    await acceptModelAnswer(clean, 'accepted visible delta');
    const name = `terminal_fault_${clean.context.runId.replaceAll('-', '')}`;
    await ctx.database.pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'terminal fixture fault'; END $$;
      CREATE TRIGGER ${name} BEFORE INSERT ON run_checkpoints FOR EACH ROW
      WHEN (NEW.owner_id='${clean.actor.userId}'::uuid AND NEW.kind='thread.completed') EXECUTE FUNCTION ${name}()`);
    try {
      await expect(
        clean.frame(
          request('finish_goal', {
            goal_result: doneGoal('accepted visible delta'),
            usage: { iterations: 1, tokens: null },
          }),
        ),
      ).rejects.toBeDefined();
      const state = await ctx.database.pool.query(
        `SELECT r.status,a.status AS attempt_status,
        (SELECT count(*)::int FROM messages WHERE conversation_id=r.conversation_id AND role='assistant') AS messages,
        (SELECT count(*)::int FROM run_checkpoints WHERE attempt_id=a.id AND kind='thread.completed') AS terminals
        FROM agent_runs r JOIN run_attempts a ON a.run_id=r.id WHERE r.id=$1`,
        [clean.context.runId],
      );
      expect(state.rows).toEqual([
        { status: 'running', attempt_status: 'running', messages: 0, terminals: 0 },
      ]);
    } finally {
      await ctx.database.pool.query(
        `DROP TRIGGER ${name} ON run_checkpoints; DROP FUNCTION ${name}()`,
      );
    }
    expect(
      await clean.frame(
        request('finish_goal', {
          goal_result: doneGoal('accepted visible delta'),
          usage: { iterations: 1, tokens: null },
        }),
      ),
    ).toEqual({ accepted: true });
    expect(
      (
        await ctx.database.pool.query(
          "SELECT content FROM messages WHERE conversation_id=$1 AND role='assistant'",
          [clean.context.conversationId],
        )
      ).rows,
    ).toEqual([{ content: 'accepted visible delta' }]);
  });

  it('validates actual snapshot references/counters/monotone usage and filters internal snapshots from both event consumers', async () => {
    const fixture = await fresh('read result accepted');
    const invocation = await invoke(fixture);
    const unit = await readUnit(ctx.database.pool, fixture.context, invocation.invocationId);
    const snapshot = makeV4Snapshot(fixture.session.start, {
      tool_refs: [invocation.invocationId],
      next_call_no: 2,
      usage: { iterations: 0, tokens: 0 },
      waiting: null,
      native_state: {
        protected_messages: [],
        history_index: 0,
        units: [unit],
        hard_denied: '',
        closing_goal: false,
        pending_model: null,
      },
    });
    await fixture.frame(request('snapshot', { context: snapshot }));
    await expect(
      fixture.frame(
        request('snapshot', {
          context: { ...snapshot, tool_refs: [randomUUID()] },
        }),
      ),
    ).rejects.toThrow();
    for (const bad of [
      { ...snapshot, next_call_no: 1 },
      { ...snapshot, usage: { iterations: 1, tokens: 10 } },
      {
        ...snapshot,
        waiting: { invocation_id: invocation.invocationId, approval_id: randomUUID() },
      },
    ])
      await expect(fixture.frame(request('snapshot', { context: bad }))).rejects.toBeInstanceOf(
        ApplicationError,
      );
    await acceptModelAnswer(fixture, 'read result accepted');
    expect(
      (await listRunEvents(ctx.database.pool, fixture.actor.userId, fixture.context.runId)).map(
        (event) => event.type,
      ),
    ).toEqual(['message.delta']);
    expect(
      (
        await listConversationEvents(ctx.database.pool, {
          ownerId: fixture.actor.userId,
          conversationId: fixture.context.conversationId,
          afterSeq: null,
          limit: 100,
        })
      ).map((event) => event.type),
    ).toEqual(['message.delta']);
    const stored = await ctx.database.pool.query(
      'SELECT count(*)::int n FROM run_checkpoints WHERE attempt_id=$1 AND kind=$2',
      [fixture.context.attemptId, 'harness_snapshot'],
    );
    expect(stored.rows[0]?.n).toBe(1);
  });

  it('rejects historical snapshot v1 with 409 STATE_CONFLICT without rewriting history or exposing it as an event', async () => {
    const fixture = await legacyWaiting(undefined, DELEGATION_TOOL_IDS, true);
    const client = await ctx.database.pool.connect();
    try {
      await client.query('BEGIN');
      const locked = await lockRun(client, fixture.context, false);
      await expect(readSnapshot(client, locked.run, fixture.checkpointId)).rejects.toMatchObject({
        errorCode: 'STATE_CONFLICT',
        code: 400010,
      });
      await client.query('COMMIT');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    expect(
      await listRunEvents(ctx.database.pool, fixture.actor.userId, fixture.context.runId),
    ).toEqual([]);
    await rejectApproval({ pool: ctx.database.pool }, fixture.actor.userId, fixture.approvalId, {
      idempotency_key: randomUUID(),
    });
    const view = await getRunView(
      ctx.deps,
      fixture.actor.userId,
      fixture.context.conversationId,
      fixture.context.runId,
    );
    expect(view).toMatchObject({
      status: 'suspended_approval',
      can_resume: false,
      waiting: { checkpoint_id: fixture.checkpointId },
    });
    await expect(resume(fixture)).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
      code: 400010,
    });
  });

  it('persists suspension without completed, pending resume rejects, GET and same inbound key do not execute or allocate attempts', async () => {
    const fixture = await waiting();
    const view = await getRunView(
      ctx.deps,
      fixture.actor.userId,
      fixture.context.conversationId,
      fixture.context.runId,
    );
    expect(view).toMatchObject({
      status: 'suspended_approval',
      attempt_no: 1,
      can_resume: false,
      waiting: {
        checkpoint_id: fixture.checkpointId,
        invocation_id: fixture.invocationId,
        approval_id: fixture.approvalId,
        approval_kind: 'document',
      },
    });
    expect(fixture.events.map((event) => event.type)).toEqual(['approval_required']);
    const inbound = (
      await ctx.database.pool.query<{ idempotency_key: string }>(
        "SELECT idempotency_key FROM idempotency_keys WHERE scope='conversation_run' AND (payload->>'run_id')=$1::text",
        [fixture.context.runId],
      )
    ).rows[0]!;
    const replay = await startConversationRun(
      ctx.deps,
      fixture.actor.userId,
      randomUUID(),
      {
        conversation_id: fixture.context.conversationId,
        execution: 'harness',
        workspace_ids: [fixture.summary.workspace_id],
        raw_text: fixture.context.inputText,
        idempotency_key: inbound.idempotency_key,
      },
      null,
    );
    expect(replay.context).toBeNull();
    expect(replay.replay).toEqual(fixture.events);
    await expect(resume(fixture)).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
      details: { status: 'pending' },
    });
    await expect(
      getRunView(ctx.deps, randomUUID(), fixture.context.conversationId, fixture.context.runId),
    ).rejects.toBeInstanceOf(ApplicationError);
    await expect(
      resumeConversationRun(
        ctx.deps,
        fixture.actor.userId,
        fixture.context.conversationId,
        fixture.context.runId,
        randomUUID(),
        { checkpoint_id: randomUUID(), idempotency_key: randomUUID() },
      ),
    ).rejects.toBeInstanceOf(ApplicationError);
    const attempts = await ctx.database.pool.query(
      'SELECT count(*)::int n FROM run_attempts WHERE run_id=$1',
      [fixture.context.runId],
    );
    expect(attempts.rows[0]?.n).toBe(1);
  });

  for (const action of ['clear', 'delete'] as const) {
    it(`${action} revokes resume eligibility without changing historical model selection`, async () => {
      const fixture = await waiting();
      await confirmDocumentApproval(ctx.deps, fixture.actor.userId, fixture.approvalId, {
        presentation_hash: fixture.receipt.presentation_hash,
        seen_content: fixture.receipt.preview.body,
        idempotency_key: randomUUID(),
      });
      const binding = (
        await ctx.database.pool.query<{ provider_id: string; version_id: string }>(
          'SELECT provider_id, version_id FROM model_provider_run_bindings WHERE run_id=$1',
          [fixture.context.runId],
        )
      ).rows[0]!;
      // A read of eligibility must not require a valid ciphertext or encryption key.
      await ctx.database.pool.query(
        'UPDATE model_provider_versions SET credential_ciphertext=$1 WHERE id=$2',
        ['not-a-valid-ciphertext', binding.version_id],
      );
      const readView = () =>
        getRunView(
          ctx.deps,
          fixture.actor.userId,
          fixture.context.conversationId,
          fixture.context.runId,
        );
      const original = await readView();
      expect(original.can_resume).toBe(true);
      const client = await ctx.database.pool.connect();
      try {
        expect(await isRunSelectionUsable(client, randomUUID(), fixture.context.runId)).toBe(false);
        expect(await isRunSelectionUsable(client, fixture.actor.userId, randomUUID())).toBe(false);
      } finally {
        client.release();
      }
      // A new current version does not revoke the version frozen by the run.
      await updateProvider(ctx.database.pool, fixture.actor.userId, binding.provider_id, {
        name: 'Renamed',
      });
      expect((await readView()).can_resume).toBe(true);
      if (action === 'clear') {
        await updateProvider(ctx.database.pool, fixture.actor.userId, binding.provider_id, {
          credential: { action: 'clear' },
        });
      } else {
        await deleteProvider(ctx.database.pool, fixture.actor.userId, binding.provider_id);
      }
      const revoked = await readView();
      expect(revoked.can_resume).toBe(false);
      expect(revoked.model_selection).toEqual(original.model_selection);
      const history = await getConversationRuns(
        ctx.deps,
        fixture.actor.userId,
        fixture.context.conversationId,
        {},
      );
      expect(
        history.items.find((item) => item.run_id === fixture.context.runId)?.model_selection,
      ).toEqual(original.model_selection);
      await expect(resume(fixture)).rejects.toMatchObject({
        errorCode: 'STATE_CONFLICT',
        message: 'model credential revoked',
      });
      const attempts = await ctx.database.pool.query(
        'SELECT count(*)::int n FROM run_attempts WHERE run_id=$1',
        [fixture.context.runId],
      );
      expect(attempts.rows[0]?.n).toBe(1);
    });
  }

  it('approved document resumes once with original decision truth, retaining Run/invocation and rejecting old attempt; rejected cancels atomically', async () => {
    const approved = await waiting();
    await confirmDocumentApproval(ctx.deps, approved.actor.userId, approved.approvalId, {
      presentation_hash: approved.receipt.presentation_hash,
      seen_content: approved.receipt.preview.body,
      idempotency_key: randomUUID(),
    });
    const view = await getRunView(
      ctx.deps,
      approved.actor.userId,
      approved.context.conversationId,
      approved.context.runId,
    );
    expect(view.can_resume).toBe(true);
    const key = randomUUID();
    const resumed = await resume(approved, key);
    if (!resumed.context?.userMessageId) throw new Error('resume user context missing');
    const resumedContext = { ...resumed.context, userMessageId: resumed.context.userMessageId };
    const resumedEvents: ThreadEvent[] = [];
    const session = await createHarnessSession(
      ctx.deps,
      resumed.context,
      async (event) => {
        resumedEvents.push(event);
        return true;
      },
      new AbortController().signal,
    );
    expect(session.start.approval).toMatchObject({
      kind: 'document',
      approval_id: approved.approvalId,
      status: 'approved',
      apply_invocation_id: null,
    });
    expect(session.start.observations.map((o) => o.invocation_id)).toEqual([
      approved.readInvocationId,
      approved.invocationId,
    ]);
    expect(session.start.snapshot?.next_call_no).toBe(3);
    await expect(resume(approved, key)).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
      details: { status: 'running' },
    });
    await expect(resume(approved, randomUUID())).rejects.toBeInstanceOf(ApplicationError);
    await expect(
      createHarnessSession(
        ctx.deps,
        approved.context,
        async () => true,
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(ApplicationError);
    await expect(
      session.call(
        request('invoke', {
          invocation_id: approved.invocationId,
          tool_id: 'workspace_propose_replace',
          args: {},
        }),
      ),
    ).rejects.toBeInstanceOf(ApplicationError);
    await acceptModelAnswer(
      { session, context: resumedContext, frame: (frame) => session.call(frame) },
      'answer',
    );
    expect(
      await session.call(
        request('finish_goal', {
          goal_result: {
            status: 'blocked',
            outcomes: [
              { description: '文档已批准但尚未应用', status: 'blocked', receipt_refs: [] },
            ],
            clarification: null,
            answer: 'answer',
          },
          usage: { iterations: 1, tokens: null },
        }),
      ),
    ).toEqual({ accepted: true });
    const replay = await resume(approved, key);
    expect(replay.context).toBeNull();
    expect(replay.replay).toEqual(resumedEvents);
    expect(
      (
        await ctx.database.pool.query('SELECT count(*)::int n FROM run_attempts WHERE run_id=$1', [
          approved.context.runId,
        ])
      ).rows[0]?.n,
    ).toBe(2);
    expect(
      (
        await ctx.database.pool.query(
          'SELECT count(*)::int n FROM tool_invocations WHERE run_id=$1',
          [approved.context.runId],
        )
      ).rows[0]?.n,
    ).toBe(2);

    const rejected = await waiting();
    await rejectDocumentApproval(ctx.deps, rejected.actor.userId, rejected.approvalId, {
      idempotency_key: randomUUID(),
    });
    const rejectedView = await getRunView(
      ctx.deps,
      rejected.actor.userId,
      rejected.context.conversationId,
      rejected.context.runId,
    );
    expect(rejectedView).toMatchObject({ status: 'cancelled', attempt_no: 1, can_resume: false });
    await expect(resume(rejected)).rejects.toMatchObject({
      errorCode: 'STATE_CONFLICT',
      code: 400010,
    });
    expect(
      (
        await ctx.database.pool.query('SELECT count(*)::int n FROM run_attempts WHERE run_id=$1', [
          rejected.context.runId,
        ])
      ).rows[0]?.n,
    ).toBe(1);
  });

  for (const kind of ['failed', 'unknown'] as const) {
    it(`accepted ${kind} tool state cannot become a done Run or be retried in a new slot`, async () => {
      const fixture = await fresh();
      const reserved = await reserveInvocation(ctx.database.pool, fixture.context, {
        callKey: 'harness/1',
        toolId: 'list_tasks',
        args: {},
        executionKind: kind === 'unknown' ? 'non_transactional' : 'read_only',
      });
      const input = { invocationId: reserved.invocationId, toolId: 'list_tasks', args: {} };
      if (kind === 'unknown') {
        const outcome = await executeNonTransactionalInvocation(
          ctx.database.pool,
          fixture.context,
          input,
          {
            execute: async () => {
              throw new Error('lost effect response');
            },
          },
        );
        expect(outcome.status).toBe('unknown');
      } else {
        const outcome = await executeLocalInvocation(
          ctx.database.pool,
          fixture.context,
          input,
          async () => {
            throw new ToolExecutionError();
          },
        );
        expect(outcome.status).toBe('failed');
      }
      await expect(
        fixture.frame(
          request('finish', { outcome: 'done', usage: { iterations: 1, tokens: null } }),
        ),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
      await expect(
        fixture.frame(
          request('reserve', { call_key: 'harness/2', tool_id: 'list_tasks', args: {} }),
        ),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
      await expect(acceptModelAnswer(fixture, 'answer')).rejects.toMatchObject({
        errorCode: 'STATE_CONFLICT',
      });
      await expect(
        fixture.frame(
          request('finish_goal', {
            goal_result: doneGoal('answer'),
            usage: { iterations: 0, tokens: 0 },
          }),
        ),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
      expect(
        (
          await ctx.database.pool.query('SELECT status FROM agent_runs WHERE id=$1', [
            fixture.context.runId,
          ])
        ).rows[0]?.status,
      ).toBe('running');
      expect(
        (
          await ctx.database.pool.query(
            'SELECT count(*)::int n FROM tool_invocations WHERE run_id=$1',
            [fixture.context.runId],
          )
        ).rows[0]?.n,
      ).toBe(1);
    });
  }
});
