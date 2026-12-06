import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { HARNESS_MAX_FRAME_BYTES, HARNESS_PROTOCOL_VERSION } from '@along/contracts';
import {
  assembleCompact,
  interpretCompact,
  type CompactAssemblyInput,
  type CompactInterpretationInput,
} from '../../src/agent/compact/compact-transform.js';
import { callNativeCompact } from '../../src/agent/harness/harness-process.js';

const frame = HARNESS_MAX_FRAME_BYTES;
const budget = {
  iterationsRemaining: 2,
  continuationIterations: 1,
  tokensRemaining: 130,
  continuationTokens: 30,
  maxOutputTokens: 100,
};
const quoted =
  '" & \\u0026 \\u007f \u007f \b \f \t \r \n \u0000 \u001f 🦉 \ud800 \udfff \ue000\ue100 \u2028\u2029';
const userId = '🦉'.repeat(63) + '\ud800\ue000';
const previous = {
  coverage: [
    { id: 'prior', sequence: 7 },
    { id: 'retained', sequence: 9 },
  ],
  text: quoted,
};
const messages = [
  { text: quoted, role: 'user', id: userId, sequence: 8 },
  { id: 'assistant', role: 'assistant', text: 'speculation', sequence: 10 },
] satisfies CompactAssemblyInput['messages'];
const input = { messages, previous, budget } satisfies CompactAssemblyInput;
const coverage = [
  { sequence: 7, id: 'prior' },
  { sequence: 8, id: userId },
  { sequence: 9, id: 'retained' },
  { sequence: 10, id: 'assistant' },
];
const item = { content: ' \udfff\ue000\ue100 ', messageIds: [userId, 'assistant'] };
const summary = { text: ' Summary\ud800 ', coverage, candidates: [item] };

function decode(raw: string): CompactInterpretationInput {
  return {
    response: JSON.parse(raw) as unknown,
    responseBytes: Buffer.byteLength(raw, 'utf8'),
    messages,
    coverage,
  };
}

const invalidSummary = { status: 'invalid_summary' } as const;
const invalidCandidates = { ok: false, code: 'COMPACT_INVALID_CANDIDATES' } as const;
const oversizedCandidates = { ok: false, code: 'COMPACT_CANDIDATES_TOO_LARGE' } as const;
const interpreted = (candidates: unknown, text = summary.text) => ({
  status: 'interpreted',
  text,
  candidates,
});

test('assembles the exact tool-free native prompt with canonical nested JSON order', () => {
  const actual = assembleCompact(input);
  if (actual.status !== 'assembled') throw new Error(`Unexpected compact status: ${actual.status}`);
  const instruction = actual.request.messages[0]!.content;
  expect(createHash('sha256').update(instruction!).digest('hex')).toBe(
    '26ecfa1cd55005450d32801af0e873629a86a4421bc614a65fdd03dae81827f0',
  );
  expect(actual).toEqual({
    status: 'assembled',
    coverage,
    request: {
      protocol: HARNESS_PROTOCOL_VERSION,
      type: 'model',
      request_ref: 'compact-model',
      remaining_tokens: 100,
      max_output_tokens: 100,
      messages: [
        { role: 'system', content: instruction },
        {
          role: 'user',
          content: JSON.stringify({
            previous: {
              text: quoted,
              coverage: [
                { sequence: 7, id: 'prior' },
                { sequence: 9, id: 'retained' },
              ],
            },
            messages: [
              { sequence: 8, id: userId, role: 'user', text: quoted },
              { sequence: 10, id: 'assistant', role: 'assistant', text: 'speculation' },
            ],
          }),
        },
      ],
    },
  });
});

const hugeText = '中'.repeat(Math.ceil(frame / 3));
const huge = { ...messages[0]!, text: hugeText };
const exhausted = { ...budget, iterationsRemaining: budget.continuationIterations };
const assemblyFailures: [CompactAssemblyInput, string][] = [
  [{ ...input, messages: [{ ...huge, sequence: 7 }], budget: exhausted }, 'invalid_coverage'],
  [{ ...input, messages: [{ ...huge, id: 'prior' }] }, 'invalid_coverage'],
  [{ ...input, messages: [{ ...huge, sequence: 10 }] }, 'invalid_coverage'],
  [{ ...input, messages: [...messages].reverse() }, 'invalid_coverage'],
  [{ ...input, messages: [huge], budget: exhausted }, 'budget'],
  [{ ...input, budget: { ...budget, tokensRemaining: 129 } }, 'budget'],
  [{ ...input, messages: [huge] }, 'context_limit'],
];

