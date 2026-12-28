import { expect, test } from 'bun:test';
import type { z } from 'zod';
import {
  HarnessModelInputSchema,
  HarnessR3ContextStartSchema,
} from '../src/platform/harness-contracts';

const input = {
  messages: [{ role: 'user', content: 'Full frozen input' }],
  remaining_tokens: null,
  max_output_tokens: 37,
} satisfies z.input<typeof HarnessModelInputSchema>;

test('R2-A model input accepts an unknown actual balance without inventing a remaining budget', () => {
  expect(HarnessModelInputSchema.parse(input)).toEqual(input);
  expect(HarnessModelInputSchema.safeParse({ ...input, owner_id: 'untrusted' }).success).toBe(
    false,
  );
  expect(HarnessModelInputSchema.safeParse({ ...input, max_output_tokens: 0 }).success).toBe(false);
});

test('R2-A start retains all typed provenance and full immutable input', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const source = {
    result_version: 1,
    kind: 'read',
    omitted: true,
    path: 'source.txt',
    version: 'a'.repeat(64),
    byte_length: 200000,
    content_total: 100000,
  } as const;
  const start = {
    protocol: 'harness/v8',
    type: 'start',
    trusted_context: {
      version: 1,
      authorization_revision: 'delegation/1',
      execution_lifecycle: 'request-bound',
      input_message_id: id,
      received_at_utc: '2026-11-02T12:00:00Z',
      request_anchor_utc: '2026-11-02T12:00:00Z',
      continuation: null,
      timezone: null,
      time_capabilities: { elapsed_revision: null, wall_rules: null },
      workspaces: [],
    },
    context_policy: {
      revision: 'r2a/1',
      completion_cap: 37,
      model_window_tokens: null,
      input_meter: 'unavailable',
      meter_revision: 'unavailable/1',
      reserve_tokens: 0,
      model_binding: { model: 'fixture', adapter_revision: 'openai-chat/v1' },
    },
    r3_context: {
      manifest: { message_ids: [] },
      summary: null,
      messages: [],
      input: { type: 'user', message_id: id, content: 'Do not truncate this frozen input.' },
    },
    tools: [],
    budget: { max_iterations: 4, max_tokens: 1000 },
    snapshot: null,
    observations: [
      { view: 'projected', invocation_id: id, tool_id: 'workspace_read', outcome: 'ok', source },
    ],
    approval: null,
  } satisfies z.input<typeof HarnessR3ContextStartSchema>;
  expect(HarnessR3ContextStartSchema.parse(start)).toEqual(start);
  expect(
    HarnessR3ContextStartSchema.safeParse({
      ...start,
      observations: [{ ...start.observations[0], source: { ...source, omitted: false } }],
    }).success,
  ).toBe(false);
});

test('R2-A model input accepts 256 complete messages and rejects message 257 without truncation', () => {
  const messages = Array.from({ length: 256 }, () => ({ role: 'user' as const, content: 'whole' }));
  expect(HarnessModelInputSchema.safeParse({ ...input, messages }).success).toBe(true);
  const rejected = HarnessModelInputSchema.safeParse({
    ...input,
    messages: [...messages, { role: 'user', content: 'must not be silently removed' }],
  });
  expect(rejected.success).toBe(false);
  if (!rejected.success) {
    expect(rejected.error.issues).toContainEqual(
      expect.objectContaining({
        path: ['messages'],
        code: 'too_big',
        maximum: 256,
      }),
    );
  }
});
