import { randomUUID } from 'node:crypto';
import {
  BrowserBlockedResourceSchema,
  BrowserOriginSchema,
  BrowserResourceGrantItemSchema,
  BrowserUseUrlSchema,
  type BrowserBlockedResource,
  type BrowserUseAction,
} from '@along/contracts';
import { type HarnessApprovalDecision } from '../../platform/harness-contracts';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { withOwnerTransaction } from '../../db/transaction.js';
import { postBrowserRunner } from '../../platform/browser-runner-client.js';
import {
  forbidden,
  notFound,
  stateConflict,
  unauthorized,
  validationError,
} from '../../platform/errors.js';
import { botScopeAllows, lockRunBotScope } from '../bots/public.js';
import { consumePlanQuota } from '../entitlements/public.js';
import { lockViewerAccess, type Actor } from '../identity/public.js';
import { readObjectBytes, storageEnabled, storeBytes } from '../storage/public.js';

const toolId = 'browser_use';
const maxFileBytes = 1024 * 1024;
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const uuid = z.string().uuid();
const generation = z.number().int().positive();
const origin = BrowserOriginSchema;
const humanInput = z.discriminatedUnion('type', [
  z
    .object({ type: z.literal('click'), x: z.number().min(0).max(1), y: z.number().min(0).max(1) })
    .strict(),
  z.object({ type: z.literal('text'), text: z.string().max(2000) }).strict(),
  z.object({ type: z.literal('key'), key: z.string().max(30) }).strict(),
  z.object({ type: z.literal('scroll'), delta: z.number().min(-1500).max(1500) }).strict(),
]);
const ControlSchema = z.union([
  z.object({ op: z.literal('takeover') }).strict(),
  z.object({ op: z.literal('return'), generation }).strict(),
  z.object({ op: z.literal('human'), generation, origin, input: humanInput }).strict(),
  z
    .object({
      op: z.literal('grant'),
      origin,
      scope: z.enum(['site', 'resource']),
      resourceUrl: BrowserUseUrlSchema.optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal('grant'),
      scope: z.literal('resources'),
      resources: z.array(BrowserResourceGrantItemSchema).min(1).max(64),
    })
    .strict(),
  z
    .object({
      op: z.literal('decide'),
      requestId: uuid,
      digest,
      decision: z.enum(['approve', 'deny']),
    })
    .strict(),
]);
type Control = z.infer<typeof ControlSchema>;
export type BrowserRunnerCommand =
  | Exclude<Control, { op: 'decide' }>
  | { op: 'start'; url: string }
  | { op: 'act'; action: BrowserUseAction }
  | { op: 'close' | 'state' | 'retire' }
  | { op: 'release'; requestId: string; digest: string; human?: true; dispatchDeadline?: number }
  | ({ op: 'deny'; requestId: string } & (
      | { human?: never; digest?: never }
      | { human: true; digest: string }
    ));

const pending = z
  .object({
    requestId: uuid,
    digest,
    method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']),
    url: BrowserUseUrlSchema,
    body: z.string().max(16 * 1024),
  })
  .strict();
const artifact = z
  .object({
    name: z.string().min(1).max(255),
    bytesBase64: z.string().max(4 * Math.ceil(maxFileBytes / 3)),
  })
  .strict();
const runnerReply = z
  .object({
    state: z.enum(['model', 'human']),
    origin: origin.nullable(),
    generation: generation.optional(),
    pending: pending.optional(),
    blockedOrigin: origin.optional(),
    blockedResources: z.array(BrowserBlockedResourceSchema).max(64).optional(),
    result: z.unknown().optional(),
    image: z
      .string()
      .max(4 * Math.ceil((1024 * 1024) / 3))
      .optional(),
    artifact: artifact.optional(),
  })
  .refine((reply) =>
    reply.state === 'human'
      ? reply.generation !== undefined && reply.result === undefined && reply.artifact === undefined
      : reply.image === undefined,
  );
const runnerError = z.object({ error: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/u) });

