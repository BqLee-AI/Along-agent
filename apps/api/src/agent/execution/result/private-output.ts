import type { PoolClient } from 'pg';
import type { ThreadEvent } from '@along/stream-protocol';
import { stagePrivateDisclosure } from '../../../features/conversations/public.js';
import {
  assertAccountMemoryScopeForRun,
  hasAccountMemoryForRun,
} from '../../../features/memory/public.js';
import { requireCurrentFeishuBotAuthority } from '../../tools/invocations/accepted-result.js';
import type { RunContext } from '../contracts.js';
import { lockRunBotScope } from '../../../features/bots/public.js';
import { readRunSkillScope } from '../../tools/skill-scope.js';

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
    return { privateOutput: true, memory: null };
  }
  const memory = context.authorizationRevision
    ? await assertAccountMemoryScopeForRun(client, context)
    : null;
  // A model can quote the loaded body without citing its receipt. Recheck
  // active skills through the same transaction that accepts the answer.
  if (context.executionProfile === 'compact-memory/skills/1')
    await readRunSkillScope(client, context, await lockRunBotScope(client, context));
  // The terminal receipt needs the verified disclosure scope, not a second
  // memory read (nor an inference from whether the run's output is private).
  return { privateOutput: memory !== null, memory };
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
