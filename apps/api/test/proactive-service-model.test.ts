import { describe, expect, test } from 'bun:test';
import {
  parseDraftReview,
  parseJudgement,
  parseReplyPatch,
} from '../src/features/proactive-service/model.js';

const decision = {
  action: 'prepare' as const,
  title: 'Release review',
  whyNow: 'The review starts soon',
  summary: 'Bring the test results',
  delivery: 'timely' as const,
  affectsDeadline: true,
  material: true,
  deadline: '2026-12-11T17:00:00+00:00',
  reviewAt: null,
  waitingFor: null,
  draft: null,
  citations: [{ source: 0, paragraph: 0 }],
};

describe('proactive judgement output', () => {
  test('a calendar decision is returned without requiring or inventing a draft', () => {
    const calendarDecision = {
      ...decision,
      key: 'release-review',
      anchor: 0,
      botId: '00000000-0000-4000-8000-000000000000',
    };
    expect(parseJudgement(JSON.stringify({ decisions: [calendarDecision] }))).toEqual({
      ok: true,
      value: { decisions: [calendarDecision] },
    });
  });

  test('truncated JSON does not report parser errors or source values', () => {
    expect(parseJudgement('{"decisions":["private evidence"')).toEqual({
      ok: false,
      diagnostic: { kind: 'invalid_json' },
    });
  });

  test('schema diagnostics report known field paths, not invalid values or unknown keys', () => {
    const malformed = {
      ...decision,
      delivery: 'sensitive delivery input',
      citations: [{ source: 'sensitive citation input', paragraph: 0, privateKey: 'secret' }],
    };
    const result = parseJudgement(JSON.stringify({ decisions: [malformed, malformed] }));
    if (result.ok || result.diagnostic.kind !== 'invalid_schema') {
      throw new Error('Expected a schema failure');
    }
    expect(result.diagnostic.fields.sort()).toEqual([
      'decisions[].citations[]',
      'decisions[].citations[].source',
      'decisions[].delivery',
    ]);
  });
});

describe('owner reply patch', () => {
  test('parses waiting and preferences without requiring a decision or sources', () => {
    const patch = {
      mode: 'patch',
      waitingFor: 'Waiting for the owner to confirm',
      ordinaryPreference: 'evening',
      interruptionPreference: 'Only interrupt for changed dates',
    } as const;
    expect(parseReplyPatch(JSON.stringify(patch))).toEqual({ ok: true, value: patch });
  });

  test('does not accept mixed closure and waiting, or decision fields on a patch', () => {
    for (const patch of [
      { mode: 'patch', waitingFor: 'Wait', close: 'stopped' },
      { mode: 'patch', waitingFor: 'Wait', citations: [] },
    ]) {
      expect(parseReplyPatch(JSON.stringify(patch))).toMatchObject({
        ok: false,
        diagnostic: { kind: 'invalid_schema' },
      });
    }
  });
});

describe('private draft review output', () => {
  test('accepts all supplied proposal indexes in any order', () => {
    expect(parseDraftReview('{"verified":[5,2]}', [2, 5])).toEqual({
      ok: true,
      value: { verified: [5, 2] },
    });
  });

  test('rejects a valid partial review separately from malformed output', () => {
    expect(parseDraftReview('{"verified":[2]}', [2, 5])).toEqual({
      ok: false,
      diagnostic: { kind: 'review_rejected', rejected: 1 },
    });
    expect(parseDraftReview('{"verified":[]}', [2, 5])).toEqual({
      ok: false,
      diagnostic: { kind: 'review_rejected', rejected: 2 },
    });
    expect(parseDraftReview('{"verified":[2,', [2, 5])).toEqual({
      ok: false,
      diagnostic: { kind: 'invalid_json' },
    });
  });

  test('malformed, duplicate and foreign indexes cannot approve or deny drafts', () => {
    for (const output of ['{"verified":["hidden"]}', '{"verified":[2,2]}', '{"verified":[5,9]}']) {
      expect(parseDraftReview(output, [2, 5])).toEqual({
        ok: false,
        diagnostic: {
          kind: 'invalid_schema',
          fields: [output.includes('hidden') ? 'verified[]' : 'verified'],
        },
      });
    }
  });
});