type Pending = z.infer<typeof pending>;
type RunnerReply = z.infer<typeof runnerReply>;
export type BrowserRunnerResult = RunnerReply | { error: string };
type Artifact = z.infer<typeof artifact>;
type Decision = Extract<HarnessApprovalDecision, { kind: 'browser' }>;
type Binding = { ownerId: string; conversationId: string; runId: string };
type Invocation = Binding & { invocationId: string };
type ApprovalTarget = Pick<Pending, 'requestId' | 'digest'>;
type File = { id: string; name: string };
type BrowserView = {
  state: RunnerReply['state'] | 'unavailable';
  origin: string | null;
  generation?: number;
  image?: string;
  blockedOrigin?: string;
  blockedResources?: BrowserBlockedResource[];
  pending?: Pending & { status?: Decision['status'] };
  files: File[];
};

type RunnerBinding = Pick<Binding, 'ownerId' | 'runId'>;

export async function callBrowserRunner(
  binding: RunnerBinding,
  command: BrowserRunnerCommand,
  signal = AbortSignal.timeout(8_000),
): Promise<BrowserRunnerResult> {
  const unavailable = { error: 'browser_runner_unavailable' };
  try {
    const response = await postBrowserRunner(
      '/interactive',
      { ...command, sessionId: binding.runId },
      signal,
      binding,
    );
    const body: unknown = await response.json();
    if (!response.ok) {
      const error = runnerError.safeParse(body);
      return error.success ? error.data : unavailable;
    }
    const reply = runnerReply.safeParse(body);
    return reply.success ? reply.data : { error: 'browser_runner_invalid_response' };
  } catch {
    return unavailable;
  }
}

/** Called only inside the final authority transaction. Keep its row locks for
 * the entire dispatch window, including ambiguous socket failures. The HTTP
 * response may take longer; waiting for the page does not extend the window. */
export async function dispatchBrowserRelease(
  client: PoolClient,
  binding: RunnerBinding,
  command: Extract<BrowserRunnerCommand, { op: 'release' }>,
  signal?: AbortSignal,
) {
  const windowMs = 2_000;
  const dispatchDeadline = Date.now() + windowMs;
  // A lost PG connection releases its locks before this timer finishes. Stop
  // the pending socket on notification; never retry an ambiguous dispatch.
  const lost = new AbortController();
  const onLoss = () => lost.abort();
  client.on('error', onLoss);
  client.on('end', onLoss);
  try {
    const response = callBrowserRunner(
      binding,
      { ...command, dispatchDeadline },
      AbortSignal.any([lost.signal, signal ?? AbortSignal.timeout(8_000)]),
    );
    await new Promise<void>((resolve) => setTimeout(resolve, windowMs));
    return { response };
  } finally {
    client.off('error', onLoss);
    client.off('end', onLoss);
  }
}

export type BrowserActionClaim = 'claimed' | 'busy' | 'unknown';

