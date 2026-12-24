import { createHash } from 'node:crypto';
import { normalize } from '@along/time-core';
import { normalizeTime, type TimeContext } from '../time/public.js';
import type { Pool, PoolClient } from 'pg';
import type { ExternalAction } from '@along/contracts';
import { withOwnerTransaction, withSystemClient } from '../../db/transaction.js';
import { ApplicationError } from '../../platform/errors.js';
import { resolveWorkerConcurrencyBudget, runBounded } from '../../platform/scheduling/fairness.js';
import {
  createExternalActionsBatch,
  type BatchExternalActionItem,
  type ExternalActionConfig,
} from '../approvals/public.js';
import {
  listActiveEmailWriteGrants,
  normalizeEmailAddressIdentity,
  resolveEmailReplyCorrelation,
  type EmailMessageEvidence,
} from '../email-connectors/public.js';
import {
  requestDeferredAccountInference,
  type ModelTransportFactory,
} from '../model-providers/public.js';
import { BackgroundPausedError } from '../oversight/public.js';
import { utcSecondIso } from '../time/public.js';
import type { AuthorityProof, StandingAuthority } from './authority.js';
import { assess, assessmentPrompt, type Material } from './basis.js';
import { saveDraft } from './delivery.js';
import {
  isAuthorityDenied,
  reportFailure,
  requireAuthority,
  requireBackground,
  StandingBlock,
  type BackgroundPauseGate,
} from './guard.js';
import { calculateSlot, type FrozenSlot } from './schedule.js';
import {
  advanceSlot,
  dueTasks,
  finishRun,
  insertRun,
  pendingRuns,
  taskById,
  workerOwner,
  type Address,
  type Clock,
  type FinalStatus,
  type Run,
  type ScheduleFailure,
  type Work,
} from './store.js';

export type WorkerDeps = {
  pool: Pool;
  time: TimeContext;
  clock: Clock;
  gate: BackgroundPauseGate;
  authority: StandingAuthority;
  modelTransport?: ModelTransportFactory;
  externalActionConfig?: ExternalActionConfig;
};

// Keep the missed-slot cutoff short. An admitted, durable run can wait behind
// healthy inference calls without inheriting that cutoff.
const admissionWindowMs = 30_000;
const queuedExecutionMs = 5 * 60_000;
const runtimeLeaseMs = 3 * 60_000;
const maxMaterialBytes = 56 * 1024;
const timeErrors = {
  UNKNOWN_TIMEZONE: true,
  TZDB_UNAVAILABLE: true,
  NONEXISTENT_LOCAL_TIME: true,
  AMBIGUOUS_LOCAL_TIME: true,
};

async function admitSlot(deps: WorkerDeps, address: Address) {
  const { pool, time, clock, gate } = deps;
  await withOwnerTransaction(pool, address.owner_id, async (client) => {
    const active = await workerOwner(client, address.owner_id);
    const task = await taskById(client, address.owner_id, address.id, true);
    const now = await clock(client);
    const slot = task.next_fire_at;
    const recovering =
      active &&
      time.available &&
      task.status === 'active' &&
      !slot &&
      task.schedule_error?.code === 'TZDB_UNAVAILABLE';
    if (!recovering && (!slot || !task.next_slot || slot > now)) return;
    let next: FrozenSlot | null = null;
    let failure: ScheduleFailure | null = null;
    try {
      next = calculateSlot(
        time,
        now,
        task.definition.cadence,
        task.definition.timezone,
        task.definition.fold,
      );
    } catch (error) {
      if (!(error instanceof ApplicationError) || !Object.hasOwn(timeErrors, error.errorCode))
        throw error;
      failure = { code: error.errorCode, message: error.message, details: error.details };
    }
    // Both the slot's durable identity and its successor move in the same transaction.
    await advanceSlot(client, task, next, failure);
    // Recover the next future appointment without replaying any past slots.
    if (!slot || !task.next_slot) return;
    const run = await insertRun(
      client,
      task,
      slot,
      new Date(now.getTime() + queuedExecutionMs),
      now,
    );
    if (!run) return;
    try {
      await requireBackground(client, task, active, gate, run);
      if (slot.getTime() + admissionWindowMs <= now.getTime()) {
        await finishRun(client, run, 'missed', 'slot_expired', now);
        return;
      }
      const frozen = task.next_slot;
      const check =
        time.available &&
        normalize(frozen.wallTime, task.definition.timezone, task.definition.fold, time.ruleset);
      if (
        !check ||
        check.kind !== 'ok' ||
        check.ruleset_id !== frozen.rulesetId ||
        time.tzdb_version !== frozen.tzdbVersion ||
        check.fire_at_utc !== frozen.fireAt
      ) {
        await finishRun(client, run, 'failed', 'schedule_unavailable', now);
      }
    } catch (error) {
      if (!(error instanceof StandingBlock)) throw error;
      await finishRun(client, run, 'blocked', error.reason, now);
    }
  });
}

