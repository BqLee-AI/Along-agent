import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  HarnessModelInputSchema,
  HarnessModelReplySchema,
  HarnessR3ContextSchema,
  HarnessR3SnapshotSchema,
} from '../src/platform/harness-contracts';

const ids = Array.from({ length: 4 }, () => randomUUID());
const context = {
  manifest: { message_ids: ids.slice(0, 3) },
  summary: {
    id: randomUUID(),
    revision: '12345678901234567890',
    text: 'summary',
    message_ids: [ids[0], ids[2]],
  },
  messages: [{ message_id: ids[1], role: 'user', content: 'late historical fact' }],
  input: { type: 'user', message_id: ids[3], content: 'complete input' },
};
const snapshot = {
  version: 4,
  original_manifest: context.manifest,
  original_summary: { id: context.summary.id, revision: context.summary.revision },
  context,
  tool_refs: [],
  next_call_no: 1,
  usage: { iterations: 2, tokens: null },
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

test('v8 validates exact interleaved coverage without conflating input and history', () => {
  expect(HarnessR3ContextSchema.safeParse(context).success).toBe(true);
  expect(HarnessR3ContextSchema.safeParse({ ...context, messages: [] }).success).toBe(false);
  expect(
    HarnessR3ContextSchema.safeParse({
      ...context,
      summary: { ...context.summary, message_ids: [ids[2], ids[0]] },
    }).success,
  ).toBe(false);
  expect(
    HarnessR3ContextSchema.safeParse({
      ...context,
      input: { ...context.input, message_id: ids[0] },
    }).success,
  ).toBe(false);
  expect(
    HarnessR3ContextSchema.safeParse({ ...context, summary: null, messages: [] }).success,
  ).toBe(false);
  expect(
    HarnessR3ContextSchema.safeParse({ ...context, input: { type: 'compact_control' } }).success,
  ).toBe(true);
});

function readBatch(count: number) {
  const calls = Array.from({ length: count }, (_, i) => ({
    id: `call-${i}`,
    type: 'function' as const,
    function: { name: 'workspace_read', arguments: `{"path":"doc-${i}.md"}` },
  }));
  const refs = calls.map(() => randomUUID());
  const assistant = { role: 'assistant', content: '', tool_calls: calls };
  const units = calls.map((call, i) => {
    const observation = {
      view: 'full',
      invocation_id: refs[i],
      tool_id: call.function.name,
      result: {
        status: 'ok',
        result: {
          kind: 'read',
          path: `doc-${i}.md`,
          content: 'text',
          version: 'a'.repeat(64),
          byte_length: 4,
        },
      },
    };
    const tool = { role: 'tool', tool_call_id: call.id, content: JSON.stringify(observation) };
    return {
      entries: i === 0 ? [assistant, tool] : [tool],
      observation,
      seen: true,
      projected: false,
    };
  });
  return {
    calls,
    accepted: {
      ...snapshot,
      tool_refs: refs,
      next_call_no: count + 1,
      native_state: { ...snapshot.native_state, units },
    },
  };
}

test('v4 and model input consumers accept a complete three-read proposal', () => {
  const { calls, accepted } = readBatch(3);
  expect(
    HarnessModelInputSchema.parse({
      messages: accepted.native_state.units.flatMap((unit) => unit.entries),
      remaining_tokens: 100,
      max_output_tokens: 10,
    }).messages,
  ).toHaveLength(4);
  expect<unknown>(HarnessR3SnapshotSchema.parse(accepted)).toEqual(accepted);
  expect(
    HarnessR3SnapshotSchema.parse({
      ...snapshot,
      native_state: {
        ...snapshot.native_state,
        pending_model: { content: null, tool_calls: calls },
      },
    }).native_state.pending_model?.tool_calls,
  ).toEqual(calls);
});

test('v4 retains the 1–6 accepted and 0–6 pending boundaries, while raw replies may contain 64', () => {
  for (const count of [1, 2, 6, 7]) {
    const { calls, accepted } = readBatch(count);
    expect(HarnessR3SnapshotSchema.safeParse(accepted).success).toBe(count <= 6);
    expect(
      HarnessR3SnapshotSchema.safeParse({
        ...snapshot,
        native_state: {
          ...snapshot.native_state,
          pending_model: { content: null, tool_calls: calls },
        },
      }).success,
    ).toBe(count <= 6);
  }
  expect(
    HarnessR3SnapshotSchema.safeParse({
      ...snapshot,
      native_state: {
        ...snapshot.native_state,
        pending_model: { content: 'text', tool_calls: [] },
      },
    }).success,
  ).toBe(true);
  for (const count of [64, 65]) {
    expect(
      HarnessModelReplySchema.safeParse({
        message: { content: null, tool_calls: readBatch(count).calls },
        usage: null,
      }).success,
    ).toBe(count === 64);
  }
});

test('v4 rejects lost, reordered, mismatched or dangling members of the function group', () => {
  const { accepted } = readBatch(3);
  const { units } = accepted.native_state;
  const reject = (changed: unknown) =>
    expect(HarnessR3SnapshotSchema.safeParse(changed).success).toBe(false);
  reject({ ...accepted, tool_refs: accepted.tool_refs.slice().reverse() });
  reject({ ...accepted, native_state: { ...accepted.native_state, units: units.slice(0, 2) } });
  reject({
    ...accepted,
    native_state: {
      ...accepted.native_state,
      units: [units[0], { ...units[1], entries: [] }, units[2]],
    },
  });
  reject({
    ...accepted,
    native_state: {
      ...accepted.native_state,
      units: [units[0], { ...units[1], entries: units[2]!.entries }, units[2]],
    },
  });
  const protected_messages = units.flatMap((unit) => unit.entries);
  reject({
    ...snapshot,
    native_state: { ...snapshot.native_state, protected_messages, history_index: 1 },
  });
  reject({
    ...snapshot,
    native_state: { ...snapshot.native_state, protected_messages: protected_messages.slice(1) },
  });
  reject({
    ...snapshot,
    native_state: {
      ...snapshot.native_state,
      pending_model: {
        content: null,
        tool_calls: [readBatch(1).calls[0], readBatch(1).calls[0]],
      },
    },
  });
  const { accepted: single } = readBatch(1);
  reject({
    ...single,
    native_state: {
      ...single.native_state,
      units: [{ ...single.native_state.units[0], entries: [] }],
    },
  });
});

test('v4 snapshots bind the immutable manifest', () => {
  expect(HarnessR3SnapshotSchema.safeParse(snapshot).success).toBe(true);
  expect(
    HarnessR3SnapshotSchema.safeParse({ ...snapshot, original_manifest: { message_ids: [] } })
      .success,
  ).toBe(false);
});
