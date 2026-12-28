import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { requestRuntimeCompactPause } from '../../src/agent/compact/runtime-compact.js';
import type { ConversationDeps, HarnessServices } from '../../src/agent/execution/contracts.js';
import { createRunDriver } from '../../src/agent/execution/driver/driver.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { admitDueFollowup } from '../../src/agent/run/event-followup.js';
import { continueConversationPause, requestConversationPause } from '../../src/agent/run/pause.js';
import { withTransaction } from '../../src/db/transaction.js';
import {
  freezeCompact,
  publishCompact,
} from '../../src/features/conversations/compact/compact-store.js';
import {
  createContextPolicy,
  freezeR3Context,
  readR3Context,
} from '../../src/features/conversations/public.js';
import { insertMessage } from '../../src/features/conversations/run/messages.js';
import { insertAttempt, insertRun } from '../../src/features/conversations/run/repository.js';
import {
  enqueueDueFollowups,
  registerFollowupFromSource,
} from '../../src/features/followups/public.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import {
  configureWorkspaceRegistry,
  type WorkspaceRegistration,
} from '../../src/features/workspaces/public.js';
import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { configureTestModel, controlledModelDeps } from '../helpers/model-selection.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedAdmittedSession,
  type IntegrationDatabase,
} from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;
const timeContext = loadTimeContext('fixture-v1');
const model = 'followup-r3-model';

const harness: HarnessServices = {
  maxIterations: 8,
  maxTokens: 8000,
  contextPolicy: createContextPolicy({ completionCap: 512, model }),
  // oxlint-disable-next-line require-yield -- Default fixture never invokes model unless overridden.
  model: async function* () {
    throw new Error('fixture model should not run automatically');
  },
};

