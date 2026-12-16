import { createFixtureConversation } from '../helpers/bot-conversation.js';
import { expectApplicationRejection } from '../helpers/application-error.js';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool } from 'pg';
import type { DocumentApprovalActionResult, DocumentApprovalReceipt } from '@along/contracts';
import { withTransaction } from '../../src/db/transaction.js';
import {
  confirmDocumentApproval,
  rejectDocumentApproval,
} from '../../src/agent/run/approvals/document-decision.js';
import {
  getApprovalDetail,
  readApprovalActivity,
  rejectApproval,
} from '../../src/features/approvals/public.js';
import {
  bindDocumentApprovalApply,
  createDocumentApproval,
  DocumentProposalOperationError,
  validateDocumentApprovalApply,
  validateDocumentApprovalsDone,
} from '../../src/features/approvals/document/document-service.js';
import { hasRejectedDocumentApproval } from '../../src/features/approvals/document/document-query.js';
import {
  readDocumentApprovalDecision,
  readDocumentApprovalReceipt,
} from '../../src/features/approvals/decision.js';
import type { CreateDocumentApprovalInput } from '../../src/features/approvals/document/document-evidence.js';
import {
  configureWorkspaceRegistry,
  getWorkspaceGrant,
} from '../../src/features/workspaces/public.js';
import { readWorkspaceFile } from '../../src/features/workspaces/read/files.js';
import {
  executeLocalInvocation,
  executeNonTransactionalInvocation,
  executeReadOnlyInvocation,
  reserveInvocation,
} from '../../src/agent/tools/invocations/invocations.js';
import { readRunDocumentEvidence } from '../../src/agent/tools/evidence/run-evidence.js';
import { seedAdmittedSession as seedSession } from './setup.js';
import { startConversationRun } from '../../src/agent/run/admit-message.js';
import { createContextPolicy } from '../../src/features/conversations/public.js';
import type { HarnessServices } from '../../src/agent/execution/contracts.js';
import { loadTimeContext } from '../../src/features/time/context.js';
import {
  createIntegrationDatabase,
  databaseUrl,
  seedApproval,
  type IntegrationDatabase,
} from './setup.js';
import { configureTestModel, controlledModelDeps } from '../helpers/model-selection.js';

