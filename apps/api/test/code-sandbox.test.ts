import { describe, expect, it } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import {
  HARNESS_MAX_FRAME_BYTES,
  HARNESS_MAX_MULTIMODAL_HTTP_BYTES,
  SandboxRunInputSchema,
  type ContextPolicy,
} from '@along/contracts';
import { PNG } from 'pngjs';
import { validateSandboxArtifact } from '../src/features/conversations/artifacts/validate.js';
import { uploadSchema } from '../src/features/storage/public.js';
import {
  EXTENSION_MINIMAL_TOOL_ALLOWLIST,
  narrowPrivateSourceAllowlist,
} from '../src/agent/run/admission/allowlist.js';
import { selectDelegationToolDefinitions } from '../src/agent/tools/catalog.js';
import { toolDefinition } from '../src/agent/tools/definitions.js';
import { classifyToolOutcome } from '../src/agent/tools/outcome-policy.js';
import { deriveRunTaint, permitsRunTool } from '../src/agent/tools/run-policy.js';
import { ownerSandboxLockKeys } from '../src/agent/tools/sandbox-run.js';
import { supportsFrozenTools } from '../src/agent/runtime/frozen-tool-eligibility.js';
import { RuntimeContext } from '../src/agent/runtime/runtime-context.js';
import { DatabaseError } from 'pg';
import { isDefiniteCommitAbort } from '../src/db/transaction.js';
import { withBotInstructions } from '../src/agent/runtime/bot-prompt-scope.js';
import {
  measureSdkContext,
  serializeSdkRequestWithMeta,
} from '../src/features/model-providers/inference/sdk-context.js';
import type { RunRow } from '../src/features/conversations/public.js';

function makePngBytes(width = 16, height = 16): Buffer {
  const png = new PNG({ width, height });
  png.data.fill(200);
  return PNG.sync.write(png);
}

function makeSimpleZip(entries: Array<{ name: string; content: string }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const dataBuf = Buffer.from(entry.content, 'utf8');
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(0, 8);
    lfh.writeUInt32LE(dataBuf.length, 18);
    lfh.writeUInt32LE(dataBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lfh, nameBuf, dataBuf);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt32LE(dataBuf.length, 20);
    cd.writeUInt32LE(dataBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);
    offset += lfh.length + nameBuf.length + dataBuf.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

describe('code sandbox artifact validation & storage isolation', () => {
  it('accepts valid allowlisted artifacts with matching magic bytes', () => {
    expect(validateSandboxArtifact('chart.png', makePngBytes())).toMatchObject({
      ok: true,
      meta: { contentType: 'image/png', kind: 'image' },
    });
    expect(validateSandboxArtifact('report.pdf', Buffer.from('%PDF-1.7\nhello'))).toMatchObject({
      ok: true,
      meta: { contentType: 'application/pdf', kind: 'document' },
    });
    const xlsx = makeSimpleZip([
      { name: '[Content_Types].xml', content: '<Types/>' },
      { name: 'xl/workbook.xml', content: '<workbook/>' },
    ]);
    expect(validateSandboxArtifact('sheet.xlsx', xlsx)).toMatchObject({
      ok: true,
      meta: { kind: 'spreadsheet' },
    });
    const docx = makeSimpleZip([
      { name: '[Content_Types].xml', content: '<Types/>' },
      { name: 'word/document.xml', content: '<document/>' },
    ]);
    expect(validateSandboxArtifact('doc.docx', docx)).toMatchObject({
      ok: true,
      meta: { kind: 'document' },
    });
    expect(validateSandboxArtifact('out.json', Buffer.from('{"ok":true}'))).toMatchObject({
      ok: true,
      meta: { contentType: 'application/json', kind: 'data' },
    });
    expect(validateSandboxArtifact('data.csv', Buffer.from('a,b\n1,2\n'))).toMatchObject({
      ok: true,
      meta: { contentType: 'text/csv', kind: 'data' },
    });
    expect(validateSandboxArtifact('notes.md', Buffer.from('# Summary\nOK'))).toMatchObject({
      ok: true,
      meta: { contentType: 'text/markdown', kind: 'text' },
    });
  });

  it('rejects HTML, SVG, JS, executables, spoofed extensions, and invalid OOXML', () => {
    expect(validateSandboxArtifact('evil.html', Buffer.from('<html></html>'))).toEqual({
      ok: false,
      reason: 'disallowed_type',
    });
    expect(validateSandboxArtifact('evil.svg', Buffer.from('<svg></svg>'))).toEqual({
      ok: false,
      reason: 'disallowed_type',
    });
    expect(validateSandboxArtifact('evil.js', Buffer.from('alert(1)'))).toEqual({
      ok: false,
      reason: 'disallowed_type',
    });
    expect(validateSandboxArtifact('spoof.png', Buffer.from('not a png at all'))).toEqual({
      ok: false,
      reason: 'magic_mismatch',
    });
    expect(
      validateSandboxArtifact('spoof.txt', Buffer.from('<!doctype html><script>x</script>')),
    ).toEqual({
      ok: false,
      reason: 'disallowed_type',
    });
    expect(validateSandboxArtifact('elf.txt', Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02]))).toEqual(
      {
        ok: false,
        reason: 'disallowed_type',
      },
    );
    expect(validateSandboxArtifact('pe.json', Buffer.from([0x4d, 0x5a, 0x90, 0x00]))).toEqual({
      ok: false,
      reason: 'disallowed_type',
    });
    expect(
      validateSandboxArtifact('fake.xlsx', makeSimpleZip([{ name: 'random.txt', content: 'x' }])),
    ).toEqual({
      ok: false,
      reason: 'magic_mismatch',
    });
    expect(validateSandboxArtifact('nul.txt', Buffer.from([0x61, 0x00, 0x62]))).toEqual({
      ok: false,
      reason: 'invalid_utf8',
    });
  });

  it('rejects client direct uploads for internal-only sandbox_artifact category', () => {
    const base = {
      filename: 'chart.png',
      content_type: 'image/png',
      byte_size: 128,
      sha256: createHash('sha256').update('x').digest('hex'),
    };
    expect(uploadSchema.safeParse({ ...base, category: 'attachment' }).success).toBe(true);
    expect(uploadSchema.safeParse({ ...base, category: 'sandbox_artifact' }).success).toBe(false);
  });

  it('hashes owner advisory-lock keys in app code without NUL bytes and disjoint from run-owner', () => {
    const ownerId = randomUUID();
    const sandboxKeys = ownerSandboxLockKeys(ownerId);
    const runDigest = createHash('sha256').update('along/run-owner/v1\0').update(ownerId).digest();
    expect(sandboxKeys).toEqual(ownerSandboxLockKeys(ownerId.toUpperCase()));
    expect(sandboxKeys).not.toEqual([runDigest.readInt32BE(0), runDigest.readInt32BE(4)]);
  });

  it('validates mount_name traversal attempts strictly', () => {
    expect(
      SandboxRunInputSchema.safeParse({
        runtime: 'python',
        code: 'print(1)',
        input_files: [
          { source: 'attachment', attachment_id: randomUUID(), mount_name: '../escape.csv' },
        ],
      }).success,
    ).toBe(false);
    expect(
      SandboxRunInputSchema.safeParse({
        runtime: 'python',
        code: 'print(1)',
        input_files: [{ source: 'attachment', attachment_id: randomUUID(), mount_name: 'a/b.csv' }],
      }).success,
    ).toBe(false);
  });
});