async function handoff(deps: WorkerDeps, run: Run): Promise<Work | null> {
  return withOwnerTransaction(deps.pool, run.owner_id, async (client) => {
    const { owner_id: owner, id } = run;
    const active = await workerOwner(client, owner);
    const task = await taskById(client, owner, run.standing_task_id, true);
    const now = await deps.clock(client);
    const {
      rows: [state],
    } = await client.query<{ completed: boolean; lease_until: Date | null }>(
      `SELECT EXISTS(SELECT FROM standing_task_results WHERE owner_id=$1 AND run_id=$2) AS completed,
              (SELECT lease_until FROM standing_task_handoffs WHERE owner_id=$1 AND run_id=$2)`,
      [owner, id],
    );
    if (state?.completed) return null;
    if (state?.lease_until) {
      // A previous process may already have made external calls; only record interruption.
      if (state.lease_until <= now)
        await finishRun(client, run, 'interrupted', 'lease_expired', now);
      return null;
    }
    try {
      await requireBackground(client, task, active, deps.gate, run);
      if (run.slot_end <= now) {
        await finishRun(client, run, 'missed', run.slot_at ? 'slot_expired' : 'trial_expired', now);
        return null;
      }
      await requireAuthority(client, task, deps.authority);
    } catch (error) {
      if (!(error instanceof StandingBlock)) throw error;
      await finishRun(client, run, 'blocked', error.reason, now);
      return null;
    }
    // The owner fence serializes handoffs across workers. Let live work settle its
    // shared budget reservation before admitting another run for the same owner.
    const busy = await client.query(
      `SELECT FROM standing_task_handoffs h WHERE h.owner_id=$1 AND h.lease_until>$2
       AND NOT EXISTS (
         SELECT FROM standing_task_results z WHERE (z.owner_id,z.run_id)=(h.owner_id,h.run_id)
       ) LIMIT 1`,
      [owner, now],
    );
    if (busy.rowCount) return null;
    await client.query(
      'INSERT INTO standing_task_handoffs(owner_id,run_id,started_at,lease_until) VALUES($1,$2,$3,$4)',
      [owner, id, now, new Date(now.getTime() + runtimeLeaseMs)],
    );
    return { run, task };
  });
}

async function executionPermit(deps: WorkerDeps, client: PoolClient, work: Work) {
  const { run } = work;
  const active = await workerOwner(client, run.owner_id);
  const task = await taskById(client, run.owner_id, run.standing_task_id, true);
  await requireBackground(client, task, active, deps.gate, run);
  const now = await deps.clock(client);
  const permitted = await client.query(
    `SELECT FROM standing_task_handoffs h WHERE owner_id=$1 AND run_id=$2 AND lease_until>$3
     AND NOT EXISTS(SELECT FROM standing_task_results r WHERE (r.owner_id,r.run_id)=(h.owner_id,h.run_id))`,
    [run.owner_id, run.id, now],
  );
  if (!permitted.rowCount) throw new StandingBlock('lease_expired');
  return now;
}

const emailFailureReason: Readonly<Record<string, string>> = {
  authentication: 'email_auth_failed',
  timeout: 'email_timeout',
  tls: 'email_tls_failed',
  folder_unavailable: 'email_folder_unavailable',
  connection: 'email_connection_failed',
  blocked_address: 'email_blocked_address',
  protocol: 'email_protocol_error',
};

function typedFailureReason(stage: string, error: unknown): string {
  if (
    error instanceof ApplicationError &&
    error.details &&
    typeof error.details === 'object' &&
    'emailFailure' in error.details &&
    typeof error.details.emailFailure === 'string' &&
    Object.hasOwn(emailFailureReason, error.details.emailFailure)
  ) {
    return emailFailureReason[error.details.emailFailure]!;
  }
  return `${stage}_failed`;
}

