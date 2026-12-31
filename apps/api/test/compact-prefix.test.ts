import { expect, test } from 'bun:test';
import { compactPrefixEnd } from '../src/agent/compact/compact-prefix.js';

test.each([
  { name: 'no user boundary', uncovered: ['opening'], prefixEnd: 0 },
  { name: 'single completed turn', uncovered: ['U1', 'A1'], prefixEnd: 0 },
  { name: 'opening is not an earlier turn', uncovered: ['opening', 'U1', 'A1'], prefixEnd: 0 },
  { name: 'three turns', uncovered: ['U1', 'A1', 'U2', 'A2', 'U3', 'A3'], prefixEnd: 4 },
  {
    name: 'consecutive users start separate turns',
    uncovered: ['U1', 'A1', 'U2', 'U3', 'A3'],
    prefixEnd: 3,
  },
  {
    name: 'unanswered latest user stays verbatim',
    uncovered: ['U1', 'A1', 'U2', 'U3'],
    prefixEnd: 3,
  },
  { name: 'two unanswered turns are separable', uncovered: ['U1', 'U2'], prefixEnd: 1 },
  {
    name: 'equal timestamps preserve incoming UUID order',
    uncovered: ['U1', 'A1', 'U2', 'A2'],
    prefixEnd: 2,
  },
  { name: 'legacy summary covers all originals', uncovered: [], prefixEnd: 0 },
  { name: 'repeated compact preserves the same suffix', uncovered: ['U3', 'A3'], prefixEnd: 0 },
  {
    name: 'new turn makes the former suffix eligible',
    uncovered: ['U3', 'A3', 'U4', 'A4'],
    prefixEnd: 2,
  },
])('$name', ({ uncovered, prefixEnd }) => {
  const messages = uncovered.map((label, index) => ({
    id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    created_at: '2026-01-01T00:00:00Z',
    role: label.startsWith('U') ? ('user' as const) : ('assistant' as const),
  }));
  expect(compactPrefixEnd(messages)).toBe(prefixEnd);
});