test('applies coverage, then budget, then raw source bytes, and accepts unknown token budgets', () => {
  for (const [value, status] of assemblyFailures) {
    expect<string>(assembleCompact(value).status).toBe(status);
  }
  const one = { sequence: Number.MAX_SAFE_INTEGER, id: 'id', role: 'user' } as const;
  const atLimit =
    '\u0000'.repeat(1000) + 'x'.repeat(frame - 1704 - 100 - Buffer.byteLength(one.id) - 1000);
  const bound = {
    previous: null,
    messages: [{ ...one, text: atLimit }],
    budget: { ...budget, tokensRemaining: null },
  };
  const result = assembleCompact(bound);
  expect(result).toMatchObject({ status: 'assembled', request: { remaining_tokens: null } });
  if (result.status !== 'assembled') throw new Error(result.status);
  expect(Buffer.byteLength(result.request.messages[1]!.content!)).toBeGreaterThan(frame);
  expect(assembleCompact({ ...bound, messages: [{ ...one, text: atLimit + 'x' }] })).toEqual({
    status: 'context_limit',
  });
});

test('accepts at most 4096 merged coverage entries', () => {
  const prior = Array.from({ length: 4095 }, (_, sequence) => ({ sequence, id: `p${sequence}` }));
  const bound = {
    ...input,
    previous: { text: 'prior', coverage: prior },
    messages: [{ ...messages[0]!, sequence: 4095 }],
  };
  expect(assembleCompact(bound).status).toBe('assembled');
  expect(
    assembleCompact({
      ...bound,
      messages: [...bound.messages, { ...messages[1]!, sequence: 4096 }],
    }),
  ).toEqual({
    status: 'invalid_coverage',
  });
});

const badProvenance = [
  [{ ...item, messageIds: ['assistant'] }],
  [{ ...item, messageIds: [userId, 'retained'] }],
  [{ ...item, messageIds: ['assistant', userId] }],
  [{ ...item, messageIds: [userId, userId] }],
  [{ ...item, messageIds: [] }],
  [{ ...item, content: '\ufeff\u00a0\u2028' }],
  [{ ...item, content: '🦉'.repeat(6001) }],
  [{ ...item, extra: true }],
  [item, { ...item, content: '' }],
  Array(65).fill(item),
];
const maxSummary = '中'.repeat(21845) + 'x';
const limitCandidates = [
  { content: '中'.repeat(12000), messageIds: [userId] },
  { content: '🦉'.repeat(6000), messageIds: [userId] },
  { content: '', messageIds: [userId] },
];
limitCandidates[2]!.content = 'x'.repeat(
  65536 - Buffer.byteLength(JSON.stringify(limitCandidates)),
);

