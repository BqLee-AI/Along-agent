import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withSystemClient } from '../../db/transaction.js';
import {
  TrustedExecutionContextSchema,
  workspaceGrantSchema,
  type TrustedExecutionContext,
  type WorkspaceGrant,
} from '@along/contracts';
import { emitLocalWakeTopic, notifyWakeTopic, SIGNAL_CHANNEL } from '../../db/signal-hub.js';
import {
  forbidden,
  isUuid,
  notFound,
  stateConflict,
  validationError,
} from '../../platform/errors.js';
import { lockRunBotScope } from '../bots/public.js';
import { resolveOwnerRunLimit, type RunRow } from '../conversations/public.js';
import { isBillingEnabled, ownerRunLimitSql } from '../entitlements/public.js';
import { backgroundRunningSql } from '../oversight/public.js';
import { ownerRankSql } from '../../platform/scheduling/fairness.js';
import { isActiveOwner } from '../identity/public.js';
import {
  canReadFollowupDocument,
  type FollowupDeliveryStatus,
  type FollowupOutcome,
} from './results.js';

type SourceBinding = { ownerId: string; conversationId: string; runId: string };

interface FollowupDetails {
  workspaceId: string;
  path: string;
  condition: string;
  dueAt: Date;
  expiresAt: Date;
}

export interface FollowupRegistration {
  id: string;
  dueAt: Date;
  expiresAt: Date;
}

export interface FollowupView extends FollowupRegistration {
  status: RunRow['status'] | 'scheduled' | 'queued' | 'expired' | 'rejected';
  reason: string | null;
  runId: string | null;
  path: string;
  condition: string;
  outcome: FollowupOutcome | null;
  deliveryStatus: FollowupDeliveryStatus | null;
  receiptId: string | null;
}

type FrozenSource = Pick<RunRow, 'frozen_context' | 'tools_allowlist'>;
type OriginalDelegation = FrozenSource & { frozen_context: NonNullable<RunRow['frozen_context']> };

type Source = FrozenSource & {
  input_message_id: string;
  bot_id: string | null;
  content: string;
  conversation_open: boolean | null;
};

export interface AuthenticatedFollowupSource {
  content: string;
  trusted: TrustedExecutionContext;
}

function isOriginalDelegation(source: FrozenSource | undefined): source is OriginalDelegation {
  const frozen = source?.frozen_context;
  return frozen?.authorization_revision === 'delegation/1' && !frozen.followup;
}

function hasOriginalReadAuthority(source: OriginalDelegation, botId: string | null): boolean {
  return (
    source.frozen_context.personalBot?.id === botId &&
    source.tools_allowlist.includes('workspace_read')
  );
}

function findOriginalWorkspaceGrant(
  source: FrozenSource | undefined,
  workspaceId: string,
  ownerId?: string,
): WorkspaceGrant | undefined {
  return source?.frozen_context?.workspaceGrants?.find(
    (grant) =>
      grant.workspace_id === workspaceId && (ownerId === undefined || grant.owner_id === ownerId),
  );
}

async function loadFollowupSource(
  client: PoolClient,
  { ownerId, conversationId, runId }: SourceBinding,
): Promise<(Source & OriginalDelegation) | undefined> {
  const {
    rows: [source],
  } = await client.query<Source>(
    `SELECT r.frozen_context,r.tools_allowlist,r.input_message_id,c.bot_id,m.content,
            c.status='open' AS conversation_open
       FROM agent_runs r
       LEFT JOIN conversations c ON c.id=r.conversation_id AND c.owner_id=r.owner_id
       JOIN messages m ON m.id=r.input_message_id AND m.owner_id=r.owner_id
        AND m.conversation_id=r.conversation_id AND m.role='user' AND m.source_run_id IS NULL
      WHERE r.id=$1 AND r.owner_id=$2 AND r.conversation_id=$3 AND r.execution='harness'`,
    [runId, ownerId, conversationId],
  );
  // Registration requires an absent key, not an explicit JSON null (unlike due admission).
  return isOriginalDelegation(source) && !Object.hasOwn(source.frozen_context, 'followup')
    ? source
    : undefined;
}

function authenticatedSource(
  source: (Source & OriginalDelegation) | undefined,
): AuthenticatedFollowupSource | null {
  if (!source) return null;
  const trusted = TrustedExecutionContextSchema.safeParse(
    source.frozen_context.trustedExecutionContext,
  );
  return trusted.success && source.input_message_id === trusted.data.input_message_id
    ? { content: source.content, trusted: trusted.data }
    : null;
}

