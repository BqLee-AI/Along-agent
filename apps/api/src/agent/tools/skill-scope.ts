import {
  FrozenSkillCandidateSchema,
  SkillDetailSchema,
  SkillAllowedToolsSchema,
  type FrozenSkillCandidate,
} from '@along/contracts';
import type { PoolClient } from 'pg';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { botScopeAllows, lockRunBotScope, type BotScope } from '../../features/bots/public.js';
import {
  lockActiveSkillIds,
  readFrozenSkillMetadata,
  readFrozenSkillRevision,
} from '../../features/skills/public.js';
import { ApplicationError, forbidden, stateConflict } from '../../platform/errors.js';
import type { ToolContext, ToolResult } from './contracts.js';
import { TOOL_INPUT_SCHEMAS } from './schemas.js';
import { digestInvocationArgs } from './invocations/args.js';

type Binding = Pick<ToolContext, 'ownerId' | 'conversationId' | 'runId'> & {
  allowlist?: readonly string[];
};
const explicitSchema = SkillDetailSchema.pick({ id: true, revision: true, name: true }).extend({
  allowed_tools: SkillAllowedToolsSchema.optional(),
});
const receiptSchema = z
  .object({
    invocation_id: z.string().uuid(),
    result_version: z.literal(1),
    execution_kind: z.literal('local'),
    approval_id: z.null(),
    args_hash: z.string(),
    args_bytes: z.number().int(),
    status: z.literal('ok'),
    kind: z.literal('skill_loaded'),
    skill: SkillDetailSchema.pick({ id: true, revision: true, name: true }),
  })
  .strict();
const key = (skill: Pick<FrozenSkillCandidate, 'id' | 'revision'>) =>
  `${skill.id}/${skill.revision}`;

async function readScope(client: PoolClient, binding: Binding, scope: BotScope) {
  const run = (
    await client.query<{
      execution: string;
      tools_allowlist: string[];
      catalog: unknown;
      explicit: unknown;
    }>(
      `SELECT execution,tools_allowlist,frozen_context->'skillCatalog' AS catalog,
      (frozen_context->'personalBot'->'skill')-'body' AS explicit
      FROM agent_runs WHERE owner_id=$1 AND conversation_id=$2 AND id=$3`,
      [binding.ownerId, binding.conversationId, binding.runId],
    )
  ).rows[0];
  if (!run) throw forbidden('Run skill scope unavailable');
  const frozen =
    run.catalog === null
      ? []
      : FrozenSkillCandidateSchema.array().min(1).max(20).parse(run.catalog);
  const explicit = run.explicit === null ? null : explicitSchema.parse(run.explicit);
  if (
    frozen.length > 0 !== run.tools_allowlist.includes('load_skill') ||
    (explicit && frozen.length)
  )
    throw stateConflict('invalid frozen skill scope');
  const byKey = new Map(frozen.map((skill) => [key(skill), skill]));
  if (byKey.size !== frozen.length) throw stateConflict('duplicate frozen skill identity');
  const assigned = new Set(scope.skill_ids?.map((id) => id.toLowerCase()));
  // Lock every currently assigned frozen parent in one sorted operation, before any MCP lock.
  const activeIds = await lockActiveSkillIds(
    client,
    binding.ownerId,
    [...frozen.map((skill) => skill.id), ...(explicit ? [explicit.id] : [])].filter((id) =>
      assigned.has(id),
    ),
  );
  const catalog = frozen.filter(({ id }) => activeIds.has(id));
  const active = new Map<string, FrozenSkillCandidate>();
  if (explicit) {
    if (!activeIds.has(explicit.id)) throw forbidden('active skill authorization revoked');
    // Old explicit selections have no declaration; never backfill a new restriction.
    const revision = await readFrozenSkillMetadata(
      client,
      binding.ownerId,
      explicit.id,
      explicit.revision,
    );
    if (
      revision.name !== explicit.name ||
      (explicit.allowed_tools !== undefined &&
        !isDeepStrictEqual(revision.allowed_tools, explicit.allowed_tools))
    )
      throw stateConflict('invalid frozen explicit skill');
    active.set(key(revision), { ...revision, allowed_tools: explicit.allowed_tools ?? null });
  }
  // Permission probes hydrate only receipt identity, never the body. Immutable
  // body verification is reserved for acceptance or actual disclosure.
  const receipts = frozen.length
    ? (
        await client.query(
          `SELECT invocation_id,result_version,args_hash,args_bytes,execution_kind,approval_id,
      accepted_result->>'status' AS status,
      accepted_result->'result'->>'kind' AS kind,
      (accepted_result->'result'->'skill')-'body' AS skill FROM tool_invocations
      WHERE owner_id=$1 AND conversation_id=$2 AND run_id=$3 AND tool_id='load_skill'
        AND state='completed' AND outcome_kind='success'`,
          [binding.ownerId, binding.conversationId, binding.runId],
        )
      ).rows
    : [];
  const disclosed = new Set<string>();
  for (const raw of receipts) {
    const parsed = receiptSchema.safeParse(raw);
    if (!parsed.success) throw stateConflict('invalid accepted skill receipt');
    const receipt = parsed.data;
    const candidate = byKey.get(key(receipt.skill));
    const { argsHash, argsBytes } = digestInvocationArgs({ name: receipt.skill.name });
    if (
      !candidate ||
      candidate.name !== receipt.skill.name ||
      frozen.some((other) => other !== candidate && other.name === candidate.name) ||
      receipt.args_hash !== argsHash ||
      receipt.args_bytes !== argsBytes
    )
      throw stateConflict('skill receipt outside frozen catalog or reserved arguments');
    if (!activeIds.has(candidate.id)) throw forbidden('active skill authorization revoked');
    if (!active.has(key(candidate))) {
      const metadata = await readFrozenSkillMetadata(
        client,
        binding.ownerId,
        candidate.id,
        candidate.revision,
      );
      if (!isDeepStrictEqual(metadata, candidate))
        throw stateConflict('invalid frozen skill receipt');
      active.set(key(candidate), candidate);
    }
    disclosed.add(receipt.invocation_id);
  }
  if (active.size > 3) throw stateConflict('skill activation limit exceeded');
  // Legacy business coordinators use the trusted in-process grant. Harness
  // Runs always use the persisted frozen list; no caller can widen it.
  const frozenTools =
    run.execution === 'harness' ? run.tools_allowlist : (binding.allowlist ?? run.tools_allowlist);
  const allowedTools = new Set(
    frozenTools.filter((name) =>
      name === 'load_skill' ? catalog.length > 0 : botScopeAllows(scope, name),
    ),
  );
  for (const skill of active.values()) {
    if (!skill.allowed_tools?.length) continue;
    for (const name of allowedTools)
      if (!skill.allowed_tools.includes(name)) allowedTools.delete(name);
  }
  return { allowedTools, catalog, active: [...active.values()], frozen, disclosed };
}