describe('sandbox_run policy, taint propagation, token budget, and eligibility', () => {
  it('declares strict L3 non-transactional non-parallel policy with zero localDelivery', () => {
    const def = toolDefinition('sandbox_run');
    expect(def.executionKind).toBe('non_transactional');
    expect(def.policyClass).toBe('L3');
    expect(def.parallelSafe).toBe(false);
    expect(def.freeFormEgress).toBe(false);
    expect(def.createsPersistentCopy).toBe(true);
    expect(def.contextOnly).toBe(false);
    expect(def.localDelivery).toBeUndefined();
    expect(def.producesTaint.has('external_untrusted')).toBe(true);
    expect(classifyToolOutcome('sandbox_run', 'failed')).toBe('failed');
  });

  it('never leaks sandbox_run into extension allowlist or default bot token catalogs', async () => {
    expect(EXTENSION_MINIMAL_TOOL_ALLOWLIST.has('sandbox_run')).toBe(false);
    const defaultTools = selectDelegationToolDefinitions(['list_tasks'], []);
    const enabledTools = selectDelegationToolDefinitions(['list_tasks', 'sandbox_run'], []);
    expect(defaultTools.some((t) => t.name === 'sandbox_run')).toBe(false);
    expect(enabledTools.some((t) => t.name === 'sandbox_run')).toBe(true);

    // P2-4: Real withBotInstructions + SDK serialization confirms zero unconditional prompt/tool/byte delta when disabled.
    const baseRequest = {
      type: 'model' as const,
      messages: [
        { role: 'system' as const, content: 'You are a helpful assistant.' },
        { role: 'user' as const, content: '列出今天的任务' },
      ],
      remaining_tokens: 4000,
      max_output_tokens: 512,
    };
    const botProfile = {
      id: '00000000-0000-4000-8000-000000000001',
      revision: 1,
      role: 'assistant',
      instructions: '简洁回答。',
    };
    const request = withBotInstructions(baseRequest, botProfile);
    const serializedDefault = await serializeSdkRequestWithMeta(
      'gpt-test',
      request,
      defaultTools,
      false,
    );
    const serializedWithoutSandbox = await serializeSdkRequestWithMeta(
      'gpt-test',
      request,
      enabledTools.filter((t) => t.name !== 'sandbox_run'),
      false,
    );
    const serializedWithSandbox = await serializeSdkRequestWithMeta(
      'gpt-test',
      request,
      enabledTools,
      false,
    );
    expect(serializedDefault.body).toBe(serializedWithoutSandbox.body);
    expect(Buffer.byteLength(serializedDefault.body, 'utf8')).toBe(
      Buffer.byteLength(serializedWithoutSandbox.body, 'utf8'),
    );
    expect(serializedDefault.body).not.toContain('sandbox_run');
    expect(serializedDefault.body).not.toContain('WORK_IN');
    expect(Buffer.byteLength(serializedWithSandbox.body, 'utf8')).toBeGreaterThan(
      Buffer.byteLength(serializedDefault.body, 'utf8'),
    );
    expect(serializedWithSandbox.body).toContain('sandbox_run');

    expect(
      narrowPrivateSourceAllowlist(['list_tasks', 'sandbox_run'], {
        hasFeishuDocx: false,
        hasFiles: false,
        hasAttachments: true,
        hasDocumentAttachments: true,
        allowSandboxRun: false,
      }),
    ).not.toContain('sandbox_run');
    expect(
      narrowPrivateSourceAllowlist(['list_tasks', 'sandbox_run'], {
        hasFeishuDocx: false,
        hasFiles: false,
        hasAttachments: true,
        hasDocumentAttachments: true,
        allowSandboxRun: true,
      }),
    ).toContain('sandbox_run');
    expect(
      narrowPrivateSourceAllowlist(['list_tasks', 'sandbox_run'], {
        hasFeishuDocx: true,
        hasFiles: false,
        hasAttachments: false,
        allowSandboxRun: true,
      }),
    ).not.toContain('sandbox_run');
  });

  it('denies sandbox_run under R and private_readonly, allows under {E,P} and work_preference, and preserves direct workspace mount P taint', () => {
    const baseCtx = { authorizationRevision: 'delegation/1' as const };
    const rPolicy = deriveRunTaint(baseCtx, [], {
      disclosureScope: 'work_preference',
      hasOfficeEvidence: true,
    });
    expect(permitsRunTool('sandbox_run', rPolicy)).toBe(false);

    const privateMemPolicy = deriveRunTaint(baseCtx, [], {
      disclosureScope: 'private_readonly',
      hasOfficeEvidence: false,
    });
    expect(permitsRunTool('sandbox_run', privateMemPolicy)).toBe(false);

    const okPolicy = deriveRunTaint(baseCtx, [], {
      disclosureScope: 'work_preference',
      hasOfficeEvidence: false,
    });
    expect(permitsRunTool('sandbox_run', okPolicy)).toBe(true);

    // Completed sandbox_run (including terminal failed) mounting a workspace file propagates P + E.
    const propagated = deriveRunTaint(
      baseCtx,
      [
        {
          invocation_id: randomUUID(),
          call_key: 'harness/1',
          tool_id: 'sandbox_run',
          approval_ref: null,
          state: 'completed',
          outcome_kind: 'failed',
          approval_id: null,
          sandbox_input_sources: ['private_local'],
        },
      ],
      { disclosureScope: 'work_preference', hasOfficeEvidence: false },
    );
    expect(propagated.taint.has('private_local')).toBe(true);
    expect(propagated.taint.has('external_untrusted')).toBe(true);
    expect(permitsRunTool('browser_search_public_web', propagated)).toBe(false);
  });

  it('requires frozen sandboxEnabled for resume eligibility', () => {
    const baseRun: RunRow = {
      id: randomUUID(),
      owner_id: randomUUID(),
      conversation_id: randomUUID(),
      execution: 'harness',
      status: 'suspended_approval',
      budget_max_iterations: 10,
      budget_max_tokens: 10000,
      tools_allowlist: ['sandbox_run'],
      frozen_context: {
        execution_profile: 'compact-memory/1',
        authorization_revision: 'delegation/1',
        confirmedTimezone: null,
        anchorReceivedAtUtc: new Date().toISOString(),
        receivedAtUtc: new Date().toISOString(),
        foldChoice: 'none',
        rulesetId: 'test',
        tzdbVersion: '2025a',
        aliasVersion: null,
      },
      input_message_id: randomUUID(),
      waiting_checkpoint_id: null,
      waiting_invocation_id: null,
      waiting_approval_id: null,
      goal_result: null,
    };
    expect(supportsFrozenTools(baseRun)).toBe(false);
    expect(
      supportsFrozenTools({
        ...baseRun,
        frozen_context: { ...baseRun.frozen_context!, sandboxEnabled: true },
      }),
    ).toBe(true);
  });
});

