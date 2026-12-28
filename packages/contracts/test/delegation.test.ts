import { expect, test } from 'bun:test';
import { GoalResultSchema } from '../src/goals';
import { RunViewSchema } from '../src/harness';
import {
  workspaceGrantSchema,
  workspaceResultSchema,
  workspaceSummarySchema,
} from '../src/workspaces';

const id = '00000000-0000-4000-8000-000000000001';

test('run views preserve both lifecycle values, pause states, and reject unknown fields', () => {
  const view = {
    run_id: id,
    conversation_id: id,
    execution: 'harness',
    model_selection: { state: 'legacy_unavailable' },
    status: 'running',
    attempt_id: id,
    attempt_no: 1,
    waiting: null,
    can_resume: false,
    authorization_revision: 'delegation/1',
  };
  for (const lifecycle of ['request-bound', 'server-owned'] as const) {
    expect(
      RunViewSchema.parse({ ...view, execution_lifecycle: lifecycle }).execution_lifecycle,
    ).toBe(lifecycle);
  }
  expect(RunViewSchema.safeParse({ ...view, execution_lifecycle: 'unknown' }).success).toBe(false);
  expect(RunViewSchema.safeParse(view).success).toBe(true);

  const pause = {
    pause_id: id,
    reason: 'user',
    purpose: 'none',
    status: 'paused',
  } as const;
  expect(RunViewSchema.parse({ ...view, status: 'paused', pause, can_pause: false }).pause).toEqual(
    pause,
  );
  expect(RunViewSchema.safeParse({ ...view, status: 'paused', pause: null }).success).toBe(true);
  expect(
    RunViewSchema.safeParse({ ...view, status: 'paused', pause: { ...pause, reason: 'runtime' } })
      .success,
  ).toBe(true);
  expect(
    RunViewSchema.safeParse({ ...view, status: 'paused', pause: { ...pause, unexpected: true } })
      .success,
  ).toBe(false);
  expect(
    RunViewSchema.safeParse({ ...view, status: 'paused', pause: { ...pause, status: 'consumed' } })
      .success,
  ).toBe(false);
});

test('goal_result carries outcomes and receipts, not a plain Run done', () => {
  const goalResult = {
    status: 'completed',
    outcomes: [{ description: '保存时区', status: 'achieved', receipt_refs: [id] }],
    clarification: null,
    answer: '已保存。',
  };
  expect(GoalResultSchema.safeParse(goalResult).success).toBe(true);
  expect(GoalResultSchema.safeParse({ ...goalResult, status: 'done' }).success).toBe(false);
  expect(
    GoalResultSchema.safeParse({
      ...goalResult,
      outcomes: [{ description: '保存时区', status: 'achieved', receipt_refs: ['invented'] }],
    }).success,
  ).toBe(false);
});

test('creation resolution is optional, strict and requires unique nonempty collision references', () => {
  const resolution = {
    source_message_id: id,
    source_quote: '创建报告',
    zero_write_invocation_ids: [id],
    created_invocation_id: '00000000-0000-4000-8000-000000000002',
    read_invocation_id: '00000000-0000-4000-8000-000000000003',
  };
  const goalResult = {
    status: 'completed',
    outcomes: [
      {
        description: '创建报告',
        status: 'achieved',
        receipt_refs: [],
        create_resolution: resolution,
      },
    ],
    clarification: null,
    answer: '已创建。',
  };
  expect(GoalResultSchema.safeParse(goalResult).success).toBe(true);
  for (const patch of [
    { zero_write_invocation_ids: [] },
    { zero_write_invocation_ids: [id, id] },
    { zero_write_invocation_ids: ['invalid'] },
    { source_quote: '' },
    { extra: true },
  ]) {
    const outcome = {
      ...goalResult.outcomes[0],
      create_resolution: { ...resolution, ...patch },
    };
    expect(GoalResultSchema.safeParse({ ...goalResult, outcomes: [outcome] }).success).toBe(false);
  }
});

test('output grants remain private and creation receipts have closed shapes', () => {
  const summary = {
    workspace_id: 'w',
    label: 'W',
    readable_paths: [],
    writable_paths: [],
    output_directories: [''],
  };
  expect(workspaceSummarySchema.safeParse(summary).success).toBe(true);
  expect(workspaceSummarySchema.safeParse({ ...summary, root: '/private' }).success).toBe(false);
  expect(
    workspaceGrantSchema.safeParse({
      workspace_id: 'w',
      owner_id: 'owner',
      registration_digest: 'a'.repeat(64),
      root_identity: '1:2',
      output_directories: [{ path: '', identity: '1:2' }],
    }).success,
  ).toBe(true);
  const identity = { workspace_id: 'w', path: 'new.txt', invocation_id: id, args_hash: 'hash' };
  expect(
    workspaceResultSchema.safeParse({
      ...identity,
      kind: 'create_applied',
      version: 'v',
      byte_length: 0,
      evidence_ref: 'e',
    }).success,
  ).toBe(true);
  expect(
    workspaceResultSchema.safeParse({
      ...identity,
      kind: 'create_conflict',
      reason: 'already_exists',
      zero_write: true,
    }).success,
  ).toBe(true);
  expect(
    workspaceResultSchema.safeParse({
      ...identity,
      kind: 'create_failed',
      reason: 'unavailable',
      zero_write: true,
    }).success,
  ).toBe(true);
  expect(
    workspaceResultSchema.safeParse({
      ...identity,
      kind: 'create_conflict',
      reason: 'already_exists',
      zero_write: false,
    }).success,
  ).toBe(false);
});
