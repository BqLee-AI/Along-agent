import { Elysia } from 'elysia';
import { runWithDbOwner } from '../db/rls-context.js';
import { createAccess, type HttpAccess } from './access.js';
import { createErrorHandler, failEnvelope, jsonResponse } from './errors.js';
import {
  extensionCorsHeaders,
  isAllowedExtensionOrigin,
  isExtensionPreflightPathAllowed,
  isExtensionRouteAllowed,
  isSameAppOrigin,
} from './extension-policy.js';
import { ApplicationError, unauthorized } from '../platform/errors.js';
import { unmatchedError } from './routing/fallback-controller.js';
import { httpStatusForError } from '@along/contracts';
import { createHealthController } from './health/controller.js';
import {
  createMeController,
  createAccountController,
} from '../features/identity/account/controller.js';
import { createBillingController } from '../features/billing/controller.js';
import { createEntitlementsController } from '../features/entitlements/controller.js';
import { createBriefController } from '../features/brief/controller.js';
import {
  createWorkspaceController,
  workspaceWriteScope,
} from '../features/workspaces/http/controller.js';
import { createStorageController, storageWriteScope } from '../features/storage/controller.js';
import {
  createModelProviderController,
  modelProviderWriteScopes,
  modelSelectionWritePath,
} from '../features/model-providers/http/controller.js';
import { createApprovalController, approvalWriteScopes } from '../features/approvals/controller.js';
import {
  createExternalActionController,
  externalActionWriteScope,
} from '../features/approvals/external-actions/controller.js';
import { createFollowupNoticeController } from '../features/followups/controller.js';
import { botWriteScopes, createBotController } from '../features/bots/controller.js';
import { validateBotToolCatalogBudget } from '../agent/tools/catalog.js';
import { createTaskController, taskWriteScopes } from '../features/tasks/controller.js';
import { createMemoryController, memoryWriteScopes } from '../features/memory/controller.js';
import { syncDefaultAccountMemoryGrantInTx } from '../features/memory/public.js';
import { createNewsController } from '../features/news-briefings/controller.js';
import {
  channelInboundWritePath,
  channelPreferenceWritePath,
  createChannelsController,
} from '../features/channels/controller.js';
import { adminSearchBudgetPath, createSearchBudgetController } from './search-budget-controller.js';
import { createFeishuController } from '../features/office-connectors/controller.js';
import { createOfficeLearningController } from '../features/office-connectors/learning/controller.js';
import {
  createOfficeWriteController,
  officeWriteScope,
} from '../features/office-connectors/write/controller.js';
import { createOfficeWriteService } from '../features/office-connectors/public.js';
import {
  createEmailConnectorController,
  emailConnectorWriteScope,
} from '../features/email-connectors/controller.js';
import {
  createEmailConnectorService,
  createEmailProactiveAccess,
} from '../features/email-connectors/public.js';
import {
  createRemoteMcpController,
  isMcpServerPatch,
  mcpServerWriteScope,
} from '../features/remote-mcp/controller.js';
import { createRemoteMcpService } from '../features/remote-mcp/public.js';
import { createProactiveServiceController } from '../features/proactive-service/controller.js';
import { syncDefaultProactiveServiceInTx } from '../features/proactive-service/public.js';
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
import {
  createLocalBrowserController,
  localBrowserWriteScope,
} from '../features/local-browser/controller.js';
import { loadTimeContext } from '../features/time/public.js';
import type { AppDeps } from './contracts.js';
import { configuredCaptchaVerifier, createSignupService } from '../features/identity/public.js';
export type { AppDeps } from './contracts.js';

async function unsupportedMethod(request: Request, hasPool: boolean, access: HttpAccess) {
  const error = await unmatchedError(request, hasPool, access);
  const id = access.requestId(request);
  return jsonResponse(httpStatusForError(error.code), failEnvelope(error, id), id);
}

