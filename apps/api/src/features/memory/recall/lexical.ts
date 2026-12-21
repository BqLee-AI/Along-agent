// Shared lexical query extraction used by both explicit/note memory (`r3_memories`)
// and account shared memory (`account_memory_items`) so both stores honor the same
// identifier boundaries, short-token rules, and multi-term Chinese tokenization.

const IDENTIFIER_PATTERN = /[A-Za-z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)+/g;
const CJK_RUN_PATTERN = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+$/u;
const TOKEN_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+|[\p{L}\p{N}_-]+/gu;
const SHORT_ASCII_TOKEN_PATTERN = /^[a-z][a-z0-9]$/;

const SHORT_EN_STOP = new Set([
  'am',
  'an',
  'as',
  'at',
  'be',
  'by',
  'do',
  'he',
  'hi',
  'if',
  'in',
  'is',
  'it',
  'me',
  'my',
  'no',
  'of',
  'oh',
  'on',
  'or',
  'so',
  'to',
  'up',
  'us',
  'we',
]);

const LONG_EN_STOP = new Set([
  'about',
  'and',
  'are',
  'can',
  'for',
  'from',
  'have',
  'how',
  'not',
  'that',
  'the',
  'this',
  'was',
  'what',
  'when',
  'where',
  'which',
  'who',
  'why',
  'will',
  'with',
  'you',
  'your',
]);

// High-frequency conversational CJK bigrams that create false-positive matches across
// unrelated questions ("我最喜欢的足球队是哪支", "HTTP 409 是什么错误") without carrying topic signal.
const CJK_STOP_BIGRAMS = new Set([
  '什么',
  '有什',
  '是什',
  '哪些',
  '怎么',
  '如何',
  '多少',
  '哪里',
  '哪支',
  '是哪',
  '可以',
  '一下',
  '这个',
  '那个',
  '我的',
  '你的',
  '我们',
  '你们',
  '平时',
  '一般',
  '之前',
  '最近',
  '现在',
  '已经',
  '就是',
  '还是',
  '或者',
  '是否',
  '是不',
  '不是',
  '有没',
  '没有',
  '应该',
  '比较',
  '有点',
  '最喜',
  '喜欢',
  '欢的',
  '意思',
  '原理',
  '区别',
  '请问',
  '帮我',
  '一下',
  '还有',
  '都有',
  '关于',
  '知道',
  '了解',
  '记住',
  '记得',
]);

export interface LexicalQuery {
  /** Normalized lower-case query text for trigger-hint containment checks. */
  normalizedQuery: string;
  /** Normalized lower-case exact phrase for bonus ranking (null when standalone identifier). */
  exactPhrase: string | null;
  /** Compound identifiers like `xq-4792` matched only with whole-token boundaries. */
  identifiers: string[];
  identifierPatterns: string[];
  /** True when the entire trimmed query is a single compound identifier (forbids partial substring hits). */
  standaloneIdentifier: boolean;
  /** Meaningful 2-character ASCII tokens like `pr`, `q3`, `go`, `ui` matched with word boundaries. */
  shortTokens: string[];
  shortTokenPatterns: string[];
  /** Normal multi-character terms (CJK 2-grams and >=3-char Latin/alphanumeric words). */
  terms: string[];
  /**
   * Minimum distinct `terms` required to count as a term match when no exact identifier,
   * bounded short token, or trigger hint matched. Multi-word pure-Latin queries (>=2 words)
   * and long CJK/mixed queries (>=4 terms) require at least 2 matching terms so single stray
   * words ("汽车", "评审", "航班", "到期") cannot produce false positives.
   */
  minTermMatches: number;
}

export const MAX_TRIGGER_HINTS = 8;
export const MAX_TRIGGER_HINT_LENGTH = 40;

/**
 * Normalize and deduplicate retrieval trigger hints ("task-card" cues) for persistence.
 * Caps count at 8 and each hint at 40 characters so hints stay concise and index-friendly.
 */
