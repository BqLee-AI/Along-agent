import type { Pool, PoolClient } from 'pg';
import { withOwnerRead, withOwnerTransaction } from '../../../db/transaction.js';
import { isActiveOwner } from '../../identity/public.js';
import { lockOwner } from '../../model-providers/public.js';
import type { ThreadEvent } from '@along/stream-protocol';
import { assertAccountMemoryForRun, verifyAccountMemoryForRun } from '../../memory/public.js';
import { ApplicationError } from '../../../platform/errors.js';
import {
  feishuBotDocxGrantSchema,
  loadFeishuBotDocxConfiguration,
  matchFeishuBotDocxGrant,
  readFeishuBotObservationKey,
} from '../../office-connectors/public.js';
import {
  createEmailConnectorService,
  extractAcceptedEmailFolderRefs,
  lockLocalEmailFolderGrant,
  type StandingEmailAccess,
} from '../../email-connectors/public.js';
import { hasAccountMemoryForRun } from '../../memory/public.js';

export type DisclosureSource = 'account_memory' | 'feishu_docx' | 'email_read' | 'multi_source';

export function isContentBearingEvent(event: ThreadEvent): boolean {
  return (
    event.type === 'message.delta' ||
    event.type === 'thread.completed' ||
    event.type === 'card.proposed'
  );
}

const EMAIL_DISCLOSURE_TOOLS = [
  'email_search_read',
  'propose_email_send',
  'propose_feishu_calendar_event',
] as const;

export interface RunDurableDisclosureSources {
  feishuDocx: boolean;
  emailRead: boolean;
  accountMemory: boolean;
  feishuGrant: unknown;
}

/** Immutable source facts shared by the attempt and disclosure paths. */
export async function readRunPrivateSourceFacts(
  client: PoolClient,
  ownerId: string,
  runId: string,
  conversationId?: string,
) {
  const {
    rows: [row],
  } = await client.query<{
    feishu_tool: boolean;
    email_tool: boolean;
    feishu_grant: unknown;
  }>(
    `SELECT
       EXISTS (
         SELECT 1 FROM tool_invocations
         WHERE owner_id=$1 AND run_id=$2
           AND ($4::uuid IS NULL OR conversation_id=$4)
           AND tool_id='feishu_docx_read'
           AND state='completed' AND outcome_kind='success'
       ) AS feishu_tool,
       EXISTS (
         SELECT 1 FROM tool_invocations
         WHERE owner_id=$1 AND run_id=$2
           AND ($4::uuid IS NULL OR conversation_id=$4)
           AND tool_id = ANY($3::text[])
           AND state='completed' AND outcome_kind='success'
       ) AS email_tool,
       r.frozen_context->'feishuDocx' AS feishu_grant
     FROM agent_runs r
     WHERE r.owner_id=$1 AND r.id=$2`,
    [ownerId, runId, EMAIL_DISCLOSURE_TOOLS, conversationId ?? null],
  );
  return {
    feishuTool: Boolean(row?.feishu_tool),
    emailRead: Boolean(row?.email_tool),
    accountMemory: await hasAccountMemoryForRun(client, { ownerId, runId }),
    feishuGrant: row?.feishu_grant ?? null,
  };
}

/** Pending markers may be deleted on first delivery; durable facts remain. */
export async function readRunDurableDisclosureSources(
  client: PoolClient,
  ownerId: string,
  runId: string,
): Promise<RunDurableDisclosureSources> {
  const { feishuTool, feishuGrant, emailRead, accountMemory } = await readRunPrivateSourceFacts(
    client,
    ownerId,
    runId,
  );
  return {
    feishuDocx: feishuTool || feishuBotDocxGrantSchema.safeParse(feishuGrant).success,
    emailRead,
    accountMemory,
    feishuGrant,
  };
}

interface RunEmailFolderRef {
  connectionId: string;
  connectionGrantRevision: string;
  folderId: string;
  folderGrantRevision: string;
  folderName: string;
  uidValidity: number | null;
}

interface RunEmailDisclosureRefs {
  refs: RunEmailFolderRef[];
  corrupt: boolean;
}

