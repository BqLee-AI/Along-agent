import {
  RoutingDecisionReplySchema,
  RoutingEmbeddingSchema,
  RoutingFactsSchema,
  RoutingRenderReplySchema,
  type RoutingPolicy,
} from '@along/contracts';
import { ApplicationError } from '../../platform/errors.js';
import type { HarnessSessionOperations } from '../execution/attempt/session.js';
import type { ToolInvokeReply } from '../execution/attempt/tools.js';
import { routingIdentity } from '../routing/routing-checkpoints.js';
import { selectIntent } from '../routing/scorer.js';
import { captureRuntimeReply } from './runtime-model.js';
import type { RuntimeState } from './runtime-state.js';

function assertRouting(condition: unknown): asserts condition {
  if (!condition)
    throw new ApplicationError(
      502,
      'HARNESS_PROTOCOL_ERROR',
      'routing reply conflicts with accepted evidence',
    );
}

export async function routeRuntimeFirstStep(
  state: RuntimeState,
  policy: RoutingPolicy | null,
  ops: HarnessSessionOperations,
  pausePoint: () => Promise<boolean>,
  checkpoint: () => Promise<string>,
  finish: (code?: string) => Promise<void>,
): Promise<boolean> {
  if (!policy || policy.mode === 'off' || state.budget.iterations || state.toolRefs.length)
    return false;
  const facts = RoutingFactsSchema.parse(
    await ops.route({ type: 'route_probe', stage: 'facts', facts_ref: null }),
  );
  assertRouting(facts.bundle_sha256 === policy.bundle_sha256);
  let intent = facts.rule_intent;
  let reason = 'INELIGIBLE';
  if (facts.eligible) {
    reason = intent ? 'RULE_MATCH' : 'EMBEDDING_MATCH';
    if (!intent) {
      const evidence = RoutingEmbeddingSchema.parse(
        await ops.route({ type: 'route_probe', stage: 'embedding', facts_ref: facts.facts_ref }),
      );
      assertRouting(
        evidence.facts_ref === facts.facts_ref &&
          evidence.input_sha256 === facts.input_sha256 &&
          evidence.bundle_sha256 === facts.bundle_sha256,
      );
      if (!evidence.reason) intent = selectIntent(evidence.scores, policy);
    }
    if (!facts.candidates.some((candidate) => candidate.intent === intent)) intent = null;
    if (!intent) reason = 'NO_MATCH';
  }
  const direct =
    policy.mode === 'enforce' && intent !== null && policy.direct_intents.includes(intent);
  if (policy.mode === 'shadow') reason = 'SHADOW';
  else if (intent && !direct) reason = 'INTENT_DISABLED';
  const decision = direct ? 'direct' : 'fallback';
  const request = {
    type: 'route_decide' as const,
    decision,
    facts_ref: facts.facts_ref,
    candidate_intent: direct ? intent : null,
    reason,
  } as const;
  let reply = await ops.route(request);
  while (
    reply &&
    typeof reply === 'object' &&
    'pause_requested' in reply &&
    reply.pause_requested === true
  ) {
    assertRouting(state.protocol !== 'harness/v6');
    if (await pausePoint()) return true;
    reply = await ops.route(request);
  }
  const receipt = RoutingDecisionReplySchema.parse(reply);
  assertRouting(receipt.decision === decision);
  if (receipt.decision === 'fallback') return false;
  const candidate = facts.candidates.find((entry) => entry.intent === intent);
  assertRouting(
    candidate &&
      receipt.intent === candidate.intent &&
      receipt.tool_id === candidate.tool_id &&
      state.toolNames.has(receipt.tool_id) &&
      routingIdentity(receipt.args) === routingIdentity(candidate.args),
  );
  assertRouting(state.nextCall < Number.MAX_SAFE_INTEGER);
  const { tool_id, args } = receipt;
  assertRouting(args !== null);
  const reservation = await ops.reserveTool({
    call_key: `harness/${state.nextCall}`,
    tool_id,
    args,
  });
  assertRouting('invocation_id' in reservation);
  const invocation_id = reservation.invocation_id;
  const outcome = await captureRuntimeReply<ToolInvokeReply>((accept) =>
    ops.invokeTool({ invocation_id, tool_id, args }, accept),
  );
  assertRouting(!('auxiliary_usage' in outcome) && outcome.invocationId === invocation_id);
  if (outcome.status === 'unknown') {
    await finish('TOOL_EFFECT_UNKNOWN');
    return true;
  }
  state.nextCall++;
  state.toolRefs.push(invocation_id);
  if (outcome.status !== 'ok') {
    await checkpoint();
    await finish(outcome.error.code);
    return true;
  }
  assertRouting(
    outcome.result.kind ===
      (intent === 'task_list_bounded'
        ? 'list_tasks'
        : intent === 'prefs_timezone_read'
          ? 'prefs'
          : 'brief'),
  );
  await checkpoint();
  RoutingRenderReplySchema.parse(
    await ops.route({
      type: 'render_route_result',
      decision_ref: receipt.decision_ref,
      invocation_ref: invocation_id,
      template_revision: policy.renderer_revision,
    }),
  );
  await finish();
  return true;
}
