import type { Pool, PoolClient } from 'pg';
import type { DesktopActionEventKind, DesktopActionEventView } from '@along/contracts';
import { withOwnerRead, withOwnerTransaction } from '../../db/transaction.js';
import { isUuid, notReady, validationError } from '../../platform/errors.js';

// Audit records must never persist raw screen captures, audio buffers, or credentials.
const FORBIDDEN_SUMMARY_KEY =
  /screenshot|image|frame|audio|pcm|password|secret|token|apikey|cookie|authorization|ciphertext|passcode/;

export function sanitizeDesktopAuditSummary(input: unknown): Record<string, unknown> {
  let budget = 128;
  function walk(value: unknown, depth: number): unknown {
    if (--budget < 0 || depth > 5) return undefined;
    if (
      value === null ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))
    )
      return value;
    if (typeof value === 'string') {
      if (value.includes('\0')) return undefined;
      return value.length <= 512 ? value : value.slice(0, 512);
    }
    if (Array.isArray(value)) {
      return value
        .slice(0, 32)
        .map((item) => walk(item, depth + 1))
        .filter((item) => item !== undefined);
    }
    if (typeof value !== 'object' || value === null) return undefined;
    const proto = Object.getPrototypeOf(value);
    if (proto !== null && proto !== Object.prototype) return undefined;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(key)) continue;
      if (FORBIDDEN_SUMMARY_KEY.test(key.toLowerCase().replace(/[^a-z]/g, ''))) continue;
      const cleaned = walk(item, depth + 1);
      if (cleaned !== undefined) out[key] = cleaned;
    }
    return out;
  }
  const result = walk(input, 0);
  return result && typeof result === 'object' && !Array.isArray(result)
    ? (result as Record<string, unknown>)
    : {};
}

interface ActionEventRow {
  id: string;
  session_id: string;
  seq: number;
  kind: DesktopActionEventKind;
  foreground_app: string | null;
  summary_json: Record<string, unknown>;
  outcome: string;
  created_at: Date;
}

function toView(row: ActionEventRow): DesktopActionEventView {
  return {
    id: row.id,
    session_id: row.session_id,
    seq: row.seq,
    kind: row.kind,
    foreground_app: row.foreground_app,
    summary: row.summary_json ?? {},
    outcome: row.outcome,
    created_at: new Date(row.created_at).toISOString(),
  };
}

export interface AppendDesktopEventInput {
  sessionId: string;
  ownerId: string;
  kind: DesktopActionEventKind;
  foregroundApp?: string | null;
  summary?: unknown;
  outcome: string;
}

/**
 * Append one sanitized event to the append-only `desktop_action_events` ledger.
 * Sequence numbers are allocated per-session under the parent session row lock
 * so concurrent reporters never collide on `UNIQUE (session_id, seq)`.
 */
export async function appendDesktopActionEvent(
  client: PoolClient,
  input: AppendDesktopEventInput,
): Promise<DesktopActionEventView> {
  await client.query(`SELECT id FROM desktop_sessions WHERE id = $1 AND owner_id = $2 FOR UPDATE`, [
    input.sessionId,
    input.ownerId,
  ]);
  const { rows: seqRows } = await client.query<{ next_seq: number }>(
    `SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq
       FROM desktop_action_events
      WHERE session_id = $1 AND owner_id = $2`,
    [input.sessionId, input.ownerId],
  );
  const summary = sanitizeDesktopAuditSummary(input.summary ?? {});
  const foreground =
    typeof input.foregroundApp === 'string' && input.foregroundApp.trim().length > 0
      ? input.foregroundApp.trim().slice(0, 256)
      : null;
  const outcome = input.outcome.trim().slice(0, 64) || 'recorded';
  const { rows } = await client.query<ActionEventRow>(
    `INSERT INTO desktop_action_events
       (session_id, owner_id, seq, kind, foreground_app, summary_json, outcome)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
     RETURNING id, session_id, seq, kind, foreground_app, summary_json, outcome, created_at`,
    [
      input.sessionId,
      input.ownerId,
      seqRows[0]!.next_seq,
      input.kind,
      foreground,
      JSON.stringify(summary),
      outcome,
    ],
  );
  return toView(rows[0]!);
}

export async function appendDesktopActionEventTx(
  pool: Pool,
  input: AppendDesktopEventInput,
): Promise<DesktopActionEventView> {
  return withOwnerTransaction(pool, input.ownerId, (client) =>
    appendDesktopActionEvent(client, input),
  );
}

export async function listDesktopActionEvents(
  pool: Pool | null,
  ownerId: string,
  sessionId: string,
): Promise<{ items: DesktopActionEventView[] }> {
  if (!pool) throw notReady('desktop audit unavailable');
  if (!isUuid(sessionId)) throw validationError('无效的桌面会话标识。');
  return withOwnerRead(pool, ownerId, async (client) => {
    const { rows } = await client.query<ActionEventRow>(
      `SELECT id, session_id, seq, kind, foreground_app, summary_json, outcome, created_at
         FROM desktop_action_events
        WHERE owner_id = $1 AND session_id = $2
        ORDER BY seq ASC
        LIMIT 500`,
      [ownerId, sessionId],
    );
    return { items: rows.map(toView) };
  });
}
