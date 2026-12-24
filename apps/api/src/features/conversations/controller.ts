import { Elysia } from 'elysia';
import type { HttpAccess } from '../../http/access.js';
import { idempotencyKeyOf, queryOf } from '../../http/access.js';
import { jsonResponse, okEnvelope } from '../../http/errors.js';
import { extensionCorsHeaders, isAllowedExtensionOrigin } from '../../http/extension-policy.js';
import { errorResponses, responses } from '../../http/model.js';
import { literalUuidAt } from '../../http/request/path.js';
import { ApplicationError, notFound, validationError } from '../../platform/errors.js';
import type { ConversationDeps } from '../../agent/execution/contracts.js';
import { getConversationFollowups, revokeConversationFollowup } from '../followups/public.js';
import { isMatterConversation } from '../proactive-service/public.js';
import {
  startConversationRun,
  startIdleCompact,
  cancelConversationRun,
  getRunView,
  resumeConversationRun,
  continueConversationPause,
  requestConversationPause,
  getCompactReceipt,
  requestRuntimeCompactPause,
} from '../../agent/run/public.js';
import {
  downloadMessageAttachment,
  downloadRunArtifact,
  getConversationBot,
  getConversationList,
  getConversationMessages,
  getConversationRuns,
  getConversationDetail,
  listRunArtifactsByRunIds,
  requirePool,
  toRunArtifactView,
} from './public.js';
import { withOwnerRead } from '../../db/transaction.js';
import { isActiveOwner } from '../identity/public.js';
import { isExtensionTokenBoundLeaseRun } from '../local-browser/public.js';
import { forbidden } from '../../platform/errors.js';
import { readBrowserReportAttachment } from './browser-reports.js';
import { controlBrowser, readBrowserArtifact, readBrowserView } from './browser-use.js';
import { streamRun, subscribeRun } from './run-event-response.js';
import { ActionKeySchema, ConversationEventsQuerySchema } from './schemas.js';
import * as model from './model.js';
export const conversationWriteScopes = ['/api/v1/conversations/'] as const;
function conversationId(path: string) {
  return literalUuidAt(path, 3, 'conversation not found');
}
function validateConversationPath({ path, params }: { path: string; params: { id: string } }) {
  params.id = conversationId(path);
}
function validateRunPath({ path, params }: { path: string; params: { id: string; run: string } }) {
  params.id = literalUuidAt(path, 3, 'Run not found');
  params.run = literalUuidAt(path, 5, 'Run not found');
}
function actionKey(request: Request) {
  const key = idempotencyKeyOf(request);
  if (!ActionKeySchema.safeParse(key).success) throw validationError('invalid compact request');
  return key!;
}
function sseCorsHeaders(request: Request): Record<string, string> | undefined {
  const origin = request.headers.get('origin')?.trim() || null;
  if (!origin || !isAllowedExtensionOrigin(origin)) return undefined;
  return extensionCorsHeaders(origin);
}
export function createConversationController(deps: ConversationDeps, access: HttpAccess) {
  return new Elysia({ name: 'conversations', strictPath: true })
    .resolve({ as: 'local' }, async ({ request }) => ({
      actor: await access.requireActor(request),
      requestId: access.requestId(request),
    }))
    .get(
      '/api/v1/conversations',
      async ({ actor, request, requestId }) =>
        okEnvelope(await getConversationList(deps, actor.ownerId, queryOf(request)), requestId),
      { response: responses(model.ConversationListPageSchema) },
    )
    .post(
      '/api/v1/conversations/messages',
      async ({ actor, request, body, requestId }) => {
        if (
          actor.authKind === 'extension_token' &&
          (body.workspace_ids !== undefined ||
            body.browser_use !== undefined ||
            body.attachment_ids !== undefined)
        ) {
          throw new ApplicationError(
            403,
            'FORBIDDEN',
            'extension token cannot invoke workspace, attachment, or interactive browser authority',
            { reason: 'EXTENSION_SCOPE_DENIED' },
          );
        }
        const started = await startConversationRun(
          deps,
          actor.ownerId,
          requestId,
          body,
          idempotencyKeyOf(request),
          actor.sessionId,
          request.signal,
          { extensionTokenId: actor.extensionTokenId, authKind: actor.authKind },
        );
        return streamRun(deps, started, actor, requestId, sseCorsHeaders(request));
      },
      { parse: access.parser(), body: model.SendMessageBodySchema, response: errorResponses },
    )
    .get(
      '/api/v1/conversations/:id',
      async ({ actor, request, path, requestId }) =>
        okEnvelope(
          await getConversationDetail(
            deps,
            actor.ownerId,
            conversationId(path),
            queryOf(request),
            actor.authKind === 'extension_token',
            actor.sessionId,
          ),
          requestId,
        ),
      { response: responses(model.ConversationDetailSchema) },
    )
    .get(
      '/api/v1/conversations/:id/followups',
      async ({ actor, path, request, requestId }) =>
        okEnvelope(
          await getConversationFollowups(
            deps,
            actor,
            conversationId(path),
            new URL(request.url).searchParams.get('after'),
          ),
          requestId,
        ),
      { response: responses(model.FollowupPageSchema) },
    )
    .post(
      '/api/v1/conversations/:id/followups/:followup/actions/cancel',
      async ({ actor, path, requestId }) =>
        okEnvelope(
          await revokeConversationFollowup(
            deps,
            actor,
            conversationId(path),
            literalUuidAt(path, 5, 'followup not found'),
          ),
          requestId,
        ),
      {
        parse: access.parser(),
        body: model.CancelFollowupBodySchema,
        response: responses(model.FollowupViewSchema),
      },
    )
    .get(
      '/api/v1/conversations/:id/bot',
      async ({ actor, path, query, requestId }) => {
        const id = conversationId(path);
        const relation = await getConversationBot(
          deps,
          actor.ownerId,
          id,
          actor.authKind === 'extension_token',
        );
        // Keep the old shape for strict clients, and classify only after the owner check.
        if (query.include_kind !== '1') return okEnvelope(relation, requestId);
        const proactive = await isMatterConversation(requirePool(deps), actor.ownerId, id);
        return okEnvelope({ ...relation, kind: proactive ? 'proactive' : 'ordinary' }, requestId);
      },
      { query: model.ConversationBotQuerySchema, response: responses(model.ConversationBotSchema) },
    )
    .get(
      '/api/v1/conversations/:id/messages',
      async ({ actor, request, path, requestId }) =>
        okEnvelope(
          await getConversationMessages(
            deps,
            actor.ownerId,
            conversationId(path),
            queryOf(request),
            actor.authKind === 'extension_token',
          ),
          requestId,
        ),
      { response: responses(model.ConversationMessagePageSchema) },
    )
    .get(
      '/api/v1/conversations/:id/messages/:messageId/attachments/:attachmentId',
      async ({ actor, path }) => {
        const convId = literalUuidAt(path, 3, 'attachment not found');
        const messageId = literalUuidAt(path, 5, 'attachment not found');
        const attachmentId = literalUuidAt(path, 7, 'attachment not found');
        const downloaded = await downloadMessageAttachment(requirePool(deps), {
          ownerId: actor.ownerId,
          conversationId: convId,
          messageId,
          attachmentId,
        });
        return new Response(new Uint8Array(downloaded.bytes), {
          headers: {
            'content-type': downloaded.contentType,
            'content-disposition': downloaded.contentDisposition,
            'x-content-type-options': 'nosniff',
            'cache-control': 'private, no-store',
          },
        });
      },
      { response: errorResponses },
    )
    .get(
      '/api/v1/conversations/:id/runs',
      async ({ actor, request, path, requestId }) =>
        okEnvelope(
          await getConversationRuns(
            deps,
            actor.ownerId,
            conversationId(path),
            queryOf(request),
            actor.sessionId,
            actor.extensionTokenId ?? null,
            actor.authKind,
            actor.authKind === 'extension_token',
          ),
          requestId,
        ),
      { response: responses(model.ConversationRunPageSchema) },
    )
    .get(
      '/api/v1/conversations/runs/:runId/artifacts',
      async ({ actor, path, requestId }) => {
        const runId = literalUuidAt(path, 4, 'artifact not found');
        const items = await withOwnerRead(requirePool(deps), actor.ownerId, async (client) => {
          if (!(await isActiveOwner(client, actor.ownerId))) {
            throw forbidden('owner authorization revoked');
          }
          const runRow = (
            await client.query<{ conversation_id: string }>(
              'SELECT conversation_id FROM agent_runs WHERE owner_id=$1 AND id=$2',
              [actor.ownerId, runId],
            )
          ).rows[0];
          if (!runRow) throw notFound('Run not found');
          const grouped = await listRunArtifactsByRunIds(
            client,
            actor.ownerId,
            runRow.conversation_id,
            [runId],
          );
          return (grouped.get(runId) ?? []).map(toRunArtifactView);
        });
        return okEnvelope({ items }, requestId);
      },
      { response: errorResponses },
    )
    .get(
      '/api/v1/conversations/runs/:runId/artifacts/:artifactId',
      async ({ actor, path }) => {
        const runId = literalUuidAt(path, 4, 'artifact not found');
        const artifactId = literalUuidAt(path, 6, 'artifact not found');
        const downloaded = await downloadRunArtifact(requirePool(deps), {
          ownerId: actor.ownerId,
          runId,
          artifactId,
        });
        return new Response(new Uint8Array(downloaded.bytes), {
          headers: {
            'content-type': downloaded.contentType,
            'content-disposition': downloaded.contentDisposition,
            'x-content-type-options': 'nosniff',
            'cache-control': 'private, no-store',
          },
        });
      },
      { response: errorResponses },
    )
    .get(
      '/api/v1/conversations/runs/:runId/browser-report',
      async ({ actor, path }) => {
        const runId = literalUuidAt(path, 4, 'Browser report not found');
        const markdown = await readBrowserReportAttachment(requirePool(deps), actor, runId);
        if (markdown === undefined) throw notFound('Browser report not found');
        return new Response(markdown, {
          headers: {
            'content-type': 'text/markdown; charset=utf-8',
            'content-disposition': `attachment; filename="task-report-${runId}.md"`,
            'cache-control': 'private, no-store',
            'x-content-type-options': 'nosniff',
          },
        });
      },
      { response: errorResponses },
    )
    .get(
      '/api/v1/conversations/runs/:runId/browser',
      async ({ actor, path, requestId }) => {
        const runId = literalUuidAt(path, 4, 'Browser Run not found');
        const view = await readBrowserView(requirePool(deps), actor, runId);
        return jsonResponse(200, okEnvelope(view, requestId), requestId, {
          'cache-control': 'private, no-store',
        });
      },
      { response: errorResponses },
    )
    .post(
      '/api/v1/conversations/runs/:runId/browser',
      async ({ actor, path, body, requestId }) => {
        const runId = literalUuidAt(path, 4, 'Browser Run not found');
        const view = await controlBrowser(requirePool(deps), actor, runId, body);
        return jsonResponse(200, okEnvelope(view, requestId), requestId, {
          'cache-control': 'private, no-store',
        });
      },
      { parse: access.parser(), response: errorResponses },
    )
    .get(
      '/api/v1/conversations/runs/:runId/browser/files/:fileId',
      async ({ actor, path }) => {
        const runId = literalUuidAt(path, 4, 'Browser file not found');
        const fileId = literalUuidAt(path, 7, 'Browser file not found');
        const file = await readBrowserArtifact(requirePool(deps), actor, runId, fileId);
        const name = encodeURIComponent(file.name).replace(
          /['()*]/gu,
          (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
        );
        return new Response(file.content, {
          headers: {
            'content-type': 'application/octet-stream',
            'content-disposition': `attachment; filename="download"; filename*=UTF-8''${name}`,
            'cache-control': 'private, no-store',
            'x-content-type-options': 'nosniff',
          },
        });
      },
      { response: errorResponses },
    )
    .get(
      '/api/v1/conversations/:id/runs/:run',
      async ({ actor, path, request, requestId }) =>
        okEnvelope(
          await getRunView(
            deps,
            actor.ownerId,
            literalUuidAt(path, 3, 'Run not found'),
            literalUuidAt(path, 5, 'Run not found'),
            queryOf(request).format === 'wechat-v1',
            actor.sessionId,
            actor.extensionTokenId,
            actor.authKind,
          ),
          requestId,
        ),
      { response: responses(model.RunViewSchema) },
    )
    .get(
      '/api/v1/conversations/:id/runs/:run/events',
      async ({ actor, request, path, requestId }) => {
        const id = literalUuidAt(path, 3, 'Run not found');
        const run = literalUuidAt(path, 5, 'Run not found');
        const parsed = ConversationEventsQuerySchema.safeParse(queryOf(request));
        if (
          !parsed.success ||
          parsed.data.run_id !== undefined ||
          new URL(request.url).searchParams.has('limit')
        )
          throw validationError('invalid events query');
        return subscribeRun(
          deps,
          actor,
          id,
          run,
          requestId,
          parsed.data.after_seq ?? null,
          sseCorsHeaders(request),
        );
      },
      { response: errorResponses },
    )
    .get(
      '/api/v1/conversations/:id/runs/:run/compacts/:pause',
      async ({ actor, path, requestId }) =>
        okEnvelope(
          await getCompactReceipt(
            deps,
            actor.ownerId,
            literalUuidAt(path, 3, 'compact operation not found'),
            literalUuidAt(path, 5, 'compact operation not found'),
            literalUuidAt(path, 7, 'compact operation not found'),
          ),
          requestId,
        ),
      { response: responses(model.CompactReceiptSchema) },
    )
    .post(
      '/api/v1/conversations/:id/actions/compact',
      async ({ actor, request, params, requestId }) => {
        const conversationId = params.id;
        const result = await startIdleCompact(
          deps,
          actor.ownerId,
          conversationId,
          requestId,
          actionKey(request),
        );
        return okEnvelope(
          result.status === 'no_content'
            ? { status: 'no_content' as const, run_id: null, pause_id: null }
            : await getCompactReceipt(
                deps,
                actor.ownerId,
                conversationId,
                result.runId,
                result.pauseId,
              ),
          requestId,
        );
      },
      {
        parse: access.parser(),
        transform: validateConversationPath,
        body: model.CompactRunBodySchema,
        response: responses(model.IdleCompactResultSchema),
      },
    )
    .post(
      '/api/v1/conversations/:id/runs/:run/actions/cancel',
      async ({ actor, params, body, requestId }) =>
        okEnvelope(
          await cancelConversationRun(
            deps,
            actor.ownerId,
            params.id,
            params.run,
            requestId,
            body,
            undefined,
            actor.sessionId,
            actor.extensionTokenId,
            actor.authKind,
          ),
          requestId,
        ),
      {
        parse: access.parser(),
        transform: validateRunPath,
        body: model.CancelRunBodySchema,
        response: responses(model.RunViewSchema),
      },
    )
    .post(
      '/api/v1/conversations/:id/runs/:run/actions/resume',
      async ({ actor, request, params, body, requestId }) => {
        // Extension tokens may ONLY resume an active local-browser Run bound to the exact
        // same owner_id and extension_token_id; document/reminder/cloud/foreign Runs return 403.
        if (actor.authKind === 'extension_token') {
          const bound =
            Boolean(actor.extensionTokenId) &&
            (await isExtensionTokenBoundLeaseRun(requirePool(deps), {
              ownerId: actor.ownerId,
              runId: params.run,
              extensionTokenId: actor.extensionTokenId!,
            }));
          if (!bound) {
            throw forbidden('extension token can only resume its own bound local browser run', {
              reason: 'EXTENSION_RESUME_FORBIDDEN',
            });
          }
        }
        return streamRun(
          deps,
          await resumeConversationRun(deps, actor.ownerId, params.id, params.run, requestId, body),
          actor,
          requestId,
          sseCorsHeaders(request),
        );
      },
      {
        parse: access.parser(),
        transform: validateRunPath,
        body: model.ResumeRunBodySchema,
        response: errorResponses,
      },
    )
    .post(
      '/api/v1/conversations/:id/runs/:run/actions/pause',
      async ({ actor, request, params, body, requestId }) =>
        okEnvelope(
          await requestConversationPause(
            deps,
            actor.ownerId,
            params.id,
            params.run,
            body,
            idempotencyKeyOf(request),
          ),
          requestId,
        ),
      {
        parse: access.parser(),
        transform: validateRunPath,
        body: model.PauseRunBodySchema,
        response: responses(model.PauseResultSchema),
      },
    )
    .post(
      '/api/v1/conversations/:id/runs/:run/actions/continue',
      async ({ actor, request, params, body, requestId }) =>
        streamRun(
          deps,
          await continueConversationPause(
            deps,
            actor.ownerId,
            params.id,
            params.run,
            requestId,
            body,
            idempotencyKeyOf(request),
          ),
          actor,
          requestId,
        ),
      {
        parse: access.parser(),
        transform: validateRunPath,
        body: model.ContinueRunBodySchema,
        response: errorResponses,
      },
    )
    .post(
      '/api/v1/conversations/:id/runs/:run/actions/compact',
      async ({ actor, request, params, requestId }) => {
        const pending = await requestRuntimeCompactPause(
          deps,
          actor.ownerId,
          params.id,
          params.run,
          'manual_compact',
          actionKey(request),
        );
        return okEnvelope(
          await getCompactReceipt(deps, actor.ownerId, params.id, params.run, pending.pause_id),
          requestId,
        );
      },
      {
        parse: access.parser(),
        transform: validateRunPath,
        body: model.CompactRunBodySchema,
        response: responses(model.CompactReceiptSchema),
      },
    );
}
