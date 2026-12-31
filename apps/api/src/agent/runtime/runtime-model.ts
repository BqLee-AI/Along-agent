import {
  HARNESS_MAX_FRAME_BYTES,
  type HarnessModelReply,
  type HarnessModelStep,
} from '../../platform/harness-contracts';
import { ApplicationError } from '../../platform/errors.js';
import type { HarnessSessionOperations } from './session.js';

type Usage = { iterations: number; tokens: number | null };

type ModelOperations = Pick<HarnessSessionOperations, 'startModel' | 'nextModel' | 'emitDelta'>;
type ModelCandidate = Omit<Parameters<ModelOperations['startModel']>[0], 'model_ref'>;

function protocolError(message: string): never {
  throw new ApplicationError(502, 'HARNESS_PROTOCOL_ERROR', message);
}

export class RuntimeBudget {
  readonly maxIterations: number;
  readonly maxTokens: number;
  iterations: number;
  knownTokens: number;
  tokensKnown: boolean;

  constructor(limits: { max_iterations: number; max_tokens: number }, saved?: Usage) {
    this.maxIterations = limits.max_iterations;
    this.maxTokens = limits.max_tokens;
    this.iterations = saved?.iterations ?? 0;
    this.knownTokens = saved?.tokens ?? 0;
    this.tokensKnown = saved?.tokens !== null;
  }

  get canStartModel(): boolean {
    return this.iterations < this.maxIterations && this.knownTokens < this.maxTokens;
  }

  usage(): Usage {
    return { iterations: this.iterations, tokens: this.tokensKnown ? this.knownTokens : null };
  }

  acceptModelUsage(usage: HarnessModelReply['usage']): void {
    if (usage === null) {
      this.tokensKnown = false;
      return;
    }
    const tokens = this.knownTokens + usage.total_tokens;
    if (!Number.isSafeInteger(tokens)) protocolError('model usage overflow');
    this.knownTokens = tokens;
  }

  acceptAuxiliaryUsage(usage: Usage): void {
    if (
      usage.iterations !== this.iterations + 1 ||
      usage.iterations >= this.maxIterations ||
      (usage.tokens !== null && (!this.tokensKnown || usage.tokens < this.knownTokens))
    ) {
      protocolError('auxiliary model usage conflict');
    }
    this.iterations = usage.iterations;
    if (usage.tokens === null) this.tokensKnown = false;
    else this.knownTokens = usage.tokens;
  }
}

type Reply = Exclude<HarnessModelStep, { type: 'delta' }> | { type: 'pause_requested' };

/** Only the synchronous handoff runs inside the authority lock. */
export async function captureRuntimeReply<T>(
  send: (accept: (reply: T) => undefined) => Promise<void>,
): Promise<T> {
  let reply: T | undefined;
  await send((received) => {
    reply = received;
    return undefined;
  });
  if (reply === undefined) protocolError('missing accepted reply');
  return reply;
}

export async function readRuntimeModel(
  ops: ModelOperations,
  budget: RuntimeBudget,
  candidate: ModelCandidate,
  markSeen: () => void,
  currentInputIndex: number | undefined,
): Promise<Reply> {
  const modelRef = `model/${budget.iterations + 1}`;
  let step = await captureRuntimeReply<HarnessModelStep | { type: 'pause_requested' }>((accept) =>
    ops.startModel({ ...candidate, model_ref: modelRef }, accept, currentInputIndex),
  );
  if (step.type === 'pause_requested') return step;
  budget.iterations++;
  markSeen();
  const deltas: string[] = [];
  let bytes = 0;
  while (step.type === 'delta') {
    bytes += Buffer.byteLength(step.delta, 'utf8');
    if (bytes > HARNESS_MAX_FRAME_BYTES) protocolError('streamed model answer exceeds capacity');
    deltas.push(step.delta);
    await ops.emitDelta(step.delta);
    step = await captureRuntimeReply<HarnessModelStep>((accept) => ops.nextModel(modelRef, accept));
  }
  budget.acceptModelUsage(step.type === 'complete' ? step.reply.usage : step.usage);
  if (step.type === 'complete' && (step.reply.message.content ?? '') !== deltas.join(''))
    protocolError('terminal reply differs from accepted model deltas');
  return step;
}
