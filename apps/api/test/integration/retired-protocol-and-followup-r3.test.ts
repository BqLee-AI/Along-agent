import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { requestRuntimeCompactPause } from '../../src/agent/compact/runtime-compact.js';
import type { ConversationDeps, HarnessServices } from '../../src/agent/execution/contracts.js';
import { createRunDriver } from '../../src/agent/execution/driver/driver.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { admitDueFollowup } from '../../src/agent/run/event-followup.js';
import { stopReleaseWaiting } from '../../src/agent/run/maintenance/release-stop.js';
import { continueConversationPause, requestConversationPause } from '../../src/agent/run/pause.js';
import {
  cancelConversationRun,
  getRunView,
  resumeConversationRun,
} from '../../src/agent/run/run-actions.js';
import {
  confirmDocumentApproval,
  rejectDocumentApproval,
} from '../../src/agent/run/approvals/document-decision.js';
import { readRunDocumentEvidence } from '../../src/agent/tools/evidence/run-evidence.js';
import { withTransaction } from '../../src/db/transaction.js';
import {
  createDocumentApproval,
  createTaskApproval,
  readDocumentApprovalDetail,
} from '../../src/features/approvals/public.js';
import {
  freezeCompact,
  publishCompact,
} from '../../src/features/conversations/compact/compact-store.js';
import {
  canConfirmDocumentApprovalRun,
  createContextPolicy,
  freezeR3Context,
  readR3Context,
} from '../../src/features/conversations/public.js';
import {
  appendCheckpoint,
  listConversationEvents,
  listRunEvents,
} from '../../src/features/conversations/run/checkpoints.js';
import { insertMessage } from '../../src/features/conversations/run/messages.js';
import { insertAttempt, insertRun } from '../../src/features/conversations/run/repository.js';
import { appendEvent } from '../../src/features/conversations/run/run-state.js';
import {
  enqueueDueFollowups,
  registerFollowupFromSource,
} from '../../src/features/followups/public.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import {
  configureWorkspaceRegistry,
  getWorkspaceGrant,
  type WorkspaceRegistration,
} from '../../src/features/workspaces/public.js';
import { readWorkspaceFile } from '../../src/features/workspaces/read/files.js';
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
const model = 'retired-and-followup-r3-model';

const harness: HarnessServices = {
  maxIterations: 8,
  maxTokens: 8000,
  contextPolicy: createContextPolicy({ completionCap: 512, model }),
  // oxlint-disable-next-line require-yield -- Default fixture never invokes model unless overridden.
  model: async function* () {
    throw new Error('fixture model should not run automatically');
  },
};

