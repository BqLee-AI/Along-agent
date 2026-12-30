import type { PoolClient } from 'pg';
import type { ThreadEvent } from '@along/stream-protocol';
import {
  readRunPrivateSourceFacts,
  stagePrivateDisclosure,
  type DisclosureSource,
} from '../../../features/conversations/public.js';
import { assertAccountMemoryScopeForRun } from '../../../features/memory/public.js';
import { requireCurrentFeishuBotAuthority } from '../../tools/invocations/accepted-result.js';
import type { RunContext } from '../contracts.js';
import { forbidden } from '../../../platform/errors.js';
import { isActiveOwner } from '../../../features/identity/public.js';
import { lockOwner } from '../../../features/model-providers/public.js';
import { lockRunBotScope } from '../../../features/bots/public.js';
import { readRunSkillScope } from '../../tools/skill-scope.js';

export async function hasPrivateOutput(
  client: PoolClient,
  { ownerId, conversationId, runId }: Pick<RunContext, 'ownerId' | 'conversationId' | 'runId'>,
): Promise<boolean> {
  const { feishuTool, emailRead, accountMemory } = await readRunPrivateSourceFacts(
    client,
    ownerId,
    runId,
    conversationId,
  );
  return feishuTool || emailRead || accountMemory;
}

/** A generated answer can quote its private sources even if it contains no citation. */
export async function authorizePrivateOutput(client: PoolClient, context: RunContext) {
  const sources = await readRunPrivateSourceFacts(
    client,
    context.ownerId,
    context.runId,
    context.conversationId,
  );
  if (context.feishuDocx && sources.feishuTool) {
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
  const { feishuTool, emailRead, accountMemory } = sources;
  const privateOutput = feishuTool || emailRead || memory !== null;
  let disclosureSource: DisclosureSource | null = null;
  if (privateOutput) {
    const feishu = feishuTool || Boolean(context.feishuDocx);
    disclosureSource =
      Number(feishu) + Number(emailRead) + Number(accountMemory) > 1
        ? 'multi_source'
        : feishu
          ? 'feishu_docx'
          : emailRead
            ? 'email_read'
            : 'account_memory';
  }
  // Frozen classification determines history visibility; verified memory
  // scope governs acceptance and the terminal copy notice separately.
  return {
    privateOutput,
    disclosureSource,
    memory,
    excludeAssistantFromHistory: feishuTool || emailRead || accountMemory,
  };
}

/** Stage the event under the same attempt fence as authorization; delivery rechecks separately. */
export async function stageAttemptOutput(
  client: PoolClient,
  disclosureSource: DisclosureSource | null,
  event: ThreadEvent,
) {
  if (disclosureSource !== null) await stagePrivateDisclosure(client, event, disclosureSource);
  return { event, privateOutput: disclosureSource !== null };
}