export function normalizeTriggerHints(raw?: readonly string[] | null): string[] {
  if (!raw?.length) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cleaned = item
      .normalize('NFKC')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_TRIGGER_HINT_LENGTH)
      .trim();
    if (cleaned.length < 2) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(cleaned);
    if (result.length >= MAX_TRIGGER_HINTS) break;
  }
  return result;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function wholeIdentifierPattern(token: string): string {
  return `(^|[^A-Za-z0-9_-])${escapeRegex(token)}([^A-Za-z0-9_-]|$)`;
}

/**
 * Match a stored trigger hint against a lowercased normalized query while enforcing
 * ASCII identifier/word boundaries on any ASCII edge (`XQ-4792` never matches `XQ-47920`;
 * `PR` never matches `Pro`; `Go` never matches `Google`), while keeping CJK substring
 * matching intact for natural-language Chinese scenario cues.
 */
export function triggerHintMatches(normalizedQuery: string, hint: string): boolean {
  const h = hint.toLowerCase();
  if (h.length < 2 || !normalizedQuery) return false;
  const asciiStart = /^[a-z0-9]/.test(h);
  const asciiEnd = /[a-z0-9]$/.test(h);
  if (!asciiStart && !asciiEnd) return normalizedQuery.includes(h);
  const pattern = `${asciiStart ? '(^|[^a-z0-9_-])' : ''}${escapeRegex(h)}${asciiEnd ? '([^a-z0-9_-]|$)' : ''}`;
  return new RegExp(pattern, 'i').test(normalizedQuery);
}

/**
 * SQL predicate equivalent to `triggerHintMatches(queryParam, hintExpr)` enforcing
 * ASCII token boundaries whenever a hint begins or ends with an ASCII alphanumeric char.
 */
export const sqlTriggerHintMatches = (queryParam: string, hintExpr: string) =>
  `(length(${hintExpr}) >= 2 AND CASE ` +
  `WHEN lower(${hintExpr}) ~ '^[a-z0-9]' OR lower(${hintExpr}) ~ '[a-z0-9]$' THEN ` +
  `${queryParam} ~* (` +
  `CASE WHEN lower(${hintExpr}) ~ '^[a-z0-9]' THEN '(^|[^a-z0-9_-])' ELSE '' END || ` +
  `regexp_replace(lower(${hintExpr}), '([.^$*+?()\\[\\]{}|\\\\])', '\\\\\\1', 'g') || ` +
  `CASE WHEN lower(${hintExpr}) ~ '[a-z0-9]$' THEN '([^a-z0-9_-]|$)' ELSE '' END` +
  `) ` +
  `ELSE strpos(${queryParam}, lower(${hintExpr})) > 0 END)`;

// Split CJK runs at structural particles, conversational wrappers, and interrogative
// fillers before extracting sliding 2-grams so cross-boundary artifacts like "理是"
// ("原理是什么"), "我平" ("我平时"), or "酒或" ("红酒或者") are never emitted as terms.
// Keep single-character content words like 和/与/跟/或 intact here; standalone conjunction
// splitting is handled separately by `splitCjkConjunctions` using word segmentation so
// real compounds ("跟进", "饱和", "和平", "参与") stay intact while multi-topic joins
// ("预算或税号", "财务与法务") still split cleanly without inflating `minTermMatches`.
const CJK_SPLIT_PHRASES =
  /(?:什么时候|是什么|什么是|有什么|有哪些|怎么样|为什么|是多少|一般|平时|通常|经常|喜欢|或者|以及|目前|现在|已经|如果|的话|可以|不会|怎么|如何|哪里|哪家|哪位|哪个|哪些|哪支|什么|还是|是不是|有没有|应该|比较|有点|除了|还要|请问|帮我|一下|还有|都有|关于|知道|了解|记住|记得|我的|你的|我们|你们|这个|那个|[的了呢吗啊吧嘛])/gu;

const CJK_CONJUNCTION_CHARS = new Set(['和', '与', '跟', '或']);
const cjkWordSegmenter = new Intl.Segmenter('zh', { granularity: 'word' });

function splitCjkConjunctions(segment: string): string[] {
  if (segment.length < 5) return [segment];
  const words = [...cjkWordSegmenter.segment(segment)].map(({ segment: w }) => w);
  const parts: string[] = [];
  let buffer = '';
  let remaining = segment.length;
  for (const word of words) {
    remaining -= word.length;
    if (CJK_CONJUNCTION_CHARS.has(word) && buffer.length >= 2 && remaining >= 2) {
      parts.push(buffer);
      buffer = '';
    } else {
      buffer += word;
    }
  }
  if (buffer) parts.push(buffer);
  return parts;
}

