import type { Pool, PoolClient } from 'pg';
import type {
  ExecutionKind,
  FrozenMcpTool,
  FrozenSkillCandidate,
  WorkspaceGrant,
  TrustedExecutionContext,
} from '@along/contracts';
import type { ContextPolicy, HarnessR3Context } from '../../platform/harness-contracts';
import type { TimeContext } from '../time/public.js';
import type { AutoCompactPolicy } from './compact/auto-compact-policy.js';
import type { ActiveExecutionProfile } from './run/execution-profile.js';

export interface ConversationDeps {
  pool: Pool | null;
  timeContext: TimeContext;
}

/** Execution authority is supplied by the caller; facts never acquire it. */
export interface RunAuthority {
  assert(client: PoolClient, runId: string, attemptId?: string): Promise<void>;
  transaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T>;
}

export interface RunContext {
  ownerId: string;
  conversationId: string;
  runId: string;
  attemptId: string;
  requestId: string;
  ownership?: RunAuthority;
  inputText: string;
  reminderInputText?: string;
  reminderNeedsRestatement?: boolean;
  browserDownloadBlock?: 'request' | 'permission' | 'disabled';
  confirmedTimezone: string | null;
  anchorReceivedAtUtc: string;
  receivedAtUtc: string;
  foldChoice: 'first' | 'second' | 'none';
  maxIterations: number;
  maxTokens: number;
  timeContext: TimeContext;
  execution: ExecutionKind;
  /** Null only for a persisted compact control Run; never a message source. */
  userMessageId: string | null;
  compactControl?: true;
  allowlist: readonly string[];
  personalBot?: {
    id: string;
    revision: number;
    role: string;
    instructions: string;
    skill?: {
      id: string;
      revision: number;
      name: string;
      body: string;
      allowed_tools?: string[] | null;
    };
  };
  autoCompactPolicy?: AutoCompactPolicy;
  workspaceGrants?: WorkspaceGrant[];
  resumeCheckpointId?: string;
  contextPolicy?: ContextPolicy;
  compactCompletionCap?: number;
  authorizationRevision?: 'delegation/1';
  executionProfile?: ActiveExecutionProfile;
  skillCatalog?: readonly FrozenSkillCandidate[];
  r3Context?: HarnessR3Context;
  trustedExecutionContext?: TrustedExecutionContext;
  mcpTools?: readonly FrozenMcpTool[];
  modelImageInput?: boolean | null;
  desktopUse?: { device_id: string; app_scope?: string[] };
}