maybe('followup R3 context isolation', () => {
  let database: IntegrationDatabase;
  let root: string;
  const workspaces: WorkspaceRegistration[] = [];

  beforeAll(async () => {
    database = await createIntegrationDatabase();
    root = await mkdtemp(join(tmpdir(), 'along-followup-r3-'));
  });
  afterEach(async () => {
    workspaces.length = 0;
    await configureWorkspaceRegistry([]);
  });
  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    await database?.close();
  });

  function baseDeps(customHarness: HarnessServices = harness): ConversationDeps {
    return controlledModelDeps({ pool: database.pool, timeContext, harness: customHarness });
  }

  it('freezes an isolated single-message R3 context for event-followup across summary coverage, later messages, pause/continue, and rejects manual compact', async () => {
    const { pool } = database;
    const owner = await seedAdmittedSession(pool);
    await configureTestModel(pool, owner.userId, model);
    const workspaceRoot = await realpath(await mkdtemp(join(root, 'followup-r3-')));
    const docPath = 'brief.md';
    await writeFile(join(workspaceRoot, docPath), '状态：待处理\n');
    const workspaceId = `docs-${owner.userId}`;
    workspaces.push({
      workspace_id: workspaceId,
      owner_id: owner.userId,
      label: 'Followup Docs',
      root: workspaceRoot,
      readable_paths: [docPath],
      writable_paths: [],
    });
    await configureWorkspaceRegistry(workspaces);

    const conversationId = await createFixtureConversation(pool, owner.userId);
    const originalText = `一分钟后复查 ${workspaceId}/${docPath}，如果状态变为完成就通知我。`;
    const sourceStart = await startConversationRun(
      baseDeps(),
      owner.userId,
      randomUUID(),
      {
        conversation_id: conversationId,
        execution: 'harness',
        authorization_revision: 'delegation/1',
        raw_text: originalText,
      },
      randomUUID(),
    );
    const originalUserMsgId = sourceStart.context?.userMessageId;
    if (!originalUserMsgId) throw new Error('expected source userMessageId');

    const dueAt = (
      await pool.query<{ due: Date }>(
        "SELECT clock_timestamp() + interval '50 milliseconds' AS due",
      )
    ).rows[0]!.due;
    const registered = await withTransaction(pool, (client) =>
      registerFollowupFromSource(
        client,
        {
          ownerId: owner.userId,
          conversationId,
          runId: sourceStart.runId,
        },
        () => ({
          workspaceId,
          path: docPath,
          condition: '状态变为完成',
          dueAt,
          expiresAt: new Date(dueAt.getTime() + 60_000),
        }),
      ),
    );
    if (!registered || 'failure' in registered) throw new Error('followup registration failed');

    // Finish the source Run so the conversation is free for later turns and followup admission.
    await pool.query("UPDATE agent_runs SET status='done',ended_at=now() WHERE id=$1", [
      sourceStart.runId,
    ]);
    await pool.query("UPDATE run_attempts SET status='done',ended_at=now() WHERE run_id=$1", [
      sourceStart.runId,
    ]);

    // Scenario 1: Publish a conversation compact summary that COVERS originalUserMsgId!
    const compactRunId = randomUUID();
    const compactAttemptId = randomUUID();
    const compactPauseId = randomUUID();
    const compactInputId = await insertMessage(pool, {
      ownerId: owner.userId,
      conversationId,
      role: 'user',
      content: 'summarizing conversation',
      requestId: randomUUID(),
    });
    await withTransaction(pool, async (client) => {
      await insertRun(client, {
        runId: compactRunId,
        ownerId: owner.userId,
        conversationId,
        agentRevision: 'compact/test',
        mode: 'chat',
        maxIterations: 4,
        maxTokens: 4000,
        execution: 'harness',
        allowlist: [],
        frozenContext: {
          execution_profile: 'compact-memory/1',
          execution_lifecycle: 'request-bound',
          authorization_revision: 'delegation/1',
        },
        inputMessageId: compactInputId,
      });
      await freezeR3Context(client, {
        ownerId: owner.userId,
        conversationId,
        runId: compactRunId,
        userMessageId: compactInputId,
      });
      await insertAttempt(client, {
        ownerId: owner.userId,
        runId: compactRunId,
        attemptId: compactAttemptId,
        attemptNo: 1,
      });
      await client.query(
        `INSERT INTO model_provider_run_bindings(run_id,owner_id,version_id,provider_id,provider_name,model_id)
         SELECT $2,owner_id,version_id,provider_id,provider_name,model_id
         FROM model_provider_run_bindings WHERE run_id=$1`,
        [sourceStart.runId, compactRunId],
      );
      await client.query("UPDATE agent_runs SET status='paused' WHERE id=$1", [compactRunId]);
      await client.query("UPDATE run_attempts SET status='done',ended_at=now() WHERE id=$1", [
        compactAttemptId,
      ]);
      await client.query(
        `INSERT INTO harness_pauses(id,owner_id,conversation_id,run_id,attempt_id,idempotency_key,
          reason,purpose,resume_source,state,snapshot)
         VALUES($1,$2,$3,$4,$5,$6,'runtime','manual_compact','runtime','paused','{}'::jsonb)`,
        [
          compactPauseId,
          owner.userId,
          conversationId,
          compactRunId,
          compactAttemptId,
          randomUUID(),
        ],
      );
      const compactBinding = {
        ownerId: owner.userId,
        conversationId,
        runId: compactRunId,
        attemptId: compactAttemptId,
        pauseId: compactPauseId,
      };
      const guard = async () => undefined;
      const frozenCompact = await freezeCompact(
        client,
        compactBinding,
        { messageIds: [originalUserMsgId], promptRevision: 'compact/1' },
        guard,
      );
      await publishCompact(
        client,
        compactBinding,
        {
          freezeId: frozenCompact.freezeId,
          text: '已覆盖原复查请求的会话摘要',
          messageIds: [originalUserMsgId],
        },
        guard,
      );
      await client.query("UPDATE agent_runs SET status='done',ended_at=now() WHERE id=$1", [
        compactRunId,
      ]);
    });

    // Scenario 2: Add later conversation messages AFTER followup registration.
    await insertMessage(pool, {
      ownerId: owner.userId,
      conversationId,
      role: 'user',
      content: 'later unrelated user message after registration',
      requestId: randomUUID(),
    });
    await insertMessage(pool, {
      ownerId: owner.userId,
      conversationId,
      role: 'assistant',
      content: 'later unrelated assistant message after registration',
      requestId: null,
    });

    // Wait for followup due time and enqueue.
    await pool.query(
      'SELECT pg_sleep(GREATEST(0, extract(epoch FROM $1::timestamptz - clock_timestamp())))',
      [dueAt],
    );
    await enqueueDueFollowups(pool);
    const eventRow = (
      await pool.query<{ id: string }>(
        "SELECT id FROM agent_event_inbox WHERE source='followup' AND source_key=$1",
        [registered.id],
      )
    ).rows[0];
    if (!eventRow) throw new Error('expected queued followup inbox event');

    // Run real production RuntimeLoop + RunDriver for followup admission, pause, and continue!
    let modelCalls = 0;
    const call1Entered = Promise.withResolvers<string>();
    const releaseCall1 = Promise.withResolvers<void>();
    const driver = createRunDriver(pool);
    const followupHarness: HarnessServices = {
      maxIterations: 8,
      maxTokens: 8000,
      contextPolicy: createContextPolicy({ completionCap: 512, model }),
      model: async function* (request) {
        modelCalls += 1;
        const promptText = JSON.stringify(request.messages);
        if (modelCalls === 1) {
          call1Entered.resolve(promptText);
          await releaseCall1.promise;
          yield {
            type: 'complete',
            reply: {
              message: {
                content: '',
                tool_calls: [
                  {
                    id: 'read-1',
                    type: 'function',
                    function: {
                      name: 'workspace_read',
                      arguments: JSON.stringify({ workspace_id: workspaceId, path: docPath }),
                    },
                  },
                ],
              },
              usage: { total_tokens: 20 },
            },
          };
          return;
        }
        // Attempt 2 after pause/continue: extract the accepted workspace_read invocation receipt
        // from the restored model prompt and finish the followup cleanly.
        const match = promptText.match(
          /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
        );
        const readRow = (
          await pool.query<{ invocation_id: string }>(
            `SELECT invocation_id FROM tool_invocations
              WHERE conversation_id=$1 AND tool_id='workspace_read' AND state='completed'
              ORDER BY created_at DESC LIMIT 1`,
            [conversationId],
          )
        ).rows[0];
        const receiptId = readRow?.invocation_id ?? match?.[0] ?? randomUUID();
        yield {
          type: 'complete',
          reply: {
            message: {
              content: '',
              tool_calls: [
                {
                  id: 'finish-1',
                  type: 'function',
                  function: {
                    name: 'finish_goal',
                    arguments: JSON.stringify({
                      status: 'completed',
                      outcomes: [
                        {
                          description: '已核对文档状态，尚未变为完成',
                          status: 'achieved',
                          receipt_refs: [receiptId],
                        },
                      ],
                      clarification: null,
                      answer: 'condition_not_met',
                    }),
                  },
                },
              ],
            },
            usage: { total_tokens: 20 },
          },
        };
      },
    };
    const depsWithDriver: ConversationDeps = {
      ...baseDeps(followupHarness),
      runDriver: driver,
    };

    let driverClosed = false;
    const closeDriver = async () => {
      if (driverClosed) return;
      driverClosed = true;
      await driver.shutdown();
    };
    try {
      const admitted = await admitDueFollowup(depsWithDriver, eventRow.id);
      expect(admitted.kind).toBe('admitted');
      if (admitted.kind !== 'admitted') throw new Error('followup was not admitted');

      // Wait until the real RuntimeLoop reaches model call 1.
      const promptText = await call1Entered.promise;
      expect(promptText).toContain(originalText);
      expect(promptText).not.toContain('已覆盖原复查请求的会话摘要');
      expect(promptText).not.toContain('later unrelated user message after registration');
      expect(promptText).not.toContain('later unrelated assistant message after registration');

      // Verify persisted R3 freeze in PostgreSQL has empty manifest/messages/summary and original user input.
      const runRow = (
        await pool.query<{ profile: string | null; revision: string | null }>(
          `SELECT frozen_context->>'execution_profile' AS profile,
                  frozen_context->>'authorization_revision' AS revision
             FROM agent_runs WHERE id=$1`,
          [admitted.runId],
        )
      ).rows[0];
      expect(runRow).toEqual({ profile: 'compact-memory/1', revision: 'delegation/1' });

      const persistedR3 = await withTransaction(pool, (client) =>
        readR3Context(client, {
          ownerId: owner.userId,
          conversationId,
          runId: admitted.runId,
          userMessageId: originalUserMsgId,
        }),
      );
      expect(persistedR3).toEqual({
        manifest: { message_ids: [] },
        summary: null,
        messages: [],
        input: {
          type: 'user',
          message_id: originalUserMsgId,
          content: originalText,
        },
      });

      // Scenario 3: Manual /compact request on followup Run must reject with COMPACT_NO_CONTENT & zero side effects.
      await expect(
        requestRuntimeCompactPause(
          depsWithDriver,
          owner.userId,
          conversationId,
          admitted.runId,
          'manual_compact',
          randomUUID(),
        ),
      ).rejects.toMatchObject({ errorCode: 'COMPACT_NO_CONTENT', code: 409 });
      expect(
        (
          await pool.query(
            `SELECT
              (SELECT count(*)::int FROM harness_pauses WHERE run_id=$1) AS pauses,
              (SELECT count(*)::int FROM compact_operations WHERE run_id=$1) AS compacts`,
            [admitted.runId],
          )
        ).rows[0],
      ).toEqual({ pauses: 0, compacts: 0 });

      // Scenario 4: Pause the running followup Run via real user pause -> RuntimeLoop persists v4 snapshot -> continue!
      const paused = await requestConversationPause(
        depsWithDriver,
        owner.userId,
        conversationId,
        admitted.runId,
        { reason: 'user', purpose: 'none' },
        randomUUID(),
      );
      releaseCall1.resolve();

      // Wait until the real RuntimeLoop reaches the safe-point and transitions the Run to paused.
      const pauseDeadline = Date.now() + 10_000;
      let runStatus = 'running';
      while (Date.now() < pauseDeadline) {
        const row = (
          await pool.query<{ status: string }>('SELECT status FROM agent_runs WHERE id=$1', [
            admitted.runId,
          ])
        ).rows[0];
        runStatus = row?.status ?? 'running';
        if (runStatus === 'paused') break;
        await delay(30);
      }
      expect(runStatus).toBe('paused');

      // Wait for attempt 1's driver execution and advisory lock to finish cleanly before continuing.
      await closeDriver();

      const driver2 = createRunDriver(pool);
      const depsWithDriver2: ConversationDeps = {
        ...baseDeps(followupHarness),
        runDriver: driver2,
      };
      try {
        // Continue the paused server-owned followup Run; resumeRun hands off directly to driver2.
        const continued = await continueConversationPause(
          depsWithDriver2,
          owner.userId,
          conversationId,
          admitted.runId,
          randomUUID(),
          { pause_id: paused.pause_id },
          randomUUID(),
        );
        expect(continued.serverOwned).toBe(true);
        expect(continued.runId).toBe(admitted.runId);

        const doneDeadline = Date.now() + 10_000;
        let finalRow: { status: string; attempts: number } | undefined;
        while (Date.now() < doneDeadline) {
          finalRow = (
            await pool.query<{ status: string; attempts: number }>(
              `SELECT status, (SELECT count(*)::int FROM run_attempts WHERE run_id=agent_runs.id) AS attempts
                 FROM agent_runs WHERE id=$1`,
              [admitted.runId],
            )
          ).rows[0];
          if (finalRow?.status === 'done') break;
          await delay(30);
        }
        expect(finalRow).toEqual({ status: 'done', attempts: 2 });
        expect(modelCalls).toBe(2);
      } finally {
        await driver2.shutdown();
      }
    } finally {
      releaseCall1.resolve();
      await closeDriver();
    }
  }, 30_000);
});
