import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { requestHashOf } from '../../src/agent/run/admission/request-hash.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { TrustedExecutionContextSchema } from '@along/contracts';
import type { ConversationDeps, HarnessServices } from '../../src/agent/execution/contracts.js';
import { buildHarnessStart, contextOf } from '../../src/agent/runtime/context.js';
import { createHarnessSession } from '../../src/agent/runtime/session.js';
import { readRunContextSource } from '../../src/agent/tools/invocations/context-query.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { initializeRun, policyForSelectedModel } from '../../src/agent/run/initialize-run.js';
import { continueConversationPause, requestConversationPause } from '../../src/agent/run/pause.js';
import { resumeConversationRun } from '../../src/agent/run/run-actions.js';
import { rejectDocumentApproval } from '../../src/agent/run/approvals/document-decision.js';
import {
  DELEGATION_TOOL_IDS,
  DELEGATION_WORKSPACE_READ_TOOL_IDS,
  DELEGATION_WORKSPACE_WRITE_TOOL_IDS,
} from '../../src/agent/tools/contracts.js';
import { withTransaction } from '../../src/db/transaction.js';
import { lockPersonalBot } from '../../src/features/bots/public.js';
import {
  createContextPolicy,
  freezeR3Context,
  insertIdempotency,
  insertMessage,
  lockRun,
} from '../../src/features/conversations/public.js';
import { listRunEvents } from '../../src/features/conversations/run/checkpoints.js';
import { lockOwner, resolveSelection } from '../../src/features/model-providers/public.js';
import { loadTimeContext, utcSecondIso } from '../../src/features/time/public.js';
import {
  configureWorkspaceRegistry,
  getWorkspaceGrant,
} from '../../src/features/workspaces/public.js';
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
    kind: z.literal('document_approval'),
    approval: z.object({ approval_id: z.string().uuid() }),
  }),
});

