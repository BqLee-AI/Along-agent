import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { StartResult } from '../../src/agent/execution/contracts.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { continueConversationPause, requestConversationPause } from '../../src/agent/run/pause.js';
import { cancelConversationRun } from '../../src/agent/run/run-actions.js';
import { confirmDocumentApproval } from '../../src/agent/run/approvals/document-decision.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { defineAuthoritySuite, makeV4Snapshot } from './harness-authority-helpers.js';

const exhausted = {
  code: 429,
  errorCode: 'BUDGET_EXCEEDED',
  details: {
    reason: 'QUOTA_EXCEEDED',
    quota_key: 'maxConcurrentRuns',
    limit: 1,
    current: 1,
    upgrade_required: true,
  },
};

export function registerRunCapacityCases() {
  defineAuthoritySuite('Free Run capacity through pause, approval and compact', (ctx) => {
    let savedBilling: string | undefined;
    beforeAll(() => {
      savedBilling = process.env.BILLING_ENABLED;
      process.env.BILLING_ENABLED = 'true';
    });
    afterAll(() => {
      if (savedBilling === undefined) delete process.env.BILLING_ENABLED;
      else process.env.BILLING_ENABLED = savedBilling;
    });

    const start = async (ownerId: string, deps = ctx.deps, conversationId?: string) =>
      startConversationRun(
        deps,
        ownerId,
        randomUUID(),
        {
          conversation_id:
            conversationId ?? (await createFixtureConversation(ctx.database.pool, ownerId)),
          execution: 'harness',
          raw_text: 'capacity fixture',
          idempotency_key: randomUUID(),
        },
        null,
      );
    const cancel = async (ownerId: string, run: Pick<StartResult, 'conversationId' | 'runId'>) => {
      expect(
        await cancelConversationRun(
          ctx.deps,
          ownerId,
          run.conversationId,
          run.runId,
          randomUUID(),
          { idempotency_key: randomUUID() },
        ),
      ).toMatchObject({ status: 'cancelled' });
    };
    async function pauseFacts(runId: string, pauseId: string) {
      return (
        await ctx.database.pool.query(
          `SELECT r.status,p.state,
            (SELECT count(*)::int FROM run_attempts WHERE run_id=r.id) AS attempts,
            (SELECT count(*)::int FROM idempotency_keys WHERE scope='harness_pause_resume' AND (payload->>'run_id')=r.id::text) AS resumes
          FROM agent_runs r JOIN harness_pauses p ON p.run_id=r.id WHERE r.id=$1 AND p.id=$2`,
          [runId, pauseId],
        )
      ).rows[0];
    }

    test('user pause cannot consume its successor while another Free Run occupies the slot', async () => {
      const f = await ctx.fresh();
      const { ownerId, conversationId, runId } = f.context;
      try {
        const pause = await requestConversationPause(
          ctx.deps,
          ownerId,
          conversationId,
          runId,
          { reason: 'user', purpose: 'none' },
          randomUUID(),
        );
        expect(
          await f.session.operations.pausePoint({ context: makeV4Snapshot(f.session.start) }),
        ).toEqual({ paused: true });
        const blocker = await start(ownerId);
        const key = randomUUID();
        const resume = () =>
          continueConversationPause(
            ctx.deps,
            ownerId,
            conversationId,
            runId,
            randomUUID(),
            { pause_id: pause.pause_id },
            key,
          );
        await expect(resume()).rejects.toMatchObject(exhausted);
        expect(await pauseFacts(runId, pause.pause_id)).toEqual({
          status: 'paused',
          state: 'paused',
          attempts: 1,
          resumes: 0,
        });
        await cancel(ownerId, blocker);
        const continued = await resume();
        expect(continued.context?.attemptId).toBeDefined();
        expect(continued.context?.attemptId).not.toBe(f.context.attemptId);
        expect(await resume()).toEqual({ conversationId, runId, context: null, replay: [] });
        expect(await pauseFacts(runId, pause.pause_id)).toEqual({
          status: 'running',
          state: 'consumed',
          attempts: 2,
          resumes: 1,
        });
      } finally {
        await f.session.close();
      }
    });

    test('approved waiting point remains unconsumed at capacity and replays its original successor', async () => {
      const f = await ctx.waiting();
      const { ownerId, runId } = f.context;
      try {
        await confirmDocumentApproval(ctx.deps, ownerId, f.approvalId, {
          presentation_hash: f.receipt.presentation_hash,
          seen_content: f.receipt.preview.body,
          idempotency_key: randomUUID(),
        });
        const blocker = await start(ownerId);
        const key = randomUUID();
        await expect(ctx.resume(f, key)).rejects.toMatchObject(exhausted);
        const facts = async () =>
          (
            await ctx.database.pool.query(
              `SELECT r.status,r.waiting_checkpoint_id,r.waiting_invocation_id,r.waiting_approval_id,
              (SELECT count(*)::int FROM run_attempts WHERE run_id=r.id) AS attempts,
              (SELECT count(*)::int FROM idempotency_keys WHERE scope='harness_resume' AND (payload->>'run_id')=r.id::text) AS resumes
            FROM agent_runs r WHERE id=$1`,
              [runId],
            )
          ).rows[0];
        expect(await facts()).toEqual({
          status: 'suspended_approval',
          waiting_checkpoint_id: f.checkpointId,
          waiting_invocation_id: f.invocationId,
          waiting_approval_id: f.approvalId,
          attempts: 1,
          resumes: 0,
        });
        await cancel(ownerId, blocker);
        const resumed = await ctx.resume(f, key);
        expect(resumed.context?.attemptId).toBeDefined();
        expect(resumed.context?.attemptId).not.toBe(f.context.attemptId);
        expect(await facts()).toEqual({
          status: 'running',
          waiting_checkpoint_id: null,
          waiting_invocation_id: null,
          waiting_approval_id: null,
          attempts: 2,
          resumes: 1,
        });
        // An approval replay is available after the admitted attempt has completed.
        await cancel(ownerId, resumed);
        const original = await ctx.resume(f, key);
        expect(original).toMatchObject({ context: null, replay: expect.any(Array) });
        await start(ownerId);
        expect(await ctx.resume(f, key)).toEqual(original);
        expect(await facts()).toMatchObject({ attempts: 2, resumes: 1 });
      } finally {
        await f.session.close();
      }
    });
  });
}