const rawSummary = JSON.stringify(summary);
const paddedSummary = rawSummary + ' '.repeat(frame - Buffer.byteLength(rawSummary, 'utf8'));
const interpretationCases: [string, unknown][] = [
  [rawSummary, interpreted({ ok: true, items: [item] })],
  [rawSummary.replace('"sequence":7', '"sequence":7e0'), interpreted({ ok: true, items: [item] })],
  [`{"__proto__":null,${rawSummary.slice(1)}`, interpreted({ ok: true, items: [item] })],
  [JSON.stringify({ ...summary, extra: true }), interpreted(invalidCandidates)],
  [JSON.stringify({ text: summary.text, coverage }), interpreted(invalidCandidates)],
  ...badProvenance.map((candidates): [string, unknown] => [
    JSON.stringify({ ...summary, candidates }),
    interpreted(invalidCandidates),
  ]),
  [JSON.stringify({ ...summary, coverage: [...coverage].reverse() }), invalidSummary],
  [
    JSON.stringify({
      ...summary,
      coverage: [{ ...coverage[0]!, extra: true }, ...coverage.slice(1)],
    }),
    invalidSummary,
  ],
  [
    JSON.stringify({ ...summary, coverage: [], candidates: null }).padEnd(frame + 1),
    invalidSummary,
  ],
  [JSON.stringify({ ...summary, text: '\ufeff\u2028' }), invalidSummary],
  [
    JSON.stringify({ ...summary, text: '\u0085' }),
    interpreted({ ok: true, items: [item] }, '\u0085'),
  ],
  [
    JSON.stringify({ ...summary, text: maxSummary }),
    interpreted({ ok: true, items: [item] }, maxSummary),
  ],
  [JSON.stringify({ ...summary, text: maxSummary + 'x' }), invalidSummary],
  [
    JSON.stringify({ ...summary, candidates: limitCandidates }),
    interpreted({ ok: true, items: limitCandidates }),
  ],
  [
    JSON.stringify({
      ...summary,
      candidates: [
        ...limitCandidates.slice(0, 2),
        { ...limitCandidates[2]!, content: limitCandidates[2]!.content + 'x' },
      ],
      extra: true,
    }),
    interpreted(oversizedCandidates),
  ],
  [paddedSummary, interpreted({ ok: true, items: [item] })],
  [paddedSummary + ' ', interpreted(oversizedCandidates)],
];

test('interprets ordered original-message provenance and independent summary/candidate limits', () => {
  for (const [raw, expected] of interpretationCases) {
    expect<unknown>(interpretCompact(decode(raw))).toEqual(expected);
  }
});

test('retains the consumer error ordering when valid provider JSON cannot be reserialized', () => {
  const depth = 100_000;
  const nested = '['.repeat(depth) + 'null' + ']'.repeat(depth);
  const raw = `{"text":"summary","coverage":${JSON.stringify(coverage)},"candidates":${nested}}`;
  expect(interpretCompact(decode(raw))).toEqual({ status: 'candidate_encoding_failed' });
  expect(interpretCompact(decode(raw.replace('"summary"', '""')))).toEqual(invalidSummary);
});

const binaryPath = process.env.HARNESS_BINARY;
test.skipIf(!binaryPath)(
  'matches the real native compact commands on the contract fixtures',
  async () => {
    const services = { binaryPath: binaryPath!, libraryPath: process.env.HARNESS_LIBRARY_PATH };
    const signal = new AbortController().signal;
    for (const value of [input, ...assemblyFailures.map(([fixture]) => fixture)]) {
      const { previous, messages, budget } = value;
      const estimatedSourceRefBytes = ({ id }: { id: string }) =>
        Buffer.byteLength(id, 'utf8') + 100;
      const sourceBytes =
        messages.reduce(
          (bytes, message) =>
            bytes + estimatedSourceRefBytes(message) + Buffer.byteLength(message.text, 'utf8'),
          0,
        ) +
        (previous
          ? previous.coverage.reduce(
              (bytes, entry) => bytes + estimatedSourceRefBytes(entry),
              Buffer.byteLength(previous.text, 'utf8'),
            )
          : 0);
      expect<unknown>(assembleCompact(value)).toEqual(
        await callNativeCompact(
          services,
          'assemble',
          {
            previous: sourceBytes > frame && previous ? { ...previous, text: '' } : previous,
            messages:
              sourceBytes > frame
                ? messages.map((message) => ({ ...message, text: '' }))
                : messages,
            source_bytes: sourceBytes,
            budget,
          },
          signal,
        ),
      );
    }
    for (const [raw] of interpretationCases) {
      const value = decode(raw);
      const candidates = (value.response as typeof summary).candidates;
      const candidateBytes =
        value.responseBytes <= frame && candidates !== undefined
          ? Buffer.byteLength(JSON.stringify(candidates), 'utf8')
          : 0;
      expect<unknown>(interpretCompact(value)).toEqual(
        await callNativeCompact(
          services,
          'interpret',
          {
            response: value.response,
            response_bytes: value.responseBytes,
            candidate_bytes: candidateBytes,
            coverage,
            sources: messages.map(({ id, role }) => [id, role]),
          },
          signal,
        ),
      );
    }
  },
);
