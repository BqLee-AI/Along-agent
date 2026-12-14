import type { PoolClient } from 'pg';
import { isActiveOwner } from '../profile/preferences.js';

// The user lock orders delivery with sign-out and deactivation. The session
// or extension token lock also orders delivery with revocation paths.
export async function lockViewerAccess(
  client: PoolClient,
  ownerId: string,
  sessionId: string | null,
  extensionTokenId?: string | null,
): Promise<boolean> {
  return checkViewerAccess(client, ownerId, sessionId, extensionTokenId ?? null, true);
}

// Call inside a read-only snapshot shared with the data being disclosed.
export async function readViewerAccess(
  client: PoolClient,
  ownerId: string,
  sessionId: string | null,
  extensionTokenId?: string | null,
): Promise<boolean> {
  return checkViewerAccess(client, ownerId, sessionId, extensionTokenId ?? null, false);
}

async function checkViewerAccess(
  client: PoolClient,
  ownerId: string,
  sessionId: string | null,
  extensionTokenId: string | null,
  lock: boolean,
): Promise<boolean> {
  if (!(await isActiveOwner(client, ownerId, lock ? { lock: 'share' } : undefined))) return false;
  if (extensionTokenId !== null) {
    const { rows } = await client.query<{ valid: boolean }>(
      `SELECT revoked_at IS NULL AS valid
         FROM browser_extension_tokens
        WHERE id=$1 AND owner_id=$2${lock ? ' FOR SHARE' : ''}`,
      [extensionTokenId, ownerId],
    );
    return rows[0]?.valid === true;
  }
  if (sessionId === null) return true; // local development actor
  const { rows } = await client.query<{ valid: boolean }>(
    `SELECT revoked_at IS NULL AND expires_at > clock_timestamp() AS valid
       FROM sessions WHERE id=$1 AND user_id=$2${lock ? ' FOR SHARE' : ''}`,
    [sessionId, ownerId],
  );
  return rows[0]?.valid === true;
}