const maybe = databaseUrl ? describe : describe.skip;
maybe('document approval PostgreSQL authority and frozen content', () => {
  let database: IntegrationDatabase;
  let pool: Pool;
  const roots: string[] = [];
  beforeAll(async () => {
    database = await createIntegrationDatabase();
    pool = database.pool;
  });
  afterAll(async () => {
    await configureWorkspaceRegistry([]);
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
    await database?.close();
  });
  async function fresh(content = '\uFEFFprefix\r\nold  \r\nsuffix\n') {
    const actor = await seedSession(pool, {});
    await configureTestModel(pool, actor.userId, 'approval-test-model');
    const root = await mkdtemp(join(tmpdir(), 'along-document-approval-test-'));
    roots.push(root);
    await writeFile(join(root, 'memo.txt'), content);
    await writeFile(join(root, 'other.txt'), content);
    await configureWorkspaceRegistry([
      {
        workspace_id: 'document-test',
        label: 'Documents',
        owner_id: actor.userId,
        root,
        readable_paths: ['memo.txt', 'other.txt'],
        writable_paths: ['memo.txt', 'other.txt'],
      },
    ]);
    const workspaceGrant = getWorkspaceGrant(actor.userId, 'document-test');
    const started = await startConversationRun(
      controlledModelDeps({
        pool,
        timeContext: loadTimeContext('fixture-v1'),
        harness: {
          maxIterations: 24,
          maxTokens: 8000,
          contextPolicy: createContextPolicy({ completionCap: 512, model: 'approval-test-model' }),
          // oxlint-disable-next-line require-yield -- Failure-only provider intentionally emits no events.
          model: async function* () {
            throw new Error('approval tests never invoke a model');
          },
        } satisfies HarnessServices,
      }),
      actor.userId,
      randomUUID(),
      {
        conversation_id: await createFixtureConversation(pool, actor.userId),
        execution: 'harness',
        authorization_revision: 'delegation/1',
        workspace_ids: ['document-test'],
        raw_text: 'Replace the document literal.',
        idempotency_key: randomUUID(),
      },
      null,
    );
    if (!started.context) throw new Error('real harness Run context missing');
    const ctx = started.context;
    const readArgs = { workspace_id: 'document-test', path: 'memo.txt' };
    const reserved = await reserveInvocation(pool, ctx, {
      callKey: 'read/1',
      toolId: 'workspace_read',
      args: readArgs,
      executionKind: 'read_only',
    });
    await executeReadOnlyInvocation(
      pool,
      ctx,
      { invocationId: reserved.invocationId, toolId: 'workspace_read', args: readArgs },
      async () => ({
        status: 'ok',
        result: {
          ...(await readWorkspaceFile(ctx.ownerId, ctx.workspaceGrants![0]!, 'memo.txt')),
          workspace_id: 'document-test',
        },
      }),
    );
    const evidence = await withTransaction(pool, (client) => readRunDocumentEvidence(client, ctx));
    const baseRead = evidence.reads[0];
    if (!baseRead) throw new Error('accepted read fixture missing');
    const input: CreateDocumentApprovalInput = {
      ownerId: ctx.ownerId,
      conversationId: ctx.conversationId,
      runId: ctx.runId,
      workspaceGrant,
      relativePath: 'memo.txt',
      baseRead,
      oldText: 'old',
      newText: 'new',
      evidence,
    };
    async function propose(
      change: Partial<CreateDocumentApprovalInput> = {},
      failAfterCreate = false,
    ): Promise<DocumentApprovalReceipt> {
      const actual = { ...input, ...change };
      const changeArg =
        'change' in actual && actual.change
          ? actual.change
          : {
              kind: 'literal' as const,
              old_text: 'oldText' in actual ? (actual.oldText ?? '') : '',
              new_text: 'newText' in actual ? (actual.newText ?? '') : '',
            };
      const args = {
        read_invocation_id: actual.baseRead.invocation_id,
        change: changeArg,
      };
      const reservation = await reserveInvocation(pool, ctx, {
        callKey: `proposal/${randomUUID()}`,
        toolId: 'workspace_propose_replace',
        args,
        executionKind: 'local',
      });
      const outcome = await executeLocalInvocation(
        pool,
        ctx,
        { invocationId: reservation.invocationId, toolId: 'workspace_propose_replace', args },
        async (client) => {
          const receipt = await createDocumentApproval(client, actual);
          if (failAfterCreate) throw new Error('acceptance unavailable');
          return { status: 'ok', result: { kind: 'document_approval', approval: receipt } };
        },
      );
      if (outcome.status !== 'ok' || outcome.result.kind !== 'document_approval')
        throw new Error('proposal was not accepted');
      return outcome.result.approval;
    }
    return { actor, ctx, root, input, propose };
  }
  function confirmBody(receipt: DocumentApprovalReceipt, idempotency_key = randomUUID()) {
    return {
      presentation_hash: receipt.presentation_hash,
      seen_content: receipt.preview.body,
      idempotency_key,
    };
  }
  it('reapplies migration 0016 without rebuilding authority or altering previous ledgers', async () => {
    const before = (await pool.query('SELECT version FROM schema_migrations ORDER BY version'))
      .rows;
    const migration = await readFile(
      new URL('../../../../infra/migrations/0016_document_approvals.sql', import.meta.url),
      'utf8',
    );
    await pool.query(migration);
    expect(
      (await pool.query('SELECT version FROM schema_migrations ORDER BY version')).rows,
    ).toEqual(before);
    expect(before.filter((row: { version: string }) => row.version === '0016')).toHaveLength(1);
  });
  it('freezes a real accepted read and exact preview; confirm authorizes only and persistent replay retains original decision', async () => {
    const f = await fresh();
    const receipt = await f.propose();
    const original = await readFile(join(f.root, 'memo.txt'));
    expect(receipt.exact_new_content).toBe('\uFEFFprefix\r\nnew  \r\nsuffix\n');
    const body = confirmBody(receipt);
    expect(
      await confirmDocumentApproval({ pool }, f.ctx.ownerId, receipt.approval_id, body),
    ).toEqual({ approval_id: receipt.approval_id, status: 'approved', duplicate: false });
    expect(
      await confirmDocumentApproval({ pool }, f.ctx.ownerId, receipt.approval_id, body),
    ).toMatchObject({ status: 'approved', duplicate: true });
    expect(await readFile(join(f.root, 'memo.txt'))).toEqual(original);
    expect((await pool.query('SELECT count(*)::int AS n FROM tasks')).rows[0]?.n).toBe(0);
    expect(
      (
        await pool.query(
          'SELECT count(*)::int AS n FROM document_approval_decisions WHERE target_approval_id=$1',
          [receipt.approval_id],
        )
      ).rows[0]?.n,
    ).toBe(1);
    expect(
      await withTransaction(pool, (client) =>
        readDocumentApprovalDecision(client, f.ctx.ownerId, receipt.approval_id),
      ),
    ).toMatchObject({ kind: 'document', status: 'approved', apply_invocation_id: null });
    expect(
      await withTransaction(pool, (client) =>
        readDocumentApprovalReceipt(client, f.ctx.ownerId, receipt.approval_id),
      ),
    ).toEqual(receipt);
    await expectApplicationRejection(
      confirmDocumentApproval({ pool }, f.ctx.ownerId, receipt.approval_id, {
        ...body,
        seen_content: body.seen_content + ' ',
      }),
      { status: 409 },
    );
    await expectApplicationRejection(
      rejectDocumentApproval({ pool }, f.ctx.ownerId, receipt.approval_id, {
        idempotency_key: randomUUID(),
      }),
      { status: 409 },
    );
  });
  it('projects actual decision times and keeps withdrawn workspace materials out of activity', async () => {
    const { actor, propose } = await fresh();
    const { userId: ownerId, sessionId } = actor;
    const pendingReminder = await seedApproval(pool, { ownerId });
    const rejectedReminder = await seedApproval(pool, { ownerId });
    await pool.query(`UPDATE approvals SET created_at=$2 WHERE id=ANY($1::uuid[])`, [
      [pendingReminder.id, rejectedReminder.id],
      '2025-01-01T00:00:00Z',
    ]);
    const document = await propose();
    await confirmDocumentApproval({ pool }, ownerId, document.approval_id, confirmBody(document));
    await rejectApproval({ pool }, ownerId, rejectedReminder.id, { idempotency_key: randomUUID() });
    const other = await seedSession(pool, {});
    const privateReminder = await seedApproval(pool, { ownerId: other.userId });
    const query = { ownerId, sessionId, limit: 30 };
    const approvalFacts = async () => ({
      reminders: (
        await pool.query('SELECT * FROM approvals WHERE owner_id=$1 ORDER BY id', [ownerId])
      ).rows,
      documents: (
        await pool.query('SELECT * FROM document_approvals WHERE owner_id=$1 ORDER BY id', [
          ownerId,
        ])
      ).rows,
      decisions: (
        await pool.query(
          'SELECT * FROM document_approval_decisions WHERE owner_id=$1 ORDER BY target_approval_id',
          [ownerId],
        )
      ).rows,
    });
    const before = await approvalFacts();
    const activity = await readApprovalActivity(pool, query);
    const documentStep = activity.find(
      (row) => row.id === `approval:document:${document.approval_id}`,
    );
    expect(documentStep).toMatchObject({
      category: 'approval',
      status: 'approved',
      recordedAt: before.decisions[0]!.created_at.toISOString(),
      href: expect.stringContaining(document.approval_id),
    });
    const rejectedFact = before.reminders.find((row) => row.id === rejectedReminder.id)!;
    expect(activity).toContainEqual(
      expect.objectContaining({
        id: `approval:reminder:${rejectedReminder.id}`,
        status: 'rejected',
        recordedAt: rejectedFact.decided_at.toISOString(),
        href: `/approvals/${rejectedReminder.id}`,
      }),
    );
    expect(activity).toContainEqual(
      expect.objectContaining({
        id: `approval:reminder:${pendingReminder.id}`,
        status: 'pending',
        recordedAt: '2025-01-01T00:00:00.000Z',
      }),
    );
    expect(activity.map((row) => row.recordedAt)).toEqual(
      activity
        .map((row) => row.recordedAt)
        .toSorted()
        .reverse(),
    );
    expect(await readApprovalActivity(pool, { ...query, limit: 1 })).toEqual(activity.slice(0, 1));
    expect(JSON.stringify(activity)).not.toContain(privateReminder.id);
    expect(
      (await getApprovalDetail({ pool }, ownerId, pendingReminder.id)).detail.echo_text,
    ).toContain('明天 9:20 喝水');
    await expectApplicationRejection(
      readApprovalActivity(pool, { ...query, sessionId: other.sessionId }),
      { status: 401 },
    );
    await configureWorkspaceRegistry([]);
    const withdrawn = await readApprovalActivity(pool, query);
    const withdrawnDocument = withdrawn.find((row) => row.id === documentStep?.id);
    expect(withdrawnDocument).toMatchObject({
      status: 'approved',
      recordedAt: documentStep?.recordedAt,
    });
    expect(withdrawnDocument?.href).toBeUndefined();
    expect(withdrawnDocument?.detail).toBeUndefined();
    for (const sensitive of ['memo.txt', 'document-test', document.preview.body]) {
      expect(JSON.stringify(withdrawn)).not.toContain(sensitive);
    }
    expect(await approvalFacts()).toEqual(before);
    await pool.query('UPDATE sessions SET revoked_at=now() WHERE id=$1', [sessionId]);
    await expectApplicationRejection(readApprovalActivity(pool, query), { status: 401 });
  });
  it('freezes and confirms a full-content proposal against the accepted read without changing the file', async () => {
    const f = await fresh('\uFEFFold\r\n内容\n');
    const base = f.input;
    const receipt = await withTransaction(pool, (client) =>
      createDocumentApproval(client, {
        ...base,
        change: { kind: 'full', new_content: '新内容\r\n' },
      }),
    );
    expect(receipt.preview.before).toBe('\uFEFFold\r\n内容\n');
    expect(receipt.preview.after).toBe('新内容\r\n');
    expect(receipt.exact_new_content).toBe('新内容\r\n');
    expect(receipt.base_read_invocation_id).toBe(f.input.baseRead.invocation_id);
    await expect(
      confirmDocumentApproval({ pool }, f.ctx.ownerId, receipt.approval_id, {
        ...confirmBody(receipt),
        seen_content: receipt.preview.body + ' ',
      }),
    ).rejects.toMatchObject({ errorCode: 'PRESENTATION_MISMATCH' });
    await expect(
      confirmDocumentApproval({ pool }, f.ctx.ownerId, receipt.approval_id, confirmBody(receipt)),
    ).resolves.toMatchObject({ status: 'approved' });
    expect(await readFile(join(f.root, 'memo.txt'), 'utf8')).toBe('\uFEFFold\r\n内容\n');
  });
  it('uses the same literal rules and exact-text validation for change proposals', async () => {
    const f = await fresh('old old');
    const base = f.input;
    await expect(
      withTransaction(pool, (client) =>
        createDocumentApproval(client, {
          ...base,
          change: { kind: 'literal', old_text: 'old', new_text: 'new' },
        }),
      ),
    ).rejects.toMatchObject({ reason: 'literal_not_unique' });
    await expect(
      withTransaction(pool, (client) =>
        createDocumentApproval(client, {
          ...base,
          change: { kind: 'full', new_content: 'invalid\0text' },
        }),
      ),
    ).rejects.toThrow();
    const receipt = await withTransaction(pool, (client) =>
      createDocumentApproval(client, {
        ...base,
        change: { kind: 'literal', old_text: 'old old', new_text: 'new' },
      }),
    );
    expect(receipt.exact_new_content).toBe('new');
    expect(receipt.preview.before).toBe('old old');
  });
  it('rejects an unchanged full proposal and a forged full-read source without creating approvals', async () => {
    const f = await fresh('');
    const base = f.input;
    await expect(
      withTransaction(pool, (client) =>
        createDocumentApproval(client, {
          ...base,
          change: { kind: 'full', new_content: '' },
        }),
      ),
    ).rejects.toMatchObject({ reason: 'unchanged' });
    await expect(
      withTransaction(pool, (client) =>
        createDocumentApproval(client, {
          ...base,
          baseRead: { ...base.baseRead, run_id: randomUUID() },
          change: { kind: 'full', new_content: 'replacement' },
        }),
      ),
    ).rejects.toThrow();
    expect(
      (
        await pool.query('SELECT count(*)::int AS n FROM document_approvals WHERE run_id=$1', [
          f.ctx.runId,
        ])
      ).rows[0]?.n,
    ).toBe(0);
    const receipt = await withTransaction(pool, (client) =>
      createDocumentApproval(client, {
        ...base,
        change: { kind: 'full', new_content: 'replacement' },
      }),
    );
    expect(receipt.preview.before).toBe('');
    expect(receipt.preview.after).toBe('replacement');
  });
  it('reports rejected approvals only for the bound owner, conversation and Run', async () => {
    const f = await fresh();
    const binding = {
      ownerId: f.ctx.ownerId,
      conversationId: f.ctx.conversationId,
      runId: f.ctx.runId,
    };
    const rejected = () =>
      withTransaction(pool, (client) => hasRejectedDocumentApproval(client, binding));
    expect(await rejected()).toBe(false);
    const receipt = await f.propose();
    expect(await rejected()).toBe(false);
    await rejectDocumentApproval({ pool }, f.ctx.ownerId, receipt.approval_id, {
      idempotency_key: randomUUID(),
    });
    expect(await rejected()).toBe(true);
    expect(
      await withTransaction(pool, (client) =>
        hasRejectedDocumentApproval(client, { ...binding, runId: randomUUID() }),
      ),
    ).toBe(false);
    expect(
      await withTransaction(pool, (client) =>
        hasRejectedDocumentApproval(client, { ...binding, ownerId: randomUUID() }),
      ),
    ).toBe(false);
  });
  it('rejects a quote-heavy proposal whose serialized confirmation exceeds the HTTP body bound before persisting approval or suspension', async () => {
    const content = '"'.repeat(36_000);
    const f = await fresh(content);
    expect(f.input.baseRead.result.content).toBe(content);
    const proposal = f.propose({ oldText: content, newText: 'x' });
    await expect(proposal).rejects.toBeInstanceOf(DocumentProposalOperationError);
    await expect(proposal).rejects.toMatchObject({
      reason: 'range_too_large',
    });
    expect(
      (
        await pool.query('SELECT count(*)::int AS n FROM document_approvals WHERE run_id=$1', [
          f.ctx.runId,
        ])
      ).rows[0]?.n,
    ).toBe(0);
    expect(
      (
        await pool.query(
          'SELECT count(*)::int AS n FROM document_approval_decisions WHERE owner_id=$1',
          [f.ctx.ownerId],
        )
      ).rows[0]?.n,
    ).toBe(0);
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM tool_invocations WHERE run_id=$1 AND tool_id='workspace_apply_replace'",
          [f.ctx.runId],
        )
      ).rows[0]?.n,
    ).toBe(0);
    expect(
      (
        await pool.query(
          'SELECT status,waiting_checkpoint_id,waiting_invocation_id,waiting_approval_id FROM agent_runs WHERE id=$1',
          [f.ctx.runId],
        )
      ).rows[0],
    ).toEqual({
      status: 'running',
      waiting_checkpoint_id: null,
      waiting_invocation_id: null,
      waiting_approval_id: null,
    });
    expect(await readFile(join(f.root, 'memo.txt'), 'utf8')).toBe(content);
  });
  it('keeps a near-boundary escaped preview with BOM and CRLF exactly confirmable', async () => {
    const oldText = '"'.repeat(32_000);
    const content = '\uFEFF\r\n' + oldText + '\\\t\r\n尾\n';
    const f = await fresh(content);
    const receipt = await f.propose({ oldText, newText: 'x' });
    const body = confirmBody(receipt);
    const requestBytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
    expect(requestBytes).toBeGreaterThan(128_000);
    expect(requestBytes).toBeLessThanOrEqual(131_072);
    expect(receipt.preview.before).toBe(content);
    expect(receipt.exact_new_content).toBe('\uFEFF\r\nx\\\t\r\n尾\n');
    expect(
      await confirmDocumentApproval({ pool }, f.ctx.ownerId, receipt.approval_id, body),
    ).toMatchObject({ status: 'approved', duplicate: false });
    expect(await readFile(join(f.root, 'memo.txt'), 'utf8')).toBe(content);
  });
  it('rejects preview/hash mismatch, another owner and accepted read forgery without deciding', async () => {
    const forged = await fresh();
    await expect(
      forged.propose({ baseRead: { ...forged.input.baseRead, run_id: randomUUID() } }),
    ).rejects.toThrow();
    const f = await fresh();
    const receipt = await f.propose();
    await expectApplicationRejection(
      confirmDocumentApproval({ pool }, randomUUID(), receipt.approval_id, confirmBody(receipt)),
      { status: 403 },
    );
    await expect(
      confirmDocumentApproval({ pool }, f.ctx.ownerId, receipt.approval_id, {
        ...confirmBody(receipt),
        seen_content: receipt.preview.body.trim() + '\n',
      }),
    ).rejects.toMatchObject({ errorCode: 'PRESENTATION_MISMATCH' });
    await expect(
      confirmDocumentApproval({ pool }, f.ctx.ownerId, receipt.approval_id, {
        ...confirmBody(receipt),
        presentation_hash: '0'.repeat(64),
      }),
    ).rejects.toMatchObject({ errorCode: 'PRESENTATION_MISMATCH' });
    expect(
      (await pool.query('SELECT state FROM document_approvals WHERE id=$1', [receipt.approval_id]))
        .rows[0]?.state,
    ).toBe('pending');
    expect(
      (
        await pool.query(
          'SELECT count(*)::int AS n FROM document_approval_decisions WHERE target_approval_id=$1',
          [receipt.approval_id],
        )
      ).rows[0]?.n,
    ).toBe(0);
  });
  it('rolls back the approval with invocation acceptance failure and rejects ambiguous, unchanged, stale and untried replacement proposals', async () => {
    const rollback = await fresh();
    await expect(rollback.propose({}, true)).rejects.toThrow('acceptance unavailable');
    expect(
      (
        await pool.query('SELECT count(*)::int AS n FROM document_approvals WHERE run_id=$1', [
          rollback.ctx.runId,
        ])
      ).rows[0]?.n,
    ).toBe(0);
    const f = await fresh();
    await expect(
      withTransaction(pool, (client) =>
        createDocumentApproval(client, { ...f.input, oldText: '', newText: 'new' }),
      ),
    ).rejects.toThrow();
    await expect(
      withTransaction(pool, (client) =>
        createDocumentApproval(client, { ...f.input, oldText: 'old', newText: 'old' }),
      ),
    ).rejects.toThrow();
    await expect(
      withTransaction(pool, (client) =>
        createDocumentApproval(client, { ...f.input, oldText: 'missing' }),
      ),
    ).rejects.toThrow();
    await expect(
      withTransaction(pool, (client) =>
        createDocumentApproval(client, { ...f.input, oldText: 'i' }),
      ),
    ).rejects.toThrow();
    await writeFile(join(f.root, 'memo.txt'), 'externally changed');
    await expect(
      withTransaction(pool, (client) => createDocumentApproval(client, f.input)),
    ).rejects.toThrow('version_changed');
    await writeFile(join(f.root, 'memo.txt'), f.input.baseRead.result.content);
    const receipt = await f.propose();
    await confirmDocumentApproval(
      { pool },
      f.ctx.ownerId,
      receipt.approval_id,
      confirmBody(receipt),
    );
    await expect(
      withTransaction(pool, (client) => createDocumentApproval(client, f.input)),
    ).rejects.toThrow('zero-write conflict');
  });
  it('binds one apply invocation immutably and validates the same binding at dispatch', async () => {
    const f = await fresh();
    const receipt = await f.propose();
    await confirmDocumentApproval(
      { pool },
      f.ctx.ownerId,
      receipt.approval_id,
      confirmBody(receipt),
    );
    async function reserveApply(slot: string) {
      return reserveInvocation(pool, f.ctx, {
        callKey: slot,
        toolId: 'workspace_apply_replace',
        args: { approval_id: receipt.approval_id },
        executionKind: 'non_transactional',
      });
    }
    const first = await reserveApply('apply/first');
    const binding = {
      ...f.ctx,
      approvalId: receipt.approval_id,
      invocationId: first.invocationId,
      workspaceGrant: f.input.workspaceGrant,
    };
    await withTransaction(pool, (client) => bindDocumentApprovalApply(client, binding));
    await withTransaction(pool, (client) => validateDocumentApprovalApply(client, binding));
    await expect(reserveApply('apply/another')).rejects.toThrow();
    await expect(
      pool.query('UPDATE document_approvals SET apply_invocation_id=$2 WHERE id=$1', [
        receipt.approval_id,
        randomUUID(),
      ]),
    ).rejects.toThrow();
    await expect(
      withTransaction(pool, (client) =>
        validateDocumentApprovalApply(client, { ...binding, runId: randomUUID() }),
      ),
    ).rejects.toThrow();
  });
  it('keeps real zero-write conflict rows immutable, creates one successor, and refuses pending successor done', async () => {
    const f = await fresh();
    const first = await f.propose();
    await confirmDocumentApproval({ pool }, f.ctx.ownerId, first.approval_id, confirmBody(first));
    const args = { approval_id: first.approval_id };
    const reserved = await reserveInvocation(pool, f.ctx, {
      callKey: 'apply/conflict',
      toolId: 'workspace_apply_replace',
      args,
      executionKind: 'non_transactional',
    });
    const conflict = await executeNonTransactionalInvocation(
      pool,
      f.ctx,
      {
        invocationId: reserved.invocationId,
        toolId: 'workspace_apply_replace',
        args,
      },
      {
        validateDispatch: async (client, _context, binding) => {
          await validateDocumentApprovalApply(client, {
            ...f.ctx,
            workspaceGrant: f.input.workspaceGrant,
            approvalId: first.approval_id,
            invocationId: binding.invocationId,
          });
        },
        execute: async (binding) => ({
          ...binding,
          evidenceRef: 'document-test:zero-write-conflict',
          result: {
            status: 'ok',
            result: {
              kind: 'conflict',
              workspace_id: first.workspace_id,
              path: first.relative_path,
              approval_id: first.approval_id,
              invocation_id: binding.invocationId,
              args_hash: binding.argsHash,
              base_version: first.base_version,
              actual_version: first.base_version,
              reason: 'identity_changed',
              zero_write: true,
            },
          },
        }),
      },
    );
    expect(conflict.status).toBe('ok');
    const frozenBefore = (
      await pool.query('SELECT * FROM document_approvals WHERE id=$1', [first.approval_id])
    ).rows[0];
    const readArgs = { workspace_id: 'document-test', path: 'memo.txt' };
    const reread = await reserveInvocation(pool, f.ctx, {
      callKey: 'read/after-conflict',
      toolId: 'workspace_read',
      args: readArgs,
      executionKind: 'read_only',
    });
    await executeReadOnlyInvocation(
      pool,
      f.ctx,
      {
        invocationId: reread.invocationId,
        toolId: 'workspace_read',
        args: readArgs,
      },
      async () => ({
        status: 'ok',
        result: {
          ...(await readWorkspaceFile(f.ctx.ownerId, f.input.workspaceGrant, 'memo.txt')),
          workspace_id: 'document-test',
        },
      }),
    );
    const evidence = await withTransaction(pool, (client) =>
      readRunDocumentEvidence(client, f.ctx),
    );
    const baseRead = evidence.reads.find((read) => read.invocation_id === reread.invocationId);
    if (!baseRead) throw new Error('fresh conflict read missing');
    await expect(
      withTransaction(pool, (client) => createDocumentApproval(client, { ...f.input, evidence })),
    ).rejects.toThrow('zero-write conflict');
    const successor = await f.propose({ baseRead, evidence });
    expect(successor.replaces_approval_id).toBe(first.approval_id);
    expect(
      (await pool.query('SELECT * FROM document_approvals WHERE id=$1', [first.approval_id]))
        .rows[0],
    ).toEqual(frozenBefore);
    await expect(
      pool.query(
        `INSERT INTO document_approvals
      (id,owner_id,conversation_id,run_id,workspace_id,workspace_grant,relative_path,base_read_invocation_id,
       base_version,exact_new_content,new_version,presentation_version,presentation_hash,preview,replaces_approval_id)
      SELECT $2,owner_id,conversation_id,run_id,workspace_id,workspace_grant,relative_path,base_read_invocation_id,
       base_version,exact_new_content,new_version,presentation_version,presentation_hash,preview,replaces_approval_id
      FROM document_approvals WHERE id=$1`,
        [successor.approval_id, randomUUID()],
      ),
    ).rejects.toThrow();
    await expect(f.propose({ baseRead, evidence })).rejects.toThrow();
    await expectApplicationRejection(
      withTransaction(pool, (client) => validateDocumentApprovalsDone(client, f.ctx, evidence)),
      { status: 409 },
    );
    await rejectDocumentApproval({ pool }, f.ctx.ownerId, successor.approval_id, {
      idempotency_key: randomUUID(),
    });
    await expectApplicationRejection(
      withTransaction(pool, (client) => validateDocumentApprovalsDone(client, f.ctx, evidence)),
      { status: 409 },
    );
    await expect(
      pool.query('UPDATE document_approvals SET replaces_approval_id=NULL WHERE id=$1', [
        successor.approval_id,
      ]),
    ).rejects.toThrow();
  });
  it('binds persistent idempotency to the target and protects global apply invocation uniqueness', async () => {
    const f = await fresh();
    const first = await f.propose();
    const key = randomUUID();
    await confirmDocumentApproval(
      { pool },
      f.ctx.ownerId,
      first.approval_id,
      confirmBody(first, key),
    );
    const readArgs = { workspace_id: 'document-test', path: 'other.txt' };
    const reserved = await reserveInvocation(pool, f.ctx, {
      callKey: 'read/other-target',
      toolId: 'workspace_read',
      args: readArgs,
      executionKind: 'read_only',
    });
    await executeReadOnlyInvocation(
      pool,
      f.ctx,
      {
        invocationId: reserved.invocationId,
        toolId: 'workspace_read',
        args: readArgs,
      },
      async () => ({
        status: 'ok',
        result: {
          ...(await readWorkspaceFile(f.ctx.ownerId, f.input.workspaceGrant, 'other.txt')),
          workspace_id: 'document-test',
        },
      }),
    );
    const evidence = await withTransaction(pool, (client) =>
      readRunDocumentEvidence(client, f.ctx),
    );
    const baseRead = evidence.reads.find((read) => read.invocation_id === reserved.invocationId);
    if (!baseRead) throw new Error('other target read missing');
    const second = await f.propose({ relativePath: 'other.txt', baseRead, evidence });
    await expectApplicationRejection(
      confirmDocumentApproval(
        { pool },
        f.ctx.ownerId,
        second.approval_id,
        confirmBody(second, key),
      ),
      { status: 409 },
    );
    expect(
      (await pool.query('SELECT state FROM document_approvals WHERE id=$1', [second.approval_id]))
        .rows[0]?.state,
    ).toBe('pending');
    await confirmDocumentApproval({ pool }, f.ctx.ownerId, second.approval_id, confirmBody(second));
    const apply = await reserveInvocation(pool, f.ctx, {
      callKey: 'apply/unique-target',
      toolId: 'workspace_apply_replace',
      args: { approval_id: first.approval_id },
      executionKind: 'non_transactional',
    });
    await expect(
      withTransaction(pool, (client) =>
        bindDocumentApprovalApply(client, {
          ...f.ctx,
          workspaceGrant: f.input.workspaceGrant,
          approvalId: second.approval_id,
          invocationId: apply.invocationId,
        }),
      ),
    ).rejects.toThrow();
    expect(
      (
        await pool.query('SELECT apply_invocation_id FROM document_approvals WHERE id=$1', [
          second.approval_id,
        ])
      ).rows[0]?.apply_invocation_id,
    ).toBeNull();
  });
  it('serializes concurrent decisions, prevents terminal authorization, and retains append-only frozen rows', async () => {
    const f = await fresh();
    const receipt = await f.propose();
    const results = await Promise.allSettled([
      confirmDocumentApproval({ pool }, f.ctx.ownerId, receipt.approval_id, confirmBody(receipt)),
      rejectDocumentApproval({ pool }, f.ctx.ownerId, receipt.approval_id, {
        idempotency_key: randomUUID(),
      }),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    await expect(
      pool.query("UPDATE document_approvals SET exact_new_content='tampered' WHERE id=$1", [
        receipt.approval_id,
      ]),
    ).rejects.toThrow();
    await expect(
      pool.query("UPDATE document_approvals SET state='pending' WHERE id=$1", [
        receipt.approval_id,
      ]),
    ).rejects.toThrow();
    await expect(
      pool.query('DELETE FROM document_approvals WHERE id=$1', [receipt.approval_id]),
    ).rejects.toThrow();
    await expect(
      pool.query(
        'UPDATE document_approval_decisions SET request_hash=$2 WHERE target_approval_id=$1',
        [receipt.approval_id, 'a'.repeat(64)],
      ),
    ).rejects.toThrow();
    await expect(
      pool.query('DELETE FROM document_approval_decisions WHERE target_approval_id=$1', [
        receipt.approval_id,
      ]),
    ).rejects.toThrow();
    const cancelled = await fresh();
    const pending = await cancelled.propose();
    const cancelling = await pool.connect();
    let attempted: Promise<DocumentApprovalActionResult>;
    try {
      await cancelling.query('BEGIN');
      await cancelling.query('SELECT id FROM run_attempts WHERE id=$1 FOR UPDATE', [
        cancelled.ctx.attemptId,
      ]);
      await cancelling.query('SELECT id FROM agent_runs WHERE id=$1 FOR UPDATE', [
        cancelled.ctx.runId,
      ]);
      attempted = confirmDocumentApproval(
        { pool },
        cancelled.ctx.ownerId,
        pending.approval_id,
        confirmBody(pending),
      );
      await cancelling.query(
        "UPDATE run_attempts SET status='fenced_out',ended_at=clock_timestamp() WHERE id=$1",
        [cancelled.ctx.attemptId],
      );
      await cancelling.query(
        "UPDATE agent_runs SET status='cancelled',ended_at=clock_timestamp() WHERE id=$1",
        [cancelled.ctx.runId],
      );
      await cancelling.query('COMMIT');
    } finally {
      await cancelling.query('ROLLBACK');
      cancelling.release();
    }
    await expectApplicationRejection(attempted, { status: 409 });
    expect(
      (await pool.query('SELECT state FROM document_approvals WHERE id=$1', [pending.approval_id]))
        .rows[0]?.state,
    ).toBe('pending');
  });
});
