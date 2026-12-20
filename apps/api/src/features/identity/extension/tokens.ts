import { createHash, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  ExtensionTokenCreateSchema,
  type ExtensionTokenCreated,
  type ExtensionTokenView,
} from '@along/contracts';
import { notifyAuthRevoked } from '../../../db/signal-hub.js';
import { withOwnerRead, withOwnerTransaction, withSystemClient } from '../../../db/transaction.js';
import { recordSecurityAuditEvent } from '../../../platform/audit/security-audit.js';
import {
  ApplicationError,
  isUuid,
  notFound,
  notReady,
  unauthorized,
  validationError,
} from '../../../platform/errors.js';
import { assertWithinResourceQuota } from '../../entitlements/public.js';
import type { Actor } from '../session/actor.js';
import { lockViewerAccess, readViewerAccess } from '../session/stream-access.js';

const TOKEN_PREFIX = 'along_ext_';
const TOKEN_PATTERN = /^along_ext_[A-Za-z0-9_-]{43}$/;

interface TokenRow {
  id: string;
  name: string;
  created_at: Date;
  last_used_at: Date | null;
  revoked_at: Date | null;
}

export interface ResolvedExtensionToken {
  tokenId: string;
  userId: string;
  displayName: string;
  timezoneId: string | null;
}

export interface ExtensionBoundaryItem {
  id: string;
  name: string;
  status: 'active' | 'revoked';
  lastUsedAt: string | null;
}

function iso(value: Date): string {
  return new Date(value).toISOString();
}

function toView(row: TokenRow): ExtensionTokenView {
  return {
    id: row.id,
    name: row.name,
    status: row.revoked_at ? 'revoked' : 'active',
    created_at: iso(row.created_at),
    last_used_at: row.last_used_at ? iso(row.last_used_at) : null,
    revoked_at: row.revoked_at ? iso(row.revoked_at) : null,
  };
}

export function hashExtensionToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

function issueRawToken(): { raw: string; hash: string; prefix: string } {
  const raw = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  return {
    raw,
    hash: hashExtensionToken(raw),
    prefix: raw.slice(0, TOKEN_PREFIX.length + 4),
  };
}

async function requireSignedWebViewer(
  client: PoolClient,
  actor: Actor,
  lock: boolean,
): Promise<string> {
  if (!actor.sessionId) {
    throw new ApplicationError(403, 'FORBIDDEN', 'signed session required', {
      reason: 'SIGNED_SESSION_REQUIRED',
    });
  }
  const ok = lock
    ? await lockViewerAccess(client, actor.ownerId, actor.sessionId)
    : await readViewerAccess(client, actor.ownerId, actor.sessionId);
  if (!ok) throw unauthorized();
  return actor.sessionId;
}