/** Authoritative intersection; the caller holds Run, memory and current Bot authority. */
export async function readRunSkillScope(
  client: PoolClient,
  binding: Binding,
  scope: BotScope,
): Promise<{
  allowedTools: ReadonlySet<string>;
  catalog: readonly FrozenSkillCandidate[];
  active: readonly FrozenSkillCandidate[];
}> {
  return readScope(client, binding, scope);
}

/** Historical accepted loader receipts do not require permission for a NEW loader call. */
export async function assertSkillLoadDisclosure(
  client: PoolClient,
  binding: Binding,
  scope: BotScope,
  invocationId: string,
): Promise<void> {
  if (!(await readScope(client, binding, scope)).disclosed.has(invocationId))
    throw forbidden('skill receipt unavailable');
}

/** Caller already holds the active parent locks; reject corruption before a body is disclosed. */
export async function verifySkillLoadedBody(
  client: PoolClient,
  binding: Pick<Binding, 'ownerId'>,
  result: ToolResult,
): Promise<void> {
  if (result.status !== 'ok' || result.result.kind !== 'skill_loaded') return;
  const { skill } = result.result;
  const revision = await readFrozenSkillRevision(client, binding.ownerId, skill.id, skill.revision);
  if (revision.name !== skill.name || revision.body !== skill.body)
    throw stateConflict('invalid frozen skill body');
}

/** Final new-call check after the caller's memory/model locks and before source locks. */
export async function currentSkillAllows(
  client: PoolClient,
  binding: Binding,
  toolId: string,
): Promise<boolean> {
  try {
    return (
      await readRunSkillScope(client, binding, await lockRunBotScope(client, binding))
    ).allowedTools.has(toolId);
  } catch (error) {
    if (error instanceof ApplicationError && error.errorCode === 'FORBIDDEN') return false;
    throw error;
  }
}

const invalid = (message: string): ToolResult => ({
  status: 'denied',
  error: { code: 'TOOL_INPUT_INVALID', message },
});

export async function runLoadSkill(
  client: PoolClient,
  ctx: ToolContext,
  args: unknown,
): Promise<ToolResult> {
  const scope = await readScope(client, ctx, await lockRunBotScope(client, ctx));
  if (!scope.allowedTools.has('load_skill'))
    return {
      status: 'denied',
      error: { code: 'TOOL_DENIED', message: 'skill loader unavailable' },
    };
  const parsed = TOOL_INPUT_SCHEMAS.load_skill.safeParse(args);
  if (!parsed.success) return invalid('需要技能目录中的精确名称。');
  const matches = scope.frozen.filter((skill) => skill.name === parsed.data.name);
  if (!matches.length) return invalid('冻结目录中没有此名称。');
  if (matches.length !== 1) return invalid('技能名称不唯一；请按 ID 显式选择技能。');
  const candidate = matches[0]!;
  if (!scope.catalog.some((skill) => key(skill) === key(candidate)))
    return {
      status: 'denied',
      error: { code: 'TOOL_DENIED', message: 'skill assignment revoked' },
    };
  if (scope.active.length >= 3 && !scope.active.some((skill) => key(skill) === key(candidate)))
    return invalid('每轮最多激活三个不同技能。');
  const { body, ...revision } = await readFrozenSkillRevision(
    client,
    ctx.ownerId,
    candidate.id,
    candidate.revision,
  );
  if (!isDeepStrictEqual(revision, candidate)) throw stateConflict('invalid frozen skill revision');
  return {
    status: 'ok',
    result: {
      kind: 'skill_loaded',
      skill: { id: candidate.id, revision: candidate.revision, name: candidate.name, body },
    },
  };
}
