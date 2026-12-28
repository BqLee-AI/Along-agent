import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  ConversationDeps,
  RunContext,
  StartResult,
} from '../../src/agent/execution/contracts.js';
import { RunOwnership } from '../../src/agent/execution/driver/ownership.js';
import { startIdleCompact } from '../../src/agent/compact/start-idle-compact.js';
import {
  continueRuntimeCompact,
  executeRuntimeCompact,
  requestRuntimeCompactPause,
} from '../../src/agent/compact/runtime-compact.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { continueConversationPause, requestConversationPause } from '../../src/agent/run/pause.js';
import { cancelConversationRun } from '../../src/agent/run/run-actions.js';
import { confirmDocumentApproval } from '../../src/agent/run/approvals/document-decision.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { configureTestModel } from '../helpers/model-selection.js';
import {
  createHarnessSession,
  defineAuthoritySuite,
  makeV4Snapshot,
} from './harness-authority-helpers.js';
import { seedAdmittedSession } from './setup.js';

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
            (SELECT count(*)::int FROM idempotency_keys WHERE scope='harness_pause_resume' AND (payload->>'run_id')=r.id::text) AS resumes,
            (SELECT count(*)::int FROM conversation_compactions WHERE kind='operation' AND pause_id=p.id AND continuation_attempt_id IS NOT NULL) AS compact_receipts
          FROM agent_runs r JOIN harness_pauses p ON p.run_id=r.id WHERE r.id=$1 AND p.id=$2`,
          [runId, pauseId],
        )
      ).rows[0];
    }
    function controlledDriver() {
      const owners = new Set<RunOwnership>();
      const starts: RunContext[] = [];
      const deps: ConversationDeps = {
        ...ctx.deps,
        runDriver: {
          async acquire(runId) {
            const owner = await RunOwnership.tryAcquire(ctx.database.pool, runId);
            if (!owner) throw new Error('expected to acquire test Run');
            owners.add(owner);
            return owner;
          },
          async release(owner) {
            owners.delete(owner);
            await owner.close();
          },
          start(_deps, context) {
            starts.push(context);
          },
        },
      };
      return {
        deps,
        starts,
        close: async () => {
          for (const owner of owners) await owner.close();
        },
      };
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
          compact_receipts: 0,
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
          compact_receipts: 0,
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

    test('idle compact consumes a slot only for nonempty fresh admissions, never replays', async () => {
      const actor = await seedAdmittedSession(ctx.database.pool);
      const ownerId = actor.userId;
      await configureTestModel(ctx.database.pool, ownerId, 'authority-test-model');
      const conversationId = await createFixtureConversation(ctx.database.pool, ownerId);
      const emptyId = await createFixtureConversation(ctx.database.pool, ownerId);
      await ctx.database.pool.query(
        `INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user','history')`,
        [randomUUID(), ownerId, conversationId],
      );
      const driver = controlledDriver();
      try {
        const blocker = await start(ownerId);
        const key = randomUUID();
        const compact = () =>
          startIdleCompact(driver.deps, ownerId, conversationId, randomUUID(), key);
        const emptyKey = randomUUID();
        expect(
          await startIdleCompact(driver.deps, ownerId, emptyId, randomUUID(), emptyKey),
        ).toEqual({ status: 'no_content', runId: null });
        await expect(compact()).rejects.toMatchObject(exhausted);
        expect(
          (
            await ctx.database.pool.query(
              `SELECT run_id FROM conversation_compactions WHERE kind='idle_request' AND owner_id=$1 AND idempotency_key=$2`,
              [ownerId, key],
            )
          ).rows,
        ).toEqual([]);
        expect(
          (
            await ctx.database.pool.query('SELECT id FROM agent_runs WHERE conversation_id=$1', [
              conversationId,
            ])
          ).rows,
        ).toEqual([]);
        await cancel(ownerId, blocker);
        const original = await compact();
        if (original.status !== 'accepted') throw new Error('expected an admitted compact Run');
        expect(await compact()).toEqual(original);
        expect(driver.starts.map((context) => context.runId)).toEqual([original.runId]);
      } finally {
        await driver.close();
      }
    });

    for (const action of ['continue', 'interrupt'] as const) {
      test(`runtime compact waits for capacity without repeating model work: ${action}`, async () => {
        const actor = await seedAdmittedSession(ctx.database.pool);
        const ownerId = actor.userId;
        await configureTestModel(ctx.database.pool, ownerId, 'authority-test-model');
        const conversationId = await createFixtureConversation(ctx.database.pool, ownerId);
        await ctx.database.pool.query(
          `INSERT INTO messages(id,owner_id,conversation_id,role,content) VALUES($1,$2,$3,'user','history')`,
          [randomUUID(), ownerId, conversationId],
        );
        const driver = controlledDriver();
        let calls = 0;
        const deps: ConversationDeps = {
          ...driver.deps,
          modelTransport: async (...args) => {
            const transport = await ctx.deps.modelTransport!(...args);
            return {
              ...transport,
              async *model() {
                calls++;
                yield {
                  type: 'complete',
                  reply: {
                    message: { content: 'invalid compact response', tool_calls: [] },
                    usage: { total_tokens: 17 },
                  },
                };
              },
            };
          },
        };
        const abort = new AbortController();
        let work: Promise<RunContext | null> | undefined;
        try {
          await start(ownerId, deps, conversationId);
          const context = driver.starts[0]!;
          const { runId, ownership, requestId } = context;
          const session = await createHarnessSession(deps, context, async () => true, abort.signal);
          let pauseId: string;
          try {
            const pause = await requestRuntimeCompactPause(
              deps,
              ownerId,
              conversationId,
              runId,
              'manual_compact',
              randomUUID(),
            );
            pauseId = pause.pause_id;
            expect(
              await session.operations.pausePoint({ context: makeV4Snapshot(session.start) }),
            ).toEqual({ paused: true });
          } finally {
            await session.close();
          }
          const blocker = await start(ownerId);
          work = executeRuntimeCompact(deps, context, abort.signal);
          void work.catch(() => undefined);
          // Await durable completion of the model step while the other Run still holds the slot.
          const compactFacts = async () =>
            (
              await ctx.database.pool.query(
                `SELECT status,payload->>'error_code' AS error_code,(payload->>'usage_tokens')::int AS usage_tokens FROM conversation_compactions WHERE kind='operation' AND pause_id=$1`,
                [pauseId],
              )
            ).rows[0];
          const deadline = Date.now() + 5000;
          while ((await compactFacts())?.status !== 'failed' && Date.now() < deadline)
            await delay(10);
          const charged = await compactFacts();
          expect(charged).toEqual({
            status: 'failed',
            error_code: 'COMPACT_INVALID_RESPONSE',
            usage_tokens: 17,
          });
          await expect(
            continueRuntimeCompact(
              deps,
              ownerId,
              conversationId,
              runId,
              pauseId,
              requestId,
              ownership,
            ),
          ).rejects.toMatchObject(exhausted);
          expect(await pauseFacts(runId, pauseId)).toEqual({
            status: 'paused',
            state: 'paused',
            attempts: 1,
            resumes: 0,
            compact_receipts: 0,
          });
          // A completed compact must keep waiting, rather than returning null and becoming orphaned.
          expect(await Promise.race([work.then(() => 'finished'), delay(100, 'waiting')])).toBe(
            'waiting',
          );
          if (action === 'interrupt') {
            ownership!.revoke();
            expect(await work).toBeNull();
            expect(await pauseFacts(runId, pauseId)).toEqual({
              status: 'paused',
              state: 'paused',
              attempts: 1,
              resumes: 0,
              compact_receipts: 0,
            });
          } else {
            await cancel(ownerId, blocker);
            const next = await work;
            expect(next).toMatchObject({ runId, conversationId });
            expect(next?.attemptId).not.toBe(context.attemptId);
            expect(await pauseFacts(runId, pauseId)).toEqual({
              status: 'running',
              state: 'consumed',
              attempts: 2,
              resumes: 1,
              compact_receipts: 1,
            });
          }
          expect(calls).toBe(1);
          expect(await compactFacts()).toEqual(charged);
        } finally {
          abort.abort();
          await work?.catch(() => undefined);
          await driver.close();
        }
      }, 15000);
    }
  });
}
