import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { expectApplicationRejection } from '../helpers/application-error.js';
import { configureTestModel, controlledModelDeps } from '../helpers/model-selection.js';
import { expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { readRunContextPolicy } from '../../src/features/conversations/public.js';
import type { ConversationDeps, HarnessServices } from '../../src/agent/execution/contracts.js';
import {
  cancelConversationRun,
  getRunView,
  inspectReleaseWaiting,
  resumeConversationRun,
} from '../../src/agent/run/run-actions.js';
import { stopReleaseWaiting } from '../../src/agent/run/maintenance/release-stop.js';
import { listRunEvents } from '../../src/features/conversations/run/checkpoints.js';
import { rejectApproval } from '../../src/features/approvals/reminder/confirm.js';
import { confirmDocumentApproval } from '../../src/agent/run/approvals/document-decision.js';
import { readDocumentApprovalDetail } from '../../src/features/approvals/document/document-service.js';
import { readRunDocumentEvidence } from '../../src/agent/tools/evidence/run-evidence.js';
import { seedAdmittedSession as seedSession } from './setup.js';
import {
  configureWorkspaceRegistry,
  getWorkspaceGrant,
} from '../../src/features/workspaces/public.js';
import { assertToolRunBinding } from '../../src/features/conversations/run/tool-binding.js';
import { DELEGATION_TOOL_IDS } from '../../src/agent/tools/contracts.js';
import {
  checkpointReply,
  createHarnessSession,
  defineAuthoritySuite,
  doneGoal,
} from './harness-authority-helpers.js';

defineAuthoritySuite(
  'harness durable authority workspace revocation, budget accounting, and historical waits',
  (ctx) => {
    const {
      fresh,
      request,
      waiting,
      legacyWaiting,
      scriptedModel,
      workspaceWaiting,
      revokeWorkspace,
      resume,
    } = ctx;

    for (const mode of ['removed', 'changed'] as const) {
      it(`retains frozen workspace Run history after registry ${mode}`, async () => {
        const f = await workspaceWaiting();
        try {
          await confirmDocumentApproval(ctx.deps, f.actor.userId, f.receipt.approval_id, {
            presentation_hash: f.receipt.presentation_hash,
            seen_content: f.receipt.preview.body,
            idempotency_key: randomUUID(),
          });
          expect(
            await getRunView(ctx.deps, f.actor.userId, f.context.conversationId, f.context.runId),
          ).toMatchObject({ can_resume: true, workspaces: [f.summary] });
          await revokeWorkspace(f, mode);
          const view = await getRunView(
            ctx.deps,
            f.actor.userId,
            f.context.conversationId,
            f.context.runId,
          );
          expect(view).toMatchObject({
            status: 'suspended_approval',
            workspaces: [f.summary],
            can_resume: false,
            waiting: { approval_id: f.receipt.approval_id, approval_kind: 'document' },
          });
          expect(JSON.stringify(view)).not.toContain(f.root);
          expect(JSON.stringify(view)).not.toContain('registration_digest');
          await expectApplicationRejection(
            createHarnessSession(
              ctx.deps,
              f.context,
              async () => true,
              new AbortController().signal,
            ),
            { status: 409 },
          );
          await expectApplicationRejection(
            f.session.call(
              request('reserve', {
                call_key: 'harness/3',
                tool_id: 'workspace_read',
                args: { path: 'brief.txt' },
              }),
            ),
            { status: 409 },
          );
          await expectApplicationRejection(
            resumeConversationRun(
              ctx.deps,
              f.actor.userId,
              f.context.conversationId,
              f.context.runId,
              randomUUID(),
              { checkpoint_id: f.checkpoint.checkpoint_ref, idempotency_key: randomUUID() },
            ),
            { status: 403 },
          );
          expect(
            (
              await ctx.database.pool.query(
                'SELECT count(*)::int n FROM run_attempts WHERE run_id=$1',
                [f.context.runId],
              )
            ).rows[0]?.n,
          ).toBe(1);
          expect(
            (
              await ctx.database.pool.query(
                'SELECT count(*)::int n FROM harness_resumes WHERE run_id=$1',
                [f.context.runId],
              )
            ).rows[0]?.n,
          ).toBe(0);
          expect(
            (
              await ctx.database.pool.query(
                'SELECT count(*)::int n FROM tool_invocations WHERE run_id=$1',
                [f.context.runId],
              )
            ).rows[0]?.n,
          ).toBe(2);
        } finally {
          await configureWorkspaceRegistry([]);
          await rm(f.root, { recursive: true, force: true });
        }
      });
      it(`persists cancellation and its receipt after workspace registry ${mode}`, async () => {
        const f = await workspaceWaiting();
        try {
          await revokeWorkspace(f, mode);
          const key = randomUUID();
          const cancel = () =>
            cancelConversationRun(
              ctx.deps,
              f.actor.userId,
              f.context.conversationId,
              f.context.runId,
              randomUUID(),
              { idempotency_key: key },
            );
          expect(await cancel()).toMatchObject({
            status: 'cancelled',
            workspaces: [f.summary],
            waiting: null,
          });
          expect(await cancel()).toMatchObject({ status: 'cancelled', workspaces: [f.summary] });
          expect(
            (
              await ctx.database.pool.query(
                'SELECT status,waiting_checkpoint_id FROM agent_runs WHERE id=$1',
                [f.context.runId],
              )
            ).rows[0],
          ).toEqual({ status: 'cancelled', waiting_checkpoint_id: null });
          expect(
            (
              await ctx.database.pool.query(
                'SELECT count(*)::int n FROM harness_cancellations WHERE run_id=$1 AND idempotency_key=$2',
                [f.context.runId, key],
              )
            ).rows[0]?.n,
          ).toBe(1);
          const events = await listRunEvents(ctx.database.pool, f.actor.userId, f.context.runId);
          expect(events.filter((event) => event.type === 'thread.cancelled')).toHaveLength(1);
          await expectApplicationRejection(
            resumeConversationRun(
              ctx.deps,
              f.actor.userId,
              f.context.conversationId,
              f.context.runId,
              randomUUID(),
              { checkpoint_id: f.checkpoint.checkpoint_ref, idempotency_key: randomUUID() },
            ),
            { status: 409 },
          );
        } finally {
          await configureWorkspaceRegistry([]);
          await rm(f.root, { recursive: true, force: true });
        }
      });
      it(`reads frozen document detail but denies new authorization after registry ${mode}`, async () => {
        const f = await workspaceWaiting();
        try {
          await revokeWorkspace(f, mode);
          const client = await ctx.database.pool.connect();
          try {
            expect(
              await readDocumentApprovalDetail(
                client,
                f.actor.userId,
                f.receipt.approval_id,
                readRunDocumentEvidence,
              ),
            ).toMatchObject({ ...f.receipt, state: 'pending', effect: { status: 'not_started' } });
            const outsider = await seedSession(ctx.database.pool, {});
            await expectApplicationRejection(
              readDocumentApprovalDetail(
                client,
                outsider.userId,
                f.receipt.approval_id,
                readRunDocumentEvidence,
              ),
              { status: 403 },
            );
          } finally {
            client.release();
          }
          await expectApplicationRejection(
            confirmDocumentApproval(ctx.deps, f.actor.userId, f.receipt.approval_id, {
              presentation_hash: f.receipt.presentation_hash,
              seen_content: f.receipt.preview.body,
              idempotency_key: randomUUID(),
            }),
            { status: 403 },
          );
          expect(
            (
              await ctx.database.pool.query(
                'SELECT state,apply_invocation_id FROM document_approvals WHERE id=$1',
                [f.receipt.approval_id],
              )
            ).rows[0],
          ).toEqual({ state: 'pending', apply_invocation_id: null });
        } finally {
          await configureWorkspaceRegistry([]);
          await rm(f.root, { recursive: true, force: true });
        }
      });
    }
    it('binds delegated invocation grants to the complete frozen collection and current registration', async () => {
      const directory = await mkdtemp(join(tmpdir(), 'along-delegated-scope-'));
      const roots = await Promise.all(
        ['first-', 'second-', 'later-'].map((prefix) => mkdtemp(join(directory, prefix))),
      );
      const actor = await seedSession(ctx.database.pool, {});
      await configureTestModel(ctx.database.pool, actor.userId, 'authority-test-model');
      const registrations = roots.map((root, index) => ({
        workspace_id: ['first', 'second', 'later'][index]!,
        label: `Workspace ${index}`,
        owner_id: actor.userId,
        root,
        readable_paths: ['brief.txt'],
        writable_paths: ['brief.txt'],
      }));
      try {
        await configureWorkspaceRegistry(registrations.slice(0, 2));
        const started = await startConversationRun(
          ctx.deps,
          actor.userId,
          randomUUID(),
          {
            conversation_id: await createFixtureConversation(ctx.database.pool, actor.userId),
            execution: 'harness',
            authorization_revision: 'delegation/1',
            raw_text: 'Read my documents.',
            idempotency_key: randomUUID(),
          },
          null,
        );
        const context = started.context!;
        const first = getWorkspaceGrant(actor.userId, 'first');
        const second = getWorkspaceGrant(actor.userId, 'second');
        expect(context.workspaceGrants).toEqual([first, second]);
        const session = await createHarnessSession(
          ctx.deps,
          context,
          async () => true,
          new AbortController().signal,
        );
        expect(session.start.tools.map((tool) => tool.name)).toContain('workspace_read');
        expect(session.start.tools.map((tool) => tool.name)).toContain('workspace_replace');
        expect(
          session.start.trusted_context?.workspaces.map((workspace) => workspace.workspace_id),
        ).toEqual(['first', 'second']);
        expect(JSON.stringify(session.start)).not.toContain(directory);
        await session.close();
        await configureWorkspaceRegistry(registrations);
        const later = getWorkspaceGrant(actor.userId, 'later');
        const client = await ctx.database.pool.connect();
        try {
          await assertToolRunBinding(client, { ...context, workspaceGrant: first });
          await assertToolRunBinding(client, { ...context, workspaceGrant: second });
          await expectApplicationRejection(
            assertToolRunBinding(client, { ...context, workspaceGrant: later }),
            { status: 403 },
          );
          await expectApplicationRejection(
            assertToolRunBinding(client, { ...context, workspaceGrants: [first] }),
            { status: 403 },
          );
          await expectApplicationRejection(
            assertToolRunBinding(client, {
              ...context,
              workspaceGrant: { ...first, registration_digest: second.registration_digest },
            }),
            { status: 403 },
          );
          await configureWorkspaceRegistry(registrations.slice(1));
          await expect(
            assertToolRunBinding(client, { ...context, workspaceGrant: first }),
          ).rejects.toThrow();
          await assertToolRunBinding(client, { ...context, workspaceGrant: second });
          await assertToolRunBinding(client, context);
        } finally {
          client.release();
        }
      } finally {
        await configureWorkspaceRegistry([]);
        await rm(directory, { recursive: true, force: true });
      }
    });
    it('rejects an aggregate model frame above 1 MiB before contacting the provider or reserving a tool', async () => {
      const fixture = await fresh();
      let modelCalls = 0;
      const session = await createHarnessSession(
        controlledModelDeps({
          ...ctx.deps,
          harness: {
            ...ctx.deps.harness!,
            model: async function* () {
              modelCalls++;
              yield {
                type: 'complete',
                reply: { message: { content: 'unexpected', tool_calls: [] }, usage: null },
              };
            },
          } satisfies HarnessServices,
        }),
        fixture.context,
        async () => true,
        new AbortController().signal,
      );
      await expectApplicationRejection(
        session.call(
          request('model', {
            messages: [{ role: 'user', content: 'x'.repeat(1024 * 1024) }],
            remaining_tokens: fixture.context.maxTokens,
            max_output_tokens: 512,
          }),
        ),
        { errorCode: 'HARNESS_CONTEXT_LIMIT', status: 422 },
      );
      expect(modelCalls).toBe(0);
      expect(
        (
          await ctx.database.pool.query(
            'SELECT count(*)::int n FROM tool_invocations WHERE run_id=$1',
            [fixture.context.runId],
          )
        ).rows[0]?.n,
      ).toBe(0);
    });
    it('uses accepted provider totals instead of a native frame balance and stops when the real budget is exhausted', async () => {
      const fixture = await scriptedModel([
        {
          type: 'complete',
          reply: { message: { content: 'first', tool_calls: [] }, usage: { total_tokens: 100 } },
        },
        {
          type: 'complete',
          reply: { message: { content: 'second', tool_calls: [] }, usage: { total_tokens: 7900 } },
        },
      ]);
      await expect(fixture.session.call(fixture.frame(8000))).resolves.toMatchObject({
        type: 'complete',
      });
      for (const type of ['model', 'measure_context'] as const) {
        await expect(fixture.session.call(fixture.frame(8000, type))).rejects.toMatchObject({
          errorCode: 'STATE_CONFLICT',
        });
        await expect(fixture.session.call(fixture.frame(null, type))).rejects.toMatchObject({
          errorCode: 'STATE_CONFLICT',
        });
      }
      expect(fixture.calls()).toBe(1);
      await expect(fixture.session.call(fixture.frame(7900))).resolves.toMatchObject({
        type: 'complete',
      });
      await expect(fixture.session.call(fixture.frame(0))).rejects.toMatchObject({
        errorCode: 'BUDGET_EXCEEDED',
      });
      expect(fixture.calls()).toBe(2);
      await fixture.session.call(
        request('finish', {
          outcome: 'failed',
          usage: { iterations: 2, tokens: 8000 },
          error: { code: 'BUDGET_EXCEEDED', message: 'budget exhausted' },
        }),
      );
      expect(fixture.events.at(-1)).toMatchObject({
        type: 'thread.failed',
        payload: { error: { code: 'BUDGET_EXCEEDED' } },
      });
    });

    it('a missing later usage makes a known cumulative total unknown and it never becomes a fresh balance', async () => {
      const fixture = await scriptedModel([
        {
          type: 'complete',
          reply: { message: { content: 'known', tool_calls: [] }, usage: { total_tokens: 100 } },
        },
        {
          type: 'complete',
          reply: { message: { content: 'unknown', tool_calls: [] }, usage: null },
        },
        {
          type: 'complete',
          reply: {
            message: { content: 'known step only', tool_calls: [] },
            usage: { total_tokens: 20 },
          },
        },
      ]);
      await fixture.session.call(fixture.frame(8000));
      await fixture.session.call(request('snapshot', { context: fixture.snapshot(1, 100) }));
      await fixture.session.call(fixture.frame(7900));
      const unknown = checkpointReply.parse(
        await fixture.session.call(request('snapshot', { context: fixture.snapshot(2, null) })),
      );
      expect(
        (
          await ctx.database.pool.query('SELECT payload FROM run_checkpoints WHERE id=$1', [
            unknown.checkpoint_ref,
          ])
        ).rows[0]?.payload.usage,
      ).toEqual({ iterations: 2, tokens: null });
      for (const type of ['model', 'measure_context'] as const) {
        await expect(fixture.session.call(fixture.frame(7900, type))).rejects.toMatchObject({
          errorCode: 'STATE_CONFLICT',
        });
        await expect(fixture.session.call(fixture.frame(8000, type))).rejects.toMatchObject({
          errorCode: 'STATE_CONFLICT',
        });
      }
      await fixture.session.call(fixture.frame(null));
      await expect(
        fixture.session.call(request('snapshot', { context: fixture.snapshot(3, 120) })),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
      await expect(
        fixture.session.call(
          request('finish_goal', {
            goal_result: doneGoal('known step only'),
            usage: { iterations: 3, tokens: 120 },
          }),
        ),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
      expect(
        await fixture.session.call(
          request('finish_goal', {
            goal_result: doneGoal('known step only'),
            usage: { iterations: 3, tokens: null },
          }),
        ),
      ).toEqual({ accepted: true });
      expect(fixture.calls()).toBe(3);
      expect(fixture.events.at(-1)?.type).toBe('thread.completed');
    });

    for (const failedUsage of [{ total_tokens: 40 }, null]) {
      it(`accounts for a failed model request with ${failedUsage ? 'available' : 'missing'} usage before persisting failure`, async () => {
        const fixture = await scriptedModel([
          {
            type: 'complete',
            reply: { message: { content: 'first', tool_calls: [] }, usage: { total_tokens: 100 } },
          },
          {
            type: 'failed',
            error: { code: 'HARNESS_CONTEXT_LIMIT', message: 'output truncated' },
            usage: failedUsage,
          },
        ]);
        await fixture.session.call(fixture.frame(8000));
        await fixture.session.call(request('snapshot', { context: fixture.snapshot(1, 100) }));
        await expect(fixture.session.call(fixture.frame(7900))).resolves.toMatchObject({
          type: 'failed',
          usage: failedUsage,
          error: { code: 'HARNESS_CONTEXT_LIMIT' },
        });
        const tokens = failedUsage ? 140 : null;
        const checkpoint = checkpointReply.parse(
          await fixture.session.call(request('snapshot', { context: fixture.snapshot(2, tokens) })),
        );
        expect(
          (
            await ctx.database.pool.query('SELECT payload FROM run_checkpoints WHERE id=$1', [
              checkpoint.checkpoint_ref,
            ])
          ).rows[0]?.payload.usage,
        ).toEqual({ iterations: 2, tokens });
        await expect(
          fixture.session.call(
            request('finish', {
              outcome: 'failed',
              usage: { iterations: 1, tokens: 100 },
              error: { code: 'HARNESS_CONTEXT_LIMIT', message: 'output truncated' },
            }),
          ),
        ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
        await fixture.session.call(
          request('finish', {
            outcome: 'failed',
            usage: { iterations: 2, tokens },
            error: { code: 'HARNESS_CONTEXT_LIMIT', message: 'output truncated' },
          }),
        );
        expect(fixture.calls()).toBe(2);
        expect(fixture.events.at(-1)).toMatchObject({
          type: 'thread.failed',
          payload: { error: { code: 'HARNESS_CONTEXT_LIMIT' } },
        });
      });
    }

    for (const binding of ['model', 'adapter_revision'] as const) {
      it(`${binding === 'model' ? 'retains the selected model despite deployment changes' : 'rejects a changed adapter before allocating a resumed attempt'}`, async () => {
        const fixture = await waiting();
        await confirmDocumentApproval(ctx.deps, fixture.actor.userId, fixture.approvalId, {
          presentation_hash: fixture.receipt.presentation_hash,
          seen_content: fixture.receipt.preview.body,
          idempotency_key: randomUUID(),
        });
        const frozen = await readRunContextPolicy(
          ctx.database.pool,
          fixture.actor.userId,
          fixture.context.runId,
        );
        if (!frozen) throw new Error('accepted harness policy missing');
        const changedDeps: ConversationDeps = {
          ...ctx.deps,
          harness: {
            ...ctx.deps.harness!,
            contextPolicy: {
              ...ctx.deps.harness!.contextPolicy,
              model_binding: {
                ...ctx.deps.harness!.contextPolicy.model_binding,
                [binding]: 'incompatible-deployment',
              },
            },
          },
        };
        const changedResume = () =>
          resumeConversationRun(
            changedDeps,
            fixture.actor.userId,
            fixture.context.conversationId,
            fixture.context.runId,
            randomUUID(),
            { checkpoint_id: fixture.checkpointId, idempotency_key: randomUUID() },
          );
        if (binding === 'model') {
          const resumed = await changedResume();
          expect(resumed.context?.contextPolicy).toEqual(frozen);
        } else {
          await expect(changedResume()).rejects.toMatchObject({ errorCode: 'HARNESS_UNAVAILABLE' });
        }
        expect(
          (
            await ctx.database.pool.query(
              'SELECT count(*)::int n FROM run_attempts WHERE run_id=$1',
              [fixture.context.runId],
            )
          ).rows[0]?.n,
        ).toBe(binding === 'model' ? 2 : 1);
        expect(
          (
            await ctx.database.pool.query(
              'SELECT count(*)::int n FROM harness_resumes WHERE run_id=$1',
              [fixture.context.runId],
            )
          ).rows[0]?.n,
        ).toBe(binding === 'model' ? 1 : 0);
        expect(
          await readRunContextPolicy(
            ctx.database.pool,
            fixture.actor.userId,
            fixture.context.runId,
          ),
        ).toEqual(frozen);
        if (binding === 'adapter_revision') {
          const resumed = await resume(fixture);
          expect(resumed.context?.contextPolicy).toEqual(frozen);
        }
      });
    }

    it('does not resume a historical waiting point by silently dropping an unsupported frozen tool', async () => {
      const fixture = await legacyWaiting(undefined, [
        ...DELEGATION_TOOL_IDS,
        'historical_unknown_tool',
      ]);
      await rejectApproval({ pool: ctx.database.pool }, fixture.actor.userId, fixture.approvalId, {
        idempotency_key: randomUUID(),
      });
      expect(
        (
          await getRunView(
            ctx.deps,
            fixture.actor.userId,
            fixture.context.conversationId,
            fixture.context.runId,
          )
        ).can_resume,
      ).toBe(false);
      await expect(resume(fixture)).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
      const result = await ctx.database.pool.query(
        `SELECT status, waiting_checkpoint_id,
         (SELECT count(*)::int FROM run_attempts WHERE run_id=agent_runs.id) AS attempts,
         (SELECT count(*)::int FROM harness_resumes WHERE run_id=agent_runs.id) AS resumes
       FROM agent_runs WHERE id=$1`,
        [fixture.context.runId],
      );
      expect(result.rows[0]).toEqual({
        status: 'suspended_approval',
        waiting_checkpoint_id: fixture.checkpointId,
        attempts: 1,
        resumes: 0,
      });
      expect(
        await readRunContextPolicy(ctx.database.pool, fixture.actor.userId, fixture.context.runId),
      ).toBeNull();
    });

    it('explicitly stops only the selected incompatible historical wait and preserves its approval', async () => {
      const selected = await legacyWaiting(undefined, [
        ...DELEGATION_TOOL_IDS,
        'historical_unknown_tool',
      ]);
      const untouched = await legacyWaiting(undefined, [
        ...DELEGATION_TOOL_IDS,
        'historical_unknown_tool',
      ]);
      const key = randomUUID();
      const waiting = {
        checkpoint: selected.checkpointId,
        invocation: selected.snapshot.waiting!.invocation_id,
        approval: selected.approvalId,
      };
      await expect(
        stopReleaseWaiting(ctx.deps, {
          runId: selected.context.runId,
          idempotencyKey: randomUUID(),
          waiting: { ...waiting, approval: randomUUID() },
        }),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
      expect(
        (
          await ctx.database.pool.query('SELECT status FROM agent_runs WHERE id=$1', [
            selected.context.runId,
          ])
        ).rows[0]?.status,
      ).toBe('suspended_approval');
      expect(
        await stopReleaseWaiting(ctx.deps, {
          runId: selected.context.runId,
          idempotencyKey: key,
          waiting,
        }),
      ).toEqual({ runId: selected.context.runId, status: 'cancelled', idempotencyKey: key });
      const runs = await ctx.database.pool.query(
        'SELECT id,status FROM agent_runs WHERE id=ANY($1::uuid[]) ORDER BY id',
        [[selected.context.runId, untouched.context.runId]],
      );
      expect(new Map(runs.rows.map((row) => [row.id, row.status]))).toEqual(
        new Map([
          [selected.context.runId, 'cancelled'],
          [untouched.context.runId, 'suspended_approval'],
        ]),
      );
      const approvals = await ctx.database.pool.query(
        'SELECT id,state,consumed_task_id FROM approvals WHERE id=ANY($1::uuid[])',
        [[selected.approvalId, untouched.approvalId]],
      );
      expect(approvals.rows).toHaveLength(2);
      expect(
        approvals.rows.every((row) => row.state === 'pending' && row.consumed_task_id === null),
      ).toBe(true);
      // Retired non-v2 Runs stopped explicitly must not fabricate v2 events or goal_result.
      expect(
        await listRunEvents(ctx.database.pool, selected.actor.userId, selected.context.runId),
      ).toEqual([]);
      expect(
        (
          await ctx.database.pool.query(
            `SELECT status, waiting_checkpoint_id, waiting_invocation_id, waiting_approval_id, goal_result
             FROM agent_runs WHERE id=$1`,
            [selected.context.runId],
          )
        ).rows[0],
      ).toEqual({
        status: 'cancelled',
        waiting_checkpoint_id: null,
        waiting_invocation_id: null,
        waiting_approval_id: null,
        goal_result: null,
      });
      expect(
        (
          await ctx.database.pool.query(
            `SELECT c.kind, c.stream_protocol_version
             FROM run_checkpoints c
             JOIN run_attempts a ON a.id = c.attempt_id
            WHERE a.run_id = $1
            ORDER BY c.event_seq ASC`,
            [selected.context.runId],
          )
        ).rows,
      ).toEqual([
        { kind: 'harness_snapshot', stream_protocol_version: 'harness/v2' },
        { kind: 'thread.cancelled', stream_protocol_version: 'retired' },
      ]);
      expect(
        (
          await ctx.database.pool.query(
            'SELECT count(*)::int n FROM harness_cancellations WHERE run_id=$1 AND idempotency_key=$2',
            [selected.context.runId, key],
          )
        ).rows[0]?.n,
      ).toBe(1);
      await expect(
        stopReleaseWaiting(ctx.deps, {
          runId: selected.context.runId,
          idempotencyKey: randomUUID(),
          waiting,
        }),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
    });

    it('inspects pending historical waits without authorizing or changing them', async () => {
      const compatible = await waiting();
      const incompatible = await legacyWaiting(undefined, [
        ...DELEGATION_TOOL_IDS,
        'historical_unknown_tool',
      ]);
      const policies = await Promise.all(
        [compatible, incompatible].map((fixture) =>
          readRunContextPolicy(ctx.database.pool, fixture.actor.userId, fixture.context.runId),
        ),
      );
      const report = await inspectReleaseWaiting(ctx.deps);
      expect(report).toContainEqual({ runId: compatible.context.runId, status: 'compatible' });
      expect(report).toContainEqual({
        runId: incompatible.context.runId,
        status: 'blocked',
        reason: 'STATE_CONFLICT',
      });
      for (const [index, fixture] of [compatible, incompatible].entries()) {
        expect(
          await readRunContextPolicy(
            ctx.database.pool,
            fixture.actor.userId,
            fixture.context.runId,
          ),
        ).toEqual(policies[index]);
        const row = await ctx.database.pool.query(
          `SELECT status, (SELECT count(*)::int FROM run_attempts WHERE run_id=agent_runs.id) AS attempts,
         (SELECT count(*)::int FROM harness_resumes WHERE run_id=agent_runs.id) AS resumes
         FROM agent_runs WHERE id=$1`,
          [fixture.context.runId],
        );
        expect(row.rows[0]).toEqual({ status: 'suspended_approval', attempts: 1, resumes: 0 });
      }
    });

    it('reports unbound historical waits as blocked before the model binding migration', async () => {
      const fixture = await legacyWaiting();
      await ctx.database.pool.query(
        'ALTER TABLE model_provider_run_bindings RENAME TO model_provider_run_bindings_saved',
      );
      try {
        expect(await inspectReleaseWaiting(ctx.deps)).toContainEqual({
          runId: fixture.context.runId,
          status: 'blocked',
          reason: 'STATE_CONFLICT',
        });
      } finally {
        await ctx.database.pool.query(
          'ALTER TABLE model_provider_run_bindings_saved RENAME TO model_provider_run_bindings',
        );
      }
    });

    it('projects the old installation administrator without persisting an admission during inspection', async () => {
      const fixture = await waiting();
      const before = await ctx.database.pool.query(
        'SELECT * FROM identity_account_admissions ORDER BY user_id',
      );
      await ctx.database.pool.query('INSERT INTO installation_admin(user_id) VALUES($1)', [
        fixture.actor.userId,
      ]);
      await ctx.database.pool.query(
        'ALTER TABLE identity_account_admissions RENAME TO identity_account_admissions_saved',
      );
      try {
        const report = await inspectReleaseWaiting(ctx.deps);
        expect(report).toContainEqual({ runId: fixture.context.runId, status: 'compatible' });
        expect(
          (
            await ctx.database.pool.query(
              'SELECT * FROM identity_account_admissions_saved ORDER BY user_id',
            )
          ).rows,
        ).toEqual(before.rows);
      } finally {
        await ctx.database.pool.query(
          'ALTER TABLE identity_account_admissions_saved RENAME TO identity_account_admissions',
        );
        await ctx.database.pool.query('DELETE FROM installation_admin WHERE user_id=$1', [
          fixture.actor.userId,
        ]);
      }
    });

    it('keeps a historical waiting point readable when its snapshot cannot be adapted', async () => {
      const fixture = await legacyWaiting(undefined, DELEGATION_TOOL_IDS, true);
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
      await expect(resume(fixture)).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
    });

    it('safely ignores retired propose_task/request_cancel_task stored on an existing Bot row during admission', async () => {
      const actor = await seedSession(ctx.database.pool, {});
      await configureTestModel(ctx.database.pool, actor.userId, 'authority-test-model');
      const conversationId = await createFixtureConversation(ctx.database.pool, actor.userId);
      await ctx.database.pool.query(
        `UPDATE personal_bots b
          SET config = jsonb_set(
                b.config,
                '{tool_ids}',
                '["list_tasks","create_reminder","propose_task","request_cancel_task"]'::jsonb
              )
         FROM conversations c
        WHERE c.id = $1 AND c.bot_id = b.id`,
        [conversationId],
      );
      const started = await startConversationRun(
        ctx.deps,
        actor.userId,
        randomUUID(),
        {
          conversation_id: conversationId,
          raw_text: '查看提醒',
          idempotency_key: randomUUID(),
        },
        null,
      );
      expect(started.context?.allowlist).toContain('list_tasks');
      expect(started.context?.allowlist).toContain('create_reminder');
      expect(started.context?.allowlist).not.toContain('propose_task');
      expect(started.context?.allowlist).not.toContain('request_cancel_task');
    });

    it('permits terminal unknown usage after a known checkpoint when a later actual request has no usage', async () => {
      const fixture = await scriptedModel([
        {
          type: 'complete',
          reply: { message: { content: 'known', tool_calls: [] }, usage: { total_tokens: 100 } },
        },
        {
          type: 'complete',
          reply: { message: { content: 'missing usage', tool_calls: [] }, usage: null },
        },
      ]);
      await fixture.session.call(fixture.frame(8000));
      await fixture.session.call(request('snapshot', { context: fixture.snapshot(1, 100) }));
      await fixture.session.call(fixture.frame(7900));
      expect(
        await fixture.session.call(
          request('finish_goal', {
            goal_result: doneGoal('missing usage'),
            usage: { iterations: 2, tokens: null },
          }),
        ),
      ).toEqual({ accepted: true });
      expect(fixture.events.at(-1)?.type).toBe('thread.completed');
      expect(fixture.calls()).toBe(2);
    });
    it('retains only acknowledged provider deltas when a streamed request fails and counts that request once', async () => {
      const fixture = await scriptedModel([
        [
          { type: 'delta', delta: 'accepted prefix 😀' },
          {
            type: 'failed',
            error: { code: 'HARNESS_CONTEXT_LIMIT', message: 'output truncated' },
            usage: { total_tokens: 37 },
          },
        ],
      ]);
      const model = fixture.frame(8000);
      if (model.type !== 'model') throw new Error('expected model operation');
      await expect(fixture.session.call(model)).resolves.toEqual({
        type: 'delta',
        delta: 'accepted prefix 😀',
      });
      const next = request('model_next', { model_ref: model.model_ref });
      await expect(fixture.session.call(next)).rejects.toMatchObject({
        errorCode: 'STATE_CONFLICT',
      });
      await expect(
        fixture.session.call(request('answer', { delta: 'fabricated output' })),
      ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
      expect(fixture.events).toEqual([]);
      await fixture.session.call(request('answer', { delta: 'accepted prefix 😀' }));
      await expect(fixture.session.call(next)).resolves.toMatchObject({
        type: 'failed',
        error: { code: 'HARNESS_CONTEXT_LIMIT' },
        usage: { total_tokens: 37 },
      });
      await fixture.session.call(request('snapshot', { context: fixture.snapshot(1, 37) }));
      await fixture.session.call(
        request('finish', {
          outcome: 'failed',
          usage: { iterations: 1, tokens: 37 },
          error: { code: 'HARNESS_CONTEXT_LIMIT', message: 'output truncated' },
        }),
      );
      expect(fixture.calls()).toBe(1);
      expect(fixture.events.map((event) => event.type)).toEqual(['message.delta', 'thread.failed']);
      expect(fixture.events[0]).toMatchObject({ payload: { delta: 'accepted prefix 😀' } });
      expect(
        await listRunEvents(ctx.database.pool, fixture.actor.userId, fixture.context.runId),
      ).toEqual(fixture.events);
    });
  },
);
