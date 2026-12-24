import type { Pool, PoolClient } from 'pg';
import type { SignalHub } from '../db/signal-hub.js';
import type { ActorResolver } from './auth.js';
import type { TimeContext } from '../features/time/public.js';
import type { RunDriver } from '../agent/execution/driver/driver.js';
import type { ConversationDeps } from '../agent/execution/contracts.js';
import type { MemoryService } from '../features/memory/public.js';
import type { OfficeLearning, OfficeWriteService } from '../features/office-connectors/public.js';
import type { EmailConnectorService } from '../features/email-connectors/public.js';
import type { BotToolCatalogBudgetValidator } from '../features/bots/public.js';
import type { RemoteMcpService, RemoteMcpServiceOptions } from '../features/remote-mcp/public.js';
import type { ProactiveService } from '../features/proactive-service/public.js';
import type { StandingTasksService } from '../features/standing-tasks/public.js';
import type { ActivityProjection } from '../features/oversight/public.js';
import type { ExternalActionConfig } from '../features/approvals/public.js';
import type { DesktopAgentHub, DesktopTokenAuthenticator } from '../features/desktop/public.js';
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
  officeWrite?: OfficeWriteService | undefined;
  emailConnector?: EmailConnectorService | undefined;
  remoteMcp?: RemoteMcpService | undefined;
  /** Test-only outbound policy/transport DI for managed MCP runtime execution; never populated from user input or env. */
  remoteMcpOptions?: RemoteMcpServiceOptions | undefined;
  /** Optional DI override for Bot tool catalog budget validation (defaults to runtime catalog validator). */
  validateBotToolCatalogBudget?: BotToolCatalogBudgetValidator | undefined;
  proactiveService?: ProactiveService | undefined;
  standingTasks?: StandingTasksService | undefined;
  activityProjections?: readonly ActivityProjection[];
  /** Trusted registration only. No write adapter is registered in Part-2A production. */
  externalActionConfig?: ExternalActionConfig;
  desktopHub?: DesktopAgentHub;
  authenticateDesktopToken?: DesktopTokenAuthenticator;
  desktopSignalHub?: SignalHub;
  verifyDesktopDeviceActive?: (ownerId: string, deviceId: string) => Promise<boolean>;
  onDefaultModelChanged?: (client: PoolClient, ownerId: string) => Promise<void>;
}