/**
 * Extract all accepted email folder grant refs from a Run's ledger (`email_search_read`
 * accepted results) so disclosure re-verification checks current grant/folder/revisions
 * without trusting model text or disguising email sources as `account_memory`.
 */
export async function readRunEmailDisclosureRefs(
  client: PoolClient,
  ownerId: string,
  runId: string,
): Promise<RunEmailDisclosureRefs> {
  const { rows } = await client.query<{ accepted_result: unknown }>(
    `SELECT accepted_result
     FROM tool_invocations
     WHERE owner_id=$1 AND run_id=$2
       AND tool_id='email_search_read'
       AND state='completed' AND outcome_kind='success'`,
    [ownerId, runId],
  );
  const byKey = new Map<string, RunEmailFolderRef>();
  let corrupt = false;
  for (const row of rows) {
    const extracted = extractAcceptedEmailFolderRefs(row.accepted_result);
    if (!extracted) {
      corrupt = true;
      continue;
    }
    for (const ref of extracted) {
      // Key by full identity + revisions + UIDVALIDITY so distinct grant generations
      // of the same folder are NEVER overwritten by a later read.
      const fullKey = [
        ref.connectionId.toLowerCase(),
        ref.folderId.toLowerCase(),
        ref.connectionGrantRevision.toLowerCase(),
        ref.folderGrantRevision.toLowerCase(),
        ref.folderName,
        ref.uidValidity === null ? 'null' : String(ref.uidValidity),
      ].join(':');
      byKey.set(fullKey, ref);
    }
  }
  return { refs: [...byKey.values()], corrupt };
}

export async function assertLocalEmailReadDisclosure(
  client: PoolClient,
  ownerId: string,
  runId: string,
): Promise<boolean> {
  const refs = await readRunEmailDisclosureRefs(client, ownerId, runId);
  return lockEmailDisclosureRefs(client, ownerId, refs);
}

async function lockEmailDisclosureRefs(
  client: PoolClient,
  ownerId: string,
  { refs, corrupt }: RunEmailDisclosureRefs,
): Promise<boolean> {
  if (corrupt) return false;
  for (const ref of refs) {
    const ok = await lockLocalEmailFolderGrant(client, ownerId, ref);
    if (!ok) return false;
  }
  return true;
}

export async function assertLocalFeishuReadDisclosure(
  client: PoolClient,
  ownerId: string,
  sessionId: string | null | undefined,
  runId: string,
): Promise<boolean> {
  if (!sessionId) return false;
  const durable = await readRunDurableDisclosureSources(client, ownerId, runId);
  if (!durable.feishuDocx) return true;
  const grant = feishuBotDocxGrantSchema.safeParse(durable.feishuGrant);
  const config = loadFeishuBotDocxConfiguration();
  return !!(
    grant.success &&
    config &&
    readFeishuBotObservationKey(config) &&
    (await matchFeishuBotDocxGrant(client, config, { ownerId, sessionId }, grant.data))
  );
}

export async function runRequiresFeishuDisclosure(
  pool: Pool,
  ownerId: string,
  runId: string,
): Promise<boolean> {
  return withOwnerRead(pool, ownerId, async (client) => {
    const durable = await readRunDurableDisclosureSources(client, ownerId, runId);
    return durable.feishuDocx;
  });
}

export async function verifyBatchEmailDisclosure(
  pool: Pool,
  ownerId: string,
  runId: string,
  seqs: readonly number[],
  hasContentEvent: boolean,
): Promise<boolean> {
  const emailState = await withOwnerRead(pool, ownerId, async (client) => {
    const pending = await client.query(
      `SELECT 1 FROM feishu_pending_disclosures p
       JOIN agent_runs r ON r.id=p.run_id
       WHERE p.run_id=$1 AND p.event_seq = ANY($2::bigint[]) AND r.owner_id=$3
         AND p.source_kind IN ('email_read','multi_source')
       LIMIT 1`,
      [runId, seqs, ownerId],
    );
    if (!pending.rowCount && !hasContentEvent) return null;
    const state = await readRunEmailDisclosureRefs(client, ownerId, runId);
    return pending.rowCount || state.corrupt || state.refs.length ? state : null;
  });
  return emailState !== null && verifyEmailRefsOnline(pool, ownerId, emailState);
}

