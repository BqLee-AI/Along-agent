import { randomUUID, timingSafeEqual } from 'node:crypto';
import { bindRequestDbOwner } from '../db/rls-context.js';
import { touchBrowserExtensionToken, type Actor } from '../features/identity/public.js';
import {
  createActorResolver,
  verifyCsrf,
  type ActorRequest,
  type ActorResolutionContext,
} from './auth.js';
import type { AppDeps } from './contracts.js';
import { isExtensionRouteAllowed } from './extension-policy.js';
import {
  csrfMismatch,
  ApplicationError,
  notReady,
  unauthorized,
  validationError,
} from '../platform/errors.js';
import { checkDeclaredBodySize, readBody } from './request/body.js';
import { connectionOf } from './transport/metadata.js';
import {
  consumeApiRateLimit,
  resolveApiRateLimitPolicy,
  resolveEffectiveApiRateLimitPolicy,
  type ApiRateLimitPolicy,
} from '../platform/rate-limit/api-rate-limit.js';

function actorRequest(request: Request): ActorRequest {
  return { method: request.method, url: request.url, headers: Object.fromEntries(request.headers) };
}
export function queryOf(request: Request): Record<string, string | string[] | undefined> {
  const result: Record<string, string | string[] | undefined> = Object.create(null);
  new URL(request.url).searchParams.forEach((value, key) => {
    const previous = result[key];
    result[key] =
      previous === undefined
        ? value
        : Array.isArray(previous)
          ? [...previous, value]
          : [previous, value];
  });
  return result;
}
export function idempotencyKeyOf(request: Request): string | null {
  return request.headers.get('idempotency-key')?.trim() || null;
}

/** The request ID is echoed in HTTP and stored in the bounded checkpoint envelope. */
export function normalizeRequestId(incoming: string | null | undefined): string {
  const value = incoming?.trim();
  return value && value.length <= 200 ? value : randomUUID();
}

