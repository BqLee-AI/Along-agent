import { describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { BrowserUseActionSchema, BrowserUsePayloadSchema } from '@along/contracts';
import {
  HARNESS_MAX_FRAME_BYTES,
  HARNESS_MAX_MULTIMODAL_HTTP_BYTES,
  HarnessObservationSchema,
  HarnessR3SnapshotSchema,
  HarnessToolSchema,
  type ContextPolicy,
  type HarnessObservation,
  type HarnessR3ContextStart,
} from '../src/platform/harness-contracts';
import { DELEGATION_TOOL_IDS } from '../src/agent/tools/contracts.js';
import { selectDelegationToolDefinitions } from '../src/agent/tools/catalog.js';
import { stripBrowserSnapshotImage } from '../src/agent/tools/browser-use.js';
import { resolveBrowserMaxIterations } from '../src/agent/run/admit-message.js';
import {
  measureSdkContext,
  serializeSdkRequestWithMeta,
} from '../src/features/model-providers/inference/sdk-context.js';
import { createConfiguredSdkStep } from '../src/features/model-providers/inference/sdk-step.js';
import { ESTIMATED_METER_REVISION } from '../src/features/model-providers/inference/model-transport.js';
import { RuntimeContext } from '../src/agent/runtime/runtime-context.js';
import { RuntimeState } from '../src/agent/runtime/runtime-state.js';
import { bootstrapPrompts } from '../src/agent/runtime/runtime-prompts.js';
import { browserLoopFingerprint, executeRuntimeLoop } from '../src/agent/runtime/runtime-loop.js';
import type { HarnessSessionOperations } from '../src/agent/runtime/session.js';

const policy: ContextPolicy = {
  revision: 'r2a/1',
  model_binding: {
    model: 'vision-browser',
    adapter_revision: 'openai-compatible/1',
  },
  model_window_tokens: 128_000,
  reserve_tokens: 4096,
  completion_cap: 2048,
  input_meter: 'estimated',
  meter_revision: ESTIMATED_METER_REVISION,
};

describe('P1-2 browser_use action & payload contracts', () => {
  it('accepts all new browser_use actions and keeps DELEGATION_TOOL_IDS free of browser actions', () => {
    expect(DELEGATION_TOOL_IDS).not.toContain('browser_use');
    expect(DELEGATION_TOOL_IDS.some((id) => id.includes('browser'))).toBe(false);

    for (const valid of [
      { type: 'observe', screenshot: true, mode: 'interactive', max_elements: 120, text_offset: 0 },
      { type: 'hover', ref: 'v1:1' },
      { type: 'wait_for', text: 'Loaded', timeout_ms: 5000 },
      { type: 'wait_for', ref_gone: 'v1:2' },
      { type: 'scroll', direction: 'right', ref: 'v1:3' },
      { type: 'forward' },
      { type: 'reload' },
      { type: 'press', key: 'Control+a', ref: 'v1:4' },
      { type: 'press', key: 'Shift+Tab' },
      { type: 'dialog', accept: true, prompt_text: 'ok' },
      { type: 'extract', kind: 'tables', limit: 5 },
      {
        type: 'batch',
        actions: [
          { type: 'fill', ref: 'v1:1', value: 'query' },
          { type: 'click', ref: 'v1:2' },
        ],
      },
    ]) {
      expect(BrowserUseActionSchema.safeParse(valid).success).toBe(true);
    }

    // wait_for must provide at least one of text or ref_gone; batch max 4 steps
    expect(BrowserUseActionSchema.safeParse({ type: 'wait_for', timeout_ms: 1000 }).success).toBe(
      false,
    );
    expect(
      BrowserUseActionSchema.safeParse({
        type: 'batch',
        actions: [
          { type: 'click', ref: 'v1:1' },
          { type: 'click', ref: 'v1:2' },
          { type: 'click', ref: 'v1:3' },
          { type: 'click', ref: 'v1:4' },
          { type: 'click', ref: 'v1:5' },
        ],
      }).success,
    ).toBe(false);
  });

  it('supports snapshot metadata without base64, extract payload, batch payload, and projected browser_use observation', () => {
    const invId = randomUUID();
    const snap = BrowserUsePayloadSchema.parse({
      kind: 'browser_use',
      result: {
        kind: 'snapshot',
        url: 'https://example.com/',
        title: 'Example',
        elements: [{ ref: 'v1:1', role: 'generic_clickable', name: 'Open menu', mark: 1 }],
        text: 'Hello',
        truncated: true,
        omitted_elements: 12,
        text_offset: 0,
        text_total: 15000,
        screenshot_captured: true,
        screenshot_redacted: true,
        screenshot_som: true,
      },
    });
    expect(JSON.stringify(snap)).not.toContain('iVBORw0KGgo');

    const extracted = BrowserUsePayloadSchema.parse({
      kind: 'browser_use',
      result: {
        kind: 'extract',
        extract_kind: 'links',
        url: 'https://example.com/',
        title: 'Example',
        links: [{ text: 'Docs', href: 'https://example.com/docs' }],
        truncated: false,
        total: 1,
      },
    });
    expect(extracted.result.kind).toBe('extract');

    const projected = HarnessObservationSchema.parse({
      view: 'projected',
      invocation_id: invId,
      tool_id: 'browser_use',
      outcome: 'ok',
      source: {
        result_version: 1,
        omitted: true,
        kind: 'browser_use',
        result_kind: 'snapshot',
        url: 'https://example.com/',
        title: 'Example',
        summary: 'Hello',
        elements_total: 1,
        text_length: 5,
        screenshot_captured: true,
      },
    });
    expect(projected.view).toBe('projected');
  });
});

describe('P1-2 ephemeral browser screenshot multimodal channel (zero DB / snapshot v4 base64)', () => {
  it('attaches ephemeral browserImage over 4 MiB multimodal HTTP channel with exact init.body === body and omits when image_input is false', async () => {
    const invId = randomUUID();
    const pngBase64 = 'iVBORw0KGgo' + Buffer.alloc(900 * 1024, 0x41).toString('base64');
    const obs: HarnessObservation = {
      view: 'full',
      invocation_id: invId,
      tool_id: 'browser_use',
      result: {
        status: 'ok',
        result: {
          kind: 'browser_use',
          result: {
            kind: 'snapshot',
            url: 'https://example.com/',
            title: 'Page',
            elements: [{ ref: 'v1:1', role: 'button', name: 'Go', mark: 1 }],
            text: 'Visible text',
            screenshot_captured: true,
            screenshot_redacted: true,
            screenshot_som: true,
          },
        },
      },
    };
    // Stored observation has ZERO base64
    expect(JSON.stringify(obs)).not.toContain('iVBORw0KGgo');

    const messages = [
      {
        role: 'assistant' as const,
        content: '',
        tool_calls: [
          {
            id: 'call-obs',
            type: 'function' as const,
            function: { name: 'browser_use', arguments: '{"type":"observe","screenshot":true}' },
          },
        ],
      },
      { role: 'tool' as const, tool_call_id: 'call-obs', content: JSON.stringify(obs) },
    ];
    const req = {
      type: 'model' as const,
      messages,
      remaining_tokens: null,
      max_output_tokens: 512,
      browserImage: {
        invocationId: invId,
        mediaType: 'image/png' as const,
        data: pngBase64,
        redacted: true,
        som: true,
      },
    };
    const serialized = await serializeSdkRequestWithMeta('vision-browser', req, [], true);
    expect(serialized.imageMeta.imageCount).toBe(1);
    const measured = await measureSdkContext(req, [], policy, undefined, true);
    expect(measured.has_image_parts).toBe(true);
    expect(measured.wire_bytes).toBeLessThan(4096);
    expect(measured.http_bytes).toBeGreaterThan(HARNESS_MAX_FRAME_BYTES);
    expect(measured.http_bytes).toBeLessThanOrEqual(HARNESS_MAX_MULTIMODAL_HTTP_BYTES);
    expect(measured.limit_reason).toBeNull();

    // Exact byte-identical body check
    let capturedBody = '';
    const transport = createConfiguredSdkStep(
      { baseUrl: 'https://example.invalid/v1', model: 'vision-browser', browserImages: true },
      async (_url, init) => {
        capturedBody = String(init?.body ?? '');
        const sse =
          'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"vision-browser","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
        return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
      },
    );
    for await (const chunk of transport(req, [], new AbortController().signal)) {
      void chunk;
    }
    expect(capturedBody).toBe(serialized.body);

    // Non-vision model receives zero image parts and zero base64
    const textOnly = await serializeSdkRequestWithMeta('text-model', req, [], false);
    expect(textOnly.imageMeta.imageCount).toBe(0);
    expect(textOnly.body).not.toContain(pngBase64);
  });
});

describe('P1-2 browser history projection & snapshot v4 compatibility', () => {
  it('projects older seen browser snapshots while keeping the latest full snapshot and passing v4 snapshot validation', async () => {
    const oldId = randomUUID();
    const newId = randomUUID();
    const msgId = randomUUID();
    const makeSnap = (id: string, title: string, text: string): HarnessObservation => ({
      view: 'full',
      invocation_id: id,
      tool_id: 'browser_use',
      result: {
        status: 'ok',
        result: {
          kind: 'browser_use',
          result: {
            kind: 'snapshot',
            url: `https://example.com/${title}`,
            title,
            elements: [{ ref: `${id}:1`, role: 'button', name: title }],
            text,
            screenshot_captured: true,
          },
        },
      },
    });
    const oldSnap = makeSnap(oldId, 'old-page', 'A'.repeat(4000));
    const newSnap = makeSnap(newId, 'new-page', 'Latest page body');
    const oldProjected: HarnessObservation = {
      view: 'projected',
      invocation_id: oldId,
      tool_id: 'browser_use',
      outcome: 'ok',
      source: {
        result_version: 1,
        omitted: true,
        kind: 'browser_use',
        result_kind: 'snapshot',
        url: 'https://example.com/old-page',
        title: 'old-page',
        summary: 'A'.repeat(240),
        elements_total: 1,
        text_length: 4000,
        screenshot_captured: true,
      },
    };
    const requested: string[] = [];
    const ctx = new RuntimeContext(
      {
        measureContext: async () => ({
          wire_bytes: 500,
          http_bytes: 500,
          input_meter: {
            quality: 'estimated',
            input_tokens: 100,
            meter_revision: ESTIMATED_METER_REVISION,
          },
          output_ceiling: 1024,
          limit_reason: null,
        }),
        readContextSource: async (req, accept) => {
          requested.push(`${req.view}:${req.invocation_id}`);
          accept(req.view === 'projected' ? oldProjected : oldSnap);
        },
      },
      {
        protocol: 'harness/v8',
        toolNames: new Set(['browser_use']),
        contextPolicy: policy,
        historyIndex: 1,
        originalHistoryCount: 0,
        protectedMessages: [{ role: 'user', content: 'Browse' }],
        historyMessages: [],
        units: [],
      },
    );
    const pair = (callId: string, obs: HarnessObservation) => [
      {
        role: 'assistant' as const,
        content: '',
        tool_calls: [
          {
            id: callId,
            type: 'function' as const,
            function: { name: 'browser_use', arguments: '{"type":"observe"}' },
          },
        ],
      },
      { role: 'tool' as const, tool_call_id: callId, content: JSON.stringify(obs) },
    ];
    ctx.append(oldSnap, pair('call-1', oldSnap));
    ctx.markSeen();
    ctx.append(newSnap, pair('call-2', newSnap));
    ctx.markSeen();

    expect(await ctx.projectOldest()).toBe(true);
    expect(requested).toEqual([`projected:${oldId}`]);
    expect(ctx.units[0]?.projected).toBe(true);
    expect(ctx.units[1]?.projected).toBe(false);
    // Latest full observation must never be projected away
    expect(await ctx.projectOldest()).toBe(false);

    const v4 = HarnessR3SnapshotSchema.parse({
      version: 4,
      original_manifest: { message_ids: [] },
      original_summary: null,
      context: {
        manifest: { message_ids: [] },
        summary: null,
        messages: [],
        input: { type: 'user', message_id: msgId, content: 'Browse' },
      },
      tool_refs: [oldId, newId],
      next_call_no: 3,
      usage: { iterations: 2, tokens: 200 },
      waiting: null,
      native_state: {
        protected_messages: [{ role: 'user', content: 'Browse' }],
        history_index: 1,
        units: ctx.units,
        hard_denied: '',
        closing_goal: false,
        pending_model: null,
      },
    });
    expect(v4.native_state.units[0]?.observation.invocation_id).toBe(oldId);
    expect(v4.native_state.units[1]?.observation.invocation_id).toBe(newId);
    expect(JSON.stringify(v4)).not.toContain('iVBORw0KGgo');

    // restoreBootstrap hydrates only the latest browser observation when multiple are projected
    const newerProjected: HarnessObservation = {
      view: 'projected',
      invocation_id: newId,
      tool_id: 'browser_use',
      outcome: 'ok',
      source: {
        result_version: 1,
        omitted: true,
        kind: 'browser_use',
        result_kind: 'snapshot',
        url: 'https://example.com/new-page',
        title: 'new-page',
        summary: 'Latest page body',
        elements_total: 1,
        text_length: 16,
        screenshot_captured: true,
      },
    };
    const restoreReads: string[] = [];
    const restoredCtx = new RuntimeContext(
      {
        measureContext: async () => ({
          wire_bytes: 500,
          http_bytes: 500,
          input_meter: {
            quality: 'estimated',
            input_tokens: 100,
            meter_revision: ESTIMATED_METER_REVISION,
          },
          output_ceiling: 1024,
          limit_reason: null,
        }),
        readContextSource: async (req, accept) => {
          restoreReads.push(`${req.view}:${req.invocation_id}`);
          accept(req.invocation_id === newId ? newSnap : oldSnap);
        },
      },
      {
        protocol: 'harness/v8',
        toolNames: new Set(['browser_use']),
        contextPolicy: policy,
        historyIndex: 1,
        originalHistoryCount: 0,
        protectedMessages: [{ role: 'user', content: 'Browse' }],
        historyMessages: [],
        units: [],
      },
    );
    restoredCtx.append(oldProjected);
    restoredCtx.append(newerProjected);
    await restoredCtx.restoreBootstrap({
      maxIterations: 40,
      maxTokens: 64000,
      iterations: 2,
      knownTokens: 200,
      tokensKnown: true,
    });
    expect(restoreReads).toEqual([`full:${newId}`]);
    expect(restoredCtx.units[0]?.projected).toBe(true);
    expect(restoredCtx.units[1]?.projected).toBe(false);
  });
});

describe('P1-2 stripBrowserSnapshotImage, browser budget, loop guard, and zero ordinary-chat bloat', () => {
  it('strips PNG/JPEG base64 before persistence, rejects oversized or forged bytes, and passes metadata only', () => {
    const invId = randomUUID();
    const validPng =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRhwAAAAASUVORK5CYII=';
    const { sanitizedResult, ephemeralImage } = stripBrowserSnapshotImage(
      {
        kind: 'snapshot',
        url: 'https://example.com/',
        title: 'Home',
        elements: [],
        text: 'Hello',
        screenshot: validPng,
        screenshot_media_type: 'image/png',
        screenshot_redacted: true,
        screenshot_som: true,
      },
      invId,
    );
    expect(JSON.stringify(sanitizedResult)).not.toContain('iVBORw0KGgo');
    expect(sanitizedResult).toMatchObject({
      kind: 'snapshot',
      screenshot_captured: true,
      screenshot_redacted: true,
      screenshot_som: true,
    });
    expect(ephemeralImage).toEqual({
      invocationId: invId,
      mediaType: 'image/png',
      data: validPng,
      redacted: true,
      som: true,
    });

    // Oversized (> 800 KiB) or forged header is dropped silently while metadata stays clean
    const huge = 'iVBORw0KGgo' + Buffer.alloc(850 * 1024, 0x41).toString('base64');
    const over = stripBrowserSnapshotImage(
      {
        kind: 'snapshot',
        url: 'https://example.com/',
        title: 'Big',
        elements: [],
        text: '',
        screenshot: huge,
      },
      invId,
    );
    expect(over.ephemeralImage).toBeNull();
    expect(JSON.stringify(over.sanitizedResult)).not.toContain('iVBORw0KGgo');
  });

  it('resolves dedicated browser step budget (>= 40 default, env overridable)', () => {
    expect(resolveBrowserMaxIterations(24, {})).toBe(40);
    expect(resolveBrowserMaxIterations(60, {})).toBe(60);
    expect(resolveBrowserMaxIterations(24, { HARNESS_BROWSER_MAX_ITERATIONS: '55' })).toBe(55);
    expect(resolveBrowserMaxIterations(24, { HARNESS_BROWSER_MAX_ITERATIONS: '0' })).toBe(40);
    expect(resolveBrowserMaxIterations(24, { HARNESS_BROWSER_MAX_ITERATIONS: 'invalid' })).toBe(40);
  });

  it('keeps ordinary chat tool definitions and system prompts free of new browser actions', () => {
    const ordinaryTools = selectDelegationToolDefinitions([...DELEGATION_TOOL_IDS], []);
    expect(ordinaryTools.some((t) => t.name === 'browser_use')).toBe(false);
    expect(JSON.stringify(ordinaryTools)).not.toContain('Set-of-Mark');
    expect(JSON.stringify(ordinaryTools)).not.toContain('wait_for');

    const browserTools = selectDelegationToolDefinitions(['browser_use'], []);
    expect(browserTools).toHaveLength(1);
    expect(HarnessToolSchema.safeParse(browserTools[0]).success).toBe(true);

    const msgId = randomUUID();
    const start: HarnessR3ContextStart = {
      protocol: 'harness/v8',
      type: 'start',
      trusted_context: {
        version: 1,
        authorization_revision: 'delegation/1',
        execution_lifecycle: 'server-owned',
        input_message_id: msgId,
        received_at_utc: '2026-12-24T00:00:00Z',
        request_anchor_utc: '2026-12-24T00:00:00Z',
        continuation: null,
        timezone: null,
        time_capabilities: { elapsed_revision: null, wall_rules: null },
        workspaces: [],
      },
      r3_context: {
        manifest: { message_ids: [] },
        summary: null,
        messages: [],
        input: { type: 'user', message_id: msgId, content: 'Hello' },
      },
      tools: ordinaryTools,
      context_policy: policy,
      budget: { max_iterations: 24, max_tokens: 64000 },
      snapshot: null,
      observations: [],
      approval: null,
    };
    const prompts = bootstrapPrompts(start, new Set(DELEGATION_TOOL_IDS));
    const joined = prompts.map((m) => m.content).join('\n');
    expect(joined).not.toContain('browser_use');
    expect(joined).not.toContain('wait_for_user');
  });

  it('injects a corrective system prompt after 4 identical no-progress browser_use steps', async () => {
    const inv1 = randomUUID();
    const inv2 = randomUUID();
    const sameOutcome = {
      status: 'ok' as const,
      invocationId: inv1,
      replayed: false,
      result: {
        kind: 'browser_use' as const,
        result: {
          kind: 'snapshot' as const,
          url: 'https://example.com/',
          title: 'Stuck',
          elements: [],
          text: 'Same content',
        },
      },
    };
    expect(browserLoopFingerprint({ type: 'observe' }, sameOutcome)).toBe(
      browserLoopFingerprint({ type: 'observe' }, { ...sameOutcome, invocationId: inv2 }),
    );

    const msgId = randomUUID();
    const browserTool = selectDelegationToolDefinitions(['browser_use'], [])[0]!;
    const start: HarnessR3ContextStart = {
      protocol: 'harness/v8',
      type: 'start',
      trusted_context: {
        version: 1,
        authorization_revision: 'delegation/1',
        execution_lifecycle: 'server-owned',
        input_message_id: msgId,
        received_at_utc: '2026-12-24T00:00:00Z',
        request_anchor_utc: '2026-12-24T00:00:00Z',
        continuation: null,
        timezone: null,
        time_capabilities: { elapsed_revision: null, wall_rules: null },
        workspaces: [],
      },
      r3_context: {
        manifest: { message_ids: [] },
        summary: null,
        messages: [],
        input: { type: 'user', message_id: msgId, content: 'Open page' },
      },
      tools: [browserTool],
      context_policy: policy,
      budget: { max_iterations: 10, max_tokens: 64000 },
      snapshot: null,
      observations: [],
      approval: null,
    };
    const seenMessagesPerTurn: string[][] = [];
    let turn = 0;
    const ops: HarnessSessionOperations = {
      permitsBatch: async () => false,
      measureContext: async () => ({
        wire_bytes: 500,
        http_bytes: 500,
        input_meter: {
          quality: 'estimated',
          input_tokens: 100,
          meter_revision: ESTIMATED_METER_REVISION,
        },
        output_ceiling: 1024,
        limit_reason: null,
      }),
      startModel: async (input, accept) => {
        seenMessagesPerTurn.push(input.messages.map((m) => `${m.role}:${m.content}`));
        turn++;
        if (turn <= 4) {
          accept({
            type: 'complete',
            reply: {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: `call-${turn}`,
                    type: 'function',
                    function: { name: 'browser_use', arguments: '{"type":"observe"}' },
                  },
                ],
              },
              usage: { total_tokens: 10 },
            },
          });
          return;
        }
        accept({
          type: 'complete',
          reply: {
            message: {
              content: null,
              tool_calls: [
                {
                  id: 'finish-1',
                  type: 'function',
                  function: {
                    name: 'finish_goal',
                    arguments: JSON.stringify({
                      status: 'blocked',
                      outcomes: [{ description: '浏览页面', status: 'blocked', receipt_refs: [] }],
                      clarification: null,
                      answer: '页面无变化，已停止重试。',
                    }),
                  },
                },
              ],
            },
            usage: { total_tokens: 10 },
          },
        });
      },
      nextModel: async () => {
        throw new Error('unexpected nextModel');
      },
      emitDelta: async () => ({ accepted: true }),
      reserveTool: async () => ({ invocation_id: randomUUID() }),
      reserveToolBatch: async () => {
        throw new Error('unexpected batch');
      },
      invokeTool: async (input, accept) => {
        accept({ ...sameOutcome, invocationId: input.invocation_id });
      },
      readContextSource: async () => {
        throw new Error('unexpected readContextSource');
      },
      pauseProbe: async () => ({ pending: false }),
      pausePoint: async () => ({ paused: false }),
      writeSnapshot: async () => ({ checkpoint_ref: randomUUID() }),
      suspend: async () => ({ suspended: true }),
      finishGoal: async () => ({ accepted: true }),
      finish: async () => ({ accepted: true }),
    };

    const state = new RuntimeState(start);
    await executeRuntimeLoop(state, start, ops);
    expect(turn).toBe(5);
    // Turns 1..4 should not have the loop warning; turn 5 (after 4th identical no-progress step) must have it
    expect(seenMessagesPerTurn[3]!.some((m) => m.includes('Repeated identical browser_use'))).toBe(
      false,
    );
    expect(seenMessagesPerTurn[4]!.some((m) => m.includes('Repeated identical browser_use'))).toBe(
      true,
    );
  });
});