export async function readFollowupSource(client: PoolClient, binding: SourceBinding) {
  return authenticatedSource(await loadFollowupSource(client, binding));
}

/** Derive the tool request from the authenticated message and reuse that row for the write. */
export async function registerFollowupFromSource<T>(
  client: PoolClient,
  { ownerId, conversationId, runId }: SourceBinding,
  prepare: (source: AuthenticatedFollowupSource) => FollowupDetails | { failure: T },
): Promise<FollowupRegistration | { failure: T } | null> {
  const binding = { ownerId, conversationId, runId };
  const source = await loadFollowupSource(client, binding);
  const authenticated = authenticatedSource(source);
  if (!source || !authenticated) return null;
  const details = prepare(authenticated);
  if ('failure' in details) return details;
  return registerPlan(client, binding, source, details);
}

async function registerPlan(
  client: PoolClient,
  { ownerId, conversationId, runId }: SourceBinding,
  source: Source & OriginalDelegation,
  { workspaceId, path, condition, dueAt, expiresAt }: FollowupDetails,
): Promise<FollowupRegistration> {
  if (
    !Number.isFinite(dueAt.getTime()) ||
    !Number.isFinite(expiresAt.getTime()) ||
    dueAt >= expiresAt ||
    !condition.trim() ||
    !path
  )
    throw validationError('explicit followup document, condition and time window required');
  if (!(await isActiveOwner(client, ownerId, { lock: 'share' })))
    throw forbidden('followup authorization revoked');

  if (
    !source.conversation_open ||
    !hasOriginalReadAuthority(source, source.bot_id) ||
    !source.content.includes(path) ||
    !source.content.includes(condition)
  )
    throw forbidden('followup is outside the original delegation');

  const parsed = workspaceGrantSchema.safeParse(
    findOriginalWorkspaceGrant(source, workspaceId, ownerId),
  );
  const scope = await lockRunBotScope(client, { ownerId, conversationId, runId });
  if (
    !parsed.success ||
    !(await canReadFollowupDocument(client, scope, ownerId, parsed.data, path))
  )
    throw forbidden('followup document authorization denied');

  const { workspace_id, owner_id, root_identity, registration_digest } = parsed.data;
  const grant: WorkspaceGrant = { workspace_id, owner_id, root_identity, registration_digest };
  const hash = createHash('sha256')
    .update(
      JSON.stringify([
        ownerId,
        conversationId,
        source.bot_id,
        runId,
        source.input_message_id,
        grant,
        path,
        condition,
        dueAt,
        expiresAt,
        'owner_in_app',
      ]),
    )
    .digest('hex');
  const params = [
    ownerId,
    conversationId,
    source.bot_id,
    runId,
    source.input_message_id,
    workspaceId,
    path,
    condition,
    grant,
    dueAt,
    expiresAt,
    hash,
  ];
  const inserted = await client.query<FollowupRegistration>(
    `INSERT INTO agent_followups(owner_id,conversation_id,bot_id,source_run_id,input_message_id,
       workspace_id,document_path,condition,workspace_grant,due_at,expires_at,payload_hash)
     SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12 WHERE $10::timestamptz > clock_timestamp()
     ON CONFLICT (source_run_id) DO NOTHING
     RETURNING id,due_at AS "dueAt",expires_at AS "expiresAt"`,
    params,
  );
  if (inserted.rows[0]) {
    await notifyWakeTopic(client, 'followups');
    return inserted.rows[0];
  }
  const {
    rows: [existing],
  } = await client.query<FollowupRegistration & { payload_hash: string }>(
    `SELECT id,due_at AS "dueAt",expires_at AS "expiresAt",payload_hash FROM agent_followups
      WHERE source_run_id=$1 AND owner_id=$2 AND conversation_id=$3`,
    [runId, ownerId, conversationId],
  );
  if (!existing) throw validationError('followup time must be in the future');
  if (existing.payload_hash !== hash)
    throw stateConflict('source Run already registered a different followup');
  return { id: existing.id, dueAt: existing.dueAt, expiresAt: existing.expiresAt };
}

interface DueSource {
  sourceRunId: string;
  inputMessageId: string;
  botId: string;
  workspaceId: string;
  workspaceGrant: WorkspaceGrant;
}