export async function claimBrowserAction(
  client: PoolClient,
  binding: Invocation,
  start: boolean,
): Promise<BrowserActionClaim> {
  if (start) {
    const configured = Number(process.env.BROWSER_MAX_SESSIONS_PER_OWNER);
    const limit = Number.isSafeInteger(configured) && configured > 0 ? configured : 1;
    // Serialize starts across API replicas. Use a separate statement after the
    // lock so READ COMMITTED sees the previous winner's durable start permit.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `browser-session:${binding.ownerId}`,
    ]);
    const active = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM agent_runs r
         JOIN browser_use_actions a ON a.run_id=r.id AND a.starts_session
        WHERE r.owner_id=$1 AND r.id<>$2 AND r.status IN ('running','paused','suspended_approval')`,
      [binding.ownerId, binding.runId],
    );
    if (active.rows[0]!.count >= limit) return 'busy';
  }
  const result = await client.query(
    `INSERT INTO browser_use_actions (invocation_id, run_id, starts_session)
     SELECT invocation_id, run_id, $5 FROM tool_invocations
      WHERE invocation_id=$1 AND run_id=$2 AND owner_id=$3 AND conversation_id=$4
        AND tool_id='browser_use' AND state='reserved'
     ON CONFLICT DO NOTHING`,
    [binding.invocationId, binding.runId, binding.ownerId, binding.conversationId, start],
  );
  if (result.rowCount !== 1) return 'unknown';
  if (start) await consumePlanQuota(client, binding.ownerId, 'browser_sessions_monthly');
  return 'claimed';
}

/** Caller accepts the matching tool invocation in this transaction. Only the digest survives. */
export async function saveBrowserApproval(client: PoolClient, binding: Invocation, held: Pending) {
  const result = await client.query(
    `INSERT INTO browser_use_approvals (approval_id, invocation_id, presentation_hash)
     SELECT $5, invocation_id, $6 FROM tool_invocations
      WHERE invocation_id=$1 AND run_id=$2 AND owner_id=$3 AND conversation_id=$4
        AND tool_id='browser_use' AND state='reserved'`,
    [
      binding.invocationId,
      binding.runId,
      binding.ownerId,
      binding.conversationId,
      held.requestId,
      held.digest,
    ],
  );
  if (result.rowCount !== 1) throw stateConflict('browser approval invocation mismatch');
}

export async function readBrowserApprovalDecision(
  client: PoolClient,
  binding: Binding,
  approvalId: string,
): Promise<Decision> {
  const { rows } = await client.query<Omit<Decision, 'kind'>>(
    `SELECT a.approval_id, a.presentation_hash, a.status FROM browser_use_approvals a
       JOIN tool_invocations i ON i.invocation_id=a.invocation_id AND i.approval_id=a.approval_id
      WHERE a.approval_id=$1 AND i.run_id=$2 AND i.owner_id=$3 AND i.conversation_id=$4
        AND i.tool_id='browser_use' AND i.state='completed' AND i.outcome_kind='approval_pending'`,
    [approvalId, binding.runId, binding.ownerId, binding.conversationId],
  );
  if (!rows[0]) throw stateConflict('browser approval not found for this Run');
  return { kind: 'browser', ...rows[0] };
}

/** Consume a permit once, against the original waiting checkpoint and its admitted successor. */
export async function claimBrowserRelease(
  client: PoolClient,
  binding: Invocation & { attemptId: string },
  approvalId: string,
): Promise<ApprovalTarget | null> {
  const { rows } = await client.query<ApprovalTarget>(
    `UPDATE browser_use_approvals a SET release_invocation_id=$5
       FROM tool_invocations original, tool_invocations successor, idempotency_keys resume
      WHERE a.approval_id=$1 AND a.status='approved' AND a.release_invocation_id IS NULL
        AND original.invocation_id=a.invocation_id AND original.approval_id=a.approval_id
        AND original.run_id=$2 AND original.owner_id=$3 AND original.conversation_id=$4
        AND successor.invocation_id=$5 AND successor.run_id=$2 AND successor.owner_id=$3
        AND successor.conversation_id=$4 AND successor.first_attempt_id=$6
        AND successor.tool_id='browser_use' AND successor.state='reserved'
        AND resume.scope='harness_resume'
        AND (resume.payload->>'checkpoint_id')=a.checkpoint_id::text
        AND (resume.payload->>'attempt_id')=($6::uuid)::text
        AND (resume.payload->>'run_id')=($2::uuid)::text AND resume.owner_id=$3
      RETURNING a.approval_id AS "requestId", a.presentation_hash AS digest`,
    [
      approvalId,
      binding.runId,
      binding.ownerId,
      binding.conversationId,
      binding.invocationId,
      binding.attemptId,
    ],
  );
  return rows[0] ?? null;
}

export async function hasUnconfirmedBrowserRelease(
  client: PoolClient,
  binding: Binding,
): Promise<boolean> {
  // A committed one-use permit survives a lost acknowledgement or receipt transaction.
  // Only an accepted success can prove the original request and its receipt converged.
  const { rows } = await client.query<{ unconfirmed: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM browser_use_approvals a
       JOIN tool_invocations i ON i.invocation_id=a.release_invocation_id
       WHERE i.run_id=$1 AND i.owner_id=$2 AND i.conversation_id=$3 AND i.tool_id='browser_use'
         AND (i.state, i.outcome_kind) IS DISTINCT FROM ('completed'::text, 'success'::text)
     ) OR EXISTS (
       SELECT 1 FROM idempotency_keys k
       WHERE k.owner_id=$2 AND k.scope='browser_private_release'
         AND k.idempotency_key LIKE ($1::text || ':%')
     ) AS unconfirmed`,
    [binding.runId, binding.ownerId, binding.conversationId],
  );
  return rows[0]!.unconfirmed;
}