describe('chart-only multimodal HTTP limit without user images', () => {
  it('marks has_image_parts ONLY when serialized request carries image parts and allows 4 MiB in RuntimeContext', async () => {
    const policy: ContextPolicy = {
      revision: 'r2a/1',
      completion_cap: 512,
      model_window_tokens: 128_000,
      input_meter: 'unavailable',
      meter_revision: 'unavailable/1',
      reserve_tokens: 0,
      model_binding: { model: 'vision-test', adapter_revision: 'openai-compat/1' },
    };
    const artifactId = randomUUID();
    const invId = randomUUID();
    const toolObs = JSON.stringify({
      view: 'full',
      invocation_id: invId,
      tool_id: 'sandbox_run',
      outcome: 'ok',
      result: {
        status: 'ok',
        result: {
          kind: 'sandbox_run',
          runtime: 'python',
          status: 'ok',
          exit_code: 0,
          duration_ms: 100,
          stdout: 'ok',
          stderr: '',
          stdout_truncated: false,
          stderr_truncated: false,
          artifacts: [
            {
              artifact_id: artifactId,
              invocation_id: invId,
              filename: 'chart.png',
              content_type: 'image/png',
              byte_size: 100,
              sha256: 'a'.repeat(64),
              kind: 'image',
            },
          ],
          untrusted_source: 'sandbox_output',
        },
      },
    });
    const baseMessages = [
      { role: 'user' as const, content: 'draw a chart' },
      {
        role: 'assistant' as const,
        content: '',
        tool_calls: [
          {
            id: 'c1',
            type: 'function' as const,
            function: { name: 'sandbox_run', arguments: '{}' },
          },
        ],
      },
      { role: 'tool' as const, tool_call_id: 'c1', content: toolObs },
    ];
    const textOnly = await measureSdkContext(
      {
        type: 'measure_context',
        messages: baseMessages,
        remaining_tokens: null,
        max_output_tokens: 512,
      },
      [],
      policy,
      undefined,
      true,
    );
    expect(textOnly.has_image_parts).toBeUndefined();

    const withChart = await measureSdkContext(
      {
        type: 'measure_context',
        messages: baseMessages,
        remaining_tokens: null,
        max_output_tokens: 512,
        chartImage: {
          artifactId,
          invocationId: invId,
          mediaType: 'image/png',
          data: makePngBytes(8, 8).toString('base64'),
        },
      },
      [],
      policy,
      undefined,
      true,
    );
    expect(withChart.has_image_parts).toBe(true);
    expect(withChart.limit_reason).toBeNull();

    const chartBytes = HARNESS_MAX_FRAME_BYTES + 128 * 1024;
    expect(chartBytes).toBeLessThan(HARNESS_MAX_MULTIMODAL_HTTP_BYTES);
    const runtime = new RuntimeContext(
      {
        measureContext: async () => ({
          wire_bytes: 512,
          http_bytes: chartBytes,
          input_meter: {
            quality: 'unavailable',
            input_tokens: null,
            meter_revision: 'unavailable/1',
          },
          output_ceiling: 512,
          limit_reason: null,
          has_image_parts: true,
        }),
        readContextSource: async () => {
          throw new Error('unused');
        },
      },
      {
        protocol: 'harness/v8',
        toolNames: new Set(['sandbox_run']),
        contextPolicy: policy,
        historyIndex: 0,
        originalHistoryCount: 0,
        protectedMessages: [{ role: 'user', content: 'draw a chart' }],
        historyMessages: [],
        units: [],
        hasTurnImages: false,
      },
    );
    const prepared = await runtime.measure(
      {
        maxIterations: 4,
        maxTokens: 10000,
        iterations: 0,
        knownTokens: 0,
        tokensKnown: false,
      },
      false,
    );
    expect(prepared.candidate.max_output_tokens).toBe(512);

    // Explicit PG COMMIT errors (e.g. 23505/40001) are definite rollbacks; 08*/57P*/timeouts remain uncertain.
    const uniqueErr = new DatabaseError('dup', 0, 'error');
    uniqueErr.severity = 'ERROR';
    uniqueErr.code = '23505';
    expect(isDefiniteCommitAbort(uniqueErr)).toBe(true);
    const connErr = new DatabaseError('drop', 0, 'error');
    connErr.severity = 'ERROR';
    connErr.code = '08006';
    expect(isDefiniteCommitAbort(connErr)).toBe(false);
    expect(isDefiniteCommitAbort(new Error('socket timeout'))).toBe(false);
  });
});
