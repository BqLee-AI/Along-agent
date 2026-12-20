export interface ActorRequest {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
}
import type { Pool } from 'pg';
import { withSystemClient } from '../db/transaction.js';
import {
  deriveCsrfToken,
  hashSessionTokenCandidates,
  resolveBrowserExtensionToken,
  verifyCsrfToken,
  verifySignedCookieValue,
} from '../features/identity/public.js';
import { ApplicationError, notReady } from '../platform/errors.js';
import type { Actor } from '../features/identity/public.js';
import { isAllowedExtensionOrigin, isSameAppOrigin } from './extension-policy.js';

// Actor resolution for HTTP routes (issue #27). Production posture is
// deny-by-default: the resolver returns null (-> 401 UNAUTHENTICATED) unless
// a valid session cookie is present. The local dev bridge (ALLOW_DEV_AUTH=1
// + DEV_OWNER_ID) exists only so routes can be exercised before Better Auth
// credentials exist; it MUST NOT trust any client-supplied owner header.

export interface ActorResolutionContext {
  allowLegacyClaim?: boolean;
}

export type ActorResolver = (
  req: ActorRequest,
  context?: ActorResolutionContext,
) => Promise<Actor | null>;

export interface ResolverDeps {
  pool: Pool | null;
}

const SESSION_COOKIES = ['better-auth.session_token', '__Secure-better-auth.session_token'];