export function createAccess(
  deps: Pick<AppDeps, 'pool' | 'resolveActor' | 'apiRateLimitEnabled' | 'apiRateLimitKey'>,
) {
  // Validate env flags eagerly at startup using the shared policy resolver.
  const basePolicyCheck = resolveEffectiveApiRateLimitPolicy(
    { scope: 'owner:write', dimension: 'owner', limit: 120, windowSeconds: 60 },
    process.env,
    deps.apiRateLimitEnabled,
  );
  const enabled = basePolicyCheck.enabled;
  async function charge(policy: ApiRateLimitPolicy, subject: string) {
    if (!enabled || !deps.pool) return;
    const effective = resolveEffectiveApiRateLimitPolicy(policy, process.env, enabled);
    await consumeApiRateLimit(
      deps.pool,
      { ...policy, limit: effective.limit, subject },
      deps.apiRateLimitKey,
    );
  }
  async function chargeRequest(request: Request, actor?: Actor) {
    if (!enabled || !deps.pool) return;
    // Only matched routes charge, after Origin/CSRF checks and before parsing the body.
    const policy = resolveApiRateLimitPolicy(request.method, new URL(request.url).pathname);
    if (!policy) return;
    const subject =
      policy.dimension === 'ip'
        ? (connectionOf(request).remoteAddress ?? 'unknown-peer')
        : actor?.ownerId;
    if (!subject) throw unauthorized();
    await charge(policy, subject);
  }
  const resolve = deps.resolveActor ?? createActorResolver({ pool: deps.pool });
  const actors = new WeakMap<Request, Promise<Actor | null>>();
  const legacyActors = new WeakMap<Request, Promise<Actor | null>>();
  const ids = new WeakMap<Request, string>();
  const admittedWrites = new WeakSet<Request>();
  const touchedExtensionTokens = new WeakSet<Request>();
  function requestId(request: Request): string {
    let id = ids.get(request);
    if (!id) {
      id = normalizeRequestId(request.headers.get('x-request-id'));
      ids.set(request, id);
    }
    return id;
  }
  async function actor(request: Request, context?: ActorResolutionContext): Promise<Actor | null> {
    const resolver = connectionOf(request).resolveActor ?? resolve;
    const cache = context?.allowLegacyClaim ? legacyActors : actors;
    let pending = cache.get(request);
    if (!pending) {
      pending = resolver(actorRequest(request), context);
      cache.set(request, pending);
    }
    const value = await pending;
    if (value) bindRequestDbOwner(value.ownerId);
    return value;
  }
  async function enforceExtensionScope(request: Request, value: Actor): Promise<void> {
    if (value.authKind !== 'extension_token') return;
    const pathname = new URL(request.url).pathname;
    if (!isExtensionRouteAllowed(request.method, pathname)) {
      throw new ApplicationError(
        403,
        'FORBIDDEN',
        'extension token is not permitted for this endpoint',
        { reason: 'EXTENSION_SCOPE_DENIED' },
      );
    }
    if (deps.pool && value.extensionTokenId && !touchedExtensionTokens.has(request)) {
      touchedExtensionTokens.add(request);
      try {
        await touchBrowserExtensionToken(deps.pool, value.extensionTokenId, value.ownerId);
      } catch {
        // Metadata timestamp failure must not silently mask auth state, nor turn into unhandled rejection.
      }
    }
  }
  async function requireActor(request: Request): Promise<Actor> {
    let value: Actor | null;
    try {
      value = await actor(request);
    } catch (error) {
      throw error instanceof ApplicationError ? error : notReady();
    }
    if (!value) throw unauthorized();
    await enforceExtensionScope(request, value);
    return value;
  }
  async function csrf(request: Request, value: Actor): Promise<void> {
    if (!verifyCsrf(actorRequest(request), value)) throw csrfMismatch();
    await chargeRequest(request, value);
  }
  function modelConnection(request: Request): void {
    const peer = connectionOf(request);
    const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
    const local =
      // A forwarded loopback address cannot establish a local plaintext socket.
      loopback.includes(peer.remoteAddress ?? '') &&
      (peer.socketRemoteAddress === undefined ||
        loopback.includes(peer.socketRemoteAddress ?? '')) &&
      loopback.includes(peer.localAddress ?? '');
    const expected = process.env.ALONG_LOCAL_MODEL_PROXY_TOKEN;
    const supplied = request.headers.get('x-along-local-model-proxy');
    const proxy =
      typeof expected === 'string' &&
      /^[0-9a-f]{64}$/.test(expected) &&
      typeof supplied === 'string' &&
      /^[0-9a-f]{64}$/.test(supplied) &&
      timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(supplied, 'hex'));
    if (!peer.encrypted && !local && !proxy)
      throw new ApplicationError(403, 'FORBIDDEN', 'secure connection required');
  }
  async function json(request: Request, maxBytes?: number): Promise<unknown> {
    checkDeclaredBodySize(request.headers.get('content-length') ?? undefined, maxBytes);
    const parsed = await readBody(request, maxBytes);
    if (!parsed) throw validationError('request interrupted');
    return parsed.body;
  }
  function parser(options: { model?: boolean; maxBytes?: number; ready?: () => void } = {}) {
    return async ({ request }: { request: Request }) => {
      await csrf(request, await requireActor(request));
      if (options.model) modelConnection(request);
      const body = await json(request, options.maxBytes);
      options.ready?.();
      return body;
    };
  }
  async function admitWrite(request: Request): Promise<void> {
    await requireActor(request);
    admittedWrites.add(request);
  }
  return {
    actor,
    requireActor,
    requestId,
    csrf,
    json,
    parser,
    admitWrite,
    chargeRequest,
    charge,
    isAdmittedWrite: (request: Request) => admittedWrites.has(request),
  };
}
export type HttpAccess = ReturnType<typeof createAccess>;
