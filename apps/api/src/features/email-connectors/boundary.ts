import type { Pool } from 'pg';
import { withOwnerTransaction } from '../../db/transaction.js';
import { lockViewerAccess } from '../identity/public.js';

export interface EmailBoundaryConnection {
  id: string;
  label: string;
  emailAddress: string;
  folderDisplayNames: string[];
  lookbackDays: number;
  maxMessagesPerRead: number;
  lastErrorCode: string | null;
}

export interface EmailBoundarySummary {
  connections: EmailBoundaryConnection[];
}

/**
 * Pure read-only DB projection for /api/v1/oversight boundaries.
 * Never opens IMAP sockets and never exposes credentials or mail content.
 */
export async function readEmailBoundary(
  pool: Pool,
  ownerId: string,
): Promise<EmailBoundarySummary> {
  return withOwnerTransaction(pool, ownerId, async (client) => {
    if (!(await lockViewerAccess(client, ownerId, null))) {
      return { connections: [] };
    }
    const { rows: conns } = await client.query<{
      id: string;
      label: string;
      email_address: string;
      lookback_days: number;
      max_messages_per_read: number;
      last_error_code: string | null;
    }>(
      `SELECT id, label, email_address, lookback_days, max_messages_per_read, last_error_code
       FROM email_connections
       WHERE owner_id = $1 AND status = 'connected'
       ORDER BY created_at ASC, id ASC`,
      [ownerId],
    );
    if (!conns.length) return { connections: [] };
    const { rows: folders } = await client.query<{
      connection_id: string;
      display_name: string;
    }>(
      `SELECT connection_id, display_name
       FROM email_connection_folders
       WHERE owner_id = $1 AND connection_id = ANY($2::uuid[]) AND status = 'active'
       ORDER BY (CASE WHEN upper(folder_name) = 'INBOX' THEN 0 ELSE 1 END), display_name, id`,
      [ownerId, conns.map((c) => c.id)],
    );
    const byConn = new Map<string, string[]>();
    for (const f of folders) {
      const list = byConn.get(f.connection_id);
      if (list) list.push(f.display_name);
      else byConn.set(f.connection_id, [f.display_name]);
    }
    return {
      connections: conns.map((c) => ({
        id: c.id,
        label: c.label,
        emailAddress: c.email_address,
        folderDisplayNames: byConn.get(c.id) ?? [],
        lookbackDays: c.lookback_days,
        maxMessagesPerRead: c.max_messages_per_read,
        lastErrorCode: c.last_error_code,
      })),
    };
  });
}