/** Recheck a locked due plan against its original Run; live authority is checked by the caller. */
export async function readDueFollowupSourceGrant(
  client: PoolClient,
  { ownerId, conversationId }: Pick<SourceBinding, 'ownerId' | 'conversationId'>,
  { sourceRunId, inputMessageId, botId, workspaceId, workspaceGrant }: DueSource,
): Promise<WorkspaceGrant | null> {
  const {
    rows: [source],
  } = await client.query<FrozenSource>(
    `SELECT r.frozen_context,r.tools_allowlist FROM agent_runs r
      JOIN messages m ON m.id=r.input_message_id AND m.owner_id=r.owner_id
       AND m.conversation_id=r.conversation_id AND m.role='user' AND m.source_run_id IS NULL
      WHERE r.id=$1 AND r.owner_id=$2 AND r.conversation_id=$3 AND m.id=$4
       AND r.execution='harness'`,
    [sourceRunId, ownerId, conversationId, inputMessageId],
  );
  // Due admission binds to the first matching workspace ID, then checks its owner and identity.
  const originalGrant = findOriginalWorkspaceGrant(source, workspaceId);
  const { workspace_id, owner_id, registration_digest, root_identity } = workspaceGrant;
  if (
    !isOriginalDelegation(source) ||
    !hasOriginalReadAuthority(source, botId) ||
    workspace_id !== workspaceId ||
    owner_id !== ownerId ||
    !originalGrant ||
    originalGrant.owner_id !== owner_id ||
    originalGrant.registration_digest !== registration_digest ||
    originalGrant.root_identity !== root_identity
  )
    return null;
  // Keep the original key order in the due Run; registration hashes its own projection.
  return { workspace_id, owner_id, registration_digest, root_identity };
}

const viewQuery = `SELECT f.id,f.due_at AS "dueAt",f.expires_at AS "expiresAt",e.run_id AS "runId",
  f.document_path AS path,f.condition,
  COALESCE(x.outcome, CASE
    WHEN e.rejection_reason='document_scope_revoked' THEN 'needs_input'
    WHEN e.rejection_reason IN ('window_expired','cancelled_by_owner') THEN NULL
    WHEN e.rejected_at IS NOT NULL THEN 'failed' END) AS outcome,
  CASE WHEN n.id IS NOT NULL THEN 'accepted'
       WHEN x.delivery_status='accepted' THEN 'unknown' ELSE x.delivery_status END AS "deliveryStatus",
  CASE WHEN n.id IS NOT NULL THEN 'inapp:' || n.id::text END AS "receiptId",
  CASE WHEN f.status='cancelled' THEN 'cancelled'
       WHEN e.run_id IS NOT NULL THEN r.status
       WHEN f.status='expired' OR e.rejection_reason='window_expired' THEN 'expired'
       WHEN e.rejected_at IS NOT NULL THEN 'rejected'
       WHEN f.expires_at <= statement_timestamp() THEN 'expired'
       ELSE f.status END AS status,
  CASE WHEN f.status='cancelled' THEN 'cancelled_by_owner'
       WHEN e.run_id IS NOT NULL THEN COALESCE(x.reason,x.delivery_reason)
       WHEN e.rejected_at IS NOT NULL THEN e.rejection_reason
       WHEN f.expires_at <= statement_timestamp() THEN 'window_expired' END AS reason
  FROM agent_followups f
  LEFT JOIN agent_event_inbox e ON e.owner_id=f.owner_id AND e.conversation_id=f.conversation_id
    AND e.source='followup' AND e.source_key=f.id::text AND e.payload_hash=f.payload_hash
  LEFT JOIN agent_runs r ON r.id=e.run_id
  LEFT JOIN agent_followup_results x ON x.followup_id=f.id AND x.run_id=e.run_id
  LEFT JOIN agent_followup_notices n ON n.followup_id=x.followup_id
  WHERE f.owner_id=$1 AND f.conversation_id=$2`;

export async function listFollowups(
  client: PoolClient,
  ownerId: string,
  conversationId: string,
  options: { afterId?: string; path?: string } = {},
): Promise<FollowupView[]> {
  if (!(await isActiveOwner(client, ownerId, { lock: 'share' })))
    throw forbidden('followup authorization revoked');
  const { rows } = await client.query<FollowupView>(
    `${viewQuery}
     AND ($3::uuid IS NULL OR (f.created_at,f.id) < (
       SELECT created_at,id FROM agent_followups WHERE owner_id=$1 AND conversation_id=$2 AND id=$3
     ))
     AND ($4::text IS NULL OR (f.document_path=$4 AND f.status IN ('scheduled','queued')
       AND e.run_id IS NULL AND e.rejected_at IS NULL AND f.expires_at > statement_timestamp()))
     ORDER BY f.created_at DESC,f.id DESC LIMIT CASE WHEN $4::text IS NULL THEN 21 ELSE 2 END`,
    [ownerId, conversationId, options.afterId ?? null, options.path ?? null],
  );
  return rows;
}

