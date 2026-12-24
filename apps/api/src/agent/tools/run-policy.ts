import { decodeChatMessage } from '@along/contracts';
import type { PoolClient } from 'pg';
import { hasRunExternalToolExposure } from '../../features/conversations/public.js';
import {
  assertAccountMemoryScopeForRun,
  loadMemorySemanticConfig,
  type AccountMemoryRunScope,
} from '../../features/memory/public.js';
import { forbidden } from '../../platform/errors.js';
import { isAccountMemoryAdvice } from '../runtime/memory-tool-scope.js';
import { hasExplicitPositiveReminderDirective } from '../run/admission/allowlist.js';
import type { RunTaint, RunToolPolicyContext, ToolContext } from './contracts.js';
import { isToolId, resolveRunToolPolicy } from './definitions.js';
import { readRunInvocationStates, type RunInvocationState } from './invocations/run-state.js';

export interface ExternalActionDirectives {
  readonly email_send: boolean;
  readonly feishu_calendar_upsert: boolean;
}

export interface RunPolicy {
  readonly context: RunToolPolicyContext;
  readonly states: readonly RunInvocationState[];
  readonly taint: ReadonlySet<RunTaint>;
  readonly memoryDisclosureScope: AccountMemoryRunScope['disclosureScope'] | null;
  readonly hasOfficeEvidence: boolean;
  readonly adviceOnly: boolean;
  readonly reminderRequested: boolean;
  readonly externalActionRequested: boolean;
  readonly externalActionDirectives: ExternalActionDirectives;
  readonly externalToolDefinitionExposed: boolean;
  readonly hasRestrictedEgressSource: boolean;
}

const ACTION_PATTERNS: Record<keyof ExternalActionDirectives, { positive: RegExp; verb: RegExp }> =
  {
    email_send: {
      positive:
        /(?:发邮件|发送邮件|发信|回复邮件|回邮件|回信|拟定邮件|起草邮件|起草回复|邮件草稿|拟回复|send\s+(?:an?\s+)?email|reply\s+to\s+(?:the\s+)?email|draft\s+(?:an?\s+)?(?:email|reply))/iu,
      verb: /(?:发邮件|发送邮件|发信|回复邮件|回邮件|回信|拟定邮件|起草邮件|起草回复|拟回复|send|reply|draft)/iu,
    },
    feishu_calendar_upsert: {
      positive:
        /(?:建日程|创建日程|新建日程|安排日程|加日程|约个日程|拟定日程|起草日程|create\s+(?:a\s+)?calendar\s+event|schedule\s+(?:a\s+)?(?:meeting|event))/iu,
      verb: /(?:建日程|创建日程|新建日程|安排日程|加日程|约个日程|拟定日程|起草日程|create|schedule)/iu,
    },
  };

