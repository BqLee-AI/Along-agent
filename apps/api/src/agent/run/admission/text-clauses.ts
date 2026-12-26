const QUOTED_SPAN_RE =
  /“[^”\n]*”|「[^」\n]*」|『[^』\n]*』|《[^》\n]*》|"[^"\n]*"|'[^'\n]*'|`[^`\n]*`/gu;

export const CLAUSE_NEGATION_RE =
  /(?:不要|不用|不必|不需要|别|切勿|千万别|勿|无需|不再|不想|不能|不准|禁止|严禁|停止|取消|算了|免得)|(?:don't|do\s+not|never|no\s+need\s+to|stop|forbid|avoid)\b/iu;

export const CLAUSE_META_RE =
  /(?:解释|说明|分析|评估|举例|引用|演示|测试|什么是|为什么|啥意思|什么意思|写着|提到|原文|怎么在|如何在|原理|语法)/u;

export const CLAUSE_TRAILING_REFUSAL_RE = /(?:算了|不用了|不必了|免了|作罢)\s*$/u;

export function stripQuotedAndBlockquoted(text: string): string {
  return text
    .split(/\r?\n/u)
    .filter((line) => !/^\s*>/u.test(line))
    .join('\n')
    .replace(QUOTED_SPAN_RE, ' ');
}

export function splitClauses(text: string): string[] {
  return stripQuotedAndBlockquoted(text)
    .split(/[。！？!?;；\n,，]+/u)
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * Matches a regex in a clause only when it is NOT preceded by negation/meta-discussion
 * and the clause does not end with a trailing refusal ("算了 / 不用了").
 */
export function clauseHasUnnegatedMatch(
  clause: string,
  pattern: RegExp,
  options?: { allowMetaPrefix?: boolean },
): boolean {
  const match = pattern.exec(clause);
  if (!match) return false;
  const prefix = clause.slice(0, match.index);
  if (CLAUSE_NEGATION_RE.test(prefix)) return false;
  if (!options?.allowMetaPrefix && CLAUSE_META_RE.test(prefix)) return false;
  if (CLAUSE_TRAILING_REFUSAL_RE.test(clause)) return false;
  return true;
}

export function matchesPositiveClause(
  clauses: readonly string[],
  pattern: RegExp,
  options?: { allowMetaPrefix?: boolean },
): boolean {
  return clauses.some((clause) => clauseHasUnnegatedMatch(clause, pattern, options));
}