export async function cancelFollowup(
  client: PoolClient,
  ownerId: string,
  conversationId: string,
  followupId: string,
): Promise<FollowupView> {
  if (!isUuid(followupId)) throw notFound('followup not found');
  if (!(await isActiveOwner(client, ownerId, { lock: 'share' })))
    throw forbidden('followup authorization revoked');
  const binding = [ownerId, conversationId, followupId];
  // Admission holds inbox then plan. Cancellation holds only the plan and reads
  // the committed inbox decision in a fresh statement after acquiring that lock.
  await client.query(
    `SELECT id FROM agent_followups WHERE owner_id=$1 AND conversation_id=$2 AND id=$3 FOR UPDATE`,
    binding,
  );
  const {
    rows: [view],
  } = await client.query<FollowupView>(`${viewQuery} AND f.id=$3`, binding);
  if (!view) throw notFound('followup not found');
  if (view.status === 'cancelled' && view.runId === null) return view;
  if (view.runId !== null || (view.status !== 'scheduled' && view.status !== 'queued'))
    throw stateConflict('followup can no longer be cancelled');
  await client.query(
    `UPDATE agent_followups SET status='cancelled' WHERE owner_id=$1 AND conversation_id=$2 AND id=$3`,
    binding,
  );
  return { ...view, status: 'cancelled', reason: 'cancelled_by_owner' };
}

export async function enqueueDueFollowups(pool: Pool): Promise<number> {
  // Selection, out-of-window transition, inbox publication, and cross-process
  // `pg_notify` share one atomic PostgreSQL statement so a concurrent worker
  // cannot miss newly queued inbox rows (even under 1s validity windows).
  const { rows } = await withSystemClient(pool, (client) =>
    client.query<{ advanced_count: number; enqueued_count: number }>(
      `WITH ranked AS (
       SELECT f.id,${ownerRankSql('f.owner_id', 'f.due_at,f.id')} AS position FROM agent_followups f
       WHERE f.status='scheduled' AND f.due_at <= statement_timestamp()
         AND ${backgroundRunningSql('f.owner_id')}
     ), due AS (
       SELECT f.id FROM agent_followups f JOIN ranked USING(id)
       WHERE f.status='scheduled'
       ORDER BY ranked.position,f.due_at,f.id LIMIT 100 FOR UPDATE OF f SKIP LOCKED
     ), advanced AS (
       UPDATE agent_followups f SET status=CASE
         WHEN f.expires_at <= clock_timestamp() THEN 'expired' ELSE 'queued' END
       FROM due WHERE f.id=due.id
       RETURNING f.id,f.owner_id,f.conversation_id,f.payload_hash,f.status
     ), inserted AS (
       INSERT INTO agent_event_inbox(owner_id,conversation_id,source,source_key,payload_hash)
       SELECT owner_id,conversation_id,'followup',id::text,payload_hash FROM advanced WHERE status='queued'
       RETURNING id
     ), notified AS (
       SELECT pg_notify($1, $2) WHERE EXISTS (SELECT 1 FROM inserted)
     )
     SELECT (SELECT count(*)::int FROM advanced) AS advanced_count,
            (SELECT count(*)::int FROM inserted) AS enqueued_count,
            (SELECT count(*)::int FROM notified) AS notified_count`,
      [SIGNAL_CHANNEL, JSON.stringify({ k: 'wake', topic: 'followups' })],
    ),
  );
  if ((rows[0]?.enqueued_count ?? 0) > 0) {
    emitLocalWakeTopic('followups');
  }
  return rows[0]?.advanced_count ?? 0;
}

/**
 * Compute milliseconds until the earliest upcoming followup due_at or pending
 * inbox expires_at using PostgreSQL clock_timestamp() to avoid host clock skew.
 */
