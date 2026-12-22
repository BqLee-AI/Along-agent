import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { getDbOwner } from '../../db/rls-context.js';
import {
  setTransactionOwner,
  withOwnerRead,
  withOwnerTransaction,
  withSystemTransaction,
} from '../../db/transaction.js';
import { decodeCursor, encodeCursor, validationError } from '../errors.js';

export const SecurityAuditEventType = z.enum([
  'auth.sign_in',
  'auth.sign_out',
  'auth.sign_up',
  'auth.password_change',
  'auth.password_reset',
  'auth.session_revoke',
  'auth.invitation',
  'auth.extension_token',
  'account.status_change',
  'credential.model_provider',
  'credential.feishu',
  'credential.tencent_docs',
  'credential.email',
  'credential.wechat',
  'credential.mcp_server',
  'credential.key_rotation',
  'billing.subscription_change',
  'entitlement.override_change',
  'external_action.approval',
]);
export type SecurityAuditEventType = z.infer<typeof SecurityAuditEventType>;
const outcome = z.enum(['succeeded', 'failed', 'denied', 'rate_limited']);
const uuid = z.string().uuid();
const resourceType = z.string().regex(/^[a-zA-Z0-9_.-]{1,80}$/);
const eventSchema = z
  .object({
    ownerId: uuid.nullable(),
    actorId: uuid.nullish(),
    eventType: SecurityAuditEventType,
    outcome,
    resourceType: resourceType.nullish(),
    resourceId: z.string().min(1).max(256).nullish(),
    ipAddress: z.string().ip().nullish(),
    userAgentHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/i)
      .nullish(),
    requestId: z.string().max(200).nullish(),
    metadata: z.unknown().optional(),
  })
  .strict();

// Normalize casing and punctuation so e.g. refresh_token and apiKey are equivalent.
const forbidden = /password|secret|token|apikey|cookie|authorization|ciphertext|passcode/;
export function sanitizeAuditMetadata(metadata: unknown): Record<string, unknown> {
  const invalid = () => {
    throw new Error('invalid audit metadata');
  };
  let remaining = 256;
  function clean(value: unknown, depth: number): unknown {
    if (--remaining < 0 || depth > 6) return invalid();
    if (
      value === null ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))
    )
      return value;
    if (typeof value === 'string' && value.length <= 512 && !value.includes('\0')) return value;
    if (Array.isArray(value)) return value.map((item) => clean(item, depth + 1));
    if (
      typeof value !== 'object' ||
      !value ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(value))
    )
      return invalid();
    const output: Record<string, unknown> = Object.create(null);
    for (const [key, item] of Object.entries(value)) {
      if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(key)) return invalid();
      if (forbidden.test(key.toLowerCase().replace(/[^a-z]/g, ''))) continue;
      output[key] = clean(item, depth + 1);
    }
    return output;
  }
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return invalid();
  const result = clean(metadata, 0) as Record<string, unknown>;
  if (Buffer.byteLength(JSON.stringify(result)) > 4096) return invalid();
  return result;
}

// The owner comes from a trusted use case, never a request field. Do not replace
// an existing tenant scope, or leak a temporary scope to another mutation in the batch.
async function withAuditOwner<T>(
  client: PoolClient,
  ownerId: string | null,
  run: () => Promise<T>,
) {
  if (!ownerId) return run();
  const {
    rows: [scope],
  } = await client.query<{ previous: string | null }>(
    `SELECT NULLIF(current_setting('app.current_owner_id', true), '') AS previous`,
  );
  if (scope!.previous) {
    if (scope!.previous !== ownerId) throw new Error('audit owner mismatch');
    return run();
  }
  await setTransactionOwner(client, ownerId);
  const result = await run();
  await client.query("SELECT set_config('app.current_owner_id', '', true)");
  return result;
}

/** A passed client must be inside the caller's transaction; a pool owns a new one. */
export async function recordSecurityAuditEvent(
  db: Pool | PoolClient,
  input: z.input<typeof eventSchema>,
): Promise<void> {
  const parsed = eventSchema.safeParse(input);
  if (!parsed.success) throw new Error('invalid security audit event');
  const event = parsed.data;
  const metadata = sanitizeAuditMetadata(event.metadata === undefined ? {} : event.metadata);
  const insert = async (client: PoolClient) => {
    await client.query(
      `INSERT INTO security_audit_events
      (id,owner_id,actor_id,event_type,outcome,resource_type,resource_id,ip_address,user_agent_hash,request_id,metadata)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)`,
      [
        randomUUID(),
        event.ownerId,
        event.actorId,
        event.eventType,
        event.outcome,
        event.resourceType,
        event.resourceId,
        event.ipAddress,
        event.userAgentHash,
        event.requestId,
        JSON.stringify(metadata),
      ],
    );
  };
  if ('release' in db) return withAuditOwner(db, event.ownerId, () => insert(db));
  if (!event.ownerId) return withSystemTransaction(db, insert);
  const owner = getDbOwner();
  if (owner !== undefined && owner !== event.ownerId) throw new Error('audit owner mismatch');
  return withOwnerTransaction(db, event.ownerId, insert);
}

const cursor = z.object({ at: z.string().datetime(), id: uuid }).strict();
export const auditListQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
    before: z.string().min(1).max(256).optional(),
  })
  .strict();
export const ownerAuditPage = z
  .object({
    items: z.array(
      z
        .object({
          id: uuid,
          event_type: SecurityAuditEventType,
          outcome,
          resource_type: resourceType.nullable(),
          action: z.string().nullable(),
          recorded_at_utc: z.string().datetime(),
        })
        .strict(),
    ),
    next_cursor: z.string().nullable(),
  })
  .strict();

export async function listOwnerSecurityAuditEvents(
  pool: Pool,
  ownerId: string,
  options: z.input<typeof auditListQuery> = {},
) {
  const { limit, before } = auditListQuery.parse(options);
  const boundary = before ? cursor.safeParse(decodeCursor(before)) : null;
  if (boundary && !boundary.success) throw validationError('invalid audit cursor');
  const owner = getDbOwner();
  if (owner !== undefined && owner !== ownerId) throw new Error('audit owner mismatch');
  // Keep PG microseconds and use id to break ties (now() is constant in a transaction).
  // Never project network identifiers, raw metadata, resource IDs or other actors.
  return withOwnerRead(pool, ownerId, async (client) => {
    const { rows } = await client.query<z.infer<typeof ownerAuditPage>['items'][number]>(
      `SELECT id,event_type,outcome,resource_type,
        CASE WHEN metadata->>'action' ~ '^[a-z_]{1,48}$' THEN metadata->>'action' END AS action,
        to_char(recorded_at_utc AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded_at_utc
       FROM security_audit_events WHERE owner_id=$1 AND
         ($2::timestamptz IS NULL OR (recorded_at_utc,id) < ($2::timestamptz,$3::uuid))
       ORDER BY recorded_at_utc DESC,id DESC LIMIT $4`,
      [ownerId, boundary?.data.at, boundary?.data.id, limit + 1],
    );
    const last = rows[limit - 1];
    const next =
      last && rows.length > limit ? encodeCursor({ at: last.recorded_at_utc, id: last.id }) : null;
    if (next) rows.pop();
    return { items: rows, next_cursor: next };
  });
}