async function execute(deps: WorkerDeps, work: Work) {
  const { pool, authority } = deps;
  const { run, task } = work;
  const owner = run.owner_id;
  let stage = 'model_admission';
  let input:
    | {
        material: Material[];
        proof: AuthorityProof;
        emailMessageSegments?: Array<Array<{ uid: number; text: string }>>;
      }
    | undefined;
  async function afterLocal(client: PoolClient) {
    const now = await executionPermit(deps, client, work);
    if (input) await authority.verifyLocal(client, owner, task.authority, input.proof);
    else await requireAuthority(client, task, authority);
    return now;
  }
  async function guardLiveRead() {
    await withOwnerTransaction(pool, owner, afterLocal);
  }
  try {
    const answer = await requestDeferredAccountInference(
      pool,
      {
        ownerId: owner,
        binding: task.definition.destination,
        purpose: 'service',
        featureSource: 'standing_task',
        system: assessmentPrompt,
        maxMaterialBytes,
        async prepare() {
          stage = 'read_sources';
          input = await authority.read(owner, task.authority, guardLiveRead);
          await authority.verifyLive(owner, task.authority, input.proof, guardLiveRead);
          stage = 'model';
          const policy = task.definition.actionProposalPolicy;
          return JSON.stringify({
            scope: task.definition.scope,
            output: task.definition.output,
            material: input.material,
            // Only expose action schema when the owner explicitly enabled actionProposalPolicy (P1-04).
            ...(policy?.enabled
              ? {
                  action_proposal_policy: {
                    enabled: true,
                    allowed_actions: policy.allowedActions,
                    schemas: {
                      ...(policy.allowedActions.includes('email_send')
                        ? {
                            email_send:
                              '{"kind":"email_send","reply_mode":"standalone|single|thread","source":0,"quote":"原文连续引文","message_uid":123,"to":["a@b.com"],"subject":"...","body":"..."}',
                          }
                        : {}),
                      ...(policy.allowedActions.includes('feishu_calendar_upsert')
                        ? {
                            feishu_calendar_upsert:
                              '{"kind":"feishu_calendar_upsert","mode":"create","source":0,"quote":"原文连续引文","calendar_id":"primary","title":"...","description":"","start_raw_time_text":"...","end_raw_time_text":"...","participants":[],"invitation_effect":"none"}',
                          }
                        : {}),
                    },
                  },
                }
              : {}),
          });
        },
        async authorize(client) {
          await afterLocal(client);
        },
      },
      deps.modelTransport,
    );
    stage = 'accept_result';
    if (!input) throw new Error('standing task model ran without source evidence');
    const { material, proof } = input;
    const policy = task.definition.actionProposalPolicy;
    const allowedActions = policy?.enabled ? policy.allowedActions : [];
    const outcome = assess(answer, material, { allowedActions });
    await authority.verifyLive(owner, task.authority, proof, guardLiveRead);

    // Build exact per-material source mapping matching authority.ts append order:
    // [office[0..n], email[0..m], memory[0..k]].
    const emailProofs = proof.email ?? [];
    const emailSegmentsByIdx = input?.emailMessageSegments ?? [];
    const officeCount = proof.office.length;
    const derivedEmailGrants = emailProofs.map((p) => ({
      connection_id: p.connectionId,
      connection_grant_revision: p.connectionGrantRevision,
      folder_id: p.id,
      folder_grant_revision: p.folderGrantRevision,
      folder_name: p.folderName,
      uid_validity: p.uidValidity,
    }));
    const resolveMaterialSource = (sourceIndex: number) => {
      if (sourceIndex < officeCount) {
        const off = task.authority.office[sourceIndex];
        return off ? { kind: 'office' as const, id: off.id } : null;
      }
      const emailIdx = sourceIndex - officeCount;
      if (emailIdx >= 0 && emailIdx < emailProofs.length) {
        const ep = emailProofs[emailIdx]!;
        const segments = emailSegmentsByIdx[emailIdx] ?? [];
        return { kind: 'email' as const, id: ep.id, proof: ep, segments };
      }
      const mem = task.authority.memory[sourceIndex - officeCount - emailProofs.length];
      return mem ? { kind: 'memory' as const, id: mem.id } : null;
    };

    // Resolve frozen SMTP sender address strictly from `email_write_grants` (P1-04).
    const frozenEmailSender =
      policy?.enabled &&
      policy.allowedActions.includes('email_send') &&
      policy.emailWriteConnectionId &&
      policy.emailWriteGrantRevision
        ? await withOwnerTransaction(pool, owner, async (client) => {
            const grants = await listActiveEmailWriteGrants(client, owner);
            const matched = grants.find(
              (g) =>
                g.connectionId.toLowerCase() === policy.emailWriteConnectionId!.toLowerCase() &&
                g.grantRevision.toLowerCase() === policy.emailWriteGrantRevision!.toLowerCase(),
            );
            return matched ? normalizeEmailAddressIdentity(matched.senderAddress) : null;
          })
        : null;

    const batchItems: BatchExternalActionItem[] = [];
    if (policy?.enabled && outcome.actionProposals.length > 0) {
      for (let ordinal = 0; ordinal < outcome.actionProposals.length; ordinal++) {
        const proposal = outcome.actionProposals[ordinal]!;
        const sourceInfo = resolveMaterialSource(proposal.source);
        const quoteHash = createHash('sha256').update(proposal.quote).digest('hex');
        if (proposal.kind === 'email_send') {
          if (
            !policy.emailWriteConnectionId ||
            !policy.emailWriteGrantRevision ||
            !frozenEmailSender
          ) {
            throw new ApplicationError(403, 'FORBIDDEN', '常事缺少绑定的有效 SMTP 写授权。');
          }
          // Any email_send citing an email material with reply_mode='standalone' is downgraded
          // to an item-level identity block right here instead of throwing and aborting the
          // entire standing batch (preserving valid drafts and sibling proposals) (P1-6).
          if (sourceInfo?.kind === 'email' && proposal.reply_mode === 'standalone') {
            batchItems.push({
              kind: 'identity_blocked',
              ordinal,
              action_kind: 'email_send',
              reason: /^(?:re|回复|答复)\s*[:：]/iu.test(proposal.subject.trim())
                ? 'ambiguous_correlation_identity'
                : 'missing_correlation_identity',
            });
            continue;
          }
          let matchedMsg: EmailMessageEvidence | null = null;
          let matchedEmailProof: (typeof emailProofs)[number] | undefined;
          const mustBindEmailEvidence =
            proposal.reply_mode === 'single' || proposal.reply_mode === 'thread';
          if (mustBindEmailEvidence) {
            if (!sourceInfo || sourceInfo.kind !== 'email') {
              batchItems.push({
                kind: 'identity_blocked',
                ordinal,
                action_kind: 'email_send',
                reason: 'missing_correlation_identity',
              });
              continue;
            }
            matchedEmailProof = sourceInfo.proof;
            const folderMessages = matchedEmailProof.messages ?? [];
            const segmentsByUid = new Map(sourceInfo.segments.map((s) => [s.uid, s.text]));
            // If host returned structured per-message segments, match strictly against them.
            // Never fall back to regex-splitting untrusted concatenated text (P0-05).
            if (segmentsByUid.size === 0) {
              batchItems.push({
                kind: 'identity_blocked',
                ordinal,
                action_kind: 'email_send',
                reason: 'missing_correlation_identity',
              });
              continue;
            }
            const quoteMatches = folderMessages.filter((m) => {
              const segText = segmentsByUid.get(m.uid);
              if (!segText || !segText.includes(proposal.quote)) return false;
              if (proposal.message_uid !== undefined && m.uid !== proposal.message_uid)
                return false;
              return true;
            });
            if (quoteMatches.length === 0) {
              batchItems.push({
                kind: 'identity_blocked',
                ordinal,
                action_kind: 'email_send',
                reason: 'missing_correlation_identity',
              });
              continue;
            }
            if (quoteMatches.length > 1) {
              batchItems.push({
                kind: 'identity_blocked',
                ordinal,
                action_kind: 'email_send',
                reason: 'ambiguous_correlation_identity',
              });
              continue;
            }
            matchedMsg = quoteMatches[0]!;
            const corrMode =
              proposal.reply_mode === 'single' || proposal.reply_mode === 'thread'
                ? proposal.reply_mode
                : 'single';
            const corr = resolveEmailReplyCorrelation(matchedMsg, corrMode);
            if (corr.kind === 'blocked') {
              batchItems.push({
                kind: 'identity_blocked',
                ordinal,
                action_kind: 'email_send',
                reason: corr.reason,
              });
              continue;
            }
          }
          const action: ExternalAction = {
            kind: 'email_send',
            sender: frozenEmailSender,
            envelope_recipients: [...new Set([...proposal.to, ...proposal.cc, ...proposal.bcc])],
            to: proposal.to,
            cc: proposal.cc,
            bcc: proposal.bcc,
            subject: proposal.subject,
            body: proposal.body,
          };
          batchItems.push({
            kind: 'proposal',
            ordinal,
            input: {
              source: { kind: 'standing', run_id: run.id, ordinal },
              target_connection_id: policy.emailWriteConnectionId,
              target_grant_revision: policy.emailWriteGrantRevision,
              action,
              expires_at: new Date(Date.now() + 24 * 60 * 60_000),
              source_claim: {
                kind: 'standing',
                standing_task_id: task.id,
                standing_task_revision: task.revision,
                standing_run_id: run.id,
                ...(proposal.matter_key ? { matter_key: proposal.matter_key } : {}),
                ...(sourceInfo ? { source_kind: sourceInfo.kind, source_id: sourceInfo.id } : {}),
                source_quote_sha256: quoteHash,
                reply_mode: proposal.reply_mode,
                email_source:
                  matchedMsg && matchedEmailProof
                    ? {
                        connection_id: matchedMsg.connectionId,
                        connection_grant_revision: matchedEmailProof.connectionGrantRevision,
                        folder_id: matchedMsg.folderId,
                        folder_grant_revision: matchedEmailProof.folderGrantRevision,
                        folder_name: matchedMsg.folderName,
                        uid_validity: matchedMsg.uidValidity,
                        uid: matchedMsg.uid,
                        email_address_normalized: matchedMsg.emailAddressNormalized,
                        message_id: matchedMsg.messageId,
                        in_reply_to: [...matchedMsg.inReplyTo],
                        references: [...matchedMsg.references],
                        header_status: matchedMsg.headerStatus,
                      }
                    : null,
                ...(derivedEmailGrants.length > 0
                  ? { derived_email_grants: derivedEmailGrants }
                  : {}),
              },
            },
          });
        } else if (proposal.kind === 'feishu_calendar_upsert') {
          if (!policy.calendarWriteConnectionId || !policy.calendarWriteGrantRevision) {
            throw new ApplicationError(403, 'FORBIDDEN', '常事缺少绑定的飞书日历写授权。');
          }
          if (!deps.time.available) {
            throw new ApplicationError(503, 'NOT_READY', '时区规则暂不可用，无法归一化日程时间。');
          }
          const tz = proposal.timezone_hint ?? task.definition.timezone;
          const anchor = utcSecondIso(run.created_at);
          const resolveBound = (raw: string) => {
            const result = normalizeTime(deps.time, {
              raw_text: raw,
              anchorReceivedAtUtc: anchor,
              receivedAtUtc: anchor,
              confirmedTimezone: tz,
              foldChoice: task.definition.fold,
            });
            if (result.kind !== 'ok') {
              throw new ApplicationError(
                422,
                'VALIDATION_ERROR',
                '常事日程提案时间无效或无法归一。',
              );
            }
            return {
              wall_time: result.wall_time,
              timezone_id: result.timezone_id,
              utc: result.normalized.fire_at_utc,
              display: `${result.wall_time} (${result.timezone_id})`,
            };
          };
          const start = resolveBound(proposal.start_raw_time_text);
          const end = resolveBound(proposal.end_raw_time_text);
          if (Date.parse(end.utc) <= Date.parse(start.utc)) {
            throw new ApplicationError(422, 'VALIDATION_ERROR', '日程结束时间必须晚于开始时间。');
          }
          const action: ExternalAction = {
            kind: 'feishu_calendar_upsert',
            mode: 'create',
            calendar_id: proposal.calendar_id,
            event_id: null,
            base_version: null,
            title: proposal.title,
            description: proposal.description,
            start,
            end,
            participants: [],
            invitation_effect: proposal.invitation_effect,
          };
          batchItems.push({
            kind: 'proposal',
            ordinal,
            input: {
              source: { kind: 'standing', run_id: run.id, ordinal },
              target_connection_id: policy.calendarWriteConnectionId,
              target_grant_revision: policy.calendarWriteGrantRevision,
              action,
              expires_at: new Date(Date.now() + 24 * 60 * 60_000),
              source_claim: {
                kind: 'standing',
                standing_task_id: task.id,
                standing_task_revision: task.revision,
                standing_run_id: run.id,
                ...(proposal.matter_key ? { matter_key: proposal.matter_key } : {}),
                ...(sourceInfo ? { source_kind: sourceInfo.kind, source_id: sourceInfo.id } : {}),
                source_quote_sha256: quoteHash,
                ...(derivedEmailGrants.length > 0
                  ? { derived_email_grants: derivedEmailGrants }
                  : {}),
              },
            },
          });
        }
      }
    }
    await withOwnerTransaction(pool, owner, async (client) => {
      const now = await afterLocal(client);
      const {
        rows: [previous],
      } = await client.query<{ basis: Buffer }>(
        `SELECT z.basis FROM standing_task_results z JOIN standing_task_runs r ON (r.owner_id,r.id)=(z.owner_id,z.run_id)
         WHERE r.owner_id=$1 AND r.standing_task_id=$2 AND r.revision=$3 AND z.basis IS NOT NULL
          ORDER BY z.recorded_at DESC,r.id DESC LIMIT 1`,
        [owner, task.id, task.revision],
      );
      const deliver =
        !task.deliver_only_on_change ||
        (previous ? !previous.basis.equals(outcome.basis) : outcome.actionable);
      let blockedItems: Awaited<ReturnType<typeof createExternalActionsBatch>>['blocked'] = [];
      if (batchItems.length > 0) {
        if (!deps.externalActionConfig) {
          throw new ApplicationError(503, 'NOT_READY', '外部行动审批服务暂不可用。');
        }
        const batchResult = await createExternalActionsBatch(
          client,
          deps.externalActionConfig,
          owner,
          batchItems,
        );
        blockedItems = batchResult.blocked;
      }
      if (deliver) {
        await finishRun(client, run, 'draft', null, now, outcome.basis);
        await saveDraft(pool, client, task, run, proof, outcome.draft, deps.time, now);
      } else if (blockedItems.length > 0) {
        await finishRun(client, run, 'blocked', 'action_correlation_blocked', now);
      } else {
        await finishRun(client, run, 'silent', null, now, outcome.basis);
      }
      for (const block of blockedItems) {
        await client.query(
          `INSERT INTO standing_task_action_blocks(
             owner_id, run_id, source_action_ordinal, action_kind,
             action_correlation_key, blocked_by_approval_id, reason, recorded_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            owner,
            run.id,
            block.ordinal,
            block.action_kind,
            block.action_correlation_key,
            block.blocked_by_approval_id,
            block.reason,
            now,
          ],
        );
      }
    });
  } catch (error) {
    const block =
      error instanceof StandingBlock
        ? error.reason
        : error instanceof BackgroundPausedError
          ? 'background_paused'
          : isAuthorityDenied(error)
            ? 'authority_changed'
            : null;
    const budget = error instanceof ApplicationError && error.errorCode === 'BUDGET_EXCEEDED';
    const status: FinalStatus =
      block === 'lease_expired' ? 'interrupted' : block ? 'blocked' : budget ? 'budget' : 'failed';
    if (status === 'failed') reportFailure(stage, error);
    await withOwnerTransaction(pool, owner, async (client) => {
      await workerOwner(client, owner);
      await finishRun(
        client,
        run,
        status,
        block ?? (budget ? 'budget_exhausted' : typedFailureReason(stage, error)),
        await deps.clock(client),
      );
    });
  }
}

export async function admitStandingSlots(deps: WorkerDeps) {
  for (const address of await dueTasks(
    deps.pool,
    await withSystemClient(deps.pool, deps.clock),
    deps.time.available,
  )) {
    try {
      await admitSlot(deps, address);
    } catch (error) {
      reportFailure('admit_slot', error);
    }
  }
}

export async function runStandingTasksTick(deps: WorkerDeps) {
  const { pool, clock } = deps;
  const runs = await pendingRuns(pool, await withSystemClient(pool, clock));
  const byOwner = new Map<string, Run[]>();
  for (const run of runs) {
    const queue = byOwner.get(run.owner_id);
    if (queue) queue.push(run);
    else byOwner.set(run.owner_id, [run]);
  }
  const failures: unknown[] = [];
  // Each worker takes another owner as soon as it finishes its own queue.
  // Await them all so shutdown accounts for every durable handoff.
  await runBounded(
    [...byOwner.values()],
    Math.min(4, resolveWorkerConcurrencyBudget(pool.options.max)),
    async (queue) => {
      for (const run of queue) {
        try {
          const work = await handoff(deps, run);
          if (work) await execute(deps, work);
        } catch (error) {
          failures.push(error);
        }
      }
    },
  );
  if (failures.length) throw new AggregateError(failures, 'standing task processing failed');
}
