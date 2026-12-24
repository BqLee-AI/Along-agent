import type { PoolClient } from 'pg';
import { isActiveOwner } from '../profile/preferences.js';
import type { Actor } from './actor.js';

export type ViewerAuthKind = Actor['authKind'];

// The user lock orders delivery with sign-out and deactivation. The session
// lock also orders delivery with revocation paths.
export async function lockViewerAccess(
  client: PoolClient,
  ownerId: string,
  sessionId: string | null,
  authKind?: ViewerAuthKind,
): Promise<boolean> {
  return checkViewerAccess(client, ownerId, sessionId, authKind, true);
}

// Call inside a read-only snapshot shared with the data being disclosed.
export async function readViewerAccess(
  client: PoolClient,
  ownerId: string,
  sessionId: string | null,
  authKind?: ViewerAuthKind,
): Promise<boolean> {
  return checkViewerAccess(client, ownerId, sessionId, authKind, false);
}

async function checkViewerAccess(
  client: PoolClient,
  ownerId: string,
  sessionId: string | null,
  authKind: ViewerAuthKind | undefined,
  lock: boolean,
): Promise<boolean> {
  if (!(await isActiveOwner(client, ownerId, lock ? { lock: 'share' } : undefined))) return false;
  // Fail closed when an explicit credential kind is declared without its identifier.
  if (authKind === 'session' && sessionId === null) return false;
  if (sessionId === null) return authKind === undefined || authKind === 'dev';
  const { rows } = await client.query<{ valid: boolean }>(
    `SELECT revoked_at IS NULL AND expires_at > clock_timestamp() AS valid
       FROM sessions WHERE id=$1 AND user_id=$2${lock ? ' FOR SHARE' : ''}`,
    [sessionId, ownerId],
  );
  return rows[0]?.valid === true;
}
