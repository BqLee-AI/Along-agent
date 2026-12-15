import type { Pool } from 'pg';
import type { ThreadEvent } from '@along/stream-protocol';
import type {
  RunContext as RunFacts,
  AutoCompactPolicy,
  FollowupRunScope,
} from '../../features/conversations/public.js';
import type { TimeContext } from '../../features/time/public.js';
import type {
  ModelTransportFactory,
  ModelContextMeasurement,
  ModelStepTransport,
} from '../../features/model-providers/public.js';
import type { ContextPolicy, HarnessR3ContextStart, HarnessStart } from '@along/contracts';
import type { RoutingRuntime } from '../routing/index.js';
import type { RunOwnership } from './driver/ownership.js';
import type {
  FeishuBotDocxGrant,
  OfficeLearning,
} from '../../features/office-connectors/public.js';
import type { ProactiveService } from '../../features/proactive-service/public.js';

export interface HarnessServices {
  maxIterations: number;
  maxTokens: number;
  autoCompactPlanningTokens?: number;
  compactCompletionCap?: number;
  contextPolicy: ContextPolicy;
  measure?: ModelContextMeasurement;
  model: ModelStepTransport;
}

/** Runtime execution augments frozen conversation facts, never the reverse. */
export interface RunContext extends Omit<RunFacts, 'ownership'> {
  feishuDocx?: { connectionId: string; sessionId: string; url: string } | FeishuBotDocxGrant;
  ownership?: RunOwnership;
  followup?: FollowupRunScope;
}

export type ContinueCompact = (
  deps: ConversationDeps,
  context: RunContext,
  signal: AbortSignal,
) => Promise<RunContext | null>;

export interface ConversationDeps {
  pool: Pool | null;
  timeContext: TimeContext;
  proactiveService?: Pick<ProactiveService, 'isMatterConversation'> | undefined;
  harness?:
    | (Omit<HarnessServices, 'model' | 'measure'> & {
        autoCompactPolicy?: AutoCompactPolicy;
        autoCompactPlanningTokens?: number;
      })
    | null;
  /** In-process driver override for controlled executions. */
  runHarness?: (options: {
    start: HarnessStart | HarnessR3ContextStart;
    signal: AbortSignal;
  }) => Promise<void>;
  routing?: RoutingRuntime;
  modelTransport?: ModelTransportFactory;
  officeLearning?: OfficeLearning | undefined;
  runDriver?: {
    acquire(runId: string, waitForLock?: boolean): Promise<RunOwnership>;
    release(
      owner: RunOwnership,
      options?: { notifyOnlyIfCapacityBlocked?: boolean },
    ): Promise<void>;
    start(deps: ConversationDeps, context: RunContext, continueCompact: ContinueCompact): void;
  };
}

export interface StartResult {
  conversationId: string;
  runId: string;
  replay: ThreadEvent[] | null;
  context: RunContext | null;
  serverOwned?: true;
  afterSeq?: number | null;
}

/** A writer called with authority held must hand off without waiting for demand. */
export type EventWriter = {
  (event: ThreadEvent, authority?: 'held'): Promise<boolean>;
  /** Wait for downstream demand before acquiring delivery authority; false means closed. */
  ready?: () => Promise<boolean>;
};
