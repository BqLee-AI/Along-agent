import { randomUUID } from 'node:crypto';
import { withSystemClient } from '../../db/transaction.js';
import { runWithDbOwner } from '../../db/rls-context.js';
import { TrustedExecutionContextSchema } from '@along/contracts';
import { executeRuntimeCompact } from '../compact/runtime-compact.js';
import { buildHarnessStart, contextOf } from '../runtime/context.js';
import type { ConversationDeps, RunContext } from '../execution/contracts.js';
import type { RunOwnership } from '../execution/driver/ownership.js';
import { botScopeAllows, lockPersonalBot } from '../../features/bots/public.js';
import {
  freezeSingleMessageR3Context,
  requireOwnerRunCapacity,
  requirePool,
  type FollowupRunScope,
  type RunRow,
} from '../../features/conversations/public.js';
import { lockDueFollowup } from '../../features/followups/public.js';
import { isActiveOwner } from '../../features/identity/public.js';
import { lockOwner, resolveSelection } from '../../features/model-providers/public.js';
import { isBackgroundOpportunitySkipped } from '../../features/oversight/public.js';
import { utcSecondIso } from '../../features/time/public.js';
import {
  isWorkspaceReadablePath,
  validateWorkspaceGrant,
  WorkspaceDeniedError,
} from '../../features/workspaces/public.js';
import { ApplicationError, isUuid } from '../../platform/errors.js';
import { findBlockingRun, findDueEvent, handOffEvent, rejectEvent } from './event-inbox.js';
import { initializeRun, policyForSelectedModel } from './initialize-run.js';

export type DueFollowupAdmission =
  | { kind: 'admitted'; runId: string }
  | { kind: 'handed_off'; runId: string }
  | { kind: 'pending' | 'rejected' | 'missing' };

type AdmissionDecision = DueFollowupAdmission | { kind: 'start'; context: RunContext };