export async function countExtensionTokens(client: PoolClient, ownerId: string): Promise<number> {
  const { rows } = await client.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM browser_extension_tokens
     WHERE owner_id=$1 AND revoked_at IS NULL`,
    [ownerId],
  );
  return rows[0]!.count;
}

export async function createBrowserExtensionToken(
  pool: Pool | null,
  actor: Actor,
  input: unknown,
  requestId?: string,
): Promise<ExtensionTokenCreated> {
  if (!pool) throw notReady('extension pairing unavailable');
  const parsed = ExtensionTokenCreateSchema.safeParse(input);
  if (!parsed.success) throw validationError('请输入有效的扩展名称（1–80 个字符）。');
  const { raw, hash, prefix } = issueRawToken();
  return withOwnerTransaction(pool, actor.ownerId, async (client) => {
    await requireSignedWebViewer(client, actor, true);
    await assertWithinResourceQuota(
      client,
      actor.ownerId,
      'maxExtensionTokens',
      countExtensionTokens,
    );
    const { rows } = await client.query<TokenRow>(
      `INSERT INTO browser_extension_tokens (owner_id, name, token_hash, token_prefix)
       VALUES ($1, $2, $3, $4)
       RETURNING id, name, created_at, last_used_at, revoked_at`,
      [actor.ownerId, parsed.data.name, hash, prefix],
    );
    const row = rows[0];
    if (!row) throw notReady('failed to persist extension pairing token');
    await recordSecurityAuditEvent(client, {
      eventType: 'auth.extension_token',
      outcome: 'succeeded',
      ownerId: actor.ownerId,
      actorId: actor.ownerId,
      resourceType: 'extension_token',
      resourceId: row.id,
      requestId,
      metadata: { action: 'create' },
    });
    return { token: raw, item: toView(row) };
  });
}

export async function listBrowserExtensionTokens(
  pool: Pool | null,
  actor: Actor,
): Promise<{ items: ExtensionTokenView[] }> {
  if (!pool) throw notReady('extension pairing unavailable');
  return withOwnerTransaction(
    pool,
    actor.ownerId,
    async (client) => {
      await requireSignedWebViewer(client, actor, false);
      const { rows } = await client.query<TokenRow>(
        `SELECT id, name, created_at, last_used_at, revoked_at
           FROM browser_extension_tokens
          WHERE owner_id = $1
          ORDER BY (revoked_at IS NULL) DESC, created_at DESC, id DESC`,
        [actor.ownerId],
      );
      return { items: rows.map(toView) };
    },
    'repeatable read read only',
  );
}

export async function revokeBrowserExtensionToken(
  pool: Pool | null,
  actor: Actor,
  tokenId: string,
  requestId?: string,
): Promise<{ revoked: true; item: ExtensionTokenView }> {
  if (!pool) throw notReady('extension pairing unavailable');
  if (!isUuid(tokenId)) throw validationError('invalid extension token id');
  return withOwnerTransaction(pool, actor.ownerId, async (client) => {
    await requireSignedWebViewer(client, actor, true);
    const { rows } = await client.query<TokenRow>(
      `UPDATE browser_extension_tokens
          SET revoked_at = COALESCE(revoked_at, clock_timestamp())
        WHERE id = $1 AND owner_id = $2
        RETURNING id, name, created_at, last_used_at, revoked_at`,
      [tokenId, actor.ownerId],
    );
    const row = rows[0];
    if (!row) throw notFound('extension token not found');
    await notifyAuthRevoked(client, { ownerId: actor.ownerId, extensionTokenId: row.id });
    await recordSecurityAuditEvent(client, {
      eventType: 'auth.extension_token',
      outcome: 'succeeded',
      ownerId: actor.ownerId,
      actorId: actor.ownerId,
      resourceType: 'extension_token',
      resourceId: row.id,
      requestId,
      metadata: { action: 'revoke' },
    });
    return { revoked: true as const, item: toView(row) };
  });
}

export async function resolveBrowserExtensionToken(
  pool: Pool,
  rawToken: string,
): Promise<ResolvedExtensionToken | null> {
  if (!TOKEN_PATTERN.test(rawToken)) return null;
  const hash = hashExtensionToken(rawToken);
  const ownerId = await withSystemClient(pool, async (client) => {
    const { rows } = await client.query<{ owner_id: string | null }>(
      'SELECT resolve_extension_token_owner($1) AS owner_id',
      [hash],
    );
    return rows[0]?.owner_id;
  });
  if (!ownerId) return null;
  return withOwnerRead(pool, ownerId, async (client) => {
    const { rows } = await client.query<{
      token_id: string;
      user_id: string;
      display_name: string;
      timezone_id: string | null;
    }>(
      `SELECT t.id AS token_id, u.id AS user_id, u.display_name, u.timezone_id
         FROM browser_extension_tokens t
         JOIN users u ON u.id = t.owner_id
        WHERE t.token_hash = $1
          AND t.owner_id = $2
          AND t.revoked_at IS NULL
          AND u.status = 'active'
          AND EXISTS (SELECT 1 FROM identity_account_admissions a WHERE a.user_id = u.id)
        LIMIT 1`,
      [hash, ownerId],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      tokenId: row.token_id,
      userId: row.user_id,
      displayName: row.display_name,
      timezoneId: row.timezone_id,
    };
  });
}

/** Update last_used_at only after a token is authenticated and authorized for a whitelisted route. */
export async function touchBrowserExtensionToken(
  pool: Pool,
  tokenId: string,
  ownerId: string,
): Promise<void> {
  await withOwnerTransaction(pool, ownerId, async (client) => {
    await client.query(
      `UPDATE browser_extension_tokens
          SET last_used_at = clock_timestamp()
        WHERE id = $1 AND owner_id = $2 AND revoked_at IS NULL`,
      [tokenId, ownerId],
    );
  });
}

/** Read-only projection for `/api/v1/oversight` (`/activity`); never returns token secrets or hashes. */
export async function readBrowserExtensionBoundary(
  pool: Pool,
  ownerId: string,
): Promise<{ items: ExtensionBoundaryItem[] }> {
  return withOwnerRead<{ items: ExtensionBoundaryItem[] }>(pool, ownerId, async (client) => {
    const { rows } = await client.query<{
      id: string;
      name: string;
      revoked_at: Date | null;
      last_used_at: Date | null;
    }>(
      `SELECT id, name, revoked_at, last_used_at
         FROM browser_extension_tokens
        WHERE owner_id = $1
        ORDER BY (revoked_at IS NULL) DESC, COALESCE(last_used_at, created_at) DESC, id DESC`,
      [ownerId],
    );
    return {
      items: rows.map((row) => ({
        id: row.id,
        name: row.name,
        status: row.revoked_at ? 'revoked' : 'active',
        lastUsedAt: row.last_used_at ? iso(row.last_used_at) : null,
      })),
    };
  });
}
