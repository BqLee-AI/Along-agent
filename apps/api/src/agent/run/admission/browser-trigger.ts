import { BrowserUseUrlSchema } from '@along/contracts';
import { browserLinks } from '../../tools/browser-links.js';

const QUOTED_SPAN_RE =
  /“[^”\n]*”|「[^」\n]*」|『[^』\n]*』|《[^》\n]*》|"[^"\n]*"|'[^'\n]*'|`[^`\n]*`/gu;

// Negation or meta-discussion occurring before an action verb disqualifies interactive intent.
const NEGATION_RE =
  /(?:不要|不用|不必|不需要|别|切勿|千万别|勿|无需|不再|不想|不能|不准|禁止|严禁|停止|取消|算了|免得)|(?:don't|do\s+not|never|no\s+need\s+to|stop|forbid|avoid)\b/iu;
const META_RE =
  /(?:解释|说明|分析|评估|举例|引用|演示|测试|什么是|为什么|啥意思|什么意思|写着|提到|原文|怎么在|如何在|原理|语法)/u;
const TRAILING_REFUSAL_RE = /(?:算了|不用了|不必了|免了|作罢)\s*$/u;

// Strong page-interaction actions that clearly require stateful Chromium rather than static HTML read.
const STRONG_INTERACTIVE_ZH_RE =
  /(?:点(?:击|一下|开)|填写|填表|填一下|输入|提交|登录|登入|注册|搜索|查询|筛选|过滤|排序|翻页|下一页|切换|展开|折叠|选择|勾选|操作|下单|购买|预约|报名|打卡|帮我在这个?(?:网页|网站|页面)上)/u;
const STRONG_INTERACTIVE_EN_RE =
  /\b(?:click|fill(?:\s+(?:in|out))?|submit|log\s*in|login|sign\s*in|sign\s*up|register|interact|book|order|purchase|checkout|filter|paginate|scroll|hover|select|type\s+into|press)\b/iu;

// Mild open/visit verbs: interactive unless the message is solely asking for static reading/summarizing/translation.
const MILD_OPEN_ZH_RE =
  /(?:打开|访问|进入|浏览|(?:^|[\s，,、])(?:帮我|请)?(?:进|去)(?=[\s「『（(<]?https?:\/\/))/u;
const MILD_OPEN_EN_RE = /\b(?:open|visit|browse|navigate(?:\s+to)?|go\s+to)\b/iu;

const STATIC_READ_ONLY_RE =
  /(?:总结|摘要|概括|提炼|翻译|精读|要点|大意|写了什么|讲了什么|说了什么|主要内容)|\b(?:summarize|summary|tl;?dr|translate|key\s+points?)\b/iu;

const INLINE_HTTPS_RE =
  /(?<![A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-])https:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+/gu;
const TRAILING_URL_PUNCT_RE = /[.,!?;:)\]}]+$/u;

function isPrivateIpv4(hostname: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(hostname);
  if (!match) return false;
  const parts = match.slice(1).map(Number);
  if (parts.some((n) => n < 0 || n > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function isPublicHostname(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/\.$/u, '');
  if (!host) return false;
  if (host.startsWith('[') && host.endsWith(']')) {
    const ipv6 = host.slice(1, -1);
    // Reject loopback, unspecified, link-local, unique-local, and IPv4-mapped IPv6 literals.
    if (
      ipv6 === '::' ||
      ipv6 === '::1' ||
      ipv6.includes('.') ||
      /^f[cd]/iu.test(ipv6) ||
      /^fe[89ab]/iu.test(ipv6) ||
      /^::ffff:/iu.test(ipv6) ||
      /^0*:0*:0*:0*:0*:0*:0*:[01]$/iu.test(ipv6)
    ) {
      return false;
    }
    return /^[23][0-9a-f]{0,3}:/iu.test(ipv6);
  }
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.lan') ||
    host.endsWith('.localdomain') ||
    host.endsWith('.home.arpa')
  ) {
    return false;
  }
  if (/^(?:0x[0-9a-f]+|\d+)$/iu.test(host)) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/u.test(host)) return !isPrivateIpv4(host);
  if (!host.includes('.')) return false;
  const labels = host.split('.');
  if (labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))) {
    return false;
  }
  const tld = labels.at(-1)!;
  return tld.length >= 2 && !/^\d+$/u.test(tld);
}

/**
 * Validates that a candidate string satisfies `BrowserUseUrlSchema` and targets a
 * syntactically public HTTPS hostname (rejecting localhost, private/link-local IPs,
 * single-label intranet hosts, custom ports, and userinfo). Runner egress still performs
 * authoritative DNS/IP/TLS verification at connection time.
 */
export function isPublicBrowserUrl(candidate: string): boolean {
  if (!BrowserUseUrlSchema.safeParse(candidate).success) return false;
  const parsed = URL.parse(candidate);
  if (!parsed || parsed.protocol !== 'https:' || parsed.port) return false;
  return isPublicHostname(parsed.hostname);
}

/**
 * Extracts the first valid public HTTPS URL from a user message, preferring `browserLinks`
 * and falling back to standalone inline HTTPS tokens (common in Chinese prose without spaces)
 * while never matching nested URLs or intranet/non-HTTPS addresses.
 */
export function extractPublicBrowserUrl(text: string): string | null {
  for (const link of browserLinks(text)) {
    if (isPublicBrowserUrl(link)) return link;
  }
  for (const match of text.matchAll(INLINE_HTTPS_RE)) {
    const raw = match[0];
    if (isPublicBrowserUrl(raw)) return raw;
    const trimmed = raw.replace(TRAILING_URL_PUNCT_RE, '');
    if (trimmed !== raw && isPublicBrowserUrl(trimmed)) return trimmed;
  }
  return null;
}

