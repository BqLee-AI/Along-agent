import { expect, test } from 'bun:test';
import { HarnessToolPayloadSchema } from '../src/platform/harness-contracts';

const invocation = '325929e0-907f-4237-bc56-3a011e5fffad';
const candidates = Array.from({ length: 10 }, (_, i) => ({
  source_id: `${invocation}:${i + 1}`,
  url: `https://example.org/releases/${i + 1}`,
  title: `Release ${i + 1}`,
  snippet: 'Search summary',
  page: null,
}));
const result = { kind: 'browser_research_public_web', provider: 'deepseek' } as const;

test('keeps late-ranked candidates available without treating summaries as read evidence', () => {
  const search = { ...result, action: 'search' as const, items: candidates };
  expect(HarnessToolPayloadSchema.parse(search)).toEqual(search);
  const selected = candidates[7]!;
  const page = {
    url: selected.url,
    title: selected.title,
    text: 'Release notes',
    truncated: false,
  };
  const read = { ...result, action: 'read' as const, items: [{ ...selected, page }] };
  expect(HarnessToolPayloadSchema.parse(read)).toEqual(read);
  expect(HarnessToolPayloadSchema.safeParse({ ...search, items: read.items }).success).toBe(false);
  expect(
    HarnessToolPayloadSchema.safeParse({ ...read, items: candidates.slice(0, 7) }).success,
  ).toBe(false);
  expect(
    HarnessToolPayloadSchema.safeParse({
      ...search,
      items: [{ ...selected, source_id: selected.url }],
    }).success,
  ).toBe(false);
});

test('accepts optional search purpose on receipts but not on reads', () => {
  const search = { ...result, action: 'search' as const, items: candidates };
  const read = { ...result, action: 'read' as const, items: candidates.slice(0, 1) };
  expect(HarnessToolPayloadSchema.parse(search)).toEqual(search);
  expect(HarnessToolPayloadSchema.parse(read)).toEqual(read);
  for (const purpose of ['find_sources', 'verify_facts'] as const) {
    const declared = { ...search, purpose };
    expect(HarnessToolPayloadSchema.parse(declared)).toEqual(declared);
    expect(HarnessToolPayloadSchema.safeParse({ ...read, purpose }).success).toBe(false);
  }
  expect(HarnessToolPayloadSchema.safeParse({ ...search, purpose: 'unknown' }).success).toBe(false);
});