export function createApp(deps: AppDeps) {
  const access = createAccess(deps);
  const registrationMode = deps.registrationMode ?? process.env.REGISTRATION_MODE ?? 'invite_only';
  if (registrationMode !== 'open' && registrationMode !== 'invite_only')
    throw new Error('Invalid REGISTRATION_MODE');
  const captcha =
    registrationMode === 'open' ? (deps.captchaVerifier ?? configuredCaptchaVerifier()) : undefined;
  const timeContext = deps.timeContext ?? loadTimeContext(deps.tzdbVersion);
  const emailConnector =
    deps.emailConnector ?? (deps.pool ? createEmailConnectorService(deps.pool) : undefined);
  const officeWrite =
    deps.officeWrite ?? (deps.pool ? createOfficeWriteService(deps.pool) : undefined);
  const remoteMcp =
    deps.remoteMcp ??
    (deps.pool ? createRemoteMcpService(deps.pool, deps.remoteMcpOptions) : undefined);
  const writeScopes = [
    '/api/v1/billing',
    '/api/v1/admin/entitlement-overrides',
    '/api/v1/channels/wechat',
    '/api/v1/news',
    '/api/v1/office/tencent-docs',
    '/api/v1/office/learning',
    officeWriteScope,
    emailConnectorWriteScope,
    mcpServerWriteScope,
    '/api/v1/proactive-service',
    standingTaskWriteScope,
    storageWriteScope,
    workspaceWriteScope,
    ...modelProviderWriteScopes,
    ...approvalWriteScopes,
    externalActionWriteScope,
    ...taskWriteScopes,
    ...memoryWriteScopes,
    ...oversightWriteScopes,
    ...conversationWriteScopes,
    localBrowserWriteScope,
    ...botWriteScopes,
    ...skillWriteScopes,
  ];
  return (
    new Elysia({ name: 'along-api', strictPath: true, normalize: false })
      // wrap covers the compiled router, including lazy auth in GET handlers and parse hooks.
      .wrap((dispatch) => (request: Request) => runWithDbOwner(undefined, () => dispatch(request)))
      // Root-only onRequest runs before matching and parsing; it is never exported as a feature plugin.
      .onRequest(async ({ request, set }) => {
        set.headers['x-request-id'] = access.requestId(request);
        set.headers['cache-control'] = 'no-store';
        const pathname = new URL(request.url).pathname;
        // Only provider callbacks authenticate the raw request instead of a session.
        if (request.method === 'POST' && /^\/api\/v1\/webhooks\/billing\/[^/]+$/.test(pathname))
          return;
        const origin = request.headers.get('origin')?.trim() || null;
        if (request.method === 'OPTIONS') {
          if (
            origin &&
            isAllowedExtensionOrigin(origin) &&
            isExtensionPreflightPathAllowed(pathname)
          ) {
            return new Response(null, {
              status: 204,
              headers: {
                'x-request-id': access.requestId(request),
                'cache-control': 'no-store',
                ...extensionCorsHeaders(origin, true),
              },
            });
          }
          const id = access.requestId(request);
          return jsonResponse(
            403,
            failEnvelope(
              new ApplicationError(403, 'FORBIDDEN', 'origin not allowed', {
                reason: 'ORIGIN_NOT_ALLOWED',
              }),
              id,
            ),
            id,
            { vary: 'Origin' },
          );
        }
        if (
          origin &&
          isAllowedExtensionOrigin(origin) &&
          isExtensionRouteAllowed(request.method, pathname)
        ) {
          for (const [k, v] of Object.entries(extensionCorsHeaders(origin))) set.headers[k] = v;
        } else if (origin && !isSameAppOrigin(origin, request.url)) {
          set.headers['vary'] = 'Origin';
          // Extension origins hitting non-whitelisted endpoints are rejected before route matching.
          if (isAllowedExtensionOrigin(origin)) {
            const actor = await access.actor(request);
            if (!actor) {
              const id = access.requestId(request);
              return jsonResponse(401, failEnvelope(unauthorized(), id), id, { vary: 'Origin' });
            }
            const id = access.requestId(request);
            return jsonResponse(
              403,
              failEnvelope(
                new ApplicationError(
                  403,
                  'FORBIDDEN',
                  'extension token is not permitted for this endpoint',
                  { reason: 'EXTENSION_SCOPE_DENIED' },
                ),
                id,
              ),
              id,
              { vary: 'Origin' },
            );
          }
        }
        // Any request carrying Authorization is authenticated and scope-checked upfront
        // so revoked extension tokens get 401 on every endpoint and non-whitelisted
        // endpoints get 403 with zero side effects before body parsing or routing.
        if (request.headers.has('authorization')) {
          await access.requireActor(request);
        }
        const newsWrite =
          (request.method === 'PUT' && pathname === '/api/v1/news/subscription') ||
          (request.method === 'DELETE' && pathname === '/api/v1/channels/wechat');
        const channelPrefWrite =
          request.method === 'PUT' && pathname === channelPreferenceWritePath;
        const channelInboundWrite =
          request.method === 'PUT' && pathname === channelInboundWritePath;
        const skillPatch = isSkillPatch(request.method, pathname);
        const mcpServerPatch = isMcpServerPatch(request.method, pathname);
        const storageDelete =
          request.method === 'DELETE' && /^\/api\/v1\/storage\/objects\/[^/]+$/u.test(pathname);
        const workspaceDelete =
          request.method === 'DELETE' && /^\/api\/v1\/workspaces\/[^/]+\/files$/u.test(pathname);
        const searchBudgetWrite = request.method === 'PUT' && pathname === adminSearchBudgetPath;
        if (
          !newsWrite &&
          !channelPrefWrite &&
          !channelInboundWrite &&
          !storageDelete &&
          !workspaceDelete &&
          !skillPatch &&
          !mcpServerPatch &&
          !searchBudgetWrite &&
          request.method !== 'GET' &&
          request.method !== 'POST'
        )
          return unsupportedMethod(request, !!deps.pool, access);
        if (
          newsWrite ||
          channelPrefWrite ||
          channelInboundWrite ||
          storageDelete ||
          workspaceDelete ||
          skillPatch ||
          mcpServerPatch ||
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
      .use(createEntitlementsController(deps.pool, access))
      .use(createBillingController(deps.pool, access))
      .use(
        createBriefController(
          { pool: deps.pool, tzdbVersion: deps.tzdbVersion, timeContext },
          access,
        ),
      )
      .use(createWorkspaceController(access, deps.pool))
      .use(createStorageController(deps.pool, access))
      .use(
        createModelProviderController(
          {
            pool: deps.pool,
            modelTransport: deps.modelTransport,
            // Only sync cross-feature grants when proactiveService is mounted (full runtime/schema),
            // keeping isolated model-provider schema tests decoupled from identity/memory tables.
            onDefaultModelChanged:
              deps.onDefaultModelChanged ??
              (deps.pool && deps.proactiveService
                ? async (client, ownerId) => {
                    // Reconcile inherited memory & proactive grants atomically inside the
                    // same owner-locked transaction as the default-model change.
                    await syncDefaultAccountMemoryGrantInTx(client, ownerId);
                    await syncDefaultProactiveServiceInTx(client, ownerId);
                  }
                : undefined),
          },
          access,
        ),
      )
      .use(
        createAccountController(
          {
            accountService: deps.accountService,
            invitedAccountService: deps.invitedAccountService,
            registrationMode,
            captchaVerifier: captcha,
            signupService:
              deps.signupService ??
              (captcha && deps.pool ? createSignupService(deps.pool) : undefined),
            pool: deps.pool,
            timeContext,
          },
          access,
        ),
      )
      .use(createApprovalController({ pool: deps.pool, timeContext }, access))
      .use(createExternalActionController(deps.pool, deps.externalActionConfig ?? {}, access))
      .use(createFollowupNoticeController(deps.pool, access))
      .use(
        createBotController(deps.pool, access, {
          validateToolCatalogBudget:
            deps.validateBotToolCatalogBudget ?? validateBotToolCatalogBudget,
        }),
      )
      .use(createSkillController(deps.pool, access))
      .use(createTaskController({ pool: deps.pool, timeContext }, access))
      .use(createMemoryController(deps.memoryService, access))
      .use(createFeishuController(deps.pool, access))
      .use(createOfficeLearningController(deps.officeLearning ?? null, access))
      .use(createOfficeWriteController(officeWrite ?? null, access))
      .use(createEmailConnectorController(emailConnector, access))
      .use(createRemoteMcpController(remoteMcp, access))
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
            email:
              deps.pool && deps.emailConnector?.standing
                ? createEmailProactiveAccess(deps.pool, deps.emailConnector.standing)
                : undefined,
            projections: deps.activityProjections,
          },
          access,
        ),
      )
      .use(createTencentDocsController(deps.pool, access))
      .use(createNewsController(deps.pool, access))
      .use(createChannelsController(deps.pool, access))
      .use(createLocalBrowserController(deps.pool, access))
      .use(
        createConversationController(
          {
            pool: deps.pool,
            timeContext,
            harness: deps.harness,
            runDriver: deps.runDriver,
            modelTransport: deps.modelTransport,
            officeLearning: deps.officeLearning,
            proactiveService: deps.proactiveService,
            remoteMcpOptions: deps.remoteMcpOptions,
          },
          access,
        ),
      )
  );
}
export type App = ReturnType<typeof createApp>;