function harnessRequestHash(conversationId: string, text: string): string {
  return requestHashOf({
    conversationId,
    text,
    timezone: null,
    fold: 'none',
  });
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
  async function seedHistoricalRoutingRun(
    rawText: string,
    workspace?: { id: string; root: string },
  ) {
    const actor = await seedSession(database.pool, {});
    await configureTestModel(database.pool, actor.userId, 'premodel-answer-test');
    if (workspace) {
      await configureWorkspaceRegistry([
        {
          workspace_id: workspace.id,
          label: 'Historical Doc',
          owner_id: actor.userId,
          root: workspace.root,
          readable_paths: ['brief.md'],
          writable_paths: ['brief.md'],
        },
      ]);
    }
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
      const grants = workspace ? [getWorkspaceGrant(actor.userId, workspace.id)] : [];
      const trustedExecutionContext = TrustedExecutionContextSchema.parse({
        version: 1,
        authorization_revision: 'delegation/1',
        execution_lifecycle: 'request-bound',
        input_message_id: userMessageId,
        received_at_utc: receivedAtUtc,
        request_anchor_utc: receivedAtUtc,
        continuation: null,
        timezone: null,
        time_capabilities: { elapsed_revision: 'elapsed/1', wall_rules: null },
        workspaces: workspace
          ? [
              {
                workspace_id: workspace.id,
                label: 'Historical Doc',
                readable_paths: ['brief.md'],
                writable_paths: ['brief.md'],
              },
            ]
          : [],
      });
      const frozenContext = {
        personalBot: {
          id: bot.id,
          revision: bot.revision,
          role: bot.config.role,
          instructions: bot.config.instructions,
        },
        authorization_revision: 'delegation/1' as const,
        execution_lifecycle: 'request-bound' as const,
        execution_profile: 'compact-memory/1' as const,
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
        workspaceGrants: grants,
        trustedExecutionContext,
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
          allowlist: [
            ...DELEGATION_TOOL_IDS,
            ...DELEGATION_WORKSPACE_READ_TOOL_IDS,
            ...DELEGATION_WORKSPACE_WRITE_TOOL_IDS,
          ],
          frozenContext,
          inputMessageId: userMessageId,
        },
        {
          attemptId,
          selected,
          modelContextPolicy: policyForSelectedModel(deps.harness!.contextPolicy, selected),
        },
      );
      await freezeR3Context(client, {
        ownerId: actor.userId,
        conversationId,
        runId,
        userMessageId,
      });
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
      expect(await session.operations.pauseProbe({})).toEqual({ pending: false });
      await expect(
        session.operations.emitDelta('伪造已完成且未经 provider 接受的答案'),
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
        await pauseSession.operations.pausePoint({
          context: {
            version: 4,
            original_manifest: pauseRun.context.r3Context!.manifest,
            original_summary: null,
            context: pauseRun.context.r3Context!,
            tool_refs: [],
            next_call_no: 1,
            usage: { iterations: 0, tokens: 0 },
            waiting: null,
            native_state: {
              protected_messages: [],
              history_index: 0,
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

    // 2. Approval suspend + atomic reject on a historical Run carrying harness_routing_policy.
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'along-premodel-routing-'));
    const workspaceId = randomUUID();
    await writeFile(join(workspaceRoot, 'brief.md'), 'Heading\nPENDING\n', { mode: 0o600 });
    try {
      const approvalRun = await seedHistoricalRoutingRun('更新 brief.md', {
        id: workspaceId,
        root: workspaceRoot,
      });
      const approvalSession = await createHarnessSession(
        deps,
        approvalRun.context,
        async () => true,
        new AbortController().signal,
      );
      try {
        expect(await approvalSession.operations.pauseProbe({})).toEqual({ pending: false });
        const readArgs = { workspace_id: workspaceId, path: 'brief.md' };
        const readReserved = idReply.parse(
          await approvalSession.operations.reserveTool({
            call_key: 'harness/1',
            tool_id: 'workspace_read',
            args: readArgs,
          }),
        );
        await approvalSession.operations.invokeTool(
          { invocation_id: readReserved.invocation_id, tool_id: 'workspace_read', args: readArgs },
          () => undefined,
        );
        expect(await approvalSession.operations.pauseProbe({})).toEqual({ pending: false });
        const toolArgs = {
          read_invocation_id: readReserved.invocation_id,
          change: { kind: 'literal' as const, old_text: 'PENDING', new_text: 'DONE' },
        };
        const reserved = idReply.parse(
          await approvalSession.operations.reserveTool({
            call_key: 'harness/2',
            tool_id: 'workspace_propose_replace',
            args: toolArgs,
          }),
        );
        let invoked: unknown;
        await approvalSession.operations.invokeTool(
          {
            invocation_id: reserved.invocation_id,
            tool_id: 'workspace_propose_replace',
            args: toolArgs,
          },
          (reply) => {
            invoked = reply;
            return undefined;
          },
        );
        const outcome = proposalReply.parse(invoked);
        const approvalId = outcome.result.approval.approval_id;
        const readUnit = async (invocationId: string) => {
          const observation = await withTransaction(database.pool, (client) =>
            readRunContextSource(client, approvalRun.context!, invocationId, 'full'),
          );
          return {
            entries: [{ role: 'user' as const, content: JSON.stringify(observation) }],
            observation,
            seen: true,
            projected: false,
          };
        };
        const units = await Promise.all([
          readUnit(readReserved.invocation_id),
          readUnit(reserved.invocation_id),
        ]);
        const snapshot = checkpointReply.parse(
          await approvalSession.operations.writeSnapshot({
            version: 4,
            original_manifest: approvalRun.context.r3Context!.manifest,
            original_summary: null,
            context: approvalRun.context.r3Context!,
            tool_refs: [readReserved.invocation_id, reserved.invocation_id],
            next_call_no: 3,
            usage: { iterations: 0, tokens: 0 },
            waiting: { invocation_id: reserved.invocation_id, approval_id: approvalId },
            native_state: {
              protected_messages: [],
              history_index: 0,
              units,
              hard_denied: '',
              closing_goal: false,
              pending_model: null,
            },
          }),
        );
        await approvalSession.operations.suspend({
          checkpoint_ref: snapshot.checkpoint_ref,
          invocation_id: reserved.invocation_id,
          approval_id: approvalId,
        });
        await rejectDocumentApproval(
          { pool: database.pool },
          approvalRun.actor.userId,
          approvalId,
          {
            idempotency_key: randomUUID(),
          },
        );
        await expect(
          resumeConversationRun(
            deps,
            approvalRun.actor.userId,
            approvalRun.conversationId,
            approvalRun.runId,
            randomUUID(),
            { checkpoint_id: snapshot.checkpoint_ref, idempotency_key: randomUUID() },
          ),
        ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT' });
        const events = await listRunEvents(
          database.pool,
          approvalRun.actor.userId,
          approvalRun.runId,
        );
        expect(events.every((event) => !event.type.startsWith('harness_routing_'))).toBe(true);
      } finally {
        await approvalSession.close();
      }
    } finally {
      await configureWorkspaceRegistry([]);
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  }, 30_000);
});
