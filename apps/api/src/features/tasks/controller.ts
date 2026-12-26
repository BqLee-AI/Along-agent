import { Elysia } from 'elysia';
import {
  RecurringCommandSchema,
  RecurringReminderListSchema,
  RecurringReminderSchema,
} from '@along/contracts';
import type { PoolClient } from 'pg';
import { withOwnerTransaction } from '../../db/transaction.js';
import { forbidden, notReady, validationError } from '../../platform/errors.js';
import { lockViewerAccess, type Actor } from '../identity/public.js';
import type { TimeContext } from '../time/public.js';
import type { CancelDeps } from './public.js';
import type { HttpAccess } from '../../http/access.js';
import { queryOf } from '../../http/access.js';
import { okEnvelope } from '../../http/errors.js';
import { responses } from '../../http/model.js';
import { literalUuidAt } from '../../http/request/path.js';
import {
  requestCancel,
  getTaskDetail,
  getTaskEvents,
  listTasksForOwner,
  applyRecurringReminder,
  listRecurringReminders,
  createManualReminder,
  readTaskCreationDefaults,
} from './public.js';
import * as model from './model.js';
const recurringPath = '/api/v1/recurring-reminders';
export const taskWriteScopes = ['/api/v1/tasks', recurringPath] as const;
function taskId(path: string) {
  return literalUuidAt(path, 3, 'task not found');
}
export function createTaskController(
  deps: CancelDeps & { timeContext: TimeContext },
  access: HttpAccess,
) {
  const expectedOrigin = URL.parse(process.env.APP_ORIGIN ?? 'http://localhost:3000')?.origin;
  const parse = access.parser();
  function viewer(actor: Actor) {
    const { ownerId, sessionId } = actor;
    if (!sessionId) throw forbidden('请先登录 Along。');
    const { pool } = deps;
    if (!pool) throw notReady('database unavailable');
    return <T>(work: (client: PoolClient) => Promise<T>) =>
      withOwnerTransaction(pool, ownerId, async (client) => {
        // Session revocation/deactivation and disclosure or mutation must not race.
        if (!(await lockViewerAccess(client, ownerId, sessionId))) throw forbidden();
        return work(client);
      });
  }
  return new Elysia({ name: 'tasks', strictPath: true })
    .resolve({ as: 'local' }, async ({ request }) => ({
      actor: await access.requireActor(request),
      requestId: access.requestId(request),
    }))
    .get(
      recurringPath,
      async ({ actor, requestId }) =>
        okEnvelope(
          await viewer(actor)((client) => listRecurringReminders(client, actor.ownerId)),
          requestId,
        ),
      { response: responses(RecurringReminderListSchema) },
    )
    .post(
      recurringPath,
      async ({ actor, request, requestId }) => {
        const transaction = viewer(actor);
        if (!expectedOrigin || request.headers.get('origin') !== expectedOrigin)
          throw forbidden('Origin mismatch');
        // Parse explicitly after session and Origin admission; the common parser enforces CSRF
        // and the body limit before taking transaction locks.
        const parsed = RecurringCommandSchema.safeParse(await parse({ request }));
        if (!parsed.success)
          throw validationError(parsed.error.issues[0]?.message ?? '请核对重复提醒设置。');
        return okEnvelope(
          await transaction((client) =>
            applyRecurringReminder(client, actor.ownerId, parsed.data, deps.timeContext),
          ),
          requestId,
        );
      },
      { parse: 'none', response: responses(RecurringReminderSchema) },
    )
    .get(
      '/api/v1/tasks',
      async ({ actor, request, requestId }) =>
        okEnvelope(await listTasksForOwner(deps, actor.ownerId, queryOf(request)), requestId),
      { response: responses(model.TaskListSchema) },
    )
    .post(
      '/api/v1/tasks',
      async ({ actor, request, requestId }) => {
        const transaction = viewer(actor);
        if (!expectedOrigin || request.headers.get('origin') !== expectedOrigin)
          throw forbidden('Origin mismatch');
        const parsed = model.CreateManualTaskBodySchema.safeParse(await parse({ request }));
        if (!parsed.success)
          throw validationError(parsed.error.issues[0]?.message ?? '请检查提醒内容与时间。');
        return okEnvelope(
          await transaction((client) =>
            createManualReminder(client, actor.ownerId, parsed.data, deps.timeContext),
          ),
          requestId,
        );
      },
      { parse: 'none', response: responses(model.TaskItemSchema) },
    )
    .get(
      '/api/v1/tasks/defaults',
      async ({ actor, requestId }) =>
        okEnvelope(
          await viewer(actor)((client) =>
            readTaskCreationDefaults(client, actor.ownerId, deps.timeContext),
          ),
          requestId,
        ),
      { response: responses(model.TaskCreationDefaultsSchema) },
    )
    .get(
      '/api/v1/tasks/:id',
      async ({ actor, path, requestId }) =>
        okEnvelope(await getTaskDetail(deps, actor.ownerId, taskId(path)), requestId),
      { response: responses(model.TaskDetailSchema) },
    )
    .get(
      '/api/v1/tasks/:id/events',
      async ({ actor, path, request, requestId }) =>
        okEnvelope(
          await getTaskEvents(deps, actor.ownerId, taskId(path), queryOf(request)),
          requestId,
        ),
      { response: responses(model.TaskEventsSchema) },
    )
    .post(
      '/api/v1/tasks/:id/actions/cancel',
      async ({ actor, params, body, requestId }) =>
        okEnvelope(await requestCancel(deps, actor.ownerId, params.id, body), requestId),
      {
        parse: access.parser(),
        // Check the ID after reading JSON, but before validating the body schema.
        transform: ({ path, params }) => {
          params.id = taskId(path);
        },
        body: model.CancelBodySchema,
        response: responses(model.CancelResultSchema),
      },
    );
}
