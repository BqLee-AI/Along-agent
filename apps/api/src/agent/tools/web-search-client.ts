import { z } from 'zod';

const responseSchema = z.object({
  results: z.array(
    z.object({ url: z.string(), title: z.string(), content: z.string().optional() }),
  ),
});

/** Only deployment configuration chooses where a query can be sent. */
export function webSearchEndpoint(): URL | null {
  const configured = process.env.WEB_SEARCH_URL;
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

export async function searchPublicWeb(endpoint: URL, query: string, signal?: AbortSignal) {
  if (signal?.aborted) return null;
  const timeout = AbortSignal.timeout(6000);
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { accept: 'application/json' },
      body: new URLSearchParams({ q: query, format: 'json' }),
      redirect: 'error',
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const reader = response.body?.getReader();
    if (!reader) return null;
    const decoder = new TextDecoder();
    let size = 0;
    let text = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 512 * 1024) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    const parsed = responseSchema.safeParse(JSON.parse(text + decoder.decode()));
    if (!parsed.success) return null;
    const results: { url: string; title: string; snippet: string }[] = [];
    const seen = new Set<string>();
    for (const row of parsed.data.results) {
      const url = URL.parse(row.url);
      if (!url || url.protocol !== 'https:' || url.username || url.password || url.port) continue;
      url.hash = '';
      if (Buffer.byteLength(url.href) > 2048 || seen.has(url.href)) continue;
      seen.add(url.href);
      results.push({ url: url.href, title: row.title, snippet: row.content ?? '' });
    }
    return results;
  } catch {
    return null;
  }
}
