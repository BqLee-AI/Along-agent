import type { PoolClient } from 'pg';
import { ApplicationError } from '../../platform/errors.js';
import { isBillingEnabled, resolveEffectiveEntitlements } from '../entitlements/public.js';
import { backgroundPauseGate, isBackgroundOpportunitySkipped } from '../oversight/public.js';
import type { StandingAuthority } from './authority.js';
import { countStandingTasks, type Task, type Run } from './store.js';

export interface BackgroundPauseGate {
  isBackgroundPaused(client: Pick<PoolClient, 'query'>, ownerId: string): Promise<boolean>;
  isOpportunitySkipped?(
    client: Pick<PoolClient, 'query'>,
    ownerId: string,
    at: Date,
  ): Promise<boolean>;
}

export const standingPauseGate: BackgroundPauseGate = {
  isBackgroundPaused: backgroundPauseGate.isBackgroundPaused,
  isOpportunitySkipped: isBackgroundOpportunitySkipped,
};

export class StandingBlock extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

export async function requireBackground(
  client: PoolClient,
  task: Task,
  activeOwner: boolean,
  gate: BackgroundPauseGate,
  run?: Run,
  opportunityAt = run?.slot_at ?? run?.created_at,
) {
  if (!activeOwner) throw new StandingBlock('owner_unavailable');
  if (task.status !== 'active')
    throw new StandingBlock(task.status === 'stopped' ? 'stopped' : 'task_paused');
  if (run && task.generation !== run.generation) throw new StandingBlock('delegation_changed');
  const paused =
    opportunityAt && gate.isOpportunitySkipped
      ? await gate.isOpportunitySkipped(client, task.owner_id, opportunityAt)
      : await gate.isBackgroundPaused(client, task.owner_id);
  if (paused) throw new StandingBlock('background_paused');
  if (isBillingEnabled()) {
    const { limits } = await resolveEffectiveEntitlements(client, task.owner_id);
    if (!limits.standingTasksEnabled) throw new StandingBlock('plan_feature_disabled');
    // Do not choose or silently disable user tasks on a downgrade. The owner
    // can pause/stop tasks until the active count fits the new plan.
    if (
      limits.maxStandingTasks !== null &&
      (await countStandingTasks(client, task.owner_id)) > limits.maxStandingTasks
    )
      throw new StandingBlock('plan_quota_exceeded');
  }
}

export async function requireAuthority(
  client: PoolClient,
  task: Task,
  authority: StandingAuthority,
) {
  try {
    await authority.assertLocal(client, task.owner_id, task.authority);
  } catch (error) {
    if (isAuthorityDenied(error)) throw new StandingBlock('authority_changed');
    throw error;
  }
}

export function isAuthorityDenied(error: unknown) {
  return error instanceof ApplicationError && ['FORBIDDEN', 'NOT_FOUND'].includes(error.errorCode);
}

export function reportFailure(stage: string, error: unknown) {
  console.warn('standing task operation failed', {
    stage,
    kind:
      error instanceof ApplicationError
        ? error.errorCode
        : error instanceof Error
          ? error.name
          : 'UNKNOWN',
  });
}
