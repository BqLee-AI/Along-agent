import type { BrowserResearchPublicWebPayload, GoalResult } from '@along/contracts';
import { expect, test } from 'bun:test';
import { RuntimeResearch } from '../src/agent/harness/runtime-research.js';

const tool = 'browser_research_public_web';
const searchId = '00000000-0000-4000-8000-000000000001';
const readId = '00000000-0000-4000-8000-000000000002';
const laterSearchId = '00000000-0000-4000-8000-000000000003';
const candidate = {
  source_id: `${searchId}:1`,
  url: 'https://example.com/releases',
  title: 'Release notes',
  snippet: 'An upcoming release',
  page: null,
};
const secondCandidate = {
  ...candidate,
  source_id: `${searchId}:2`,
  url: 'https://example.com/announcements',
};
const page = {
  url: 'https://example.com/releases/v1',
  title: 'Version 1 release notes',
  text: 'Version 1 released Tuesday.',
  truncated: false,
};

function observation(
  invocation_id: string,
  action: BrowserResearchPublicWebPayload['action'],
  items: BrowserResearchPublicWebPayload['items'],
  purpose?: BrowserResearchPublicWebPayload['purpose'],
) {
  return {
    view: 'full',
    invocation_id,
    tool_id: tool,
    result: { status: 'ok', result: { kind: tool, provider: 'deepseek', action, items, purpose } },
  } as const;
}

function completed(...receipt_refs: string[]): GoalResult {
  return {
    status: 'completed',
    outcomes: [{ description: 'Release evidence', status: 'achieved', receipt_refs }],
    clarification: null,
    answer: 'Found release evidence.',
  };
}

test('checks argument shape and accepts only source IDs from this Run', () => {
  const research = new RuntimeResearch();
  const query = ` ${'🧪'.repeat(128)} `;
  expect(research.arguments(JSON.stringify({ query }))).toEqual({ query });
  expect(research.arguments(JSON.stringify({ query: '🧪'.repeat(129) }))).toBeNull();
  expect(research.arguments('{"query":"   "}')).toBeNull();
  expect(research.arguments('{"query":"terms","purpose":"invalid"}')).toBeNull();
  expect(research.arguments('{"query":"terms","sources":[]}')).toBeNull();
  expect(research.arguments('{"sources":["https://example.com/"]}')).toBeNull();

  const readArgs = { sources: [candidate.source_id] };
  expect(research.arguments(JSON.stringify(readArgs))).toBeNull();
  research.restore(observation(searchId, 'search', [candidate]));
  expect(research.arguments(JSON.stringify(readArgs))).toEqual(readArgs);
  expect(
    research.arguments(JSON.stringify({ sources: [candidate.source_id, candidate.source_id] })),
  ).toBeNull();
});

test('requires restored page evidence for verification, not summaries or unsuccessful reads', () => {
  const research = new RuntimeResearch();
  const search = observation(searchId, 'search', [candidate, secondCandidate]);
  research.restore(search);
  expect(research.missingEvidence(completed(searchId))).toContain('actual page text');
  expect(research.finishGuidance()).toContain('read relevant unread candidates');

  const missed = observation(readId, 'read', [secondCandidate]);
  research.accept(readId, missed.result, { sources: [secondCandidate.source_id] });
  expect(research.missingEvidence(completed(searchId, readId))).toContain('actual page text');

  const hit = observation(laterSearchId, 'read', [{ ...candidate, page }]);
  const restored = new RuntimeResearch();
  for (const saved of [search, missed, hit]) restored.restore(saved);
  expect(restored.missingEvidence(completed(searchId))).toContain('actual page text');
  expect(restored.missingEvidence(completed(laterSearchId))).toBeNull();
  expect(restored.finishGuidance()).not.toContain('read relevant unread candidates');
});

test('locks discovery purpose at the first successful search and needs a nonempty result', () => {
  const research = new RuntimeResearch();
  const unsuccessful = observation(searchId, 'search', [], 'find_sources');
  research.accept(searchId, unsuccessful.result, {
    query: 'release notes',
    purpose: 'find_sources',
  });
  expect(research.missingEvidence(completed(searchId))).toContain('receipt that returned sources');
  const later = observation(laterSearchId, 'search', [
    { ...candidate, source_id: `${laterSearchId}:1` },
  ]);
  research.accept(laterSearchId, later.result, { query: 'official release notes' });
  expect(research.missingEvidence(completed(laterSearchId))).toBeNull();
});

test('rejects mismatched receipt identity, requested sources, and restored lineage', () => {
  const research = new RuntimeResearch();
  expect(() => research.restore(observation(laterSearchId, 'search', [candidate]))).toThrow(
    'invalid source identity',
  );
  expect(() => research.restore(observation(readId, 'read', [candidate]))).toThrow(
    'does not match its accepted search source',
  );
  research.restore(observation(searchId, 'search', [candidate, secondCandidate]));
  const read = observation(readId, 'read', [candidate, secondCandidate]);
  expect(() =>
    research.accept(readId, read.result, {
      sources: [secondCandidate.source_id, candidate.source_id],
    }),
  ).toThrow('does not match its accepted search source');
  expect(() =>
    research.restore(observation(readId, 'read', [{ ...candidate, snippet: 'Changed summary' }])),
  ).toThrow('does not match its accepted search source');
});
