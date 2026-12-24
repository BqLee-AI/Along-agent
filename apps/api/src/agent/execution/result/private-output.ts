import type { PoolClient } from 'pg';
import type { ThreadEvent } from '@along/stream-protocol';
import { stagePrivateDisclosure } from '../../../features/conversations/public.js';
import {
  assertAccountMemoryScopeForRun,
  hasAccountMemoryForRun,
} from '../../../features/memory/public.js';
import { requireCurrentFeishuBotAuthority } from '../../tools/invocations/accepted-result.js';
import type { RunContext } from '../contracts.js';
import { forbidden } from '../../../platform/errors.js';
import { isActiveOwner } from '../../../features/identity/public.js';
import { lockOwner } from '../../../features/model-providers/public.js';
import { lockRunBotScope } from '../../../features/bots/public.js';
import { readRunSkillScope } from '../../tools/skill-scope.js';

const EMAIL_PRIVATE_TOOLS = [
  'email_search_read',
  'propose_email_send',
  'propose_feishu_calendar_event',
] as const;

export async function readPrivateOutputSources(
  client: PoolClient,
  context: Pick<RunContext, 'ownerId' | 'conversationId' | 'runId'>,
): Promise<{ feishuDocx: boolean; emailRead: boolean; accountMemory: boolean }> {
  const {
    rows: [flags],
  } = await client.query<{ feishu_docx: boolean; email_read: boolean }>(
    `SELECT
       EXISTS (
         SELECT 1 FROM tool_invocations
         WHERE owner_id=$1 AND conversation_id=$2 AND run_id=$3
           AND tool_id='feishu_docx_read'
           AND state='completed' AND outcome_kind='success'
       ) AS feishu_docx,
       EXISTS (
         SELECT 1 FROM tool_invocations
         WHERE owner_id=$1 AND conversation_id=$2 AND run_id=$3
           AND tool_id = ANY($4::text[])
           AND state='completed' AND outcome_kind='success'
       ) AS email_read`,
    [context.ownerId, context.conversationId, context.runId, [...EMAIL_PRIVATE_TOOLS]],
  );
  const accountMemory = await hasAccountMemoryForRun(client, context);
  return {
    feishuDocx: Boolean(flags?.feishu_docx),
    emailRead: Boolean(flags?.email_read),
    accountMemory,
  };
}

export async function hasPrivateOutput(
  client: PoolClient,
  context: Pick<RunContext, 'ownerId' | 'conversationId' | 'runId'>,
): Promise<boolean> {
  const sources = await readPrivateOutputSources(client, context);
  return sources.feishuDocx || sources.emailRead || sources.accountMemory;
}

/** A generated answer can quote its private sources even if it contains no citation. */
export async function authorizePrivateOutput(client: PoolClient, context: RunContext) {
  const sources = await readPrivateOutputSources(client, context);
  if (context.feishuDocx && sources.feishuDocx) {
    await requireCurrentFeishuBotAuthority(client, context);
  }
  // Acquire users FOR SHARE -> lockOwner BEFORE any memory/Bot/skill lock so
  // Runs without frozen account memory never deadlock against Bot edits.
  if (context.authorizationRevision || context.executionProfile === 'compact-memory/skills/1') {
    if (!(await isActiveOwner(client, context.ownerId, { lock: 'share' })))
      throw forbidden('owner authorization revoked');
    await lockOwner(client, context.ownerId);
  }
  const memory = context.authorizationRevision
    ? await assertAccountMemoryScopeForRun(client, context)
    : null;
  // A model can quote the loaded body without citing its receipt. Recheck
  // active skills through the same transaction that accepts the answer.
  if (context.executionProfile === 'compact-memory/skills/1')
    await readRunSkillScope(client, context, await lockRunBotScope(client, context));
  const privateOutput = sources.feishuDocx || sources.emailRead || memory !== null;
  // The terminal receipt needs the verified disclosure scope, not a second
  // memory read (nor an inference from whether the run's output is private).
  return { privateOutput, memory, sources };
}

/** Stage the event under the same attempt fence as authorization; delivery rechecks separately. */
export async function stageAttemptOutput(
  client: PoolClient,
  context: RunContext,
  privateOutput: boolean,
  event: ThreadEvent,
) {
  if (privateOutput) {
    const sources = await readPrivateOutputSources(client, context);
    const activeKinds = [
      sources.feishuDocx || Boolean(context.feishuDocx) ? 'feishu_docx' : null,
      sources.emailRead ? 'email_read' : null,
      sources.accountMemory ? 'account_memory' : null,
    ].filter((kind): kind is 'feishu_docx' | 'email_read' | 'account_memory' => kind !== null);
    const sourceKind =
      activeKinds.length > 1
        ? 'multi_source'
        : (activeKinds[0] ?? (context.feishuDocx ? 'feishu_docx' : 'account_memory'));
    await stagePrivateDisclosure(client, event, sourceKind);
  }
  return { event, privateOutput };
}
