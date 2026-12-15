import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ConversationDeps, HarnessServices } from '../../src/agent/execution/contracts.js';
import { buildHarnessStart, contextOf } from '../../src/agent/execution/attempt/context.js';
import { createHarnessSession } from '../../src/agent/execution/attempt/session.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { initializeRun, policyForSelectedModel } from '../../src/agent/run/initialize-run.js';
import { continueConversationPause, requestConversationPause } from '../../src/agent/run/pause.js';
import { resumeConversationRun } from '../../src/agent/run/run-actions.js';
import { HARNESS_BASE_TOOL_IDS } from '../../src/agent/tools/contracts.js';
import { withTransaction } from '../../src/db/transaction.js';
import { rejectApproval } from '../../src/features/approvals/public.js';
import { lockPersonalBot } from '../../src/features/bots/public.js';
import {
  createContextPolicy,
  insertIdempotency,
  insertMessage,
  lockRun,
} from '../../src/features/conversations/public.js';
import { listRunEvents } from '../../src/features/conversations/run/checkpoints.js';
import { lockOwner, resolveSelection } from '../../src/features/model-providers/public.js';
import { loadTimeContext, utcSecondIso } from '../../src/features/time/public.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { configureTestModel, controlledModelDeps } from '../helpers/model-selection.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession as seedSession,
  type IntegrationDatabase,
} from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;
const idReply = z.object({ invocation_id: z.string().uuid() });
const checkpointReply = z.object({ checkpoint_ref: z.string().uuid() });
const proposalReply = z.object({
  status: z.literal('ok'),
  result: z.object({
    approval: z.object({ approvalId: z.string().uuid() }),
  }),
});

function harnessRequestHash(conversationId: string, text: string): string {
  return createHash('sha256')
    .update('harness/v1\0')
    .update(JSON.stringify([conversationId, text, null, 'none']), 'utf8')
    .digest('hex');
}

