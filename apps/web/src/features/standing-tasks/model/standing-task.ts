import { z } from 'zod';
import { ApiReadError, getEnvelope, postWithCsrf } from '@/shared/http/client';
import type { ApiClient, EdenData } from '@/shared/http/eden';

type StandingRoutes = ApiClient['api']['v1']['standing-tasks'];
type StandingByIdRoutes = ReturnType<StandingRoutes>;

type RawStandingTask = EdenData<StandingRoutes['get']>['items'][number];
type RawStandingRun = EdenData<StandingByIdRoutes['runs']['get']>['items'][number];
type RawStandingDelivery = NonNullable<RawStandingRun['delivery']>;

export type StandingTask = Omit<RawStandingTask, 'next'> & {
  next: { display: string; fireAt: string } | null;
};
export type StandingOptions = EdenData<StandingRoutes['options']['get']>;
export type StandingRun = Omit<RawStandingRun, 'delivery' | 'taskId'> & {
  taskId?: string;
  delivery:
    | (Omit<RawStandingDelivery, 'conversationId'> & {
        conversationId?: string | null;
      })
    | null;
};
export type StandingBriefEntry = EdenData<StandingRoutes['brief']['get']>['items'][number];
export type StandingDefinition = Omit<
  StandingTask,
  'id' | 'revision' | 'botName' | 'status' | 'next' | 'scheduleError'
>;
export type StandingPrefill = Pick<StandingDefinition, 'botId' | 'scope' | 'output'> & {
  sources?: StandingDefinition['sources'];
};
export type ReplyReference = { conversationId: string; messageId: string };
export type StandingAction = 'trial' | 'pause' | 'resume' | 'stop';

const candidates = z.object({
  candidates: z.array(
    z.object({
      fold_choice: z.enum(['first', 'second']),
      offset_seconds: z.number(),
      fire_at_utc: z.string(),
      display: z.string(),
    }),
  ),
});
export type FoldChoice = z.infer<typeof candidates>['candidates'][number];

const base = '/api/v1/standing-tasks';
const path = (id: string) => `${base}/${encodeURIComponent(id)}`;

export const listStandingTasks = async (signal?: AbortSignal) =>
  (await getEnvelope<{ items: StandingTask[] }>(base, signal)).items;
export const getStandingOptions = (signal?: AbortSignal) =>
  getEnvelope<StandingOptions>(`${base}/options`, signal);
export const getStandingRuns = async (id: string, signal?: AbortSignal, focusRunId?: string) =>
  (
    await getEnvelope<{ items: StandingRun[] }>(
      `${path(id)}/runs${focusRunId ? `?${new URLSearchParams({ runId: focusRunId })}` : ''}`,
      signal,
    )
  ).items;
export const getStandingBrief = async (signal?: AbortSignal) =>
  (await getEnvelope<{ items: StandingBriefEntry[] }>(`${base}/brief`, signal)).items;
export const draftHref = (id: string, runId: string) =>
  `${path(id)}/runs/${encodeURIComponent(runId)}/draft`;
export const getStandingPrefill = (reference: ReplyReference, signal?: AbortSignal) =>
  postWithCsrf<StandingPrefill>(`${base}/prefill`, reference, signal);

export function saveStandingTask(
  input: StandingDefinition,
  requestId: string,
  edit?: { id: string; revision: number },
) {
  return postWithCsrf<StandingTask>(edit ? `${path(edit.id)}/edit` : base, {
    ...input,
    requestId,
    ...(edit ? { revision: edit.revision } : {}),
  });
}

export function actOnStandingTask(
  id: string,
  action: StandingAction,
  requestId: string,
): Promise<StandingTask | { runId: string }> {
  return postWithCsrf<StandingTask | { runId: string }>(`${path(id)}/${action}`, { requestId });
}

export function foldChoices(details: unknown) {
  const parsed = candidates.safeParse(details);
  return parsed.success ? parsed.data.candidates : [];
}

export function standingError(error: unknown) {
  return error instanceof ApiReadError
    ? error.publicMessage
    : '未能确认请求结果。请重试或刷新记录。';
}

export function standingHref(taskId?: string, runId?: string, reminderStatus?: string) {
  const query = new URLSearchParams({ tab: 'standing' });
  if (taskId) query.set('taskId', taskId);
  if (taskId && runId) query.set('runId', runId);
  if (reminderStatus) query.set('status', reminderStatus);
  return `/tasks?${query}`;
}
