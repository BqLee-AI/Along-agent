import { Elysia } from 'elysia';
import { createAccess, type HttpAccess } from './access.js';
import { createErrorHandler, failEnvelope, jsonResponse } from './errors.js';
import { unmatchedError } from './routing/fallback-controller.js';
import { httpStatusForError } from '@along/contracts';
import { createHealthController } from './health/controller.js';
import {
  createMeController,
  createAccountController,
} from '../features/identity/account/controller.js';
import { createBriefController } from '../features/brief/controller.js';
import { createWorkspaceController } from '../features/workspaces/http/controller.js';
import {
  createModelProviderController,
  modelProviderWriteScopes,
  modelSelectionWritePath,
} from '../features/model-providers/http/controller.js';
import { createApprovalController, approvalWriteScopes } from '../features/approvals/controller.js';
import { createFollowupNoticeController } from '../features/followups/controller.js';
import { botWriteScopes, createBotController } from '../features/bots/controller.js';
import { createTaskController, taskWriteScopes } from '../features/tasks/controller.js';
import { createMemoryController, memoryWriteScopes } from '../features/memory/controller.js';
import { createNewsController } from '../features/news-briefings/controller.js';
import { createWechatController } from '../features/news-briefings/wechat-controller.js';
import { adminSearchBudgetPath, createSearchBudgetController } from './search-budget-controller.js';
import { createFeishuController } from '../features/office-connectors/controller.js';
import { createOfficeLearningController } from '../features/office-connectors/learning/controller.js';
import {
  createEmailConnectorController,
  emailConnectorWriteScope,
} from '../features/email-connectors/controller.js';
import { createEmailConnectorService } from '../features/email-connectors/public.js';
import { createProactiveServiceController } from '../features/proactive-service/controller.js';
import {
  createStandingTasksController,
  standingTaskWriteScope,
} from '../features/standing-tasks/controller.js';
import { createStandingTasksService } from '../features/standing-tasks/public.js';
import {
  createOversightController,
  oversightWriteScopes,
} from '../features/oversight/controller.js';
import { createTencentDocsController } from '../features/office-connectors/tencent-docs/controller.js';
import {
  createSkillController,
  isSkillPatch,
  skillWriteScopes,
} from '../features/skills/controller.js';
import {
  createConversationController,
  conversationWriteScopes,
} from '../features/conversations/controller.js';
import { loadTimeContext } from '../features/time/public.js';
import type { AppDeps } from './contracts.js';
export type { AppDeps } from './contracts.js';

async function unsupportedMethod(request: Request, hasPool: boolean, access: HttpAccess) {
  const error = await unmatchedError(request, hasPool, access);
  const id = access.requestId(request);
  return jsonResponse(httpStatusForError(error.code), failEnvelope(error, id), id);
}

export function createApp(deps: AppDeps) {
  const access = createAccess(deps);
  const timeContext = deps.timeContext ?? loadTimeContext(deps.tzdbVersion);
  const emailConnector =
    deps.emailConnector ?? (deps.pool ? createEmailConnectorService(deps.pool) : undefined);
  const writeScopes = [
    '/api/v1/channels/wechat',
    '/api/v1/news',
    '/api/v1/office/tencent-docs',
    '/api/v1/office/learning',
    emailConnectorWriteScope,
    '/api/v1/proactive-service',
    standingTaskWriteScope,
    ...modelProviderWriteScopes,
    ...approvalWriteScopes,
    ...taskWriteScopes,
    ...memoryWriteScopes,
    ...oversightWriteScopes,
    ...conversationWriteScopes,
    ...botWriteScopes,
    ...skillWriteScopes,
  ];
  return (
    new Elysia({ name: 'along-api', strictPath: true, normalize: false })
      // Root-only onRequest runs before matching and parsing; it is never exported as a feature plugin.
      .onRequest(async ({ request, set }) => {
        set.headers['x-request-id'] = access.requestId(request);
        set.headers['cache-control'] = 'no-store';
        const pathname = new URL(request.url).pathname;
        const newsWrite =
          (request.method === 'PUT' && pathname === '/api/v1/news/subscription') ||
          (request.method === 'DELETE' && pathname === '/api/v1/channels/wechat');
        const skillPatch = isSkillPatch(request.method, pathname);
        const searchBudgetWrite = request.method === 'PUT' && pathname === adminSearchBudgetPath;
        if (
          !newsWrite &&
          !skillPatch &&
          !searchBudgetWrite &&
          request.method !== 'GET' &&
          request.method !== 'POST'
        )
          return unsupportedMethod(request, !!deps.pool, access);
        if (
          newsWrite ||
          skillPatch ||
          searchBudgetWrite ||
          (request.method === 'POST' &&
            (pathname === modelSelectionWritePath ||
              writeScopes.some((scope) =>
                scope.endsWith('/')
                  ? pathname.startsWith(scope)
                  : pathname === scope || pathname.startsWith(scope + '/'),
              )))
        )
          await access.admitWrite(request);
      })
      .onError({ as: 'global' }, createErrorHandler(!!deps.pool, access))
      .use(createHealthController(deps.readinessPool ?? deps.pool, timeContext))
      .use(createMeController(access, !!(deps.harness && deps.runDriver)))
      .use(createSearchBudgetController(deps.pool, access))
      .use(
        createBriefController(
          { pool: deps.pool, tzdbVersion: deps.tzdbVersion, timeContext },
          access,
        ),
      )
      .use(createWorkspaceController(access))
      .use(
        createModelProviderController(
          { pool: deps.pool, modelTransport: deps.modelTransport },
          access,
        ),
      )
      .use(
        createAccountController(
          {
            accountService: deps.accountService,
            invitedAccountService: deps.invitedAccountService,
            pool: deps.pool,
            timeContext,
          },
          access,
        ),
      )
      .use(createApprovalController({ pool: deps.pool, timeContext }, access))
      .use(createFollowupNoticeController(deps.pool, access))
      .use(createBotController(deps.pool, access))
      .use(createSkillController(deps.pool, access))
      .use(createTaskController({ pool: deps.pool }, access))
      .use(createMemoryController(deps.memoryService, access))
      .use(createFeishuController(deps.pool, access))
      .use(createOfficeLearningController(deps.officeLearning ?? null, access))
      .use(createEmailConnectorController(emailConnector, access))
      .use(createProactiveServiceController(deps.proactiveService ?? null, access))
      .use(
        createStandingTasksController(
          deps.standingTasks ??
            (deps.pool
              ? createStandingTasksService(deps.pool, {
                  time: timeContext,
                  ...(deps.officeLearning ? { office: deps.officeLearning } : {}),
                  ...(emailConnector ? { email: emailConnector.standing } : {}),
                })
              : undefined),
          access,
        ),
      )
      .use(
        createOversightController(
          {
            pool: deps.pool,
            time: timeContext,
            office: deps.officeLearning,
            projections: deps.activityProjections,
          },
          access,
        ),
      )
      .use(createTencentDocsController(deps.pool, access))
      .use(createNewsController(deps.pool, access))
      .use(createWechatController(deps.pool, access))
      .use(
        createConversationController(
          {
            pool: deps.pool,
            timeContext,
            harness: deps.harness,
            routing: deps.routing,
            runDriver: deps.runDriver,
            modelTransport: deps.modelTransport,
            officeLearning: deps.officeLearning,
            proactiveService: deps.proactiveService,
          },
          access,
        ),
      )
  );
}
export type App = ReturnType<typeof createApp>;
