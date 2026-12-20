import { randomUUID } from 'node:crypto';
import type { ConversationDeps, RunContext, EventWriter } from '../execution/contracts.js';
import type { ViewerAuthKind } from '../../features/identity/public.js';
import { requirePool, lockRun, writeAuthorizedEvent } from '../../features/conversations/public.js';
import { executeAttempt } from '../runtime/execute.js';
import { cancelConversationRun } from './run-actions.js';
import { withOwnerTransaction } from '../../db/transaction.js';
import { runWithDbOwner } from '../../db/rls-context.js';
import { stateConflict } from '../../platform/errors.js';

export async function executeRun(
  deps: ConversationDeps,
  context: RunContext,
  write: EventWriter,
  signal?: AbortSignal,
  viewerSessionId?: string | null,
  viewerExtensionTokenId?: string | null,
  viewerAuthKind?: ViewerAuthKind,
): Promise<void> {
  const pool = requirePool(deps);
  const authorizedWrite: EventWriter = async (event, authority) => {
    if (authority === 'held') return write(event);
    if (write.ready && !(await write.ready())) return false;
    return writeAuthorizedEvent(
      pool,
      context.ownerId,
      write,
      event,
      viewerSessionId,
      viewerExtensionTokenId,
      viewerAuthKind,
    );
  };
  if (write.ready) authorizedWrite.ready = write.ready;
  const execution = await withOwnerTransaction(
    pool,
    context.ownerId,
    async (client) => (await lockRun(client, context, true, false)).run.execution,
  );
  if (execution !== 'harness') throw stateConflict('retired business execution cannot run');
  await runWithDbOwner(context.ownerId, () =>
    executeAttempt(deps, context, authorizedWrite, {
      signal,
      viewerSessionId,
      viewerExtensionTokenId,
      viewerAuthKind,
      onDisconnect: () =>
        cancelConversationRun(
          deps,
          context.ownerId,
          context.conversationId,
          context.runId,
          context.requestId,
          { idempotency_key: randomUUID(), reason: 'client_disconnected' },
        ),
    }),
  );
}
