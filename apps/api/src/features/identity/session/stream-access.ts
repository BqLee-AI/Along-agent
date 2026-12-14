import type { PoolClient } from 'pg';
import { isActiveOwner } from '../profile/preferences.js';
import type { Actor } from './actor.js';

export type ViewerAuthKind = Actor['authKind'];

// The user lock orders delivery with sign-out and deactivation. The session
// or extension token lock also orders delivery with revocation paths.
export async function lockViewerAccess(
  client: PoolClient,
  ownerId: string,
  sessionId: string | null,
  extensionTokenId?: string | null,
  authKind?: ViewerAuthKind,
): Promise<boolean> {
  return checkViewerAccess(client, ownerId, sessionId, extensionTokenId ?? null, authKind, true);
}

// Call inside a read-only snapshot shared with the data being disclosed.
export async function readViewerAccess(
  client: PoolClient,
  ownerId: string,
  sessionId: string | null,
  extensionTokenId?: string | null,
  authKind?: ViewerAuthKind,
): Promise<boolean> {
  return checkViewerAccess(client, ownerId, sessionId, extensionTokenId ?? null, authKind, false);
}

async function checkViewerAccess(
  client: PoolClient,
  ownerId: string,
  sessionId: string | null,
  extensionTokenId: string | null,
  authKind: ViewerAuthKind | undefined,
  lock: boolean,
): Promise<boolean> {
  if (!(await isActiveOwner(client, ownerId, lock ? { lock: 'share' } : undefined))) return false;
  // Fail closed when an explicit credential kind is declared without its identifier.
  if (authKind === 'extension_token' && extensionTokenId === null) return false;
  if (authKind === 'session' && sessionId === null) return false;
  if (extensionTokenId !== null) {
    const { rows } = await client.query<{ valid: boolean }>(
      `SELECT revoked_at IS NULL AS valid
         FROM browser_extension_tokens
        WHERE id=$1 AND owner_id=$2${lock ? ' FOR SHARE' : ''}`,
      [extensionTokenId, ownerId],
    );
    return rows[0]?.valid === true;
  }
  if (sessionId === null) return authKind === undefined || authKind === 'dev';
  const { rows } = await client.query<{ valid: boolean }>(
    `SELECT revoked_at IS NULL AND expires_at > clock_timestamp() AS valid
       FROM sessions WHERE id=$1 AND user_id=$2${lock ? ' FOR SHARE' : ''}`,
    [sessionId, ownerId],
  );
  return rows[0]?.valid === true;
}