export async function runRequiresEmailDisclosure(
  pool: Pool,
  ownerId: string,
  runId: string,
): Promise<boolean> {
  return withOwnerRead(pool, ownerId, async (client) => {
    const { refs, corrupt } = await readRunEmailDisclosureRefs(client, ownerId, runId);
    return corrupt || refs.length > 0;
  });
}

/**
 * Shared out-of-tx online check + short-tx local re-verification for email-derived
 * historical projections (`messages`, `events`, `tools-v1`). Never holds DB locks
 * across IMAP verification, and never throws when credentials are revoked/unavailable.
 */
export async function checkRunExternalDisclosure(
  pool: Pool,
  ownerId: string,
  runId: string,
  options?: { sessionId?: string | null; checkFeishu?: boolean },
): Promise<{ emailOk: boolean; feishuOk: boolean }> {
  const needsEmail = await runRequiresEmailDisclosure(pool, ownerId, runId);
  let emailOk = true;
  if (needsEmail) {
    try {
      emailOk = await verifyEmailReadDisclosure(pool, ownerId, runId);
    } catch {
      emailOk = false;
    }
  }
  const needsFeishu =
    options?.checkFeishu === true && (await runRequiresFeishuDisclosure(pool, ownerId, runId));
  if (!needsEmail && !needsFeishu) return { emailOk, feishuOk: true };
  if (!emailOk && !needsFeishu) return { emailOk: false, feishuOk: true };
  return withOwnerTransaction(pool, ownerId, async (client) => {
    // Acquire `users FOR SHARE -> lockOwner` before locking any email/feishu rows.
    if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) {
      return { emailOk: false, feishuOk: false };
    }
    await lockOwner(client, ownerId);
    return {
      emailOk:
        !emailOk || !needsEmail
          ? emailOk
          : await assertLocalEmailReadDisclosure(client, ownerId, runId),
      feishuOk: needsFeishu
        ? await assertLocalFeishuReadDisclosure(client, ownerId, options?.sessionId, runId)
        : true,
    };
  });
}

export async function runRequiresAccountMemoryDisclosure(
  pool: Pool,
  ownerId: string,
  runId: string,
): Promise<boolean> {
  return withOwnerRead(pool, ownerId, (client) =>
    hasAccountMemoryForRun(client, { ownerId, runId }),
  );
}

/** Out-of-transaction live IMAP folder + UIDVALIDITY check for email-derived disclosures. */
export async function verifyEmailReadDisclosure(
  pool: Pool,
  ownerId: string,
  runId: string,
  emailStandingOverride?: StandingEmailAccess,
): Promise<boolean> {
  const state = await withOwnerRead(pool, ownerId, (client) =>
    readRunEmailDisclosureRefs(client, ownerId, runId),
  );
  return verifyEmailRefsOnline(pool, ownerId, state, emailStandingOverride);
}

async function verifyEmailRefsOnline(
  pool: Pool,
  ownerId: string,
  { refs, corrupt }: RunEmailDisclosureRefs,
  emailStandingOverride?: StandingEmailAccess,
): Promise<boolean> {
  if (corrupt) return false;
  if (refs.length === 0) return true;
  const emailStanding = emailStandingOverride ?? createEmailConnectorService(pool).standing;
  try {
    for (const ref of refs) {
      await emailStanding.verifyFolderGrantOnline(ownerId, ref);
    }
    return true;
  } catch (error) {
    if (error instanceof ApplicationError && error.errorCode === 'NOT_READY') {
      throw new PrivateDisclosureUnavailable(error);
    }
    return false;
  }
}

/** Pending events remain internal until an authorized sink accepts them. */
export async function stagePrivateDisclosure(
  client: PoolClient,
  event: ThreadEvent,
  source: DisclosureSource,
) {
  await client.query(
    `INSERT INTO feishu_pending_disclosures (run_id,event_seq,is_terminal,source_kind)
     VALUES ($1,$2,$3,$4)`,
    [event.payload.run_id, event.seq, event.type !== 'message.delta', source],
  );
}

