import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { configureTestModel, controlledModelDeps } from '../helpers/model-selection.js';
import { expect, it, spyOn } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withTransaction } from '../../src/db/transaction.js';
import { ApplicationError } from '../../src/platform/errors.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import type { HarnessServices } from '../../src/agent/execution/contracts.js';
import { cancelConversationRun, getRunView } from '../../src/agent/run/run-actions.js';
import {
  listRunEvents,
  listConversationEvents,
} from '../../src/features/conversations/run/checkpoints.js';
import { lockRun } from '../../src/features/conversations/run/repository.js';
import { confirmDocumentApproval } from '../../src/agent/run/approvals/document-decision.js';
import { seedAdmittedSession as seedSession } from './setup.js';
import { executeReadOnlyInvocation } from '../../src/agent/tools/invocations/invocations.js';
import * as gateway from '../../src/agent/tools/gateway.js';
import { appendEvent } from '../../src/features/conversations/run/run-state.js';
import { configureWorkspaceRegistry } from '../../src/features/workspaces/public.js';
import { freezeR3Context } from '../../src/features/conversations/compact/r3-context.js';
import { readWorkspaceFile } from '../../src/features/workspaces/read/files.js';
import {
  authoritySessions,
  createAuthoritySession,
  createHarnessSession,
  defineAuthoritySuite,
  doneGoal,
  idReply,
  makeV4Snapshot,
  probe,
  type Fixture,
} from './harness-authority-helpers.js';