export function extractLexicalQuery(raw: string, options?: { maxTerms?: number }): LexicalQuery {
  const maxTerms = options?.maxTerms ?? 40;
  const normalized = raw.slice(0, 1200).normalize('NFKC').trim();
  const lowered = normalized.toLowerCase();

  const identifiers: string[] = [];
  const identifierSet = new Set<string>();
  for (const match of normalized.matchAll(IDENTIFIER_PATTERN)) {
    const id = match[0]!.toLowerCase();
    if (!identifierSet.has(id)) {
      identifierSet.add(id);
      identifiers.push(id);
    }
  }
  const standaloneIdentifier = identifiers.length === 1 && lowered === identifiers[0];

  const shortTokens: string[] = [];
  const shortSet = new Set<string>();
  const terms: string[] = [];
  const termSet = new Set<string>();
  let cjkTermCount = 0;
  let latinTermCount = 0;

  if (!standaloneIdentifier) {
    for (const token of lowered.match(TOKEN_PATTERN) ?? []) {
      if (identifierSet.has(token)) {
        // Keep compound identifiers strictly in whole-boundary patterns so `xq-4792`
        // never accidentally matches `xq-47920` via plain substring `strpos`.
        continue;
      }
      if (CJK_RUN_PATTERN.test(token)) {
        for (const rawSegment of token.split(CJK_SPLIT_PHRASES)) {
          for (const segment of splitCjkConjunctions(rawSegment)) {
            const chars = Array.from(segment);
            if (chars.length <= 1) continue;
            for (let i = 1; i < chars.length; i++) {
              const bigram = chars[i - 1]! + chars[i]!;
              if (CJK_STOP_BIGRAMS.has(bigram)) continue;
              if (!termSet.has(bigram)) {
                termSet.add(bigram);
                terms.push(bigram);
                cjkTermCount++;
              }
            }
          }
        }
      } else if (SHORT_ASCII_TOKEN_PATTERN.test(token)) {
        if (!SHORT_EN_STOP.has(token) && !shortSet.has(token)) {
          shortSet.add(token);
          shortTokens.push(token);
        }
      } else if (token.length > 2 && !LONG_EN_STOP.has(token)) {
        if (!termSet.has(token)) {
          termSet.add(token);
          terms.push(token);
          latinTermCount++;
        }
      }
    }
  }

  const boundedIdentifiers = identifiers.slice(0, 8);
  const boundedShortTokens = shortTokens.slice(0, 12);
  const boundedTerms = terms.slice(0, maxTerms);
  const minTermMatches =
    (cjkTermCount === 0 && latinTermCount >= 2) || boundedTerms.length >= 4 ? 2 : 1;

  // Only emit `exactPhrase` as a ranking bonus when terms exist, OR as a last-resort
  // single-character fallback when the raw query wasn't stripped by stop-word filtering.
  // Never emit `exactPhrase` for standalone short ASCII tokens (e.g. "PR" must not match "Pro").
  const hadRawTokens = (lowered.match(TOKEN_PATTERN) ?? []).length > 0;
  const exactPhrase =
    !standaloneIdentifier &&
    boundedIdentifiers.length === 0 &&
    lowered.length > 0 &&
    (boundedTerms.length > 0 ||
      (boundedShortTokens.length === 0 && !hadRawTokens && lowered.length <= 24) ||
      (boundedShortTokens.length === 0 && lowered.length === 1 && CJK_RUN_PATTERN.test(lowered)))
      ? lowered
      : null;

  return {
    normalizedQuery: lowered,
    exactPhrase,
    identifiers: boundedIdentifiers,
    identifierPatterns: boundedIdentifiers.map(wholeIdentifierPattern),
    standaloneIdentifier,
    shortTokens: boundedShortTokens,
    shortTokenPatterns: boundedShortTokens.map(wholeIdentifierPattern),
    terms: boundedTerms,
    minTermMatches,
  };
}