export async function insertBrowserArtifact(
  pool: Pool,
  client: PoolClient,
  binding: Invocation,
  file: Artifact,
): Promise<File> {
  const bytes = Buffer.from(file.bytesBase64, 'base64');
  if (bytes.byteLength > maxFileBytes) throw stateConflict('invalid browser artifact bytes');
  const id = randomUUID();
  // eslint-disable-next-line no-control-regex -- Attachment names cannot contain header controls.
  const name = file.name.replace(/[/\\\u0000-\u001f\u007f]/gu, '_');
  const stored = storageEnabled()
    ? await storeBytes(
        pool,
        client,
        binding.ownerId,
        'browser_artifact',
        bytes,
        'application/octet-stream',
        { filename: name },
      )
    : null;
  const result = await client.query(
    `INSERT INTO browser_use_artifacts (file_id, invocation_id, name, content, object_id)
     SELECT $5, invocation_id, $6, $7, $8 FROM tool_invocations
      WHERE invocation_id=$1 AND run_id=$2 AND owner_id=$3 AND conversation_id=$4
        AND tool_id='browser_use' AND state='reserved'`,
    [
      binding.invocationId,
      binding.runId,
      binding.ownerId,
      binding.conversationId,
      id,
      name,
      stored ? null : bytes,
      stored?.id,
    ],
  );
  if (result.rowCount !== 1) throw stateConflict('browser artifact invocation mismatch');
  return { id, name };
}

type BoundRun = Binding & {
  live: boolean;
  waiting_checkpoint_id: string | null;
  waiting_invocation_id: string | null;
  waiting_approval_id: string | null;
};

async function lockBrowserRun(
  client: PoolClient,
  actor: Actor,
  runId: string,
  write = false,
): Promise<BoundRun> {
  const { rows } = await client.query<Omit<BoundRun, keyof Binding> & { conversation_id: string }>(
    `SELECT c.id AS conversation_id,
            (r.status IN ('running','paused','suspended_approval') AND c.status='open') AS live,
            r.waiting_checkpoint_id, r.waiting_invocation_id, r.waiting_approval_id
       FROM agent_runs r
       JOIN conversations c ON c.id=r.conversation_id AND c.owner_id=r.owner_id
      WHERE r.id=$1 AND r.owner_id=$2 AND r.execution='harness' AND r.input_message_id IS NOT NULL
        AND r.frozen_context->>'authorization_revision'='delegation/1'
        AND r.frozen_context->'personalBot'->>'id'=c.bot_id::text
        AND jsonb_typeof(r.frozen_context->'browserUse')='object'
        AND r.tools_allowlist='["browser_use"]'::jsonb
      ${write ? 'FOR NO KEY UPDATE OF r FOR SHARE OF c' : 'FOR SHARE OF r, c'}`,
    [runId, actor.ownerId],
  );
  if (!(await lockViewerAccess(client, actor.ownerId, actor.sessionId))) throw unauthorized();
  const row = rows[0];
  if (!row) throw notFound('Browser Run not found');
  return { ...row, ownerId: actor.ownerId, conversationId: row.conversation_id, runId };
}

async function mayControl(client: PoolClient, run: BoundRun) {
  return run.live && botScopeAllows(await lockRunBotScope(client, run), toolId);
}

const acceptedFile = `FROM browser_use_artifacts f
  JOIN tool_invocations i ON i.invocation_id=f.invocation_id
 WHERE i.run_id=$1 AND i.owner_id=$2 AND i.conversation_id=$3
   AND i.tool_id='browser_use' AND i.state='completed' AND i.outcome_kind='success'`;

async function listFiles(client: PoolClient, run: BoundRun): Promise<File[]> {
  const { rows } = await client.query<File>(
    `SELECT f.file_id AS id, f.name ${acceptedFile} ORDER BY i.accepted_at, f.file_id`,
    [run.runId, run.ownerId, run.conversationId],
  );
  return rows;
}

