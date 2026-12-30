import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  configureWorkspaceRegistry,
  getWorkspaceGrant,
} from '../../src/features/workspaces/public.js';
import { invokeTool, reserveToolInvocation } from '../../src/agent/tools/gateway.js';
import {
  executeNonTransactionalInvocation,
  executeReadOnlyInvocation,
  reserveInvocation,
  ToolExecutionError,
} from '../../src/agent/tools/invocations/invocations.js';
import {
  readRunContextObservations,
  readRunContextSource,
} from '../../src/agent/tools/invocations/context-query.js';
import { readRunDocumentEvidence } from '../../src/agent/tools/evidence/run-evidence.js';
import { readObservationPage } from '../../src/agent/tools/observations/page.js';
import type { HarnessR3Snapshot } from '../../src/platform/harness-contracts';
import type {
  InvocationInput,
  ToolContext,
  ToolOutcome,
  ToolPayload,
} from '../../src/agent/tools/contracts.js';
import { seedContext, toolId as probeTool } from './tool-invocations-probe.js';
import { createIntegrationDatabase, databaseUrl, type IntegrationDatabase } from './setup.js';

const maybe = databaseUrl ? describe : describe.skip;
const version = 'a'.repeat(64);
function payload(outcome: ToolOutcome) {
  if (outcome.status !== 'ok') throw new Error(`Expected accepted data: ${outcome.status}`);
  return outcome.result;
}