export function stripQuotedAndBlockquoted(text: string): string {
  return text
    .split(/\r?\n/u)
    .filter((line) => !/^\s*>/u.test(line))
    .join('\n')
    .replace(QUOTED_SPAN_RE, ' ');
}

function splitClauses(text: string): string[] {
  return stripQuotedAndBlockquoted(text)
    .split(/[。！？!?;；\n,，]+/u)
    .map((part) => part.trim())
    .filter(Boolean);
}

function clauseHasUnnegatedMatch(clause: string, pattern: RegExp): boolean {
  const match = pattern.exec(clause);
  if (!match) return false;
  const prefix = clause.slice(0, match.index);
  if (NEGATION_RE.test(prefix) || META_RE.test(prefix)) return false;
  if (TRAILING_REFUSAL_RE.test(clause)) return false;
  return true;
}

/**
 * Detects whether the user message expresses an interactive web-browsing goal
 * (clicking, filling forms, logging in, filtering, navigating/opening a page to act)
 * while excluding pure static summarization/translation, negations, and meta-discussion.
 */
export function hasInteractiveBrowserIntent(text: string): boolean {
  const clauses = splitClauses(text);
  let hasMildOpen = false;
  let hasStaticReadOnly = false;
  for (const clause of clauses) {
    if (
      clauseHasUnnegatedMatch(clause, STRONG_INTERACTIVE_ZH_RE) ||
      clauseHasUnnegatedMatch(clause, STRONG_INTERACTIVE_EN_RE)
    ) {
      return true;
    }
    if (
      clauseHasUnnegatedMatch(clause, MILD_OPEN_ZH_RE) ||
      clauseHasUnnegatedMatch(clause, MILD_OPEN_EN_RE)
    ) {
      hasMildOpen = true;
    }
    if (STATIC_READ_ONLY_RE.test(clause)) {
      hasStaticReadOnly = true;
    }
  }
  return hasMildOpen && !hasStaticReadOnly;
}

export interface NaturalBrowserUseInput {
  text: string;
  fromExtension: boolean;
  hasExplicitBrowserUse: boolean;
  hasPageContext: boolean;
  hasFiles: boolean;
  hasAttachments: boolean;
  hasNewsEdition: boolean;
  hasCardRef: boolean;
  hasClarification: boolean;
  hasTargetContinuation: boolean;
  hasWorkspaceIds: boolean;
  suppliedFeishuUrl: string | null;
  downloadRequested: boolean;
  hasSkill: boolean;
  hasWechatTask: boolean;
  serverOwned: boolean;
  allowedTools: ReadonlySet<string>;
}

export type NaturalBrowserUseMatch = {
  url: string;
  reason: 'interactive_intent' | 'read_fallback';
};

/**
 * Returns true when the first occurrence of `url` appears only inside a blockquote
 * or in a negated/meta clause (e.g. "不要打开 https://example.com"), while still
 * allowing legitimate bracketed URL wrappers such as `「https://example.com」`.
 */
export function isNegatedOrQuotedUrl(text: string, url: string): boolean {
  const withoutBlockquotes = text
    .split(/\r?\n/u)
    .filter((line) => !/^\s*>/u.test(line))
    .join('\n');
  if (!withoutBlockquotes.includes(url)) return true;
  const clauses = withoutBlockquotes
    .split(/[。！？!?;；\n,，]+/u)
    .map((part) => part.trim())
    .filter(Boolean);
  for (const clause of clauses) {
    const idx = clause.indexOf(url);
    if (idx < 0) continue;
    const prefix = clause.slice(0, idx);
    if (NEGATION_RE.test(prefix) || META_RE.test(prefix) || TRAILING_REFUSAL_RE.test(clause)) {
      return true;
    }
    return false;
  }
  return false;
}

/**
 * Determines whether an ordinary chat message should naturally enter a controlled
 * `browser_use` Run without requiring the user to toggle "浏览器任务" mode first.
 * Callers must still verify `interactiveBrowserQualified({ ownerId, runId })` before
 * committing `effectiveBrowserUse`.
 */
export function resolveNaturalBrowserUse(
  input: NaturalBrowserUseInput,
): NaturalBrowserUseMatch | null {
  if (
    input.hasExplicitBrowserUse ||
    input.fromExtension ||
    !input.serverOwned ||
    input.hasPageContext ||
    input.hasFiles ||
    input.hasAttachments ||
    input.hasNewsEdition ||
    input.hasCardRef ||
    input.hasClarification ||
    input.hasTargetContinuation ||
    input.hasWorkspaceIds ||
    input.suppliedFeishuUrl ||
    input.downloadRequested ||
    input.hasSkill ||
    input.hasWechatTask ||
    !input.allowedTools.has('browser_use')
  ) {
    return null;
  }
  const url = extractPublicBrowserUrl(input.text);
  if (!url || isNegatedOrQuotedUrl(input.text, url)) return null;
  if (hasInteractiveBrowserIntent(input.text)) {
    return { url, reason: 'interactive_intent' };
  }
  // Static URL reading prefers the lightweight reader when enabled; if the Bot lacks
  // `browser_read_public_page` but has `browser_use`, fall back gracefully so the user is not stuck.
  if (!input.allowedTools.has('browser_read_public_page')) {
    return { url, reason: 'read_fallback' };
  }
  return null;
}