export async function readBrowserArtifact(pool: Pool, actor: Actor, runId: string, fileId: string) {
  return withOwnerTransaction(pool, actor.ownerId, async (client) => {
    const run = await lockBrowserRun(client, actor, runId);
    const {
      rows: [file],
    } = await client.query<{
      name: string;
      content: Buffer<ArrayBuffer> | null;
      object_id: string | null;
    }>(`SELECT f.name, f.content, f.object_id ${acceptedFile} AND f.file_id=$4`, [
      runId,
      actor.ownerId,
      run.conversationId,
      fileId,
    ]);
    if (!file) throw notFound('Browser file not found');
    const content = file.object_id
      ? await readObjectBytes(client, actor.ownerId, file.object_id)
      : file.content!;
    return { name: file.name, content };
  });
}

function checkRunnerError(reply: { error: string }): never {
  throw stateConflict('Browser session could not complete the control request', {
    reason: reply.error,
  });
}

async function projectBrowser(
  client: PoolClient,
  run: BoundRun,
  reply?: RunnerReply | { error: string },
): Promise<BrowserView> {
  if (reply && 'error' in reply && ['browser_busy', 'busy'].includes(reply.error))
    checkRunnerError(reply);
  const files = await listFiles(client, run);
  if (!reply || 'error' in reply) return { state: 'unavailable', origin: null, files };
  const view: BrowserView = { state: reply.state, origin: reply.origin, files };
  if (reply.blockedOrigin) view.blockedOrigin = reply.blockedOrigin;
  if (reply.blockedResources?.length) view.blockedResources = reply.blockedResources;
  if (reply.state === 'human') {
    if (reply.generation !== undefined) view.generation = reply.generation;
    if (reply.image) view.image = reply.image;
    if (reply.pending) view.pending = reply.pending;
  } else if (reply.pending && run.waiting_approval_id === reply.pending.requestId) {
    const decision = await readBrowserApprovalDecision(client, run, reply.pending.requestId);
    if (decision.presentation_hash === reply.pending.digest)
      view.pending = { ...reply.pending, status: decision.status };
  }
  return view;
}

const inspectRunner = (run: RunnerBinding) =>
  callBrowserRunner(run, { op: 'state' }, AbortSignal.timeout(3_000));

export async function readBrowserView(pool: Pool, actor: Actor, runId: string) {
  return withOwnerTransaction(pool, actor.ownerId, async (client) => {
    const run = await lockBrowserRun(client, actor, runId);
    return projectBrowser(
      client,
      run,
      (await mayControl(client, run)) ? await inspectRunner(run) : undefined,
    );
  });
}

async function recordDecision(
  client: PoolClient,
  run: BoundRun,
  target: ApprovalTarget,
  status: 'approved' | 'rejected',
) {
  if (run.waiting_approval_id !== target.requestId)
    throw stateConflict('Browser request is not awaiting a decision');
  const result = await client.query(
    `UPDATE browser_use_approvals a SET status=$4, checkpoint_id=$5
       FROM tool_invocations i
      WHERE a.approval_id=$1 AND a.presentation_hash=$2 AND a.invocation_id=$3 AND a.status='pending'
        AND i.invocation_id=a.invocation_id AND i.approval_id=a.approval_id
        AND i.run_id=$6 AND i.owner_id=$7 AND i.conversation_id=$8
        AND i.tool_id='browser_use' AND i.state='completed' AND i.outcome_kind='approval_pending'`,
    [
      target.requestId,
      target.digest,
      run.waiting_invocation_id,
      status,
      run.waiting_checkpoint_id,
      run.runId,
      run.ownerId,
      run.conversationId,
    ],
  );
  if (result.rowCount !== 1)
    throw stateConflict('Browser request does not match a pending decision');
}

