import { expect, test } from 'bun:test';
import { ZodError } from 'zod';
import {
  decodeCurrentSnapshot,
  decodeHistoricalSnapshot,
} from '../../src/agent/harness/snapshot-codec.js';

test('reads legacy checkpoints without letting the runtime write the legacy format', () => {
  const current = {
    version: 2 as const,
    message_refs: [],
    tool_refs: [],
    next_call_no: 1,
    usage: { iterations: 0, tokens: 0 },
    waiting: null,
  };
  const legacy = { ...current, version: 1 as const };

  expect(decodeHistoricalSnapshot(legacy)).toEqual(legacy);
  expect(decodeCurrentSnapshot(current)).toEqual(current);
  expect(() => decodeCurrentSnapshot(legacy)).toThrow(ZodError);
});