// Allow short modifiers and recipient phrases ("不要给小王发送邮件") between negation
// and verb, while refusing to cross `的` ("请给不在场的同事起草邮件").
const NEGATION_PREFIX_RE =
  /(?:不要|不用|别|禁止|严禁|勿|请勿|暂不|先不|不准|不能|无需|切勿|不|\b(?:don't|do\s+not|never|not|avoid|without)\b)(?:(?:\s|再|去|帮我|替我|给我|直接|自动){0,2})(?:(?:给|向|对|为)[^，。；！？\n的]{1,16})?\s*$/iu;
const SUMMARY_ONLY_CLAUSE_RE =
  /(?:^(?:只|仅)(?:做|需|要)?总结|(?:总结|概括|梳理)(?:一下|下)?(?:即可|就行)?$)/iu;

function hasExplicitDirectiveForAction(
  text: string,
  action: keyof ExternalActionDirectives,
): boolean {
  const unquoted = text
    .split(/\r?\n/u)
    .filter((line) => !/^\s*>/u.test(line))
    .join('\n')
    .replace(/“[^”\n]*”|「[^」\n]*」|"[^"\n]*"|'[^'\n]*'|`[^`\n]*`/gu, ' ');
  const { positive, verb } = ACTION_PATTERNS[action];
  for (const rawClause of unquoted.split(/[，,。；;！!\n]+/u)) {
    const clause = rawClause.trim();
    if (!clause || SUMMARY_ONLY_CLAUSE_RE.test(clause)) continue;
    const match = positive.exec(clause);
    if (!match) continue;
    if (NEGATION_PREFIX_RE.test(clause.slice(Math.max(0, match.index - 24), match.index))) continue;
    const verbMatch = verb.exec(clause);
    if (
      verbMatch &&
      verbMatch.index <= match.index + match[0].length &&
      NEGATION_PREFIX_RE.test(clause.slice(Math.max(0, verbMatch.index - 24), verbMatch.index))
    ) {
      continue;
    }
    return true;
  }
  return false;
}

const NO_EXTERNAL_DIRECTIVES: ExternalActionDirectives = {
  email_send: false,
  feishu_calendar_upsert: false,
};

/** Pure union of frozen inputs, verified memory, durable definition exposure and the complete Run ledger. */
export function deriveRunTaint(
  context: RunToolPolicyContext &
    Pick<ToolContext, 'r3Context' | 'authorizationRevision' | 'feishuDocx'>,
  states: readonly RunInvocationState[],
  memory: AccountMemoryRunScope | null,
  options?: { externalToolDefinitionExposed?: boolean },
): RunPolicy {
  const taint = new Set<RunTaint>();
  const input = context.r3Context?.input;
  const memoryDisclosureScope = memory?.disclosureScope ?? null;
  const hasOfficeEvidence = memory?.hasOfficeEvidence ?? false;
  const externalToolDefinitionExposed = options?.externalToolDefinitionExposed === true;
  if (externalToolDefinitionExposed) taint.add('external_untrusted');
  let adviceOnly = true;
  let reminderRequested = false;
  let externalActionDirectives: ExternalActionDirectives = NO_EXTERNAL_DIRECTIVES;
  let hasRestrictedEgressSource = Boolean(context.feishuDocx);
  if (input?.type === 'user') {
    if (input.page_context) {
      taint.add('external_untrusted');
      hasRestrictedEgressSource = true;
    }
    const message = decodeChatMessage(input.content);
    if (message?.files_to_analyze_as_data.length) {
      taint.add('external_untrusted');
      taint.add('private_local');
      hasRestrictedEgressSource = true;
    }
    // User-uploaded binary attachments carry both prompt-injection risk (E) and private material (P).
    if (input.attachments?.length) {
      taint.add('external_untrusted');
      taint.add('private_local');
      hasRestrictedEgressSource = true;
    }
    // Reuse the admission boundary to narrow advice Runs. A non-advice request
    // is not a grant; actual goal, destination and approval checks still apply.
    if (context.authorizationRevision === 'delegation/1') {
      const instruction = message?.instruction ?? input.content;
      adviceOnly = !instruction.trim() || isAccountMemoryAdvice(instruction);
      reminderRequested = !adviceOnly && hasExplicitPositiveReminderDirective(instruction);
      externalActionDirectives = adviceOnly
        ? NO_EXTERNAL_DIRECTIVES
        : {
            email_send: hasExplicitDirectiveForAction(instruction, 'email_send'),
            feishu_calendar_upsert: hasExplicitDirectiveForAction(
              instruction,
              'feishu_calendar_upsert',
            ),
          };
    }
  }
  // E+R union for office evidence (never drop P when memory scope is private_readonly).
  if (hasOfficeEvidence) {
    taint.add('revocable_private');
    taint.add('external_untrusted');
  }
  if (memoryDisclosureScope === 'private_readonly') {
    taint.add('private_local');
  }
  for (const row of states) {
    const policy = resolveRunToolPolicy(context, row.tool_id);
    if (!policy) throw forbidden('unknown tool observation source');
    if (row.state !== 'completed' || row.outcome_kind === 'denied') continue;
    for (const source of policy.producesTaint) taint.add(source);
    // Preserve host-frozen sandbox input sources (e.g. directly mounted workspace files -> P)
    // across pause/compact/attempt recovery even when the Run never called workspace_read.
    if (row.sandbox_input_sources) {
      for (const source of row.sandbox_input_sources) taint.add(source);
    }
  }
  const externalActionRequested =
    externalActionDirectives.email_send || externalActionDirectives.feishu_calendar_upsert;
  return {
    context,
    states,
    taint,
    memoryDisclosureScope,
    hasOfficeEvidence,
    adviceOnly,
    reminderRequested,
    externalActionRequested,
    externalActionDirectives,
    externalToolDefinitionExposed,
    hasRestrictedEgressSource,
  };
}

// Attempt → Run → invocation (if any) → memory owner → model/Bot. Load the projection
// once for this locked decision; a new transaction must take its own fresh snapshot.
export async function readRunPolicy(client: PoolClient, context: ToolContext): Promise<RunPolicy> {
  const states = await readRunInvocationStates(client, context);
  const memory = await assertAccountMemoryScopeForRun(client, context);
  const externalToolDefinitionExposed = await hasRunExternalToolExposure(client, context);
  return deriveRunTaint(context, states, memory, { externalToolDefinitionExposed });
}

/** Only narrows permission. Bot grants and argument/target checks remain mandatory. */
export function permitsRunTool(name: string, run: RunPolicy, invocationId?: string): boolean {
  const policy = resolveRunToolPolicy(
    run.context,
    name,
    name !== 'recall_memories' || !!loadMemorySemanticConfig(process.env),
  );
  if (!policy) return false;
  const { taint, memoryDisclosureScope, hasOfficeEvidence, states, hasRestrictedEgressSource } =
    run;
  const revocable = hasOfficeEvidence || taint.has('revocable_private');
  const privateMemory = memoryDisclosureScope === 'private_readonly';
  if (
    (revocable ||
      privateMemory ||
      taint.has('private_local') ||
      (hasRestrictedEgressSource && !isToolId(name))) &&
    policy.freeFormEgress
  )
    return false;
  const writes = policy.policyClass === 'L2' || policy.createsPersistentCopy;
  const isExternalProposal = policy.localDelivery === 'external-proposal';
  // Controlled external action proposals are allowed under E/R/P ONLY when the user's
  // own message explicitly requested THAT specific action kind (never cross-action or on
  // summarize/negated/advice-only Runs — P1-01). Never early-return `true`.
  if (isExternalProposal) {
    if (run.adviceOnly) return false;
    const actionKind =
      name === 'propose_email_send'
        ? 'email_send'
        : name === 'propose_feishu_calendar_event'
          ? 'feishu_calendar_upsert'
          : null;
    if (!actionKind || !run.externalActionDirectives[actionKind]) return false;
  }
  // R forbids even a frozen preview except controlled external action proposals.
  if (writes && revocable && !isExternalProposal) return false;
  if (writes && privateMemory) {
    if (run.adviceOnly || !policy.localDelivery) return false;
    if (policy.localDelivery === 'personal-reminder' && !run.reminderRequested) return false;
  }
  if (
    name === 'create_recurring_reminder' &&
    taint.has('external_untrusted') &&
    !run.reminderRequested
  )
    return false;
  if (
    taint.has('external_untrusted') &&
    policy.policyClass === 'L2' &&
    policy.localDelivery !== 'workspace-create' &&
    policy.localDelivery !== 'personal-reminder'
  )
    return false;
  // Checking an existing slot for dispatch must not consume a second permit.
  return (
    !policy.oncePerRun ||
    !states.some((row) => row.tool_id === name && row.invocation_id !== invocationId)
  );
}

export async function permitsNewInvocation(
  client: PoolClient,
  context: ToolContext,
  name: string,
  invocationId?: string,
): Promise<boolean> {
  return permitsRunTool(name, await readRunPolicy(client, context), invocationId);
}