/** Only the transaction that commits a new handoff is allowed to start its Run. */
export async function admitDueFollowup(
  deps: ConversationDeps,
  eventId: string,
): Promise<DueFollowupAdmission> {
  if (!isUuid(eventId)) return { kind: 'missing' };
  const pool = requirePool(deps);
  const observed = await withSystemClient(pool, (client) => findDueEvent(client, eventId));
  if (!observed) return { kind: 'missing' };
  if (observed.run_id) return { kind: 'handed_off', runId: observed.run_id };
  if (observed.rejected_at) return { kind: 'rejected' };
  if (observed.read_only) return { kind: 'rejected' };
  const { harness, runDriver } = deps;
  if (!harness || !runDriver || !deps.modelTransport) return { kind: 'pending' };

  const runId = randomUUID();
  let ownership: RunOwnership;
  try {
    ownership = await runWithDbOwner(observed.owner_id, () => runDriver.acquire(runId));
  } catch (error) {
    if (error instanceof ApplicationError && error.errorCode === 'STATE_CONFLICT')
      return { kind: 'pending' };
    throw error;
  }

  let started = false;
  try {
    const decision = await ownership.transaction<AdmissionDecision>(async (client) => {
      await ownership.assert(client, runId);
      const { owner_id: ownerId, conversation_id: conversationId } = observed;
      const activeOwner = await isActiveOwner(client, ownerId, { lock: 'share' });
      await lockOwner(client, ownerId);
      // Match chat's Bot-before-conversation lock order. A non-key update lock
      // remains compatible with the scheduler's conversation FK insert.
      const current = (
        await client.query<{ bot_id: string }>(
          'SELECT bot_id FROM conversations WHERE id=$1 AND owner_id=$2',
          [conversationId, ownerId],
        )
      ).rows[0];
      const bot =
        current && activeOwner ? await lockPersonalBot(client, ownerId, current.bot_id) : null;
      const conversation = (
        await client.query<{ bot_id: string; status: string }>(
          'SELECT bot_id,status FROM conversations WHERE id=$1 AND owner_id=$2 FOR NO KEY UPDATE',
          [conversationId, ownerId],
        )
      ).rows[0];
      const event = await findDueEvent(client, eventId, true);
      if (!event) return { kind: 'missing' };
      if (event.run_id) return { kind: 'handed_off', runId: event.run_id };
      if (event.rejected_at) return { kind: 'rejected' };
      if (event.read_only) return { kind: 'rejected' };
      const reject = async (reason: string): Promise<AdmissionDecision> => {
        await rejectEvent(client, eventId, reason);
        return { kind: 'rejected' };
      };
      if (!activeOwner) return reject('owner_revoked');
      if (!conversation || conversation.status !== 'open') return reject('conversation_closed');
      if (
        event.owner_id !== ownerId ||
        event.conversation_id !== conversationId ||
        !isUuid(event.source_key)
      )
        return reject('invalid_event_binding');
      const binding = {
        ownerId,
        conversationId,
        followupId: event.source_key,
        payloadHash: event.payload_hash,
      };
      const target = await lockDueFollowup(client, binding);
      if (target.kind === 'rejected') return reject(target.reason);
      if (await isBackgroundOpportunitySkipped(client, ownerId, target.dueAt))
        return reject('background_paused');
      if (
        !bot ||
        bot.id !== conversation.bot_id ||
        bot.id !== target.botId ||
        !botScopeAllows(bot.config, 'workspace_read', target.workspaceId)
      )
        return reject('bot_scope_revoked');

      const source = (
        await client.query<Pick<RunRow, 'frozen_context' | 'tools_allowlist'>>(
          `SELECT r.frozen_context,r.tools_allowlist FROM agent_runs r
         JOIN messages m ON m.id=r.input_message_id AND m.owner_id=r.owner_id
          AND m.conversation_id=r.conversation_id AND m.role='user' AND m.source_run_id IS NULL
         WHERE r.id=$1 AND r.owner_id=$2 AND r.conversation_id=$3 AND m.id=$4
          AND r.execution='harness'`,
          [target.sourceRunId, ownerId, conversationId, target.inputMessageId],
        )
      ).rows[0];
      const sourceFrozen = source?.frozen_context;
      const originalGrant = sourceFrozen?.workspaceGrants?.find(
        (grant) => grant.workspace_id === target.workspaceId,
      );
      const { workspace_id, owner_id, registration_digest, root_identity } = target.workspaceGrant;
      if (
        !sourceFrozen ||
        sourceFrozen.authorization_revision !== 'delegation/1' ||
        sourceFrozen.followup ||
        sourceFrozen.personalBot?.id !== bot.id ||
        !source?.tools_allowlist.includes('workspace_read') ||
        workspace_id !== target.workspaceId ||
        owner_id !== ownerId ||
        !originalGrant ||
        originalGrant.owner_id !== owner_id ||
        originalGrant.registration_digest !== registration_digest ||
        originalGrant.root_identity !== root_identity
      )
        return reject('invalid_source_authority');

      const grant = { workspace_id, owner_id, registration_digest, root_identity };
      let label: string;
      try {
        if (!isWorkspaceReadablePath(ownerId, grant, target.path))
          return reject('document_scope_revoked');
        label = validateWorkspaceGrant(ownerId, grant).label;
      } catch (error) {
        if (error instanceof WorkspaceDeniedError) return reject('document_scope_revoked');
        throw error;
      }
      if (await findBlockingRun(client, ownerId, conversationId, 'delegated'))
        return { kind: 'pending' };
      await requireOwnerRunCapacity(client, ownerId);

      let selected;
      try {
        selected = await resolveSelection(client, ownerId, bot.config.model_selection);
      } catch (error) {
        if (
          error instanceof ApplicationError &&
          ['STATE_CONFLICT', 'FORBIDDEN', 'NOT_FOUND'].includes(error.errorCode)
        )
          return reject('model_unavailable');
        throw error;
      }
      const now = (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!
        .now;
      const receivedAtUtc = utcSecondIso(now);
      const attemptId = randomUUID();
      const followup: FollowupRunScope = {
        eventId,
        followupId: event.source_key,
        workspaceId: target.workspaceId,
        path: target.path,
        condition: target.condition,
      };
      const trustedExecutionContext = TrustedExecutionContextSchema.parse({
        version: 1,
        authorization_revision: 'delegation/1',
        execution_lifecycle: 'server-owned',
        input_message_id: target.inputMessageId,
        received_at_utc: receivedAtUtc,
        request_anchor_utc: receivedAtUtc,
        continuation: null,
        timezone: null,
        time_capabilities: { elapsed_revision: null, wall_rules: null },
        workspaces: [{ workspace_id, label, readable_paths: [target.path], writable_paths: [] }],
      });
      const allowlist = ['workspace_read'];
      const frozenContext = {
        followup,
        personalBot: { id: bot.id, revision: bot.revision, role: '', instructions: '' },
        receivedAtUtc,
        anchorReceivedAtUtc: receivedAtUtc,
        confirmedTimezone: null,
        foldChoice: 'none',
        rulesetId: deps.timeContext.ruleset_id,
        tzdbVersion: deps.timeContext.tzdb_version,
        aliasVersion: null,
        workspaceGrants: [grant],
        authorization_revision: 'delegation/1',
        execution_lifecycle: 'server-owned',
        execution_profile: 'compact-memory/1',
        trustedExecutionContext,
      } satisfies NonNullable<RunRow['frozen_context']>;
      // Retain the inbox and plan locks while staging the Run. A late handoff
      // must discard every staged write but still record why it was rejected.
      await client.query('SAVEPOINT stage_followup_run');
      await initializeRun(
        client,
        {
          runId,
          ownerId,
          conversationId,
          mode: 'chat',
          maxIterations: harness.maxIterations,
          maxTokens: harness.maxTokens,
          execution: 'harness',
          allowlist,
          frozenContext,
          inputMessageId: target.inputMessageId,
        },
        {
          attemptId,
          leaseToken: ownership.token,
          selected,
          modelContextPolicy: policyForSelectedModel(harness.contextPolicy, selected),
        },
      );
      await freezeSingleMessageR3Context(client, {
        ownerId,
        conversationId,
        runId,
        userMessageId: target.inputMessageId,
      });
      const context = await contextOf(
        client,
        deps,
        {
          id: runId,
          owner_id: ownerId,
          conversation_id: conversationId,
          status: 'running',
          execution: 'harness',
          tools_allowlist: allowlist,
          budget_max_iterations: harness.maxIterations,
          budget_max_tokens: harness.maxTokens,
          frozen_context: frozenContext,
          input_message_id: target.inputMessageId,
          goal_result: null,
          waiting_checkpoint_id: null,
          waiting_invocation_id: null,
          waiting_approval_id: null,
        },
        attemptId,
        eventId,
      );
      context.ownership = ownership;
      buildHarnessStart(context, null, [], null);
      const finalEligibility = await lockDueFollowup(client, binding);
      if (finalEligibility.kind === 'rejected') {
        await client.query('ROLLBACK TO SAVEPOINT stage_followup_run');
        return reject(finalEligibility.reason);
      }
      await handOffEvent(client, eventId, runId);
      return { kind: 'start', context };
    });
    if (decision.kind !== 'start') return decision;
    runDriver.start(deps, decision.context, executeRuntimeCompact);
    started = true;
    return { kind: 'admitted', runId };
  } finally {
    // Only wake local schedulers when releasing an unstarted admission slot if another
    // caller actually hit capacity; prevents infinite self-wake on repeated admission errors.
    if (!started) await runDriver.release(ownership, { notifyOnlyIfCapacityBlocked: true });
  }
}
