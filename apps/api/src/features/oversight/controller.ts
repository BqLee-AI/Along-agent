import type { Pool } from 'pg';
import { Elysia } from 'elysia';
import {
  BackgroundPauseCommandSchema,
  BackgroundPauseStateSchema,
  OversightSchema,
  UsageSummarySchema,
  type ActivityEntry,
} from '@along/contracts';
import { withOwnerRead } from '../../db/transaction.js';
import {
  configuredAppOrigin,
  matchesConfiguredOrigin,
  requireSignedSession,
  type HttpAccess,
} from '../../http/access.js';
import { okEnvelope } from '../../http/errors.js';
import { responses } from '../../http/model.js';
import { forbidden, notReady, unauthorized, validationError } from '../../platform/errors.js';
import { readTaskActivity } from '../tasks/public.js';
import { readApprovalActivity } from '../approvals/public.js';
import { readViewerAccess } from '../identity/public.js';
import { readUsageSummary } from '../model-providers/public.js';
import type { EmailProactiveAccess } from '../email-connectors/public.js';
import type { OfficeLearning } from '../office-connectors/public.js';
import { readProactiveActivity } from '../proactive-service/public.js';
import { listStandingTaskRunProjection } from '../standing-tasks/public.js';
import type { TimeContext } from '../time/public.js';
import type { ActivityProjection, ActivityQuery } from './activity-projection.js';
import { readBoundaries } from './boundaries.js';
import { updateBackgroundPause } from './pause.js';
import { backgroundPauseGate } from './pause-gate.js';
import { activityLimit, readTimeline } from './timeline.js';

const path = '/api/v1/oversight';
export const oversightWriteScopes = [`${path}/background-pause`] as const;

async function readStandingActivity(
  pool: Pool,
  { ownerId, limit }: ActivityQuery,
): Promise<ActivityEntry[]> {
  const runs = await withOwnerRead(pool, ownerId, (client) =>
    listStandingTaskRunProjection(client, ownerId, { limit }),
  );
  const entries: ActivityEntry[] = [];
  for (const {
    taskId,
    id,
    status,
    recordedAt,
    trigger,
    slotAt,
    slotDisplay,
    startedAt,
    reason,
    delivery,
  } of runs) {
    const href = `/tasks?${new URLSearchParams({ tab: 'standing', taskId, runId: id })}`;
    entries.push({
      id: `standing-run:${id}`,
      category: 'standing',
      status,
      recordedAt,
      label: trigger === 'trial' ? '常事 · 立即试跑' : '常事 · 到点运行',
      href,
      standingRun: { trigger, slotAt, slotDisplay, startedAt, reason },
    });
    if (delivery) {
      const { status, recordedAt, channel, dueAt, permittedAt, reason } = delivery;
      entries.push({
        id: `standing-delivery:${id}`,
        category: 'delivery',
        status,
        recordedAt,
        label: '常事投递',
        href,
        standingDelivery: { channel, dueAt, permittedAt, reason },
      });
    }
  }
  return entries;
}

export function createOversightController(
  deps: {
    pool: Pool | null;
    time: TimeContext;
    office: OfficeLearning | undefined;
    email?: EmailProactiveAccess | undefined;
    projections: readonly ActivityProjection[] | undefined;
  },
  access: HttpAccess,
  origin = process.env.APP_ORIGIN ?? 'http://localhost:3000',
) {
  const expectedOrigin = configuredAppOrigin(origin);
  const parse = access.parser();
  const projections: ActivityProjection[] = [
    { label: '提醒事件', read: readTaskActivity },
    { label: '审批', read: readApprovalActivity },
    {
      label: '主动服务',
      read: (pool, query) => readProactiveActivity(pool, query, deps.office, undefined, deps.email),
    },
    { label: '常事', read: readStandingActivity },
    ...(deps.projections ?? []),
  ];
  const loginRequired = () => unauthorized('请先登录 Along。');
  async function signed(request: Request) {
    const { ownerId, sessionId } = requireSignedSession(
      await access.requireActor(request),
      loginRequired,
    );
    if (!deps.pool) throw notReady('暂时无法读取行迹与边界。');
    return { ownerId, sessionId, pool: deps.pool };
  }
  async function recheck(pool: Pool, ownerId: string, sessionId: string) {
    if (
      !(await withOwnerRead(pool, ownerId, (client) =>
        readViewerAccess(client, ownerId, sessionId),
      ))
    )
      throw unauthorized('会话已失效，请重新登录。');
  }
  return new Elysia({ name: 'oversight', strictPath: true })
    .get(
      path,
      async ({ request, set }) => {
        set.headers['cache-control'] = 'no-store';
        const { ownerId, sessionId, pool } = await signed(request);
        await recheck(pool, ownerId, sessionId);
        const [pause, timeline, boundaries] = await Promise.all([
          backgroundPauseGate.readBackgroundPause(pool, ownerId),
          readTimeline(pool, { ownerId, sessionId, limit: activityLimit }, projections),
          readBoundaries(pool, ownerId),
        ]);
        // A source can take time to read. A session revoked mid-read must not
        // receive a previously assembled snapshot; do not hold locks over I/O.
        await recheck(pool, ownerId, sessionId);
        return okEnvelope({ pause, timeline, boundaries }, access.requestId(request));
      },
      { response: responses(OversightSchema) },
    )
    .get(
      '/api/v1/me/usage-summary',
      async ({ request, set }) => {
        set.headers['cache-control'] = 'no-store';
        const { ownerId, sessionId, pool } = await signed(request);
        await recheck(pool, ownerId, sessionId);
        const usage = await readUsageSummary(pool, ownerId);
        await recheck(pool, ownerId, sessionId);
        return okEnvelope(usage, access.requestId(request));
      },
      { response: responses(UsageSummarySchema) },
    )
    .post(
      oversightWriteScopes[0],
      async ({ request, set }) => {
        set.headers['cache-control'] = 'no-store';
        const { ownerId, sessionId, pool } = await signed(request);
        if (!matchesConfiguredOrigin(request, expectedOrigin))
          throw forbidden('无法验证暂停操作的请求来源。');
        const input = BackgroundPauseCommandSchema.safeParse(await parse({ request }));
        if (!input.success) throw validationError('无效的后台暂停操作。');
        const result = await updateBackgroundPause(
          pool,
          { ownerId, sessionId },
          input.data.action,
          deps.time,
        );
        return okEnvelope(result, access.requestId(request));
      },
      { parse: 'none', response: responses(BackgroundPauseStateSchema) },
    );
}