maybe('L1-B retired protocol isolation, SSE v2 pagination, and followup R3 freeze', () => {
  let database: IntegrationDatabase;
  let root: string;
  const workspaces: WorkspaceRegistration[] = [];

  beforeAll(async () => {
    database = await createIntegrationDatabase();
    root = await mkdtemp(join(tmpdir(), 'along-l1b-acceptance-'));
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

  async function seedRetiredWaitingRun(options: {
    profile: 'v6' | 'pause/1' | 'pause-memory/1';
    readOnlyBot?: boolean;
  }) {
    const { pool } = database;
    const owner = await seedAdmittedSession(pool);
    await configureTestModel(pool, owner.userId, model);
    const conversationId = await createFixtureConversation(pool, owner.userId);
    const runId = randomUUID();
    const attemptId = randomUUID();
    const invocationId = randomUUID();
    const checkpointId = randomUUID();
    const userMessageId = await insertMessage(pool, {
      ownerId: owner.userId,
      conversationId,
      role: 'user',
      content: 'retired historical waiting request',
      requestId: randomUUID(),
    });
    const frozenContext: Record<string, unknown> = {
      execution_lifecycle: 'request-bound',
      messageRefs: [userMessageId],
      ...(options.profile === 'v6' ? {} : { execution_profile: options.profile }),
    };
    const approvalId = await withTransaction(pool, async (client) => {
      await insertRun(client, {
        runId,
        ownerId: owner.userId,
        conversationId,
        agentRevision: 'retired/test',
        mode: 'chat',
        maxIterations: 8,
        maxTokens: 8000,
        execution: 'harness',
        allowlist: ['list_tasks'],
        frozenContext,
        inputMessageId: userMessageId,
      });
      await insertAttempt(client, { ownerId: owner.userId, runId, attemptId, attemptNo: 1 });
      const approval = await createTaskApproval(client, {
        ownerId: owner.userId,
        conversationId,
        originalText: 'retired historical waiting request',
        wallTime: '2027-06-01T09:20:00',
        timezoneId: 'Asia/Shanghai',
        fold: 0,
        foldChoice: 'none',
        offsetSeconds: 28800,
        fireAtUtc: '2027-06-01T01:20:00Z',
        tzdbVersion: timeContext.tzdb_version,
      });
      await client.query(
        `INSERT INTO tool_invocations(invocation_id,owner_id,conversation_id,run_id,call_key,
          first_attempt_id,first_request_id,tool_id,args_hash,args_bytes,execution_kind,
          frozen_context,state,outcome_kind,result_version,approval_id,accepted_result,
          accepted_attempt_id,accepted_request_id,accepted_at)
         VALUES($1,$2,$3,$4,'harness/1',$5,$6,'propose_task',repeat('0',64),2,'local',
          '{}'::jsonb,'completed','approval_pending',1,$7,$8::jsonb,$5,$6,now())`,
        [
          invocationId,
          owner.userId,
          conversationId,
          runId,
          attemptId,
          randomUUID(),
          approval.approvalId,
          JSON.stringify({
            status: 'ok',
            result: { kind: 'approval', approval: { approvalId: approval.approvalId } },
          }),
        ],
      );
      await appendCheckpoint(client, {
        ownerId: owner.userId,
        attemptId,
        seq: 1,
        kind: 'thread.started',
        payloadJson: JSON.stringify({
          type: 'thread.started',
          payload: {
            conversation_id: conversationId,
            run_id: runId,
            stream_protocol_version: 'v1',
            ruleset_id: timeContext.ruleset_id,
            tzdb_version: timeContext.tzdb_version,
          },
          request_id: 'retired-start',
        }),
        protocol: 'v1',
      });
      const snapshotPayload =
        options.profile === 'v6'
          ? {
              version: 2,
              message_refs: [userMessageId],
              tool_refs: [invocationId],
              next_call_no: 2,
              usage: { iterations: 1, tokens: 10 },
              waiting: { invocation_id: invocationId, approval_id: approval.approvalId },
            }
          : {
              version: 3,
              message_refs: [userMessageId],
              tool_refs: [invocationId],
              next_call_no: 2,
              usage: { iterations: 1, tokens: 10 },
              waiting: { invocation_id: invocationId, approval_id: approval.approvalId },
              native_state: {
                protected_messages: [],
                units: [],
                hard_denied: '',
                closing_goal: false,
                pending_model: null,
              },
            };
      await client.query(
        `INSERT INTO run_checkpoints(id,owner_id,attempt_id,seq,kind,payload,stream_protocol_version)
         VALUES($1,$2,$3,2,'harness_snapshot',$4::jsonb,$5)`,
        [
          checkpointId,
          owner.userId,
          attemptId,
          JSON.stringify(snapshotPayload),
          options.profile === 'v6' ? 'harness/v2' : 'harness/v3',
        ],
      );
      await client.query(
        `UPDATE agent_runs SET status='suspended_approval',waiting_checkpoint_id=$2,
          waiting_invocation_id=$3,waiting_approval_id=$4 WHERE id=$1`,
        [runId, checkpointId, invocationId, approval.approvalId],
      );
      await client.query("UPDATE run_attempts SET status='done',ended_at=now() WHERE id=$1", [
        attemptId,
      ]);
      if (options.readOnlyBot) {
        await client.query(
          `INSERT INTO legacy_history_bots(owner_id, bot_id)
           SELECT owner_id, bot_id FROM conversations WHERE id=$1`,
          [conversationId],
        );
      }
      return approval.approvalId;
    });
    return { owner, conversationId, runId, attemptId, checkpointId, invocationId, approvalId };
  }

  it('rejects resume on retired waiting Runs with 409 (404 for foreign), allows explicit stop without fabricating v2 facts, and keeps legacy_history_bots read-only', async () => {
    const deps = baseDeps();
    const foreign = await seedAdmittedSession(database.pool);

    // 1. Retired v6 waiting Run stopped via stopReleaseWaiting
    const v6 = await seedRetiredWaitingRun({ profile: 'v6' });
    await expect(
      resumeConversationRun(deps, foreign.userId, v6.conversationId, v6.runId, randomUUID(), {
        checkpoint_id: v6.checkpointId,
        idempotency_key: randomUUID(),
      }),
    ).rejects.toMatchObject({ errorCode: 'NOT_FOUND', code: 404 });
    await expect(
      resumeConversationRun(deps, v6.owner.userId, v6.conversationId, v6.runId, randomUUID(), {
        checkpoint_id: v6.checkpointId,
        idempotency_key: randomUUID(),
      }),
    ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT', code: 400010 });
    expect((await getRunView(deps, v6.owner.userId, v6.conversationId, v6.runId)).can_resume).toBe(
      false,
    );

    const stopKey = randomUUID();
    const stopped = await stopReleaseWaiting(deps, {
      runId: v6.runId,
      idempotencyKey: stopKey,
      waiting: {
        checkpoint: v6.checkpointId,
        invocation: v6.invocationId,
        approval: v6.approvalId,
      },
    });
    expect(stopped).toEqual({ runId: v6.runId, status: 'cancelled', idempotencyKey: stopKey });
    expect(await listRunEvents(database.pool, v6.owner.userId, v6.runId)).toEqual([]);
    expect(
      (
        await database.pool.query(
          `SELECT status, waiting_checkpoint_id, waiting_invocation_id, waiting_approval_id, goal_result
             FROM agent_runs WHERE id=$1`,
          [v6.runId],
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
        await database.pool.query(
          `SELECT c.kind, c.stream_protocol_version
             FROM run_checkpoints c JOIN run_attempts a ON a.id=c.attempt_id
            WHERE a.run_id=$1 ORDER BY c.event_seq ASC`,
          [v6.runId],
        )
      ).rows,
    ).toEqual([
      { kind: 'thread.started', stream_protocol_version: 'v1' },
      { kind: 'harness_snapshot', stream_protocol_version: 'harness/v2' },
      { kind: 'thread.cancelled', stream_protocol_version: 'retired' },
    ]);

    // 2. Retired pause-memory/1 waiting Run stopped via cancelConversationRun
    const v7 = await seedRetiredWaitingRun({ profile: 'pause-memory/1' });
    await expect(
      resumeConversationRun(deps, v7.owner.userId, v7.conversationId, v7.runId, randomUUID(), {
        checkpoint_id: v7.checkpointId,
        idempotency_key: randomUUID(),
      }),
    ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT', code: 400010 });
    const cancelled = await cancelConversationRun(
      deps,
      v7.owner.userId,
      v7.conversationId,
      v7.runId,
      randomUUID(),
      { idempotency_key: randomUUID(), reason: 'user_cancelled' },
    );
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.goal_result).toBeUndefined();
    expect(await listRunEvents(database.pool, v7.owner.userId, v7.runId)).toEqual([]);
    expect(
      (
        await database.pool.query(
          `SELECT status, waiting_checkpoint_id, goal_result FROM agent_runs WHERE id=$1`,
          [v7.runId],
        )
      ).rows[0],
    ).toEqual({ status: 'cancelled', waiting_checkpoint_id: null, goal_result: null });

    // 3. legacy_history_bots read-only protection must still block cancellation and stopReleaseWaiting
    const readOnly = await seedRetiredWaitingRun({ profile: 'pause/1', readOnlyBot: true });
    await expect(
      cancelConversationRun(
        deps,
        readOnly.owner.userId,
        readOnly.conversationId,
        readOnly.runId,
        randomUUID(),
        { idempotency_key: randomUUID(), reason: 'user_cancelled' },
      ),
    ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT', code: 400010 });
    await expect(
      stopReleaseWaiting(deps, {
        runId: readOnly.runId,
        idempotencyKey: randomUUID(),
        waiting: {
          checkpoint: readOnly.checkpointId,
          invocation: readOnly.invocationId,
          approval: readOnly.approvalId,
        },
      }),
    ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT', code: 400010 });
    expect(
      (await database.pool.query('SELECT status FROM agent_runs WHERE id=$1', [readOnly.runId]))
        .rows[0]?.status,
    ).toBe('suspended_approval');
  });

  it('isolates retired v1 checkpoints and paginates pure v2, pure v1, and mixed v1/v2 histories continuously', async () => {
    const { pool } = database;
    const owner = await seedAdmittedSession(pool);

    // Pure v1 historical conversation
    const pureV1Conv = await createFixtureConversation(pool, owner.userId);
    const pureV1Run = randomUUID();
    const pureV1Attempt = randomUUID();
    await withTransaction(pool, async (client) => {
      const inputMessageId = await insertMessage(client, {
        ownerId: owner.userId,
        conversationId: pureV1Conv,
        role: 'user',
        content: 'pure v1 input',
        requestId: null,
      });
      await insertRun(client, {
        runId: pureV1Run,
        ownerId: owner.userId,
        conversationId: pureV1Conv,
        agentRevision: 'legacy/v1',
        mode: 'chat',
        maxIterations: 4,
        maxTokens: 1000,
        execution: 'harness',
        allowlist: [],
        frozenContext: {},
        inputMessageId,
      });
      await insertAttempt(client, {
        ownerId: owner.userId,
        runId: pureV1Run,
        attemptId: pureV1Attempt,
        attemptNo: 1,
      });
      await appendCheckpoint(client, {
        ownerId: owner.userId,
        attemptId: pureV1Attempt,
        seq: 1,
        kind: 'message.delta',
        payloadJson: JSON.stringify({
          type: 'message.delta',
          payload: { conversation_id: pureV1Conv, run_id: pureV1Run, delta: 'old-v1' },
          request_id: 'req-v1',
        }),
        protocol: 'v1',
      });
    });
    expect(await listRunEvents(pool, owner.userId, pureV1Run)).toEqual([]);
    expect(
      await listConversationEvents(pool, {
        ownerId: owner.userId,
        conversationId: pureV1Conv,
        afterSeq: null,
        limit: 10,
      }),
    ).toEqual([]);
    expect(
      (
        await pool.query(
          `SELECT count(*)::int n FROM run_checkpoints WHERE attempt_id=$1 AND stream_protocol_version='v1'`,
          [pureV1Attempt],
        )
      ).rows[0]?.n,
    ).toBe(1);

    // Pure v2 conversation
    const pureV2Conv = await createFixtureConversation(pool, owner.userId);
    const pureV2Run = randomUUID();
    const pureV2Attempt = randomUUID();
    await withTransaction(pool, async (client) => {
      const inputMessageId = await insertMessage(client, {
        ownerId: owner.userId,
        conversationId: pureV2Conv,
        role: 'user',
        content: 'pure v2 input',
        requestId: null,
      });
      await insertRun(client, {
        runId: pureV2Run,
        ownerId: owner.userId,
        conversationId: pureV2Conv,
        agentRevision: 'active/v2',
        mode: 'chat',
        maxIterations: 4,
        maxTokens: 1000,
        execution: 'harness',
        allowlist: [],
        frozenContext: {
          execution_profile: 'compact-memory/1',
          authorization_revision: 'delegation/1',
        },
        inputMessageId,
      });
      await insertAttempt(client, {
        ownerId: owner.userId,
        runId: pureV2Run,
        attemptId: pureV2Attempt,
        attemptNo: 1,
      });
      const binding = {
        ownerId: owner.userId,
        conversationId: pureV2Conv,
        runId: pureV2Run,
        attemptId: pureV2Attempt,
        requestId: 'req-v2',
      };
      await appendEvent(client, binding, 'thread.started', {
        conversation_id: pureV2Conv,
        run_id: pureV2Run,
        stream_protocol_version: 'v2',
        ruleset_id: timeContext.ruleset_id,
        tzdb_version: timeContext.tzdb_version,
        authorization_revision: 'delegation/1',
        execution_lifecycle: 'server-owned',
      });
      await appendEvent(client, binding, 'message.delta', {
        conversation_id: pureV2Conv,
        run_id: pureV2Run,
        delta: 'pure-v2-delta',
      });
      await appendEvent(client, binding, 'thread.completed', {
        conversation_id: pureV2Conv,
        run_id: pureV2Run,
        approval_id: null,
        goal_result: {
          status: 'completed',
          outcomes: [{ description: '完成', status: 'achieved', receipt_refs: [] }],
          clarification: null,
          answer: 'pure-v2-delta',
        },
      });
    });
    const pureV2Events = await listRunEvents(pool, owner.userId, pureV2Run);
    expect(pureV2Events.map((e) => e.type)).toEqual([
      'thread.started',
      'message.delta',
      'thread.completed',
    ]);
    expect(pureV2Events.every((e) => e.protocol_version === 'v2')).toBe(true);

    // Mixed v1/v2 conversation with interleaved event_seq and small page limit (limit = 2)
    const mixedConv = await createFixtureConversation(pool, owner.userId);
    const mixedV1Run = randomUUID();
    const mixedV1Attempt = randomUUID();
    const mixedV2Run = randomUUID();
    const mixedV2Attempt = randomUUID();
    await withTransaction(pool, async (client) => {
      const mixedInputId = await insertMessage(client, {
        ownerId: owner.userId,
        conversationId: mixedConv,
        role: 'user',
        content: 'mixed input',
        requestId: null,
      });
      for (const [runId, attemptId, frozen] of [
        [mixedV1Run, mixedV1Attempt, {}],
        [
          mixedV2Run,
          mixedV2Attempt,
          { execution_profile: 'compact-memory/1', authorization_revision: 'delegation/1' },
        ],
      ] as const) {
        await insertRun(client, {
          runId,
          ownerId: owner.userId,
          conversationId: mixedConv,
          agentRevision: 'mixed/test',
          mode: 'chat',
          maxIterations: 4,
          maxTokens: 1000,
          execution: 'harness',
          allowlist: [],
          frozenContext: frozen,
          inputMessageId: mixedInputId,
        });
        await insertAttempt(client, { ownerId: owner.userId, runId, attemptId, attemptNo: 1 });
      }
      const addV1 = (attemptId: string, runId: string, label: string) =>
        appendCheckpoint(client, {
          ownerId: owner.userId,
          attemptId,
          kind: 'message.delta',
          payloadJson: JSON.stringify({
            type: 'message.delta',
            payload: { conversation_id: mixedConv, run_id: runId, delta: label },
            request_id: 'mixed-v1',
          }),
          protocol: 'v1',
        });
      const addV2 = (label: string) =>
        appendEvent(
          client,
          {
            ownerId: owner.userId,
            conversationId: mixedConv,
            runId: mixedV2Run,
            attemptId: mixedV2Attempt,
            requestId: 'mixed-v2',
          },
          'message.delta',
          { conversation_id: mixedConv, run_id: mixedV2Run, delta: label },
        );
      // Leading v1 rows exceed page size (limit=2) to prove filtering runs before LIMIT.
      await addV1(mixedV1Attempt, mixedV1Run, 'v1-1');
      await addV1(mixedV1Attempt, mixedV1Run, 'v1-2');
      await addV2('v2-A');
      await addV1(mixedV2Attempt, mixedV2Run, 'v1-interleaved-on-v2-run');
      await addV2('v2-B');
      await addV1(mixedV1Attempt, mixedV1Run, 'v1-3');
      await addV1(mixedV1Attempt, mixedV1Run, 'v1-4');
      await addV2('v2-C');
      await addV2('v2-D');
      await addV1(mixedV2Attempt, mixedV2Run, 'v1-tail-on-v2-run');
      await addV2('v2-E');
    });

    const convDeltas: string[] = [];
    const convPageSizes: number[] = [];
    let afterSeq: number | null = null;
    while (true) {
      const page = await listConversationEvents(pool, {
        ownerId: owner.userId,
        conversationId: mixedConv,
        afterSeq,
        limit: 2,
      });
      if (page.length === 0) break;
      convPageSizes.push(page.length);
      for (const ev of page) {
        expect(ev.protocol_version).toBe('v2');
        expect(ev.type).toBe('message.delta');
        if (ev.type === 'message.delta') convDeltas.push(ev.payload.delta);
      }
      afterSeq = page.at(-1)!.seq;
    }
    expect(convPageSizes).toEqual([2, 2, 1]);
    expect(convDeltas).toEqual(['v2-A', 'v2-B', 'v2-C', 'v2-D', 'v2-E']);

    const runDeltas: string[] = [];
    const runPageSizes: number[] = [];
    let runAfter: number | null = null;
    while (true) {
      const page = await listConversationEvents(pool, {
        ownerId: owner.userId,
        conversationId: mixedConv,
        runId: mixedV2Run,
        afterSeq: runAfter,
        limit: 2,
      });
      if (page.length === 0) break;
      runPageSizes.push(page.length);
      for (const ev of page) {
        expect(ev.protocol_version).toBe('v2');
        if (ev.type === 'message.delta') runDeltas.push(ev.payload.delta);
      }
      runAfter = page.at(-1)!.seq;
    }
    expect(runPageSizes).toEqual([2, 2, 1]);
    expect(runDeltas).toEqual(['v2-A', 'v2-B', 'v2-C', 'v2-D', 'v2-E']);

    // listRunEvents also filters out interleaved v1 checkpoints cleanly.
    const allRunEvents = await listRunEvents(pool, owner.userId, mixedV2Run);
    expect(
      allRunEvents.map((e) => (e.type === 'message.delta' ? e.payload.delta : e.type)),
    ).toEqual(['v2-A', 'v2-B', 'v2-C', 'v2-D', 'v2-E']);

    // Verify all 6 historical v1 checkpoints remain intact and unmutated
    expect(
      (
        await pool.query(
          `SELECT count(*)::int n
             FROM run_checkpoints c JOIN run_attempts a ON a.id=c.attempt_id
             JOIN agent_runs r ON r.id=a.run_id
            WHERE r.conversation_id=$1 AND c.stream_protocol_version='v1'`,
          [mixedConv],
        )
      ).rows[0]?.n,
    ).toBe(6);
  });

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

  it('recovers an orphaned retired server-owned delegation/1 + pause/1 Run with retired terminal facts instead of fabricating v2 goal_result', async () => {
    const { pool } = database;
    const owner = await seedAdmittedSession(pool);
    const conversationId = await createFixtureConversation(pool, owner.userId);
    const runId = randomUUID();
    const attemptId = randomUUID();
    const userMessageId = await insertMessage(pool, {
      ownerId: owner.userId,
      conversationId,
      role: 'user',
      content: 'historical server-owned pause/1 followup run',
      requestId: randomUUID(),
    });
    await withTransaction(pool, async (client) => {
      await insertRun(client, {
        runId,
        ownerId: owner.userId,
        conversationId,
        agentRevision: 'retired/orphan',
        mode: 'chat',
        maxIterations: 8,
        maxTokens: 8000,
        execution: 'harness',
        allowlist: ['workspace_read'],
        frozenContext: {
          execution_profile: 'pause/1',
          execution_lifecycle: 'server-owned',
          authorization_revision: 'delegation/1',
        },
        inputMessageId: userMessageId,
      });
      await insertAttempt(client, { ownerId: owner.userId, runId, attemptId, attemptNo: 1 });
      await appendCheckpoint(client, {
        ownerId: owner.userId,
        attemptId,
        seq: 1,
        kind: 'thread.started',
        payloadJson: JSON.stringify({
          type: 'thread.started',
          payload: {
            conversation_id: conversationId,
            run_id: runId,
            stream_protocol_version: 'v1',
            ruleset_id: timeContext.ruleset_id,
            tzdb_version: timeContext.tzdb_version,
          },
          request_id: 'retired-orphan-start',
        }),
        protocol: 'v1',
      });
    });

    const driver = createRunDriver(pool, { orphanScanIntervalMs: 100 });
    try {
      const deadline = Date.now() + 10_000;
      let runRow: { status: string; goal_result: unknown } | undefined;
      while (Date.now() < deadline) {
        runRow = (
          await pool.query<{ status: string; goal_result: unknown }>(
            'SELECT status, goal_result FROM agent_runs WHERE id=$1',
            [runId],
          )
        ).rows[0];
        if (runRow?.status === 'failed') break;
        await delay(30);
      }
      expect(runRow).toEqual({ status: 'failed', goal_result: null });
      expect(
        (
          await pool.query<{ status: string }>('SELECT status FROM run_attempts WHERE id=$1', [
            attemptId,
          ])
        ).rows[0],
      ).toEqual({ status: 'fenced_out' });
      expect(
        (
          await pool.query<{ kind: string; stream_protocol_version: string }>(
            `SELECT c.kind, c.stream_protocol_version
               FROM run_checkpoints c JOIN run_attempts a ON a.id=c.attempt_id
              WHERE a.run_id=$1 ORDER BY c.event_seq ASC`,
            [runId],
          )
        ).rows,
      ).toEqual([
        { kind: 'thread.started', stream_protocol_version: 'v1' },
        { kind: 'thread.failed', stream_protocol_version: 'retired' },
      ]);
      expect(await listRunEvents(pool, owner.userId, runId)).toEqual([]);
    } finally {
      await driver.shutdown();
    }
  }, 30_000);

  it('forbids confirming retired delegation/1 + pause-memory/1 document waiting points, terminates them atomically on rejection, and preserves already-approved replays', async () => {
    const { pool } = database;
    const owner = await seedAdmittedSession(pool);
    await configureTestModel(pool, owner.userId, model);
    const workspaceRoot = await realpath(await mkdtemp(join(root, 'retired-doc-reject-')));
    const docPath = 'brief.md';
    const originalBody = 'Heading\nPENDING\n';
    await writeFile(join(workspaceRoot, docPath), originalBody, { mode: 0o600 });
    const workspaceId = `retired-docs-${owner.userId}`;
    workspaces.push({
      workspace_id: workspaceId,
      owner_id: owner.userId,
      label: 'Retired Docs',
      root: workspaceRoot,
      readable_paths: [docPath],
      writable_paths: [docPath],
    });
    await configureWorkspaceRegistry(workspaces);
    const grant = getWorkspaceGrant(owner.userId, workspaceId);
    const observed = await readWorkspaceFile(owner.userId, grant, docPath);
    if (observed.kind !== 'read') throw new Error('expected readable fixture file');
    const observedRead = observed;

    async function seedRetiredDocumentWaitingRun(preApprovedKey?: string) {
      const conversationId = await createFixtureConversation(pool, owner.userId);
      const runId = randomUUID();
      const attemptId = randomUUID();
      const readInvocationId = randomUUID();
      const proposeInvocationId = randomUUID();
      const checkpointId = randomUUID();
      const userMessageId = await insertMessage(pool, {
        ownerId: owner.userId,
        conversationId,
        role: 'user',
        content: 'Edit brief.md',
        requestId: randomUUID(),
      });
      const receipt = await withTransaction(pool, async (client) => {
        await insertRun(client, {
          runId,
          ownerId: owner.userId,
          conversationId,
          agentRevision: 'retired/doc-wait',
          mode: 'chat',
          maxIterations: 8,
          maxTokens: 8000,
          execution: 'harness',
          allowlist: ['workspace_read', 'workspace_propose_replace', 'workspace_apply_replace'],
          frozenContext: {
            execution_profile: 'pause-memory/1',
            execution_lifecycle: 'request-bound',
            authorization_revision: 'delegation/1',
            workspaceGrants: [grant],
          },
          inputMessageId: userMessageId,
        });
        await insertAttempt(client, { ownerId: owner.userId, runId, attemptId, attemptNo: 1 });
        await client.query(
          `INSERT INTO tool_invocations(invocation_id,owner_id,conversation_id,run_id,call_key,
            first_attempt_id,first_request_id,tool_id,args_hash,args_bytes,execution_kind,
            frozen_context,state,outcome_kind,result_version,accepted_result,
            accepted_attempt_id,accepted_request_id,accepted_at)
           VALUES($1,$2,$3,$4,'harness/1',$5,$6,'workspace_read',repeat('1',64),2,'read_only',
            $7::jsonb,'completed','success',1,$8::jsonb,$5,$6,now())`,
          [
            readInvocationId,
            owner.userId,
            conversationId,
            runId,
            attemptId,
            randomUUID(),
            JSON.stringify({ workspaceGrant: grant }),
            JSON.stringify({
              status: 'ok',
              result: { ...observedRead, workspace_id: workspaceId },
            }),
          ],
        );
        const created = await createDocumentApproval(client, {
          ownerId: owner.userId,
          conversationId,
          runId,
          workspaceGrant: grant,
          relativePath: docPath,
          baseRead: {
            kind: 'read',
            invocation_id: readInvocationId,
            owner_id: owner.userId,
            conversation_id: conversationId,
            run_id: runId,
            workspace_id: workspaceId,
            registration_digest: grant.registration_digest,
            relative_path: docPath,
            accepted_at: new Date().toISOString(),
            created_at: new Date().toISOString(),
            result: observedRead,
          },
          change: { kind: 'literal', old_text: 'PENDING', new_text: 'DONE' },
          evidence: { reads: [], applies: [] },
        });
        await client.query(
          `INSERT INTO tool_invocations(invocation_id,owner_id,conversation_id,run_id,call_key,
            first_attempt_id,first_request_id,tool_id,args_hash,args_bytes,execution_kind,
            frozen_context,state,outcome_kind,result_version,approval_id,accepted_result,
            accepted_attempt_id,accepted_request_id,accepted_at)
           VALUES($1,$2,$3,$4,'harness/2',$5,$6,'workspace_propose_replace',repeat('2',64),2,'local',
            $7::jsonb,'completed','approval_pending',1,$8,$9::jsonb,$5,$6,now())`,
          [
            proposeInvocationId,
            owner.userId,
            conversationId,
            runId,
            attemptId,
            randomUUID(),
            JSON.stringify({ workspaceGrant: grant }),
            created.approval_id,
            JSON.stringify({
              status: 'ok',
              result: { kind: 'document_approval', approval: created },
            }),
          ],
        );
        const legacySnapshot = {
          version: 2,
          message_refs: [userMessageId],
          tool_refs: [readInvocationId, proposeInvocationId],
          next_call_no: 3,
          usage: { iterations: 1, tokens: 30 },
          waiting: { invocation_id: proposeInvocationId, approval_id: created.approval_id },
        };
        await client.query(
          `INSERT INTO run_checkpoints(id,owner_id,attempt_id,seq,kind,payload,stream_protocol_version)
           VALUES($1,$2,$3,1,'harness_snapshot',$4::jsonb,'harness/v2')`,
          [checkpointId, owner.userId, attemptId, JSON.stringify(legacySnapshot)],
        );
        await client.query(
          `UPDATE agent_runs SET status='suspended_approval',waiting_checkpoint_id=$2,
            waiting_invocation_id=$3,waiting_approval_id=$4 WHERE id=$1`,
          [runId, checkpointId, proposeInvocationId, created.approval_id],
        );
        await client.query("UPDATE run_attempts SET status='done',ended_at=now() WHERE id=$1", [
          attemptId,
        ]);
        if (preApprovedKey) {
          await client.query(`UPDATE document_approvals SET state='approved' WHERE id=$1`, [
            created.approval_id,
          ]);
          const requestHash = createHash('sha256')
            .update(
              JSON.stringify({
                action: 'confirm',
                approval_id: created.approval_id,
                presentation_hash: created.presentation_hash,
                seen_content: created.preview.body,
              }),
              'utf8',
            )
            .digest('hex');
          await client.query(
            `INSERT INTO document_approval_decisions
              (owner_id,idempotency_key,target_approval_id,action,request_hash,decision)
             VALUES($1,$2,$3,'confirm',$4,'approved')`,
            [owner.userId, preApprovedKey, created.approval_id, requestHash],
          );
        }
        return created;
      });
      return { conversationId, runId, attemptId, checkpointId, proposeInvocationId, receipt };
    }

    const deps = baseDeps();
    const pendingRun = await seedRetiredDocumentWaitingRun();

    // P2-2: RunView hides authorization/resume; detail stays readable; newly confirming is rejected (409).
    const view = await getRunView(deps, owner.userId, pendingRun.conversationId, pendingRun.runId);
    expect(view.can_resume).toBe(false);
    expect(view.can_authorize_waiting).toBe(false);
    const detail = await withTransaction(pool, (client) =>
      readDocumentApprovalDetail(
        client,
        owner.userId,
        pendingRun.receipt.approval_id,
        readRunDocumentEvidence,
        canConfirmDocumentApprovalRun,
      ),
    );
    expect(detail.state).toBe('pending');
    expect(detail.can_confirm).toBe(false);

    // Active compact-memory/1 Run (even while still running for early approval) stays confirmable.
    const activeEarlyConv = await createFixtureConversation(pool, owner.userId);
    const activeEarlyRunId = randomUUID();
    const activeEarlyInputId = await insertMessage(pool, {
      ownerId: owner.userId,
      conversationId: activeEarlyConv,
      role: 'user',
      content: 'active early approval',
      requestId: randomUUID(),
    });
    const activeCanConfirm = await withTransaction(pool, async (client) => {
      await insertRun(client, {
        runId: activeEarlyRunId,
        ownerId: owner.userId,
        conversationId: activeEarlyConv,
        agentRevision: 'active/early',
        mode: 'chat',
        maxIterations: 8,
        maxTokens: 8000,
        execution: 'harness',
        allowlist: ['workspace_read', 'workspace_propose_replace', 'workspace_apply_replace'],
        frozenContext: {
          execution_profile: 'compact-memory/1',
          execution_lifecycle: 'request-bound',
          authorization_revision: 'delegation/1',
          workspaceGrants: [grant],
        },
        inputMessageId: activeEarlyInputId,
      });
      return canConfirmDocumentApprovalRun(client, {
        ownerId: owner.userId,
        conversationId: activeEarlyConv,
        runId: activeEarlyRunId,
      });
    });
    expect(activeCanConfirm).toBe(true);
    await expect(
      confirmDocumentApproval(deps, owner.userId, pendingRun.receipt.approval_id, {
        presentation_hash: detail.presentation_hash,
        seen_content: detail.preview.body,
        idempotency_key: randomUUID(),
      }),
    ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT', code: 400010 });
    expect(
      (
        await pool.query<{ state: string }>('SELECT state FROM document_approvals WHERE id=$1', [
          pendingRun.receipt.approval_id,
        ])
      ).rows[0]?.state,
    ).toBe('pending');
    expect(await readFile(join(workspaceRoot, docPath), 'utf8')).toBe(originalBody);

    // P1-2: Terminal checkpoint write failure must roll back the entire rejection transaction.
    const triggerName = `fail_retired_doc_reject_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    await pool.query(`
      CREATE OR REPLACE FUNCTION ${triggerName}() RETURNS trigger AS $$
      BEGIN
        IF NEW.kind = 'thread.cancelled' THEN
          RAISE EXCEPTION 'simulated terminal checkpoint failure';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER ${triggerName} BEFORE INSERT ON run_checkpoints
        FOR EACH ROW EXECUTE FUNCTION ${triggerName}();
    `);
    try {
      await expect(
        rejectDocumentApproval(deps, owner.userId, pendingRun.receipt.approval_id, {
          idempotency_key: randomUUID(),
          reason: 'user_rejected',
        }),
      ).rejects.toThrow('simulated terminal checkpoint failure');
      expect(
        (
          await pool.query<{ state: string }>('SELECT state FROM document_approvals WHERE id=$1', [
            pendingRun.receipt.approval_id,
          ])
        ).rows[0]?.state,
      ).toBe('pending');
      expect(
        (
          await pool.query<{ status: string }>('SELECT status FROM agent_runs WHERE id=$1', [
            pendingRun.runId,
          ])
        ).rows[0]?.status,
      ).toBe('suspended_approval');
    } finally {
      await pool.query(
        `DROP TRIGGER IF EXISTS ${triggerName} ON run_checkpoints; DROP FUNCTION IF EXISTS ${triggerName}();`,
      );
    }

    // P1-2: First explicit rejection terminates the retired Run atomically with retired terminal facts.
    const rejectKey = randomUUID();
    const rejected = await rejectDocumentApproval(
      deps,
      owner.userId,
      pendingRun.receipt.approval_id,
      { idempotency_key: rejectKey, reason: 'user_rejected' },
    );
    expect(rejected).toEqual({
      approval_id: pendingRun.receipt.approval_id,
      status: 'rejected',
      duplicate: false,
    });
    expect(
      (
        await pool.query(
          `SELECT status, waiting_checkpoint_id, waiting_invocation_id, waiting_approval_id, goal_result
             FROM agent_runs WHERE id=$1`,
          [pendingRun.runId],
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
        await pool.query<{ kind: string; stream_protocol_version: string }>(
          `SELECT c.kind, c.stream_protocol_version
             FROM run_checkpoints c JOIN run_attempts a ON a.id=c.attempt_id
            WHERE a.run_id=$1 ORDER BY c.event_seq ASC`,
          [pendingRun.runId],
        )
      ).rows,
    ).toEqual([
      { kind: 'harness_snapshot', stream_protocol_version: 'harness/v2' },
      { kind: 'thread.cancelled', stream_protocol_version: 'retired' },
    ]);
    expect(await listRunEvents(pool, owner.userId, pendingRun.runId)).toEqual([]);
    expect(await readFile(join(workspaceRoot, docPath), 'utf8')).toBe(originalBody);

    // P1-2: Same-key idempotent replay returns duplicate without adding checkpoints or attempts.
    const replay = await rejectDocumentApproval(
      deps,
      owner.userId,
      pendingRun.receipt.approval_id,
      { idempotency_key: rejectKey, reason: 'user_rejected' },
    );
    expect(replay).toEqual({
      approval_id: pendingRun.receipt.approval_id,
      status: 'rejected',
      duplicate: true,
    });
    expect(
      (
        await pool.query<{ attempts: number; checkpoints: number }>(
          `SELECT
             (SELECT count(*)::int FROM run_attempts WHERE run_id=$1) AS attempts,
             (SELECT count(*)::int FROM run_checkpoints c JOIN run_attempts a ON a.id=c.attempt_id WHERE a.run_id=$1) AS checkpoints`,
          [pendingRun.runId],
        )
      ).rows[0],
    ).toEqual({ attempts: 1, checkpoints: 2 });

    // P1-2: Post-rejection resume returns 409 STATE_CONFLICT with zero new attempts.
    await expect(
      resumeConversationRun(
        deps,
        owner.userId,
        pendingRun.conversationId,
        pendingRun.runId,
        randomUUID(),
        { checkpoint_id: pendingRun.checkpointId, idempotency_key: randomUUID() },
      ),
    ).rejects.toMatchObject({ errorCode: 'STATE_CONFLICT', code: 400010 });

    // P2-2: Already-approved historical approval replay still succeeds without breaking idempotency.
    const approvedKey = randomUUID();
    const approvedRun = await seedRetiredDocumentWaitingRun(approvedKey);
    const approvedDetail = await withTransaction(pool, (client) =>
      readDocumentApprovalDetail(
        client,
        owner.userId,
        approvedRun.receipt.approval_id,
        readRunDocumentEvidence,
        canConfirmDocumentApprovalRun,
      ),
    );
    expect(approvedDetail.can_confirm).toBe(false);
    expect(
      await confirmDocumentApproval(deps, owner.userId, approvedRun.receipt.approval_id, {
        presentation_hash: approvedDetail.presentation_hash,
        seen_content: approvedDetail.preview.body,
        idempotency_key: approvedKey,
      }),
    ).toEqual({
      approval_id: approvedRun.receipt.approval_id,
      status: 'approved',
      duplicate: true,
    });
  }, 30_000);
});