maybe('harness trusted pre-model answer boundary and legacy routing checkpoints', () => {
  let database: IntegrationDatabase;
  let deps: ConversationDeps;
  const timeContext = loadTimeContext('fixture-v1');

  beforeAll(async () => {
    database = await createIntegrationDatabase();
    deps = controlledModelDeps({
      pool: database.pool,
      timeContext,
      harness: {
        maxIterations: 8,
        maxTokens: 8000,
        contextPolicy: createContextPolicy({
          completionCap: 512,
          model: 'premodel-answer-test',
        }),
        // oxlint-disable-next-line require-yield -- Failure-only provider intentionally emits no events.
        model: async function* () {
          throw new Error('provider must not be called');
        },
      } satisfies HarnessServices,
    });
  });
  afterAll(async () => {
    await database?.close();
  });

  /**
   * Seeds a genuine running Harness Run + first running attempt + immutable 0020
   * harness_routing_policy checkpoint in a single admission transaction so the
   * 0020 xmin/status/protocol trigger validates it without bypassing any DB guard.
   */
  async function seedHistoricalRoutingRun(rawText: string) {
    const actor = await seedSession(database.pool, {});
    await configureTestModel(database.pool, actor.userId, 'premodel-answer-test');
    const conversationId = await createFixtureConversation(database.pool, actor.userId);
    const idempotencyKey = randomUUID();
    const requestId = randomUUID();
    const runId = randomUUID();
    const attemptId = randomUUID();

    const seeded = await withTransaction(database.pool, async (client) => {
      await lockOwner(client, actor.userId);
      const acceptedClock = (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now'))
        .rows[0]?.now;
      if (!acceptedClock) throw new Error('database clock unavailable');
      const receivedAtUtc = utcSecondIso(acceptedClock);
      const { rows: convRows } = await client.query<{ bot_id: string }>(
        'SELECT bot_id FROM conversations WHERE id=$1 AND owner_id=$2',
        [conversationId, actor.userId],
      );
      const bot = await lockPersonalBot(client, actor.userId, convRows[0]!.bot_id);
      if (!bot) throw new Error('expected fixture bot');
      const selected = await resolveSelection(
        client,
        actor.userId,
        bot.config.model_selection ?? undefined,
      );
      if (!selected) throw new Error('expected configured test model selection');
      const userMessageId = await insertMessage(client, {
        ownerId: actor.userId,
        conversationId,
        role: 'user',
        content: rawText,
        requestId,
      });
      const frozenContext = {
        personalBot: {
          id: bot.id,
          revision: bot.revision,
          role: bot.config.role,
          instructions: bot.config.instructions,
        },
        execution_profile: 'pause-memory/1' as const,
        confirmedTimezone: null,
        anchorReceivedAtUtc: receivedAtUtc,
        receivedAtUtc,
        foldChoice: 'none' as const,
        rulesetId: timeContext.ruleset_id,
        tzdbVersion: timeContext.tzdb_version,
        aliasVersion: timeContext.available ? timeContext.aliases.version : null,
        reminderDateSource: {
          version: 1 as const,
          kind: 'new' as const,
          inputMessageId: userMessageId,
        },
        messageRefs: [userMessageId],
      };
      await initializeRun(
        client,
        {
          runId,
          ownerId: actor.userId,
          conversationId,
          mode: 'chat',
          maxIterations: 8,
          maxTokens: 8000,
          execution: 'harness',
          allowlist: [...HARNESS_BASE_TOOL_IDS],
          frozenContext,
          inputMessageId: userMessageId,
        },
        {
          attemptId,
          selected,
          modelContextPolicy: policyForSelectedModel(deps.harness!.contextPolicy, selected),
        },
      );
      // Insert the real historical 0020 routing policy checkpoint in the same transaction.
      await client.query(
        `INSERT INTO run_checkpoints(id, owner_id, attempt_id, seq, kind, payload, stream_protocol_version)
         VALUES ($1, $2, $3, 0, 'harness_routing_policy', $4::jsonb, 'harness/v5')`,
        [
          randomUUID(),
          actor.userId,
          attemptId,
          JSON.stringify({
            owner_id: actor.userId,
            run_id: runId,
            attempt_id: attemptId,
            message_id: userMessageId,
            policy: { revision: 'r2b/1', mode: 'off' },
          }),
        ],
      );
      await insertIdempotency(client, {
        ownerId: actor.userId,
        idempotencyKey,
        requestHash: harnessRequestHash(conversationId, rawText),
        conversationId,
        runId,
        userMessageId,
      });
      const locked = await lockRun(client, {
        ownerId: actor.userId,
        conversationId,
        runId,
        attemptId,
      });
      const context = await contextOf(client, deps, locked.run, attemptId, requestId);
      buildHarnessStart(context, null, [], null);
      return { userMessageId, context };
    });

    return {
      actor,
      conversationId,
      idempotencyKey,
      runId,
      attemptId,
      userMessageId: seeded.userMessageId,
      context: seeded.context,
    };
  }

  it('rejects native pre-model answer without accepting or disclosing any delta and writes zero routing checkpoints', async () => {
    const actor = await seedSession(database.pool, {});
    await configureTestModel(database.pool, actor.userId, 'premodel-answer-test');
    const started = await startConversationRun(
      deps,
      actor.userId,
      randomUUID(),
      {
        conversation_id: await createFixtureConversation(database.pool, actor.userId),
        execution: 'harness',
        raw_text: '/timezone',
        idempotency_key: randomUUID(),
      },
      null,
    );
    if (!started.context) throw new Error('fresh context missing');
    const routingRows = await database.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM run_checkpoints c JOIN run_attempts a ON a.id=c.attempt_id
       WHERE a.run_id=$1 AND c.kind LIKE 'harness_routing_%'`,
      [started.runId],
    );
    expect(routingRows.rows[0]?.n).toBe(0);

    const disclosed: unknown[] = [];
    const session = await createHarnessSession(
      deps,
      started.context,
      async (event) => {
        disclosed.push(event);
        return true;
      },
      new AbortController().signal,
    );
    try {
      expect(
        await session.handleRequest({
          protocol: session.start.protocol,
          type: 'pause_probe',
          request_ref: randomUUID(),
        }),
      ).toEqual({ pending: false });
      await expect(
        session.handleRequest({
          protocol: session.start.protocol,
          type: 'answer',
          request_ref: randomUUID(),
          delta: '伪造已完成且未经 provider 接受的答案',
        }),
      ).rejects.toThrow('native answer must match the accepted model delta');
      expect(disclosed).toEqual([]);
      expect(await listRunEvents(database.pool, actor.userId, started.runId)).toEqual([]);
    } finally {
      await session.close();
    }
  });

  it('safely ignores historical harness_routing_policy rows across read, same-key replay, pause-continue and approval-resume', async () => {
    // 1. Read + same-key replay + user pause-continue on a historical Run carrying harness_routing_policy.
    const rawText = '历史检查点兼容检查';
    const pauseRun = await seedHistoricalRoutingRun(rawText);

    expect(await listRunEvents(database.pool, pauseRun.actor.userId, pauseRun.runId)).toEqual([]);

    const replayed = await startConversationRun(
      deps,
      pauseRun.actor.userId,
      randomUUID(),
      {
        conversation_id: pauseRun.conversationId,
        execution: 'harness',
        raw_text: rawText,
        idempotency_key: pauseRun.idempotencyKey,
      },
      null,
    );
    expect(replayed.runId).toBe(pauseRun.runId);
    expect(replayed.context).toBeNull();
    expect(replayed.replay).toEqual([]);

    const pauseSession = await createHarnessSession(
      deps,
      pauseRun.context,
      async () => true,
      new AbortController().signal,
    );
    try {
      const paused = await requestConversationPause(
        deps,
        pauseRun.actor.userId,
        pauseRun.conversationId,
        pauseRun.runId,
        { reason: 'user', purpose: 'none' },
        randomUUID(),
      );
      expect(paused.status).toBe('pending');
      expect(
        await pauseSession.handleRequest({
          protocol: pauseSession.start.protocol,
          request_ref: randomUUID(),
          type: 'pause_point',
          context: {
            version: 3,
            message_refs: [pauseRun.userMessageId],
            tool_refs: [],
            next_call_no: 1,
            usage: { iterations: 0, tokens: 0 },
            waiting: null,
            native_state: {
              protected_messages: [],
              units: [],
              hard_denied: '',
              closing_goal: false,
              pending_model: null,
            },
          },
        }),
      ).toEqual({ paused: true });

      const continued = await continueConversationPause(
        deps,
        pauseRun.actor.userId,
        pauseRun.conversationId,
        pauseRun.runId,
        randomUUID(),
        { pause_id: paused.pause_id },
        randomUUID(),
      );
      expect(continued.runId).toBe(pauseRun.runId);
      expect(continued.context?.attemptId).toBeDefined();
      expect(continued.context?.attemptId).not.toBe(pauseRun.attemptId);
    } finally {
      await pauseSession.close();
    }

    // 2. Approval suspend + reject + resume on a historical Run carrying harness_routing_policy.
    const approvalRun = await seedHistoricalRoutingRun('明天上午9点提醒我喝水');
    const approvalSession = await createHarnessSession(
      deps,
      approvalRun.context,
      async () => true,
      new AbortController().signal,
    );
    try {
      const protocol = approvalSession.start.protocol;
      const toolArgs = {
        raw_time_text: '明天上午9点',
        timezone_hint: 'Asia/Shanghai',
        note: '喝水',
        occurrence: 'once',
      };
      expect(
        await approvalSession.handleRequest({
          protocol,
          request_ref: randomUUID(),
          type: 'pause_probe',
        }),
      ).toEqual({ pending: false });
      const reserved = idReply.parse(
        await approvalSession.handleRequest({
          protocol,
          request_ref: randomUUID(),
          type: 'reserve',
          call_key: 'harness/1',
          tool_id: 'propose_task',
          args: toolArgs,
        }),
      );
      const outcome = proposalReply.parse(
        await approvalSession.handleRequest({
          protocol,
          request_ref: randomUUID(),
          type: 'invoke',
          invocation_id: reserved.invocation_id,
          tool_id: 'propose_task',
          args: toolArgs,
        }),
      );
      const approvalId = outcome.result.approval.approvalId;
      const snapshot = checkpointReply.parse(
        await approvalSession.handleRequest({
          protocol,
          request_ref: randomUUID(),
          type: 'snapshot',
          context: {
            version: 2,
            message_refs: [approvalRun.userMessageId],
            tool_refs: [reserved.invocation_id],
            next_call_no: 2,
            usage: { iterations: 1, tokens: null },
            waiting: { invocation_id: reserved.invocation_id, approval_id: approvalId },
          },
        }),
      );
      await approvalSession.handleRequest({
        protocol,
        request_ref: randomUUID(),
        type: 'suspend',
        checkpoint_ref: snapshot.checkpoint_ref,
        invocation_id: reserved.invocation_id,
        approval_id: approvalId,
      });
      await rejectApproval({ pool: database.pool }, approvalRun.actor.userId, approvalId, {
        idempotency_key: randomUUID(),
      });
      const resumed = await resumeConversationRun(
        deps,
        approvalRun.actor.userId,
        approvalRun.conversationId,
        approvalRun.runId,
        randomUUID(),
        { checkpoint_id: snapshot.checkpoint_ref, idempotency_key: randomUUID() },
      );
      if (!resumed.context) throw new Error('expected approval resume context');
      expect(resumed.context.attemptId).not.toBe(approvalRun.attemptId);
      const resumedSession = await createHarnessSession(
        deps,
        resumed.context,
        async () => true,
        new AbortController().signal,
      );
      try {
        expect(resumedSession.start.approval).toEqual({
          kind: 'task',
          approval_id: approvalId,
          status: 'rejected',
          task_id: null,
          successor_id: null,
        });
      } finally {
        await resumedSession.close();
      }
      const events = await listRunEvents(
        database.pool,
        approvalRun.actor.userId,
        approvalRun.runId,
      );
      expect(events.every((event) => !event.type.startsWith('harness_routing_'))).toBe(true);
    } finally {
      await approvalSession.close();
    }
  }, 30_000);
});