export async function releasePrivateDisclosure(client: PoolClient, event: ThreadEvent) {
  await client.query('DELETE FROM feishu_pending_disclosures WHERE run_id=$1 AND event_seq=$2', [
    event.payload.run_id,
    event.seq,
  ]);
}

export async function releasePrivateDisclosures(
  client: PoolClient,
  runId: string,
  seqs: readonly number[],
) {
  if (seqs.length === 0) return;
  await client.query(
    'DELETE FROM feishu_pending_disclosures WHERE run_id=$1 AND event_seq = ANY($2::bigint[])',
    [runId, seqs],
  );
}

export async function hasPendingAccountMemoryDisclosures(
  pool: Pool,
  ownerId: string,
  runId: string,
  seqs: readonly number[],
): Promise<boolean> {
  if (seqs.length === 0) return false;
  return !!(
    await withOwnerRead(pool, ownerId, (client) =>
      client.query(
        `SELECT 1 FROM feishu_pending_disclosures p
       JOIN agent_runs r ON r.id=p.run_id
       WHERE p.run_id=$1 AND p.event_seq = ANY($2::bigint[]) AND r.owner_id=$3
         AND p.source_kind IN ('account_memory','multi_source')
       LIMIT 1`,
        [runId, seqs, ownerId],
      ),
    )
  ).rowCount;
}

export interface LockedPrivateDisclosure {
  event_seq: number;
  grant: unknown;
  source_kind: DisclosureSource;
}

export async function lockPendingPrivateDisclosures(
  client: PoolClient,
  ownerId: string,
  runId: string,
  seqs: readonly number[],
): Promise<Map<number, LockedPrivateDisclosure>> {
  const result = new Map<number, LockedPrivateDisclosure>();
  if (seqs.length === 0) return result;
  const { rows } = await client.query<{
    event_seq: string;
    grant: unknown;
    source_kind: DisclosureSource;
  }>(
    `SELECT p.event_seq::text AS event_seq, r.frozen_context->'feishuDocx' AS grant, p.source_kind
     FROM feishu_pending_disclosures p JOIN agent_runs r ON r.id=p.run_id
     WHERE p.run_id=$1 AND p.event_seq = ANY($2::bigint[]) AND r.owner_id=$3
     ORDER BY p.event_seq ASC
     FOR UPDATE OF p`,
    [runId, seqs, ownerId],
  );
  for (const row of rows) {
    const seq = Number(row.event_seq);
    result.set(seq, { event_seq: seq, grant: row.grant, source_kind: row.source_kind });
  }
  return result;
}

export interface PrivateDisclosureBatch {
  accountMemory?: boolean;
  feishuDocx?: boolean;
  emailRead?: boolean;
  durable?: RunDurableDisclosureSources;
  emailState?: RunEmailDisclosureRefs;
}

