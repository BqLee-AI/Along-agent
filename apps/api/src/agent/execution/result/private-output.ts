import type { PoolClient } from 'pg';
import type { ThreadEvent } from '@along/stream-protocol';
import { stagePrivateDisclosure } from '../../../features/conversations/public.js';
import {
  assertAccountMemoryForRun,
  hasAccountMemoryForRun,
} from '../../../features/memory/public.js';
import { requireCurrentFeishuBotAuthority } from '../../tools/invocations/accepted-result.js';
import type { RunContext } from '../contracts.js';

export async function hasPrivateOutput(
  client: PoolClient,
  context: Pick<RunContext, 'ownerId' | 'conversationId' | 'runId'>,
): Promise<boolean> {
  const receipt = await client.query(
    `SELECT 1 FROM tool_invocations
      WHERE owner_id=$1 AND conversation_id=$2 AND run_id=$3 AND tool_id='feishu_docx_read'
        AND state='completed' AND outcome_kind='success' LIMIT 1`,
    [context.ownerId, context.conversationId, context.runId],
  );
  return !!receipt.rowCount || (await hasAccountMemoryForRun(client, context));
}

/** A generated answer can quote its private sources even if it contains no citation. */
export async function authorizePrivateOutput(client: PoolClient, context: RunContext) {
  if (context.feishuDocx && (await hasPrivateOutput(client, context))) {
    await requireCurrentFeishuBotAuthority(client, context);
    return true;
  }
  return !!context.authorizationRevision && (await assertAccountMemoryForRun(client, context));
}

/** Stage the event under the same attempt fence as authorization; delivery rechecks separately. */
export async function stageAttemptOutput(
  client: PoolClient,
  context: RunContext,
  privateOutput: boolean,
  event: ThreadEvent,
) {
  if (privateOutput)
    await stagePrivateDisclosure(
      client,
      event,
      context.feishuDocx ? 'feishu_docx' : 'account_memory',
    );
  return { event, privateOutput };
}