maybe('immutable accepted context sources', () => {
  let database: IntegrationDatabase;
  const roots: string[] = [];
  beforeAll(async () => {
    database = await createIntegrationDatabase();
  });
  afterAll(async () => {
    await configureWorkspaceRegistry([]);
    await database?.close();
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  });

  async function fresh() {
    const ownerId = randomUUID();
    const root = await mkdtemp(join(tmpdir(), 'along-context-source-'));
    roots.push(root);
    await configureWorkspaceRegistry([
      {
        workspace_id: 'context-source',
        owner_id: ownerId,
        label: 'Context source',
        root,
        readable_paths: ['memo.txt'],
        writable_paths: ['memo.txt'],
      },
    ]);
    const ctx: ToolContext = {
      ...(await seedContext(database.pool, {
        ownerId,
        workspaceGrant: getWorkspaceGrant(ownerId, 'context-source'),
      })),
      allowlist: ['workspace_read', 'workspace_grep', 'workspace_list', 'read_run_observation'],
    };
    async function accept(toolId: string, result: ToolPayload) {
      const args =
        toolId === 'workspace_grep'
          ? { workspace_id: 'context-source', path: 'memo.txt', literal: 'needle' }
          : { workspace_id: 'context-source', path: 'memo.txt' };
      const input = {
        ...(await reserveToolInvocation(database.pool, ctx, {
          callKey: randomUUID(),
          toolId,
          args,
        })),
        toolId,
        args,
      };
      const normalizedResult =
        result.kind === 'read' || result.kind === 'list' || result.kind === 'search'
          ? ({ workspace_id: 'context-source', ...result } as ToolPayload)
          : result;
      return executeReadOnlyInvocation(database.pool, ctx, input, async () => ({
        status: 'ok',
        result: normalizedResult,
      }));
    }
    async function page(source: string, field = 'content', offset = 0, limit = 100000) {
      const toolId = 'read_run_observation';
      const args = { source_invocation_id: source, field, offset, limit };
      const input = {
        ...(await reserveToolInvocation(database.pool, ctx, {
          callKey: randomUUID(),
          toolId,
          args,
        })),
        toolId,
        args,
      };
      return { input, outcome: await invokeTool(database.pool, ctx, input) };
    }
    return { ctx, accept, page };
  }

  it('pages exact accepted Unicode, BOM and CRLF in bounded JSON and replays the same immutable page', async () => {
    const f = await fresh();
    const text = '\uFEFF😀\r\n"\\中文'.repeat(3000);
    const source = await f.accept('workspace_read', {
      kind: 'read',
      path: 'memo.txt',
      version,
      byte_length: Buffer.byteLength(text),
      content: text,
    });
    const before = (
      await database.pool.query(
        'SELECT accepted_result FROM tool_invocations WHERE invocation_id=$1',
        [source.invocationId],
      )
    ).rows[0];
    let offset = 0;
    let reconstructed = '';
    let first: { input: InvocationInput; outcome: ToolOutcome } | undefined;
    for (;;) {
      const current = await f.page(source.invocationId, 'content', offset);
      first ??= current;
      const value = payload(current.outcome);
      expect(value.kind).toBe('context_slice');
      if (value.kind !== 'context_slice' || !('content' in value))
        throw new Error('Expected content slice');
      expect(
        Buffer.byteLength(JSON.stringify({ status: 'ok', result: value })),
      ).toBeLessThanOrEqual(16384);
      expect(value).toMatchObject({
        source_result_version: 1,
        version,
        unit: 'unicode_scalar',
        offset,
        total: Array.from(text).length,
      });
      expect(value.end).toBeGreaterThan(offset);
      reconstructed += value.content;
      offset = value.end;
      if (!value.has_more) break;
    }
    expect(reconstructed).toBe(text);
    expect(await invokeTool(database.pool, f.ctx, first!.input)).toEqual({
      ...first!.outcome,
      replayed: true,
    });
    expect(
      (
        await database.pool.query(
          'SELECT accepted_result FROM tool_invocations WHERE invocation_id=$1',
          [source.invocationId],
        )
      ).rows[0],
    ).toEqual(before);
    expect(
      (
        await database.pool.query(
          'SELECT execution_kind FROM tool_invocations WHERE invocation_id=$1',
          [first!.input.invocationId],
        )
      ).rows[0],
    ).toEqual({ execution_kind: 'read_only' });
    expect(
      payload((await f.page(source.invocationId, 'content', offset + 10, 1)).outcome),
    ).toMatchObject({
      kind: 'context_slice',
      offset: offset + 10,
      end: offset + 10,
      content: '',
      has_more: false,
    });
    const client = await database.pool.connect();
    try {
      const evidence = await readRunDocumentEvidence(client, f.ctx);
      expect(evidence.reads.map((read) => read.invocation_id)).toEqual([source.invocationId]);
      expect(evidence.reads[0]?.result.content).toBe(text);
    } finally {
      client.release();
    }
  });

  it('retains stable search elements and failures; oversized elements fail explicitly and slices cannot recurse', async () => {
    const f = await fresh();
    const matches = [
      { path: 'memo.txt', line: 2, text: 'old date', version },
      { path: 'memo.txt', line: 3, text: 'new date', version: 'b'.repeat(64) },
      { path: 'memo.txt', line: 4, text: '"\\😀'.repeat(6000), version },
    ];
    const failures = [
      { kind: 'operation_error' as const, path: 'missing.txt', reason: 'not_found' as const },
    ];
    const source = await f.accept('workspace_grep', {
      kind: 'search',
      path: '',
      matches,
      failures,
    });
    const first = (await f.page(source.invocationId, 'matches', 0, 3)).outcome;
    expect(payload(first)).toMatchObject({
      kind: 'context_slice',
      items: matches.slice(0, 2),
      end: 2,
      total: 3,
      has_more: true,
      unit: 'items',
    });
    expect(payload((await f.page(source.invocationId, 'matches', 2, 1)).outcome)).toEqual({
      kind: 'operation_error',
      path: '',
      reason: 'range_too_large',
    });
    expect(payload((await f.page(source.invocationId, 'failures')).outcome)).toMatchObject({
      items: failures,
      total: 1,
    });
    expect(payload((await f.page(first.invocationId, 'matches')).outcome)).toEqual({
      kind: 'operation_error',
      path: '',
      reason: 'unsupported_source',
    });
    expect(payload((await f.page(source.invocationId, 'content')).outcome)).toEqual({
      kind: 'operation_error',
      path: '',
      reason: 'unsupported_source',
    });
    const entries = [
      { path: 'z.txt', kind: 'file' as const },
      { path: 'a', kind: 'directory' as const },
    ];
    const listed = await f.accept('workspace_list', { kind: 'list', path: '', entries, failures });
    expect(payload((await f.page(listed.invocationId, 'entries', 1, 1)).outcome)).toMatchObject({
      items: [entries[1]],
      offset: 1,
      end: 2,
      total: 2,
      has_more: false,
    });
    const client = await database.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM agent_runs WHERE id=$1 FOR UPDATE', [f.ctx.runId]);
      expect(
        await readRunContextObservations(client, f.ctx, [source.invocationId], { project: true }),
      ).toEqual([
        {
          view: 'projected',
          invocation_id: source.invocationId,
          tool_id: 'workspace_grep',
          outcome: 'ok',
          source: {
            kind: 'search',
            workspace_id: 'context-source',
            result_version: 1,
            omitted: true,
            path: '',
            matches_total: 3,
            failures_total: 1,
          },
        },
      ]);
      expect(await readRunContextSource(client, f.ctx, source.invocationId, 'full')).toMatchObject({
        view: 'full',
        result: { status: 'ok', result: { matches, failures } },
      });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('validates mixed retained views in bounded body batches without refetching projected-only bodies', async () => {
    const f = await fresh();
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) {
      const content = `accepted-${i}`;
      const outcome = await f.accept(
        'workspace_read',
        i === 0
          ? { kind: 'operation_error', path: 'memo.txt', reason: 'not_found' }
          : {
              kind: 'read',
              path: 'memo.txt',
              version,
              byte_length: Buffer.byteLength(content),
              content,
            },
      );
      ids.push(outcome.invocationId);
    }
    const units: HarnessR3Snapshot['native_state']['units'] = [];
    const client = await database.pool.connect();
    try {
      await client.query('BEGIN');
      for (const [i, id] of ids.entries()) {
        units.push({
          observation: await readRunContextSource(
            client,
            f.ctx,
            id,
            i === 7 ? 'projected' : 'full',
          ),
          entries: [],
          projected: i === 7,
          seen: true,
        });
      }
      const originalQuery = client.query;
      const query = originalQuery.bind(client);
      let metadataReads = 0;
      const bodyBatches: string[][] = [];
      const abort = new AbortController();
      let abortOnBody = false;
      client.query = (async (sql: string, values?: unknown[]) => {
        const result = await query(sql, values);
        if (sql.startsWith('SELECT invocation_id,tool_id,state,result_version')) metadataReads++;
        if (sql.startsWith('SELECT invocation_id,accepted_result,approval_id')) {
          bodyBatches.push(values?.[0] as string[]);
          if (abortOnBody) abort.abort();
        }
        return result;
      }) as typeof client.query;
      try {
        const views = await readRunContextObservations(client, f.ctx, ids, {
          project: true,
          retainedUnits: units,
        });
        expect(views[0]).toEqual(units[0]!.observation);
        expect(views.slice(1).map((view) => view.view)).toEqual(Array(7).fill('projected'));
        expect(views[7]).toEqual(units[7]!.observation);
        expect(metadataReads).toBe(2);
        expect(bodyBatches).toEqual([ids.slice(0, 1), ids.slice(1, 5), ids.slice(5, 7)]);

        const unit = units[1]!;
        await expect(
          readRunContextObservations(client, f.ctx, [ids[1]!], {
            project: true,
            retainedUnits: [
              { ...unit, observation: { ...unit.observation, tool_id: 'workspace_list' } },
            ],
          }),
        ).rejects.toThrow('snapshot observation differs from accepted result');

        metadataReads = 0;
        bodyBatches.length = 0;
        const pageArgs = {
          source_invocation_id: ids[1]!,
          field: 'content' as const,
          offset: 0,
          limit: 10,
        };
        expect(await readObservationPage(client, f.ctx, pageArgs)).toMatchObject({
          status: 'ok',
          result: { kind: 'context_slice', content: 'accepted-1', has_more: false },
        });
        expect(metadataReads).toBe(2);
        expect(bodyBatches).toEqual([[ids[1]]]);

        abortOnBody = true;
        await expect(
          readRunContextObservations(client, { ...f.ctx, signal: abort.signal }, [ids[1]!], {
            project: true,
            retainedUnits: [units[1]!],
          }),
        ).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
      } finally {
        client.query = originalQuery;
      }
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('rejects unknown, foreign-Run and revoked sources without returning old data', async () => {
    const f = await fresh();
    const source = await f.accept('workspace_read', {
      kind: 'read',
      path: 'memo.txt',
      version,
      byte_length: 6,
      content: 'secret',
    });
    const first = await f.page(source.invocationId);
    f.ctx.allowlist = ['read_run_observation'];
    expect(await invokeTool(database.pool, f.ctx, first.input)).toMatchObject({
      status: 'denied',
      error: { code: 'TOOL_FORBIDDEN' },
    });
    const fRevoked = await fresh();
    const revokedSource = await fRevoked.accept('workspace_read', {
      kind: 'read',
      path: 'memo.txt',
      version,
      byte_length: 6,
      content: 'secret',
    });
    fRevoked.ctx.allowlist = ['read_run_observation'];
    expect((await fRevoked.page(revokedSource.invocationId)).outcome.status).toBe('denied');
    const fUnknown = await fresh();
    expect((await fUnknown.page(randomUUID())).outcome.status).toBe('denied');
    const fUnfinished = await fresh();
    const reserved = await reserveToolInvocation(database.pool, fUnfinished.ctx, {
      callKey: 'unfinished',
      toolId: 'workspace_read',
      args: { workspace_id: 'context-source', path: 'memo.txt' },
    });
    expect((await fUnfinished.page(reserved.invocationId)).outcome.status).toBe('denied');
    f.ctx.allowlist = ['workspace_read', 'read_run_observation'];
    const aborted = new AbortController();
    aborted.abort();
    expect(
      await invokeTool(database.pool, { ...f.ctx, signal: aborted.signal }, first.input),
    ).toMatchObject({ status: 'denied' });
    for (const scope of [
      { ownerId: randomUUID() },
      { conversationId: randomUUID() },
      { runId: randomUUID() },
    ])
      expect(await invokeTool(database.pool, { ...f.ctx, ...scope }, first.input)).toMatchObject({
        status: 'denied',
      });
    const other = await seedContext(database.pool);
    const args = {
      source_invocation_id: source.invocationId,
      field: 'content',
      offset: 0,
      limit: 1,
    };
    const foreignCtx = { ...other, allowlist: ['read_run_observation', 'workspace_read'] };
    const foreign = {
      ...(await reserveToolInvocation(database.pool, foreignCtx, {
        callKey: 'foreign',
        toolId: 'read_run_observation',
        args,
      })),
      toolId: 'read_run_observation',
      args,
    };
    expect(await invokeTool(database.pool, foreignCtx, foreign)).toMatchObject({
      status: 'denied',
    });
    await configureWorkspaceRegistry([]);
    expect(await invokeTool(database.pool, f.ctx, first.input)).toMatchObject({ status: 'denied' });
  });

  it('fences completed page replay after cancellation or attempt replacement', async () => {
    const f = await fresh();
    const source = await f.accept('workspace_read', {
      kind: 'read',
      path: 'memo.txt',
      version,
      byte_length: 6,
      content: 'secret',
    });
    const first = await f.page(source.invocationId);
    await database.pool.query(
      'INSERT INTO run_attempts(id,owner_id,run_id,attempt_no) VALUES($1,$2,$3,2)',
      [randomUUID(), f.ctx.ownerId, f.ctx.runId],
    );
    expect(await invokeTool(database.pool, f.ctx, first.input)).toMatchObject({ status: 'denied' });
    await database.pool.query(
      "UPDATE agent_runs SET status='cancelled',ended_at=clock_timestamp() WHERE id=$1",
      [f.ctx.runId],
    );
    expect(await invokeTool(database.pool, f.ctx, first.input)).toMatchObject({ status: 'denied' });
  });

  it('does not project the only body of an old allowlist and keeps accepted errors and approval receipts full', async () => {
    const f = await fresh();
    const read = await f.accept('workspace_read', {
      kind: 'read',
      path: 'memo.txt',
      version,
      byte_length: 3,
      content: 'old',
    });
    const missing = await f.accept('workspace_read', {
      kind: 'operation_error',
      path: 'memo.txt',
      reason: 'not_found',
    });
    f.ctx.allowlist = ['workspace_read', 'set_user_timezone'];
    const args = { timezone_id: 'Asia/Shanghai' };
    const toolId = 'set_user_timezone';
    const input = {
      ...(await reserveToolInvocation(database.pool, f.ctx, { callKey: 'timezone', toolId, args })),
      toolId,
      args,
    };
    const setting = await invokeTool(database.pool, f.ctx, input);
    expect(payload(setting).kind).toBe('timezone_setting');
    const client = await database.pool.connect();
    try {
      const views = await readRunContextObservations(
        client,
        f.ctx,
        [read.invocationId, missing.invocationId, setting.invocationId],
        { project: true },
      );
      expect(views.map((view) => view.view)).toEqual(['full', 'full', 'full']);
      expect(views[0]).toMatchObject({
        result: { status: 'ok', result: { kind: 'read', content: 'old' } },
      });
      expect(views[1]).toMatchObject({
        result: { status: 'ok', result: { kind: 'operation_error', reason: 'not_found' } },
      });
      expect(views[2]).toMatchObject({
        result: { status: 'ok', result: { kind: 'timezone_setting' } },
      });
      const deniedArgs = {
        source_invocation_id: read.invocationId,
        field: 'content',
        offset: 0,
        limit: 1,
      };
      const deniedInput = {
        ...(await reserveToolInvocation(
          database.pool,
          { ...f.ctx, allowlist: [...f.ctx.allowlist, 'read_run_observation'] },
          {
            callKey: 'old-denied',
            toolId: 'read_run_observation',
            args: deniedArgs,
          },
        )),
        toolId: 'read_run_observation',
        args: deniedArgs,
      };
      expect(await invokeTool(database.pool, f.ctx, deniedInput)).toMatchObject({
        status: 'denied',
        error: { code: 'TOOL_DENIED' },
      });
    } finally {
      client.release();
    }
  });

  it('rejects injected and unsafe paging arguments without disclosing source bytes', async () => {
    for (const extra of [
      { owner_id: randomUUID() },
      { offset: -1 },
      { offset: Number.MAX_SAFE_INTEGER + 1 },
      { limit: 0 },
    ]) {
      const f = await fresh();
      const source = await f.accept('workspace_read', {
        kind: 'read',
        path: 'memo.txt',
        version,
        byte_length: 6,
        content: 'secret',
      });
      const args = {
        source_invocation_id: source.invocationId,
        field: 'content',
        offset: 0,
        limit: 1,
        ...extra,
      };
      const input = {
        ...(await reserveToolInvocation(database.pool, f.ctx, {
          callKey: randomUUID(),
          toolId: 'read_run_observation',
          args,
        })),
        toolId: 'read_run_observation',
        args,
      };
      const denied = await invokeTool(database.pool, f.ctx, input);
      expect(denied).toMatchObject({ status: 'denied', error: { code: 'TOOL_FORBIDDEN' } });
      expect(JSON.stringify(denied)).not.toContain('secret');
    }
  });

  it('keeps zero-write conflict identities and accepted failed/denied outcomes intact', async () => {
    const f = await fresh();
    const toolId = probeTool;
    f.ctx.allowlist = [...f.ctx.allowlist, toolId];
    const args = {};
    const conflictInput = {
      ...(await reserveInvocation(database.pool, f.ctx, {
        callKey: 'conflict',
        toolId,
        args,
        executionKind: 'non_transactional',
      })),
      toolId,
      args,
    };
    const conflict = await executeNonTransactionalInvocation(database.pool, f.ctx, conflictInput, {
      execute: async (binding) => ({
        ...binding,
        evidenceRef: 'fixture-conflict',
        result: {
          status: 'ok',
          result: {
            kind: 'conflict',
            workspace_id: 'context-source',
            path: 'memo.txt',
            approval_id: randomUUID(),
            invocation_id: binding.invocationId,
            args_hash: binding.argsHash,
            base_version: version,
            actual_version: 'b'.repeat(64),
            reason: 'version_changed',
            zero_write: true,
          },
        },
      }),
    });
    const readArgs = { workspace_id: 'context-source', path: 'memo.txt' };
    const failedInput = {
      ...(await reserveToolInvocation(database.pool, f.ctx, {
        callKey: 'failed',
        toolId: 'workspace_read',
        args: readArgs,
      })),
      toolId: 'workspace_read',
      args: readArgs,
    };
    const deniedInput = {
      ...(await reserveToolInvocation(database.pool, f.ctx, {
        callKey: 'denied',
        toolId: 'workspace_read',
        args: readArgs,
      })),
      toolId: 'workspace_read',
      args: readArgs,
    };
    await executeReadOnlyInvocation(database.pool, f.ctx, failedInput, async () => {
      throw new ToolExecutionError();
    });
    await invokeTool(database.pool, { ...f.ctx, allowlist: [] }, deniedInput);
    const client = await database.pool.connect();
    try {
      const views = await readRunContextObservations(
        client,
        f.ctx,
        [conflict.invocationId, failedInput.invocationId, deniedInput.invocationId],
        { project: true },
      );
      expect(views.map((view) => view.view)).toEqual(['full', 'full', 'full']);
      expect(views[0]).toMatchObject({ result: { status: 'ok', result: payload(conflict) } });
      expect(views[1]).toMatchObject({
        result: { status: 'failed', error: { code: 'TOOL_ERROR' } },
      });
      expect(views[2]).toMatchObject({
        result: { status: 'denied', error: { code: 'TOOL_DENIED' } },
      });
    } finally {
      client.release();
    }
  });
});
