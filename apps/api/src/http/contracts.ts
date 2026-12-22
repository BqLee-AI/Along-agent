import type { Pool, PoolClient } from 'pg';
import type { ActorResolver } from './auth.js';
import type { TimeContext } from '../features/time/public.js';
import type { RunDriver } from '../agent/execution/driver/driver.js';
import type { ConversationDeps } from '../agent/execution/contracts.js';
import type { MemoryService } from '../features/memory/public.js';
import type { OfficeLearning } from '../features/office-connectors/public.js';
import type { EmailConnectorService } from '../features/email-connectors/public.js';
import type { RemoteMcpService } from '../features/remote-mcp/public.js';
import type { ProactiveService } from '../features/proactive-service/public.js';
import type { StandingTasksService } from '../features/standing-tasks/public.js';
import type { ActivityProjection } from '../features/oversight/public.js';
import type {
  AccountService,
  InvitedAccountService,
  SignupService,
  CaptchaVerifier,
} from '../features/identity/public.js';

export interface AppDeps {
  pool: Pool | null;
  readinessPool?: Pool | null;
  resolveActor?: ActorResolver;
  tzdbVersion?: string;
  timeContext?: TimeContext;
  harness?: ConversationDeps['harness'];
  runDriver?: RunDriver;
  modelTransport?: ConversationDeps['modelTransport'];
  accountService?: AccountService;
  invitedAccountService?: InvitedAccountService;
  signupService?: SignupService;
  registrationMode?: 'invite_only' | 'open';
  captchaVerifier?: CaptchaVerifier;
  apiRateLimitEnabled?: boolean;
  apiRateLimitKey?: Buffer;
  memoryService?: MemoryService;
  officeLearning?: OfficeLearning | undefined;
  emailConnector?: EmailConnectorService | undefined;
  remoteMcp?: RemoteMcpService | undefined;
  proactiveService?: ProactiveService | undefined;
  standingTasks?: StandingTasksService | undefined;
  activityProjections?: readonly ActivityProjection[];
  onDefaultModelChanged?: (client: PoolClient, ownerId: string) => Promise<void>;
}
