import { z } from 'zod';
import type { Pool, PoolClient } from 'pg';
import { withOwnerTransaction } from '../../../db/transaction.js';
import { notReady, validationError } from '../../../platform/errors.js';
import { loadTimeContext, type TimeContext } from '../../time/public.js';
import { skipRecurringTask } from '../recurring.js';
import {
  cancelTaskWithinTransaction,
  type CancelResult,
  type CancelWithinTxArgs,
} from './primitive.js';
export { cancelTaskWithinTransaction };
export type { CancelResult, CancelWithinTxArgs };

export const CancelBodySchema = z.object({
  reason: z.string().max(2000).optional(),
  idempotency_key: z.string().uuid(),
});
export type CancelBody = z.infer<typeof CancelBodySchema>;
export interface CancelDeps {
  pool: Pool | null;
  timeContext?: TimeContext;
}

export async function cancelReminderWithinTransaction(
  client: PoolClient,
  args: Omit<CancelWithinTxArgs, 'expectedSeriesId'>,
  time?: TimeContext,
): Promise<CancelResult> {
  // Probe without a row lock even on replay; the series path always locks owner before task.
  const {
    rows: [row],
  } = await client.query<{ series_id: string | null }>(
    'SELECT series_id FROM tasks WHERE owner_id=$1 AND id=$2',
    [args.ownerId, args.taskId],
  );
  if (row?.series_id)
    return skipRecurringTask(
      client,
      args,
      row.series_id,
      time ?? loadTimeContext(process.env.TZDB_VERSION),
    );
  return cancelTaskWithinTransaction(client, args);
}

export async function requestCancel(
  deps: CancelDeps,
  ownerId: string,
  taskId: string,
  body: unknown,
): Promise<CancelResult> {
  const parsed = CancelBodySchema.safeParse(body);
  if (!parsed.success) throw validationError('invalid cancel body');
  if (!deps.pool) throw notReady('database unavailable');
  return withOwnerTransaction(deps.pool, ownerId, (client) =>
    cancelReminderWithinTransaction(
      client,
      {
        ownerId,
        taskId,
        reason: parsed.data.reason ?? null,
        idempotencyKey: `cancel:${ownerId}:${taskId}:${parsed.data.idempotency_key}`,
      },
      deps.timeContext,
    ),
  );
}