function cookieOf(req: ActorRequest, name: string): string | null {
  const value = req.headers.cookie;
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) {
      // Malformed percent-escapes (URIError) mean unauthenticated, not 500.
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

function sessionTokenOf(req: ActorRequest): string | null {
  for (const name of SESSION_COOKIES) {
    const value = cookieOf(req, name);
    if (value) return value;
  }
  return null;
}

interface SessionRow {
  session_id: string;
  user_id: string;
  display_name: string;
  timezone_id: string | null;
  avatar: string | null;
}

async function resolveSession(
  pool: Pool,
  signed: string,
  allowLegacyClaim: boolean,
  includeAvatar: boolean,
): Promise<SessionRow | null> {
  let tokenHashes: string[];
  try {
    // Cookie carries `<token>.<signature>` (Better Auth signed-cookie
    // shape); verify before hashing. Unsigned/tampered values -> null.
    const token = verifySignedCookieValue(signed);
    if (!token) return null;
    tokenHashes = hashSessionTokenCandidates(token);
  } catch {
    return null;
  }
  const { rows } = await withSystemClient(pool, (client) =>
    client.query<SessionRow>(
      `SELECT s.id AS session_id, u.id AS user_id, u.display_name, u.timezone_id,
            CASE WHEN $3::boolean THEN u.avatar END AS avatar
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ANY($1)
        AND s.expires_at > now()
        AND s.revoked_at IS NULL
        AND u.status = 'active'
        AND (EXISTS (SELECT 1 FROM identity_account_admissions a WHERE a.user_id=u.id)
          OR ($2::boolean
            AND NOT EXISTS (SELECT 1 FROM installation_admin)
            AND (SELECT count(*) FROM auth_accounts a WHERE a.user_id=u.id) <= 1
            AND NOT EXISTS (SELECT 1 FROM auth_accounts a WHERE a.user_id=u.id
              AND (a.password_hash IS NOT NULL OR a.account_id NOT IN (u.id::text,'seed:' || u.id::text)))))
      LIMIT 1`,
      [tokenHashes, allowLegacyClaim, includeAvatar],
    ),
  );
  return rows[0] ?? null;
}

function bearerTokenOf(req: ActorRequest): { present: boolean; token: string | null } {
  const raw = req.headers.authorization;
  const header = Array.isArray(raw) ? raw[0] : raw;
  if (header === undefined) return { present: false, token: null };
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return { present: true, token: match?.[1] ?? null };
}

function originOf(req: ActorRequest): string | null {
  const raw = req.headers.origin;
  const header = Array.isArray(raw) ? raw[0] : raw;
  return header ? header.trim() : null;
}

export function createActorResolver(deps: ResolverDeps = { pool: null }): ActorResolver {
  const allowDevAuth = process.env.ALLOW_DEV_AUTH === '1';
  const devOwnerId = process.env.DEV_OWNER_ID;
  return async (req: ActorRequest, context?: ActorResolutionContext) => {
    const origin = originOf(req);
    const bearer = bearerTokenOf(req);
    if (bearer.present) {
      // Cross-origin Bearer requests are restricted to explicitly allowed extension origins.
      if (
        origin &&
        !isAllowedExtensionOrigin(origin) &&
        !isSameAppOrigin(origin, req.url ?? 'http://localhost')
      ) {
        throw new ApplicationError(403, 'FORBIDDEN', 'origin not allowed', {
          reason: 'ORIGIN_NOT_ALLOWED',
        });
      }
      if (!bearer.token) return null;
      if (!deps.pool) throw notReady('session dependency unavailable');
      let resolved;
      try {
        resolved = await resolveBrowserExtensionToken(deps.pool, bearer.token);
      } catch {
        throw notReady('session dependency unavailable');
      }
      if (!resolved) return null;
      return {
        ownerId: resolved.userId,
        sessionId: null,
        extensionTokenId: resolved.tokenId,
        authKind: 'extension_token',
        displayName: resolved.displayName,
        timezoneId: resolved.timezoneId,
        avatar: null,
      };
    }
    // Never accept ambient session cookies from browser extension origins.
    if (origin && origin.startsWith('chrome-extension://')) {
      return null;
    }
    if (allowDevAuth && devOwnerId) {
      if (!deps.pool) throw notReady('session dependency unavailable');
      // Local dev bridge still reads the admitted user's identity from storage.
      const includeAvatar = new URL(req.url ?? '/', 'http://localhost').pathname === '/api/v1/me';
      const { rows } = await withSystemClient(deps.pool, (client) =>
        client.query<{
          display_name: string;
          timezone_id: string | null;
          avatar: string | null;
        }>(
          `SELECT display_name, timezone_id, CASE WHEN $2::boolean THEN avatar END AS avatar
           FROM users u WHERE id=$1 AND status='active'
            AND EXISTS (SELECT 1 FROM identity_account_admissions a WHERE a.user_id=u.id)`,
          [devOwnerId, includeAvatar],
        ),
      );
      const row = rows[0];
      if (!row) return null;
      return {
        ownerId: devOwnerId,
        sessionId: null,
        extensionTokenId: null,
        authKind: 'dev',
        displayName: row.display_name,
        timezoneId: row.timezone_id,
        avatar: row.avatar,
      };
    }
    const pool = deps.pool;
    const token = sessionTokenOf(req);
    if (!token) return null;
    if (!pool || !process.env.BETTER_AUTH_SECRET) throw notReady('session dependency unavailable');
    let row: SessionRow | null;
    try {
      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
      const allowLegacyClaim =
        context?.allowLegacyClaim === true &&
        (pathname === '/api/v1/auth/status' || pathname === '/api/v1/auth/claim');
      row = await resolveSession(pool, token, allowLegacyClaim, pathname === '/api/v1/me');
    } catch {
      throw notReady('session dependency unavailable');
    }
    if (!row) return null;
    return {
      ownerId: row.user_id,
      sessionId: row.session_id,
      extensionTokenId: null,
      authKind: 'session',
      displayName: row.display_name,
      timezoneId: row.timezone_id,
      avatar: row.avatar,
    };
  };
}

// Central CSRF guard (docs/api/auth/auth_routes.md §3): GET and probes skip;
// state-changing methods require the X-CSRF-Token header bound to the
// session id. Dev-bridge actors carry no session, so the guard passes them
// (local-only path; production always has a session).
export function verifyCsrf(req: ActorRequest, actor: Actor): boolean {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return true;
  if (!actor.sessionId) return true;
  const presented = req.headers['x-csrf-token'];
  const token = Array.isArray(presented) ? presented[0] : presented;
  if (!token) return false;
  try {
    return verifyCsrfToken(actor.sessionId, token);
  } catch {
    return false;
  }
}

// Issue a CSRF token for an authenticated actor (GET /me response).
export function csrfTokenFor(actor: Actor): string | null {
  if (!actor.sessionId) return null;
  return deriveCsrfToken(actor.sessionId);
}
