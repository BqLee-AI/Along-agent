import type { Pool } from 'pg';
import { z } from 'zod';
import type { ProviderWebSearchTestResult } from '@along/contracts';
import { withTransaction } from '../../../db/transaction.js';
import { notFound } from '../../../platform/errors.js';
import { credentialKey, decryptCredential } from '../configuration/crypto.js';
import { ownedProvider } from '../configuration/service.js';
import { lockOwner } from '../run-binding.js';

const endpoint = 'https://api.deepseek.com/v1/tools/search';
const responseSchema = z.object({
  results: z.array(z.object({ url: z.string(), title: z.string(), snippet: z.string() })),
});

export function isDeepSeekSearchOrigin(baseUrl: string): boolean {
  const url = URL.parse(baseUrl);
  return (
    !!url &&
    url.origin === 'https://api.deepseek.com' &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    ['', '/v1'].includes(url.pathname.replace(/\/+$/, ''))
  );
}

/** The request target is fixed; never forward a credential from another origin. */
export async function searchDeepSeekWeb(
  baseUrl: string,
  apiKey: string | null,
  query: string,
  signal?: AbortSignal,
) {
  if (!isDeepSeekSearchOrigin(baseUrl) || !apiKey || signal?.aborted) return null;
  const timeout = AbortSignal.timeout(6000);
  try {
    const response = await fetch(new URL(endpoint), {
      method: 'POST',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ query, count: 6, need_content: false }),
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
    const results: (typeof parsed.data.results)[number][] = [];
    const seen = new Set<string>();
    for (const row of parsed.data.results) {
      const url = URL.parse(row.url);
      if (!url || url.protocol !== 'https:' || url.username || url.password || url.port) continue;
      url.hash = '';
      if (Buffer.byteLength(url.href) > 2048 || seen.has(url.href)) continue;
      seen.add(url.href);
      results.push({ ...row, url: url.href });
    }
    return results;
  } catch {
    return null;
  }
}

export async function testProviderWebSearch(
  pool: Pool,
  ownerId: string,
  providerId: string,
  modelId: string,
  signal: AbortSignal,
): Promise<ProviderWebSearchTestResult> {
  const probe = await withTransaction(pool, async (client) => {
    await lockOwner(client, ownerId);
    const row = await ownedProvider(client, ownerId, providerId);
    const model = await client.query(
      'SELECT 1 FROM model_provider_models WHERE provider_id = $1 AND model_id = $2',
      [providerId, modelId],
    );
    if (!model.rowCount) throw notFound('model not found');
    if (!isDeepSeekSearchOrigin(row.base_url)) return null;
    const apiKey = row.credential_ciphertext
      ? decryptCredential(credentialKey(), ownerId, providerId, row.credential_ciphertext)
      : null;
    return {
      result: searchDeepSeekWeb(row.base_url, apiKey, 'DeepSeek API documentation', signal),
    };
  });
  if (!probe) return { status: 'unsupported' };
  const rows = await probe.result;
  return { status: rows?.length ? 'passed' : 'failed' };
}
