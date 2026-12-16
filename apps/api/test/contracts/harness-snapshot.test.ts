import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { ZodError } from 'zod';
import {
  decodeCurrentSnapshot,
  decodePauseSnapshot,
} from '../../src/agent/runtime/snapshot-codec.js';

test('accepts only v4 R3 snapshots and rejects retired v1, v2, and v3 snapshots', () => {
  const messageId = randomUUID();
  const current = {
    version: 4 as const,
    original_manifest: { message_ids: [] },
    original_summary: null,
    context: {
      manifest: { message_ids: [] },
      summary: null,
      messages: [],
      input: { type: 'user' as const, message_id: messageId, content: 'hello' },
    },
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
  };

  expect(decodeCurrentSnapshot(current)).toEqual(current);
  expect(decodePauseSnapshot(current)).toEqual(current);

  const retiredV1 = {
    version: 1,
    message_refs: [messageId],
    tool_refs: [],
    next_call_no: 1,
    usage: { iterations: 0, tokens: 0 },
    waiting: null,
  };
  const retiredV2 = { ...retiredV1, version: 2 };
  const retiredV3 = {
    ...retiredV1,
    version: 3,
    native_state: {
      protected_messages: [],
      units: [],
      hard_denied: '',
      closing_goal: false,
      pending_model: null,
    },
  };

  for (const retired of [retiredV1, retiredV2, retiredV3]) {
    expect(() => decodeCurrentSnapshot(retired)).toThrow(ZodError);
    expect(() => decodePauseSnapshot(retired)).toThrow(ZodError);
  }
});