export async function controlBrowser(
  pool: Pool,
  actor: Actor,
  runId: string,
  body: unknown,
): Promise<BrowserView> {
  // Parse here so framework validation errors cannot echo private text.
  const parsed = ControlSchema.safeParse(body);
  if (!parsed.success) throw validationError('Invalid browser control request');
  const control = parsed.data;
  const dispatched = await withOwnerTransaction<
    | { view: BrowserView }
    | { response: Promise<BrowserRunnerResult> }
    | { privateRelease: Extract<BrowserRunnerCommand, { op: 'release' }> }
  >(pool, actor.ownerId, async (client) => {
    const run = await lockBrowserRun(client, actor, runId, true);
    if (!run.live) throw stateConflict('Browser Run is no longer active');
    if (!(await mayControl(client, run)))
      throw forbidden('Interactive browser permission was revoked');
    if (control.op === 'decide') {
      const before = await inspectRunner(run);
      if ('error' in before && ['browser_busy', 'busy'].includes(before.error))
        checkRunnerError(before);
      if (!('error' in before) && before.state === 'human') {
        if (
          before.pending?.requestId !== control.requestId ||
          before.pending.digest !== control.digest
        )
          throw stateConflict('Browser request does not match the private presentation');
        const { requestId, digest } = control;
        const command: BrowserRunnerCommand =
          control.decision === 'approve'
            ? { op: 'release', requestId, digest, human: true }
            : { op: 'deny', requestId, digest, human: true };
        if (command.op === 'release') {
          const claim = await client.query(
            `INSERT INTO idempotency_keys(owner_id,scope,idempotency_key)
             VALUES($1,'browser_private_release',$2) ON CONFLICT DO NOTHING`,
            [actor.ownerId, `${runId}:${requestId}`],
          );
          if (!claim.rowCount) throw stateConflict('Private browser request was already claimed');
          return { privateRelease: command };
        }
        return { response: callBrowserRunner(run, command) };
      }
      if (
        control.decision === 'approve' &&
        ('error' in before ||
          before.pending?.requestId !== control.requestId ||
          before.pending.digest !== control.digest)
      )
        throw stateConflict('Original held browser request is unavailable or does not match');
      await recordDecision(
        client,
        run,
        control,
        control.decision === 'approve' ? 'approved' : 'rejected',
      );
      return { view: await projectBrowser(client, run, 'error' in before ? undefined : before) };
    }
    if (control.op === 'takeover') {
      // Keep the waiting point stable across a takeover, which drops the old
      // held request. An already granted effect must be resumed or cancelled.
      const before = await inspectRunner(run);
      if ('error' in before) checkRunnerError(before);
      if (
        before.state === 'model' &&
        before.pending &&
        run.waiting_approval_id !== before.pending.requestId
      )
        throw stateConflict('Browser waiting point has not been accepted yet');
      const decision = run.waiting_approval_id
        ? await readBrowserApprovalDecision(client, run, run.waiting_approval_id)
        : undefined;
      if (decision?.status === 'approved')
        throw stateConflict('Resume or cancel the approved browser request before taking over');
      const after = await callBrowserRunner(run, control, AbortSignal.timeout(3_000));
      if ('error' in after) checkRunnerError(after);
      if (decision?.status === 'pending')
        await recordDecision(
          client,
          run,
          { requestId: decision.approval_id, digest: decision.presentation_hash },
          'rejected',
        );
      return { view: await projectBrowser(client, run, after) };
    }
    // Begin the socket dispatch under the live Run/account/Bot guard, then
    // release the locks so cancellation can interrupt an in-flight browser.
    return { response: callBrowserRunner(run, control) };
  });
  if ('view' in dispatched) return dispatched.view;
  // A committed claim is never replayed, even when the runner reply is lost.
  // Recheck live authority after that commit; a cancellation may have won.
  const dispatch =
    'privateRelease' in dispatched
      ? await withOwnerTransaction(pool, actor.ownerId, async (client) => {
          const run = await lockBrowserRun(client, actor, runId, true);
          if (!run.live || !(await mayControl(client, run)))
            throw stateConflict('Browser release no longer authorized');
          return dispatchBrowserRelease(client, run, dispatched.privateRelease);
        })
      : dispatched;
  const reply = await dispatch.response;
  if ('error' in reply) checkRunnerError(reply);
  return withOwnerTransaction(pool, actor.ownerId, async (client) => {
    const run = await lockBrowserRun(client, actor, runId);
    return projectBrowser(client, run, (await mayControl(client, run)) ? reply : undefined);
  });
}
