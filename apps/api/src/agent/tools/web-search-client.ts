import { z } from 'zod';
import { browserRunnerConfigured } from '../../platform/browser-runner-client.js';

const responseSchema = z.object({
  results: z.array(z.unknown()),
  unresponsive_engines: z.unknown(),
});
const rowSchema = z.object({
  url: z.string(),
  title: z.string(),
  content: z.string().nullish(),
});
const engineErrorsSchema = z.array(z.tuple([z.string(), z.string()])).optional();
// SearXNG also prefixes suspended engines' diagnostic with "Suspended: ".
const blockedEngine = /^(?:Suspended: )?(?:CAPTCHA|too many requests)$/i;

export type SearchResponse =
  | { status: 'ok'; results: { url: string; title: string; snippet: string }[] }
  | { status: 'blocked' }
  | { status: 'unavailable' };

export const maxSearchSources = 3;

export function fitSearchText(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(
    Buffer.from(text).subarray(0, maxBytes),
    { stream: true },
  );
}

function parseEndpoint(configured: string | undefined): URL | null {
  const url = configured && URL.parse(configured);
  if (
    !url ||
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return null;
  return url;
}

/** Only deployment configuration can select the endpoints for either route. */
export function webSearchEndpoints(): { all: URL | null; free: URL | null } {
  const baidu = process.env.WEB_SEARCH_BAIDU_URL;
  const primary = process.env.WEB_SEARCH_URL;
  const fallback = process.env.WEB_SEARCH_FREE_URL;
  // A non-empty fallback opts the legacy primary into metering even if the
  // fallback cannot be used. Compose passes unset variables as empty strings.
  if (!baidu && !fallback) return { all: null, free: parseEndpoint(primary) };
  const all = parseEndpoint(baidu || primary);
  const free = parseEndpoint(fallback);
  const sameAddress =
    all &&
    free &&
    all.hostname.replace(/\.$/, '') === free.hostname.replace(/\.$/, '') &&
    (all.port === free.port ||
      (all.port || (all.protocol === 'https:' ? '443' : '80')) ===
        (free.port || (free.protocol === 'https:' ? '443' : '80')));
  return { all, free: sameAddress ? null : free };
}

export function webSearchBackend() {
  const key = process.env.DEEPSEEK_SEARCH_API_KEY?.trim();
  if (key) return { kind: 'deepseek' as const, key };
  const { all, free } = webSearchEndpoints();
  return (all || free) && browserRunnerConfigured()
    ? { kind: 'searxng' as const, all, free }
    : null;
}

export async function searchPublicWeb(
  endpoint: URL,
  query: string,
  signal?: AbortSignal,
): Promise<SearchResponse> {
  if (signal?.aborted) return { status: 'unavailable' };
  const timeout = AbortSignal.timeout(6000);
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { accept: 'application/json' },
      // SearXNG localizes engine diagnostics separately from the search language.
      body: new URLSearchParams({ q: query, format: 'json', locale: 'en' }),
      redirect: 'error',
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return response.status === 429 ? { status: 'blocked' } : { status: 'unavailable' };
    }
    const reader = response.body?.getReader();
    if (!reader) return { status: 'unavailable' };
    const decoder = new TextDecoder();
    let size = 0;
    let text = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 512 * 1024) {
        await reader.cancel();
        return { status: 'unavailable' };
      }
      text += decoder.decode(value, { stream: true });
    }
    const parsed = responseSchema.safeParse(JSON.parse(text + decoder.decode()));
    if (!parsed.success) return { status: 'unavailable' };
    const results: { url: string; title: string; snippet: string }[] = [];
    const seen = new Set<string>();
    for (const candidate of parsed.data.results) {
      const { success, data: row } = rowSchema.safeParse(candidate);
      if (!success) continue;
      const url = URL.parse(row.url);
      if (!url || url.protocol !== 'https:' || url.username || url.password || url.port) continue;
      url.hash = '';
      if (Buffer.byteLength(url.href) > 2048 || seen.has(url.href)) continue;
      seen.add(url.href);
      results.push({ url: url.href, title: row.title, snippet: row.content ?? '' });
    }
    if (results.length) return { status: 'ok', results };

    const engineErrors = engineErrorsSchema.safeParse(parsed.data.unresponsive_engines);
    if (!engineErrors.success) return { status: 'unavailable' };
    if (engineErrors.data?.some(([, reason]) => blockedEngine.test(reason))) {
      return { status: 'blocked' };
    }
    if (engineErrors.data?.length || parsed.data.results.length) return { status: 'unavailable' };
    return { status: 'ok', results };
  } catch {
    return { status: 'unavailable' };
  }
}
