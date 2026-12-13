import type { PoolClient } from 'pg';
import { ApplicationError } from '../../platform/errors.js';
import type { StandingAuthority } from './authority.js';
import type { Task, Run } from './store.js';

export interface BackgroundPauseGate {
  isBackgroundPaused(client: Pick<PoolClient, 'query'>, ownerId: string): Promise<boolean>;
}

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
) {
  if (!activeOwner) throw new StandingBlock('owner_unavailable');
  if (task.status !== 'active')
    throw new StandingBlock(task.status === 'stopped' ? 'stopped' : 'task_paused');
  if (run && task.generation !== run.generation) throw new StandingBlock('delegation_changed');
  if (await gate.isBackgroundPaused(client, task.owner_id))
    throw new StandingBlock('background_paused');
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