export async function readNextFollowupDelayMs(pool: Pool): Promise<number | null> {
  const { rows } = await withSystemClient(pool, (client) =>
    client.query<{ delay_ms: number | null }>(
      `SELECT EXTRACT(EPOCH FROM (MIN(next_ts) - clock_timestamp())) * 1000 AS delay_ms
       FROM (
         SELECT f.due_at AS next_ts
           FROM agent_followups f
          WHERE f.status='scheduled'
            AND ${backgroundRunningSql('f.owner_id')}
         UNION ALL
         SELECT f.expires_at AS next_ts
           FROM agent_event_inbox e
           JOIN agent_followups f ON f.id=CASE WHEN e.source_key ~
             '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
             THEN e.source_key::uuid END AND f.owner_id=e.owner_id AND f.conversation_id=e.conversation_id
          WHERE e.source='followup' AND e.run_id IS NULL AND e.rejected_at IS NULL
            AND f.status IS DISTINCT FROM 'cancelled'
            AND f.expires_at > clock_timestamp()
       ) upcoming`,
    ),
  );
  const raw = rows[0]?.delay_ms;
  if (raw === null || raw === undefined) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

export async function listDueFollowupEvents(pool: Pool, limit: number): Promise<string[]> {
  const billing = isBillingEnabled();
  const cap = billing ? `COALESCE(${ownerRunLimitSql('e.owner_id')}, 2147483647)` : '$2';
  const { rows } = await withSystemClient(pool, (client) =>
    client.query<{ id: string }>(
      `SELECT e.id FROM agent_event_inbox e
       LEFT JOIN agent_followups f ON f.id=CASE WHEN e.source_key ~
         '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
         THEN e.source_key::uuid END AND f.owner_id=e.owner_id AND f.conversation_id=e.conversation_id
      WHERE e.source='followup' AND e.run_id IS NULL AND e.rejected_at IS NULL
        AND f.status IS DISTINCT FROM 'cancelled'
        AND ${backgroundRunningSql('e.owner_id')}
        AND (f.expires_at <= statement_timestamp() OR (
          NOT EXISTS (
            SELECT 1 FROM agent_runs r WHERE r.owner_id=e.owner_id AND r.conversation_id=e.conversation_id
              AND r.status IN ('running','suspended_approval','paused')
          ) AND (SELECT count(*) FROM agent_runs r WHERE r.owner_id=e.owner_id
            AND r.status IN ('queued','running')) < ${cap}
        ))
      ORDER BY ${ownerRankSql('e.owner_id', 'e.created_at,e.id')},e.created_at,e.id LIMIT $1`,
      billing ? [limit] : [limit, resolveOwnerRunLimit()],
    ),
  );
  return rows.map((row) => row.id);
}

interface DueFollowupBinding {
  ownerId: string;
  conversationId: string;
  followupId: string;
  payloadHash: string;
}

export async function lockDueFollowup(client: PoolClient, binding: DueFollowupBinding) {
  const {
    rows: [plan],
  } = await client.query<
    DueSource & {
      path: string;
      condition: string;
      due_at: Date;
      expires_at: Date;
      status: 'scheduled' | 'queued' | 'cancelled' | 'expired';
    }
  >(
    `SELECT bot_id AS "botId",workspace_id AS "workspaceId",document_path AS path,condition,
       source_run_id AS "sourceRunId",input_message_id AS "inputMessageId",
       workspace_grant AS "workspaceGrant",due_at,expires_at,status
       FROM agent_followups WHERE id=$1 AND owner_id=$2 AND conversation_id=$3 AND payload_hash=$4
       FOR UPDATE`,
    [binding.followupId, binding.ownerId, binding.conversationId, binding.payloadHash],
  );
  if (!plan) return { kind: 'rejected', reason: 'invalid_followup_binding' } as const;
  if (plan.status === 'cancelled')
    return { kind: 'rejected', reason: 'cancelled_by_owner' } as const;
  const {
    rows: [clock],
  } = await client.query<{ now: Date }>('SELECT clock_timestamp() AS now');
  if (plan.status === 'expired' || plan.expires_at <= clock!.now)
    return { kind: 'rejected', reason: 'window_expired' } as const;
  if (plan.status !== 'queued' || plan.due_at > clock!.now)
    return { kind: 'rejected', reason: 'followup_not_ready' } as const;
  const { botId, workspaceId, path, condition, sourceRunId, inputMessageId, workspaceGrant } = plan;
  return {
    kind: 'ready',
    dueAt: plan.due_at,
    botId,
    workspaceId,
    path,
    condition,
    sourceRunId,
    inputMessageId,
    workspaceGrant,
  } as const;
}