export async function evaluateLockedPrivateDisclosure(
  client: PoolClient,
  ownerId: string,
  sessionId: string | null | undefined,
  runId: string,
  pending: LockedPrivateDisclosure | undefined,
  memoryVerified: boolean,
  memo?: PrivateDisclosureBatch,
  emailVerified = false,
  isContentEvent = false,
): Promise<'public' | 'allowed' | 'withhold'> {
  // Even after first-delivery deletes the pending row, content-bearing replays MUST
  // still re-verify durable private sources instead of degrading to `public`.
  const durable =
    pending || isContentEvent
      ? (memo?.durable ?? (await readRunDurableDisclosureSources(client, ownerId, runId)))
      : undefined;
  if (memo && durable) memo.durable = durable;
  const hasDurablePrivate = Boolean(
    durable && (durable.emailRead || durable.feishuDocx || durable.accountMemory),
  );
  if (!pending && !hasDurablePrivate) return 'public';
  if (!sessionId) return 'withhold';

  const checkMemory = async (): Promise<boolean> => {
    if (!memoryVerified) return false;
    if (memo?.accountMemory !== undefined) return memo.accountMemory;
    try {
      const ok = await assertAccountMemoryForRun(client, { ownerId, runId });
      if (memo) memo.accountMemory = ok;
      return ok;
    } catch (error) {
      if (error instanceof ApplicationError) {
        if (memo) memo.accountMemory = false;
        return false;
      }
      throw error;
    }
  };
  const checkFeishu = async (): Promise<boolean> => {
    if (memo?.feishuDocx !== undefined) return memo.feishuDocx;
    const rawGrant = pending?.grant ?? durable?.feishuGrant;
    const grant = feishuBotDocxGrantSchema.safeParse(rawGrant);
    const config = loadFeishuBotDocxConfiguration();
    const ok = !!(
      grant.success &&
      config &&
      readFeishuBotObservationKey(config) &&
      (await matchFeishuBotDocxGrant(client, config, { ownerId, sessionId }, grant.data))
    );
    if (memo) memo.feishuDocx = ok;
    return ok;
  };

  // `account_memory` and `feishu_docx` are enforced while first-delivery `pending` exists
  // so already-handed-off owner answers stay visible after later revocation/disconnect;
  // `email_read` remains continuously re-verified on every content-bearing replay (P0-04).
  const needsMemory = Boolean(
    pending && (durable?.accountMemory || pending.source_kind === 'account_memory'),
  );
  const emailState = memo?.emailState ?? (await readRunEmailDisclosureRefs(client, ownerId, runId));
  if (memo) memo.emailState = emailState;
  const needsEmail = Boolean(
    emailState.corrupt || emailState.refs.length > 0 || pending?.source_kind === 'email_read',
  );
  const needsFeishu = Boolean(
    pending && (durable?.feishuDocx || pending.source_kind === 'feishu_docx'),
  );

  // If marked multi_source or email_read/feishu_docx/account_memory, require EVERY
  // source actually present on the Run (and fail closed if none could be identified).
  if (!needsMemory && !needsEmail && !needsFeishu) {
    return pending ? 'withhold' : 'public';
  }
  if (needsEmail) {
    if (!emailVerified) return 'withhold';
    const allowed = memo?.emailRead ?? (await lockEmailDisclosureRefs(client, ownerId, emailState));
    if (memo) memo.emailRead = allowed;
    if (!allowed) return 'withhold';
  }
  if (needsFeishu && !(await checkFeishu())) return 'withhold';
  if (needsMemory && !(await checkMemory())) return 'withhold';
  return 'allowed';
}

export async function hasPendingPrivateTerminal(client: PoolClient, runId: string) {
  return !!(
    await client.query(
      'SELECT 1 FROM feishu_pending_disclosures WHERE run_id=$1 AND is_terminal LIMIT 1',
      [runId],
    )
  ).rowCount;
}

export class PrivateDisclosureUnavailable extends ApplicationError {
  constructor(error: ApplicationError) {
    super(error.code, error.errorCode, error.message, error.details);
  }
}

/** Live source checks run outside the local handoff transaction. */
export async function verifyAccountMemoryDisclosure(pool: Pool, ownerId: string, runId: string) {
  try {
    return await verifyAccountMemoryForRun(pool, { ownerId, runId });
  } catch (error) {
    if (!(error instanceof ApplicationError)) throw error;
    // Leave the stream cursor before this event when the source cannot be checked yet.
    if (error.errorCode === 'NOT_READY') throw new PrivateDisclosureUnavailable(error);
    return false;
  }
}

export async function lockPendingPrivateDisclosure(
  client: PoolClient,
  ownerId: string,
  event: ThreadEvent,
) {
  const { rows } = await client.query<{ grant: unknown; source_kind: DisclosureSource }>(
    `SELECT r.frozen_context->'feishuDocx' AS grant,p.source_kind
     FROM feishu_pending_disclosures p JOIN agent_runs r ON r.id=p.run_id
     WHERE p.run_id=$1 AND p.event_seq=$2 AND r.owner_id=$3 FOR UPDATE OF p`,
    [event.payload.run_id, event.seq, ownerId],
  );
  return rows[0];
}
