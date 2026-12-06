import { randomUUID } from 'node:crypto';
import type { Server, ServerResponse } from 'node:http';
import type { Pool } from 'pg';
import type { SeededSession } from '../../apps/api/src/features/identity/session/seed.js';
import {
  addModel,
  createProvider,
  setDefault,
  updateProvider,
} from '../../apps/api/src/features/model-providers/public.js';
import { listen, sendModelSse } from '../../apps/api/test/helpers/harness-consumer.js';

export function hostSmokeCommand(): string[] {
  return process.env.ALONG_SMOKE_CANGJIE === '1'
    ? ['/app/host/bin/along-host']
    : ['bun', '--no-env-file', 'apps/api/dist/main.js'];
}

export async function configureNativeSmokeModel(
  pool: Pool,
  ownerId: string,
  upstream: Server,
  providerName: string,
  modelId: string,
) {
  const origin = await listen(upstream);
  process.env.MODEL_PROVIDER_ALLOWED_LOCAL_ORIGINS = origin;
  process.env.MODEL_PROVIDER_ENCRYPTION_KEY = Buffer.alloc(32).toString('base64');
  const provider = await createProvider(pool, ownerId, providerName);
  await updateProvider(pool, ownerId, provider.id, {
    base_url: `${origin}/v1`,
    credential: { action: 'replace', api_key: 'fixture-only' },
  });
  await addModel(pool, ownerId, provider.id, modelId);
  await setDefault(pool, ownerId, { provider_id: provider.id, model_id: modelId });
}

export function sendNativeSmokeReply(
  response: ServerResponse,
  reply: { content: string | null; name: string; args: unknown; totalTokens: number },
) {
  const { content, name, args, totalTokens } = reply;
  sendModelSse(response, {
    message: {
      content,
      tool_calls: name
        ? [
            {
              id: randomUUID(),
              type: 'function',
              function: { name, arguments: JSON.stringify(args) },
            },
          ]
        : [],
    },
    usage: { total_tokens: totalTokens },
  });
}

export function createNativeSmokeClient(
  base: string,
  session: SeededSession,
  options: { timeoutMs: number; origin?: string; jsonOnGet?: boolean },
) {
  const { timeoutMs, origin, jsonOnGet } = options;
  const auth = {
    cookie: `better-auth.session_token=${session.token}`,
    'x-csrf-token': session.csrfToken,
    ...(origin === undefined ? {} : { origin }),
  };
  const jsonHeaders = { ...auth, 'content-type': 'application/json' };
  return {
    get: (path: string) =>
      fetch(base + path, {
        headers: jsonOnGet ? jsonHeaders : auth,
        signal: AbortSignal.timeout(timeoutMs),
      }),
    post: (
      path: string,
      body: unknown,
      options?: { idempotencyKey?: string; signal?: AbortSignal },
    ) => {
      const { idempotencyKey = randomUUID(), signal } = options ?? {};
      const timeout = AbortSignal.timeout(timeoutMs);
      return fetch(base + path, {
        method: 'POST',
        headers: { ...jsonHeaders, 'idempotency-key': idempotencyKey },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });
    },
  };
}
