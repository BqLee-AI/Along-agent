import {
  PublicWebSearchQuerySchema,
  type BrowserReadPublicPagePayload,
} from '../../platform/harness-contracts';
import { isIP } from 'node:net';
import { z } from 'zod';
import { isPublicAddress } from '../../platform/public-address.js';
import { fitSearchText, maxSearchSources, type SearchResponse } from './web-search-client.js';

type Page = Omit<BrowserReadPublicPagePayload, 'kind'>;

const endpoints = {
  search: 'https://api.deepseek.com/v1/tools/search',
  fetch: 'https://api.deepseek.com/v1/tools/fetch',
};
const timeoutMs = { search: 6_000, fetch: 18_000 };
const maxResponseBytes = 512 * 1024;
const maxUrlBytes = 2048;
const maxTitleBytes = 512;
const maxSummaryBytes = 1024;
const maxPageBytes = 12_000;
const maxResearchCandidates = 10;

const searchSchema = z.object({ results: z.array(z.unknown()) });
const rowSchema = z.object({
  url: z.string(),
  title: z.string(),
  summary: z.string().trim().catch(''),
  snippet: z.string().trim().catch(''),
});
const pageSchema = z.object({ title: z.string(), content: z.string() });

const dnsName = /^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z][a-z\d-]{0,61}[a-z\d]$/;
const nonPublicSuffix =
  /\.(?:alt|arpa|corp|example|home|internal|intranet|invalid|lan|local|localdomain|localhost|onion|test)$/;

function canonicalPublicUrl(input: string): string | null {
  if (
    Buffer.byteLength(input) > maxUrlBytes ||
    // eslint-disable-next-line no-control-regex -- URL parsing can silently remove C0 controls.
    /[\u0000-\u0020\u007f\\]/u.test(input)
  )
    return null;
  const authority = /^https:\/\/([^/?#]+)/i.exec(input)?.[1];
  // URL parsing drops empty userinfo. Check the original authority as well.
  if (!authority || authority.includes('@')) return null;
  const url = URL.parse(input);
  if (!url || url.port || url.username || url.password) return null;
  const host = url.hostname.replace(/\.$/, '');
  const address = host.startsWith('[') ? host.slice(1, -1) : host;
  if (isIP(address)) {
    if (!isPublicAddress(address) || address === '168.63.129.16') return null;
  } else {
    if (host.length > 253 || !dnsName.test(host) || nonPublicSuffix.test(host)) return null;
    url.hostname = host;
  }
  // The provider resolves and checks the destination on its own network.
  url.hash = '';
  return Buffer.byteLength(url.href) <= maxUrlBytes ? url.href : null;
}

function evidenceText(text: string, maxBytes: number): string {
  // PostgreSQL JSONB cannot represent a NUL or unpaired surrogate.
  // eslint-disable-next-line no-control-regex -- Remove NUL before storing provider evidence.
  return fitSearchText(text.replace(/[\u0000\p{Cs}]/gu, '\uFFFD'), maxBytes);
}

async function readJson(body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<unknown> {
  const reader = body.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let complete = false;
  let json = '';
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) {
        complete = true;
        return JSON.parse(json + decoder.decode());
      }
      size += value.byteLength;
      if (size > maxResponseBytes) return null;
      json += decoder.decode(value, { stream: true });
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    if (!complete) cancel();
    reader.releaseLock();
  }
}

async function post(
  tool: keyof typeof endpoints,
  key: string,
  body: { query: string; count: number; need_content: false } | { url: string },
  callerSignal?: AbortSignal,
): Promise<{ status: number; data: unknown } | null> {
  if (callerSignal?.aborted) return null;
  const timeout = AbortSignal.timeout(timeoutMs[tool]);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
  try {
    const response = await fetch(endpoints[tool], {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal,
    });
    if (response.status !== 200 || signal.aborted) {
      void response.body?.cancel().catch(() => {});
      return signal.aborted ? null : { status: response.status, data: null };
    }
    const data = response.body && (await readJson(response.body, signal));
    return { status: response.status, data };
  } catch {
    return null;
  }
}

export async function searchDeepSeek(
  key: string,
  query: string,
  signal?: AbortSignal,
  limit: typeof maxSearchSources | typeof maxResearchCandidates = maxSearchSources,
): Promise<SearchResponse> {
  const validated = PublicWebSearchQuerySchema.safeParse(query);
  if (!validated.success) return { status: 'unavailable' };
  // Leave room to skip malformed or duplicate rows without making another paid request.
  const response = await post(
    'search',
    key,
    { query: validated.data, count: maxResearchCandidates, need_content: false },
    signal,
  );
  if (response?.status === 429) return { status: 'blocked' };
  const parsed = searchSchema.safeParse(response?.data);
  if (!parsed.success) return { status: 'unavailable' };

  const results: Extract<SearchResponse, { status: 'ok' }>['results'] = [];
  const seen = new Set<string>();
  for (const row of parsed.data.results) {
    const candidate = rowSchema.safeParse(row);
    if (!candidate.success) continue;
    const { title, summary, snippet } = candidate.data;
    const url = canonicalPublicUrl(candidate.data.url);
    const description = summary || snippet;
    if (
      !url ||
      seen.has(url) ||
      url.includes(key) ||
      title.includes(key) ||
      description.includes(key)
    )
      continue;
    seen.add(url);
    results.push({
      url,
      title: evidenceText(title, maxTitleBytes),
      snippet: evidenceText(description, limit === maxResearchCandidates ? 384 : maxSummaryBytes),
    });
    if (results.length === limit) break;
  }
  if (parsed.data.results.length && !results.length) return { status: 'unavailable' };
  return { status: 'ok', results };
}

export async function fetchDeepSeekPage(
  key: string,
  url: string,
  signal: AbortSignal,
  pageByteLimit = maxPageBytes,
): Promise<Page | null> {
  const requestedUrl = canonicalPublicUrl(url);
  if (!requestedUrl || requestedUrl.includes(key)) return null;
  const response = await post('fetch', key, { url: requestedUrl }, signal);
  const parsed = pageSchema.safeParse(response?.data);
  if (!parsed.success) return null;
  const { title, content } = parsed.data;
  if (title.includes(key) || content.includes(key)) return null;
  const text = evidenceText(content, Math.min(pageByteLimit, maxPageBytes));
  if (!text.trim()) return null;
  // Fetch does not report the final redirect destination. Keep the requested URL.
  return {
    url: requestedUrl,
    title: evidenceText(title, maxTitleBytes),
    text,
    truncated: text !== content,
  };
}