defineAuthoritySuite(
  'harness durable authority lock races, cancel ordering, and concurrent resume',
  (ctx) => {
    const {
      createdDirs,
      modelDeps,
      fresh,
      request,
      beginModelAnswer,
      acceptModelAnswer,
      waiting,
      resume,
      blocked,
    } = ctx;

    it('tool commits before cancel through a real audit barrier; its approval survives while late native action is rejected', async () => {
      const root = await mkdtemp(join(tmpdir(), 'along-audit-barrier-'));
      createdDirs.push(root);
      await writeFile(join(root, 'brief.txt'), 'Original brief.\n');
      const actor = await seedSession(ctx.database.pool, {});
      await configureTestModel(ctx.database.pool, actor.userId, 'authority-test-model');
      await configureWorkspaceRegistry([
        {
          workspace_id: 'barrier-doc',
          label: 'Barrier Doc',
          owner_id: actor.userId,
          root,
          readable_paths: ['brief.txt'],
          writable_paths: ['brief.txt'],
        },
      ]);
      const started = await startConversationRun(
        ctx.deps,
        actor.userId,
        randomUUID(),
        {
          conversation_id: await createFixtureConversation(ctx.database.pool, actor.userId),
          execution: 'harness',
          workspace_ids: ['barrier-doc'],
          raw_text: 'Replace Original with Updated.',
          idempotency_key: randomUUID(),
        },
        null,
      );
      if (!started.context?.userMessageId) throw new Error('barrier context missing');
      const context = { ...started.context, userMessageId: started.context.userMessageId };
      const session = await createHarnessSession(
        ctx.deps,
        context,
        async () => true,
        new AbortController().signal,
      );
      const fixture: Fixture = {
        actor,
        started,
        context,
        events: [],
        session,
        frame: (op) => session.call(op),
      };
      const readArgs = { workspace_id: 'barrier-doc', path: 'brief.txt' };
      const read = idReply.parse(
        await fixture.frame(
          request('reserve', { call_key: 'harness/1', tool_id: 'workspace_read', args: readArgs }),
        ),
      );
      await executeReadOnlyInvocation(
        ctx.database.pool,
        { ...context, workspaceGrant: context.workspaceGrants![0]! },
        { invocationId: read.invocation_id, toolId: 'workspace_read', args: readArgs },
        async () => ({
          status: 'ok',
          result: {
            ...(await readWorkspaceFile(actor.userId, context.workspaceGrants![0]!, 'brief.txt')),
            workspace_id: 'barrier-doc',
          },
        }),
      );
      const args = {
        read_invocation_id: read.invocation_id,
        change: { kind: 'literal', old_text: 'Original', new_text: 'Updated' },
      };
      const reserved = idReply.parse(
        await fixture.frame(
          request('reserve', { call_key: 'harness/2', tool_id: 'workspace_propose_replace', args }),
        ),
      );
      const blocker = await ctx.database.pool.connect();
      const key = Number.parseInt(fixture.context.runId.slice(0, 7), 16);
      const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]!
        .pid;
      const name = `audit_barrier_${fixture.context.runId.replaceAll('-', '')}`;
      await blocker.query('SELECT pg_advisory_lock(46,$1)', [key]);
      await ctx.database.pool
        .query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(46,${key}); RETURN NEW; END $$;
      CREATE TRIGGER ${name} BEFORE UPDATE OF accepted_result ON tool_invocations FOR EACH ROW
      WHEN (NEW.owner_id='${fixture.actor.userId}'::uuid AND NEW.state='completed') EXECUTE FUNCTION ${name}()`);
      const releaseResponse = Promise.withResolvers<void>();
      const invokeTool = gateway.invokeTool;
      // The real tool commits first; its caller must not receive the response
      // until cancellation has committed, regardless of PostgreSQL lock scheduling.
      const invocation = spyOn(gateway, 'invokeTool').mockImplementation(async (...input) => {
        const outcome = await invokeTool(...input);
        if (input[2].invocationId === reserved.invocation_id) await releaseResponse.promise;
        return outcome;
      });
      try {
        const invoking = fixture.frame(
          request('invoke', {
            invocation_id: reserved.invocation_id,
            tool_id: 'workspace_propose_replace',
            args,
          }),
        );
        const rejected = invoking.then(
          () => null,
          (error: unknown) => error,
        );
        await blocked(ctx.database.pool, pid);
        const executing = (
          await ctx.database.pool.query<{ pid: number }>(
            'SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',
            [pid],
          )
        ).rows[0]!.pid;
        const cancelling = cancelConversationRun(
          ctx.deps,
          fixture.actor.userId,
          fixture.context.conversationId,
          fixture.context.runId,
          randomUUID(),
          { idempotency_key: randomUUID() },
        );
        await blocked(ctx.database.pool, executing);
        await blocker.query('SELECT pg_advisory_unlock(46,$1)', [key]);
        expect((await cancelling).status).toBe('cancelled');
        releaseResponse.resolve();
        expect(await rejected).toBeInstanceOf(ApplicationError);
        const facts = await ctx.database.pool.query(
          `SELECT i.state,i.outcome_kind,a.state AS approval_state
        FROM tool_invocations i JOIN document_approvals a ON a.id=i.approval_id WHERE i.invocation_id=$1`,
          [reserved.invocation_id],
        );
        expect(facts.rows).toEqual([
          { state: 'completed', outcome_kind: 'approval_pending', approval_state: 'pending' },
        ]);
        expect(
          (await listRunEvents(ctx.database.pool, fixture.actor.userId, fixture.context.runId)).map(
            (event) => event.type,
          ),
        ).toEqual(['thread.cancelled']);
      } finally {
        await blocker.query('SELECT pg_advisory_unlock(46,$1)', [key]);
        releaseResponse.resolve();
        invocation.mockRestore();
        blocker.release();
        await ctx.database.pool.query(
          `DROP TRIGGER ${name} ON tool_invocations; DROP FUNCTION ${name}()`,
        );
      }
    });

    it('cancel relocates to the latest attempt when resume wins the old-attempt lock', async () => {
      const fixture = await waiting();
      await confirmDocumentApproval(ctx.deps, fixture.actor.userId, fixture.approvalId, {
        presentation_hash: fixture.receipt.presentation_hash,
        seen_content: fixture.receipt.preview.body,
        idempotency_key: randomUUID(),
      });
      const blocker = await ctx.database.pool.connect();
      const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]!
        .pid;
      await blocker.query('BEGIN');
      try {
        await blocker.query('SELECT id FROM run_attempts WHERE id=$1 FOR UPDATE', [
          fixture.context.attemptId,
        ]);
        const resumed = resume(fixture);
        await blocked(ctx.database.pool, pid);
        const cancelled = cancelConversationRun(
          ctx.deps,
          fixture.actor.userId,
          fixture.context.conversationId,
          fixture.context.runId,
          randomUUID(),
          { idempotency_key: randomUUID() },
        );
        await blocked(ctx.database.pool, pid, 2);
        await blocker.query('COMMIT');
        const newAttempt = await resumed;
        const result = await cancelled;
        expect(result).toMatchObject({
          status: 'cancelled',
          attempt_no: 2,
          attempt_id: newAttempt.context?.attemptId,
        });
        expect(
          (
            await listRunEvents(ctx.database.pool, fixture.actor.userId, fixture.context.runId)
          ).filter((event) => event.type === 'thread.cancelled'),
        ).toHaveLength(1);
      } finally {
        await blocker.query('ROLLBACK');
        blocker.release();
      }
    });

    async function seedConcurrentSecondRun(first: Fixture, rawText: string) {
      const runId = randomUUID();
      const attemptId = randomUUID();
      const userMessageId = randomUUID();
      const r3Context = await withTransaction(ctx.database.pool, async (client) => {
        await client.query(
          `INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user',$4)`,
          [userMessageId, first.actor.userId, first.context.conversationId, rawText],
        );
        await client.query(
          `WITH next_run AS (
           INSERT INTO agent_runs(id,owner_id,conversation_id,agent_revision,mode,status,
             budget_max_iterations,budget_max_tokens,execution,tools_allowlist,frozen_context,input_message_id)
           SELECT $2,owner_id,conversation_id,agent_revision,mode,'running',
             budget_max_iterations,budget_max_tokens,execution,tools_allowlist,
             jsonb_set(frozen_context, '{trustedExecutionContext,input_message_id}', to_jsonb($3::text)),
             $3::uuid
           FROM agent_runs WHERE id=$1 RETURNING id,owner_id
         ) INSERT INTO run_attempts(id,owner_id,run_id,attempt_no,status)
           SELECT $4,owner_id,id,1,'running' FROM next_run`,
          [first.context.runId, runId, userMessageId, attemptId],
        );
        await client.query(
          `INSERT INTO run_context_policies(run_id,owner_id,policy,policy_hash)
         SELECT $2,owner_id,policy,policy_hash FROM run_context_policies WHERE run_id=$1`,
          [first.context.runId, runId],
        );
        await client.query(
          `INSERT INTO model_provider_run_bindings(run_id,owner_id,version_id,provider_id,provider_name,model_id)
         SELECT $2,owner_id,version_id,provider_id,provider_name,model_id
         FROM model_provider_run_bindings WHERE run_id=$1`,
          [first.context.runId, runId],
        );
        return freezeR3Context(client, {
          ownerId: first.actor.userId,
          conversationId: first.context.conversationId,
          runId,
          userMessageId,
        });
      });
      return {
        ...first.context,
        runId,
        attemptId,
        requestId: randomUUID(),
        userMessageId,
        inputText: rawText,
        r3Context,
        ...(first.context.trustedExecutionContext
          ? {
              trustedExecutionContext: {
                ...first.context.trustedExecutionContext,
                input_message_id: userMessageId,
              },
            }
          : {}),
      };
    }

    it('two terminal writers finish after both assistant inserts hold conversation foreign-key locks', async () => {
      const first = await fresh('first assistant');
      const secondContext = await seedConcurrentSecondRun(first, 'second terminal writer');
      const second = { context: secondContext };
      const secondSession = await createHarnessSession(
        modelDeps('second assistant'),
        second.context,
        async () => true,
        new AbortController().signal,
      );
      await acceptModelAnswer(first, 'first assistant');
      await acceptModelAnswer(
        {
          session: secondSession,
          context: secondContext,
          frame: (frame) => secondSession.call(frame),
        },
        'second assistant',
      );
      const blocker = await ctx.database.pool.connect();
      const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]!
        .pid;
      const key = Math.floor(Math.random() * 1_000_000_000);
      const name = `z_terminal_barrier_${first.context.runId.replaceAll('-', '')}`;
      // AFTER INSERT runs after the immediate RI constraint trigger: both real
      // assistant inserts have acquired their conversation FK KEY SHARE locks.
      await blocker.query('SELECT pg_advisory_lock(46,$1)', [key]);
      await ctx.database.pool
        .query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock_shared(46,${key}); RETURN NEW; END $$;
      CREATE TRIGGER ${name} AFTER INSERT ON messages FOR EACH ROW
      WHEN (NEW.conversation_id='${first.context.conversationId}'::uuid AND NEW.role='assistant')
      EXECUTE FUNCTION ${name}()`);
      let terminals: Promise<PromiseSettledResult<unknown>[]> | undefined;
      try {
        terminals = Promise.allSettled([
          first.frame(
            request('finish_goal', {
              goal_result: doneGoal('first assistant'),
              usage: { iterations: 1, tokens: null },
            }),
          ),
          secondSession.call(
            request('finish_goal', {
              goal_result: doneGoal('second assistant'),
              usage: { iterations: 1, tokens: null },
            }),
          ),
        ]);
        await blocked(ctx.database.pool, pid, 2);
        await blocker.query('SELECT pg_advisory_unlock(46,$1)', [key]);
        const results = await terminals;
        expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
        for (const runId of [first.context.runId, second.context.runId]) {
          const events = await listRunEvents(ctx.database.pool, first.actor.userId, runId);
          expect(events.map((event) => event.type)).toEqual(['message.delta', 'thread.completed']);
          expect(
            (await getRunView(ctx.deps, first.actor.userId, first.context.conversationId, runId))
              .status,
          ).toBe('done');
        }
        expect(
          (
            await ctx.database.pool.query(
              `SELECT content FROM messages WHERE conversation_id=$1 AND role='assistant' ORDER BY content`,
              [first.context.conversationId],
            )
          ).rows,
        ).toEqual([{ content: 'first assistant' }, { content: 'second assistant' }]);
      } finally {
        await blocker.query('SELECT pg_advisory_unlock(46,$1)', [key]);
        await terminals;
        blocker.release();
        await ctx.database.pool.query(`DROP TRIGGER ${name} ON messages; DROP FUNCTION ${name}()`);
      }
    });

    it('cancel between native answer deltas persists only accepted bounded batch and prevents all later effects', async () => {
      const previousMaxBytes = process.env.ALONG_DELTA_BATCH_MAX_BYTES;
      process.env.ALONG_DELTA_BATCH_MAX_BYTES = '2048';
      try {
        const fixture = await fresh();
        const session = await createHarnessSession(
          modelDeps('a'.repeat(4000)),
          fixture.context,
          async (event) => {
            if (event.type === 'message.delta')
              await cancelConversationRun(
                ctx.deps,
                fixture.actor.userId,
                fixture.context.conversationId,
                fixture.context.runId,
                randomUUID(),
                { idempotency_key: randomUUID() },
              );
            return true;
          },
          new AbortController().signal,
        );
        // Production bounded batching splits the 4000-byte chunk into a 2048-byte first batch
        // and a remaining 1952-byte batch; cancellation after batch 1 must block batch 2 and all effects.
        const firstBatch = 'a'.repeat(2048);
        const modelRef = await beginModelAnswer(session, fixture.context, firstBatch);
        expect(await session.call(request('answer', { delta: firstBatch }))).toEqual({
          accepted: true,
        });
        await expect(
          session.call(request('model_next', { model_ref: modelRef })),
        ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
        await expect(session.call(request('answer', { delta: 'a' }))).rejects.toMatchObject({
          errorCode: 'STATE_CONFLICT',
        });
        await expect(
          session.call(
            request('finish', { outcome: 'done', usage: { iterations: 1, tokens: null } }),
          ),
        ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
        await expect(
          session.call(
            request('reserve', { call_key: 'harness/1', tool_id: 'list_tasks', args: {} }),
          ),
        ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
        const events = await listRunEvents(
          ctx.database.pool,
          fixture.actor.userId,
          fixture.context.runId,
        );
        expect(events.map((event) => event.type)).toEqual(['message.delta', 'thread.cancelled']);
        expect(events[0]).toMatchObject({ payload: { delta: firstBatch } });
        expect(
          (
            await ctx.database.pool.query(
              `SELECT content FROM messages WHERE conversation_id=$1 AND role='assistant'`,
              [fixture.context.conversationId],
            )
          ).rows,
        ).toEqual([{ content: '处理中途中断，未完成剩余操作。' }]);
        expect(
          (
            await ctx.database.pool.query(
              'SELECT count(*)::int n FROM tool_invocations WHERE run_id=$1',
              [fixture.context.runId],
            )
          ).rows[0]?.n,
        ).toBe(0);
      } finally {
        if (previousMaxBytes === undefined) delete process.env.ALONG_DELTA_BATCH_MAX_BYTES;
        else process.env.ALONG_DELTA_BATCH_MAX_BYTES = previousMaxBytes;
      }
    });

    it('conversation cursor assignment cannot overtake an uncommitted earlier event', async () => {
      const first = await fresh();
      const second = { context: await seedConcurrentSecondRun(first, 'second') };
      const session = await createHarnessSession(
        modelDeps('second'),
        second.context,
        async () => true,
        new AbortController().signal,
      );
      const modelRef = await beginModelAnswer(session, second.context, 'second');
      const client = await ctx.database.pool.connect();
      const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]!.pid;
      await client.query('BEGIN');
      try {
        await lockRun(client, first.context);
        const earlier = await appendEvent(client, first.context, 'message.delta', {
          conversation_id: first.context.conversationId,
          run_id: first.context.runId,
          delta: 'first',
        });
        const later = session.call(request('answer', { delta: 'second' }));
        await blocked(ctx.database.pool, pid);
        const before = await listConversationEvents(ctx.database.pool, {
          ownerId: first.actor.userId,
          conversationId: first.context.conversationId,
          afterSeq: null,
          limit: 100,
        });
        expect(before).toEqual([]);
        await client.query('COMMIT');
        await later;
        expect(await session.call(request('model_next', { model_ref: modelRef }))).toMatchObject({
          type: 'complete',
        });
        const after = await listConversationEvents(ctx.database.pool, {
          ownerId: first.actor.userId,
          conversationId: first.context.conversationId,
          afterSeq: earlier.seq,
          limit: 100,
        });
        expect(after).toHaveLength(1);
        expect(after[0]).toMatchObject({ type: 'message.delta', payload: { delta: 'second' } });
        expect(after[0]!.seq).toBeGreaterThan(earlier.seq);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    });

    it('cancel wins real attempt-lock races against reserve, snapshot and finish; no effect and one cancelled event', async () => {
      const fixture = await fresh();
      // Each concurrent action needs its own permit before the attempt lock is held.
      const reserveSession = authoritySessions.get(fixture.session)!;
      const finishSession = await createAuthoritySession(
        ctx.deps,
        fixture.context,
        async () => true,
        new AbortController().signal,
      );
      await probe(reserveSession);
      await probe(finishSession);
      const blocker = await ctx.database.pool.connect();
      const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]!
        .pid;
      await blocker.query('BEGIN');
      try {
        await blocker.query('SELECT id FROM run_attempts WHERE id=$1 FOR UPDATE', [
          fixture.context.attemptId,
        ]);
        const key = randomUUID();
        const cancelled = cancelConversationRun(
          ctx.deps,
          fixture.actor.userId,
          fixture.context.conversationId,
          fixture.context.runId,
          randomUUID(),
          { idempotency_key: key },
        );
        await blocked(ctx.database.pool, pid);
        const reserve = reserveSession.operations.reserveTool({
          call_key: 'harness/1',
          tool_id: 'list_tasks',
          args: {},
        });
        const finishing = finishSession.operations.finish({
          outcome: 'failed',
          usage: { iterations: 0, tokens: null },
        });
        const snapshotting = fixture.frame(
          request('snapshot', {
            context: makeV4Snapshot(fixture.session.start),
          }),
        );
        const actions = Promise.allSettled([reserve, finishing, snapshotting]);
        await blocked(ctx.database.pool, pid, 4);
        await blocker.query('COMMIT');
        expect((await cancelled).status).toBe('cancelled');
        for (const action of await actions) {
          expect(action).toMatchObject({
            status: 'rejected',
            reason: { errorCode: 'STATE_CONFLICT' },
          });
        }
        await cancelConversationRun(
          ctx.deps,
          fixture.actor.userId,
          fixture.context.conversationId,
          fixture.context.runId,
          randomUUID(),
          { idempotency_key: key },
        );
        await expect(
          fixture.frame(
            request('snapshot', {
              context: makeV4Snapshot(fixture.session.start),
            }),
          ),
        ).rejects.toBeInstanceOf(ApplicationError);
        await expect(
          fixture.frame(
            request('finish', { outcome: 'failed', usage: { iterations: 0, tokens: null } }),
          ),
        ).rejects.toBeInstanceOf(ApplicationError);
        expect(
          (await listRunEvents(ctx.database.pool, fixture.actor.userId, fixture.context.runId)).map(
            (event) => event.type,
          ),
        ).toEqual(['thread.cancelled']);
        expect(
          (
            await ctx.database.pool.query(
              'SELECT count(*)::int n FROM tool_invocations WHERE run_id=$1',
              [fixture.context.runId],
            )
          ).rows[0]?.n,
        ).toBe(0);
      } finally {
        await blocker.query('ROLLBACK');
        blocker.release();
      }
    });

    it('model pulls stay correlated and output is accepted once only after native answer', async () => {
      const fixture = await fresh();
      const model = request('model', {
        messages: [{ role: 'user', content: fixture.context.inputText }],
        remaining_tokens: 8000,
        max_output_tokens: 512,
      });
      try {
        expect(await fixture.frame(model)).toEqual({ type: 'delta', delta: 'answer' });
        expect(
          await listRunEvents(ctx.database.pool, fixture.actor.userId, fixture.context.runId),
        ).toEqual([]);
        await expect(
          fixture.frame(request('model_next', { model_ref: 'wrong-model' })),
        ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
        await expect(
          fixture.frame(request('model_next', { model_ref: model.model_ref })),
        ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
        await expect(
          fixture.frame(request('answer', { delta: 'invented text' })),
        ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
        await expect(
          authoritySessions.get(fixture.session)!.operations.startModel(
            {
              model_ref: randomUUID(),
              messages: [{ role: 'user', content: 'second model' }],
              remaining_tokens: 8000,
              max_output_tokens: 512,
            },
            () => undefined,
          ),
        ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
        expect(await fixture.frame(request('answer', { delta: 'answer' }))).toEqual({
          accepted: true,
        });
        expect(
          await fixture.frame(request('model_next', { model_ref: model.model_ref })),
        ).toMatchObject({ type: 'complete', reply: { message: { content: 'answer' } } });
        await expect(
          fixture.frame(request('model_next', { model_ref: model.model_ref })),
        ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
        await expect(fixture.frame(request('answer', { delta: 'answer' }))).rejects.toMatchObject({
          errorCode: 'STATE_CONFLICT',
        });
        const events = await listRunEvents(
          ctx.database.pool,
          fixture.actor.userId,
          fixture.context.runId,
        );
        expect(events.filter((event) => event.type === 'message.delta')).toHaveLength(1);
      } finally {
        await fixture.session.close();
      }
    });

    it('model waiting holds no database locks and its late response cannot authorize output after durable cancel', async () => {
      const fixture = await fresh();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const modelDeps = controlledModelDeps({
        ...ctx.deps,
        harness: {
          ...ctx.deps.harness!,
          model: async function* () {
            entered.resolve();
            await release.promise;
            yield {
              type: 'complete',
              reply: { message: { content: 'late model answer', tool_calls: [] }, usage: null },
            };
          },
        } satisfies HarnessServices,
      });
      const session = await createHarnessSession(
        modelDeps,
        fixture.context,
        async () => true,
        new AbortController().signal,
      );
      const response = session.call(
        request('model', {
          messages: [{ role: 'user', content: fixture.context.inputText }],
          remaining_tokens: 8000,
          max_output_tokens: 512,
        }),
      );
      await entered.promise;
      try {
        const cancelled = await cancelConversationRun(
          modelDeps,
          fixture.actor.userId,
          fixture.context.conversationId,
          fixture.context.runId,
          randomUUID(),
          { idempotency_key: randomUUID() },
        );
        expect(cancelled.status).toBe('cancelled');
      } finally {
        release.resolve();
      }
      await expect(response).rejects.toBeInstanceOf(ApplicationError);
      expect(
        (await listRunEvents(ctx.database.pool, fixture.actor.userId, fixture.context.runId)).map(
          (event) => event.type,
        ),
      ).toEqual(['thread.cancelled']);
    });

    it('two concurrent resume keys behind a real lock allocate only one attempt for the waiting point', async () => {
      const fixture = await waiting();
      await confirmDocumentApproval(ctx.deps, fixture.actor.userId, fixture.approvalId, {
        presentation_hash: fixture.receipt.presentation_hash,
        seen_content: fixture.receipt.preview.body,
        idempotency_key: randomUUID(),
      });
      const client = await ctx.database.pool.connect();
      const pid = (await client.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]!.pid;
      await client.query('BEGIN');
      try {
        await client.query('SELECT id FROM run_attempts WHERE id=$1 FOR UPDATE', [
          fixture.context.attemptId,
        ]);
        const requests = Promise.allSettled([resume(fixture), resume(fixture)]);
        await blocked(ctx.database.pool, pid, 2);
        await client.query('COMMIT');
        const results = await requests;
        expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
        const rejected = results.find((result) => result.status === 'rejected');
        expect(rejected?.status === 'rejected' ? rejected.reason : null).toMatchObject({
          errorCode: 'STATE_CONFLICT',
        });
        expect(
          (
            await ctx.database.pool.query(
              'SELECT count(*)::int n FROM run_attempts WHERE run_id=$1',
              [fixture.context.runId],
            )
          ).rows[0]?.n,
        ).toBe(2);
        expect(
          (
            await ctx.database.pool.query(
              "SELECT count(*)::int n FROM idempotency_keys WHERE scope='harness_resume' AND (payload->>'checkpoint_id')=$1::text",
              [fixture.checkpointId],
            )
          ).rows[0]?.n,
        ).toBe(1);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    });
  },
);
