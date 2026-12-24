import { z } from 'zod';
import { parseApiData, postWithCsrf, readEnvelope } from '@/shared/http/client';

const base = '/api/v1/proactive-service';
const policy = z.object({
  enabled: z.boolean(),
  document: z.boolean(),
  calendar: z.boolean(),
  email: z.boolean().default(false),
  memory: z.boolean(),
  draft: z.boolean(),
  channel: z.enum(['along', 'wechat']),
  ordinary: z.enum(['timely', 'morning', 'evening', 'silent']),
  interruptWhen: z.string().optional(),
});
export type ProactivePolicy = z.infer<typeof policy>;
const destination = z.object({
  provider_id: z.string(),
  model_id: z.string(),
  version_id: z.string(),
});
const settings = z.object({
  policy,
  destination: destination.nullable(),
  availableDestination: destination.nullable(),
  wechatAvailable: z.boolean(),
  status: z.enum(['off', 'waiting', 'ready', 'reapprove', 'retrying']),
});
export type ProactiveSettingsView = z.infer<typeof settings>;
export const matterStatus = z.enum(['watching', 'open', 'waiting', 'todo', 'resolved', 'stopped']);
export const matterStatusLabel = {
  watching: '观察中',
  open: '进行中',
  waiting: '等待确认',
  todo: '待办',
  resolved: '已收尾',
  stopped: '已停止',
} satisfies Record<z.infer<typeof matterStatus>, string>;
const matterHeader = z.object({
  id: z.string().uuid(),
  conversationId: z.string().uuid(),
  status: matterStatus,
  replies: z.array(
    z.object({
      id: z.string().uuid(),
      text: z.string(),
      state: z.enum(['pending', 'processed', 'cancelled']),
      sentAt: z.string(),
    }),
  ),
});
const matter = z.discriminatedUnion('availability', [
  matterHeader.extend({ availability: z.literal('unavailable') }),
  matterHeader.extend({
    availability: z.literal('available'),
    title: z.string(),
    summary: z.string(),
    whyNow: z.string(),
    waitingFor: z.string().nullable(),
    draftRevision: z.number().int().nullable(),
    deadline: z.string().nullable(),
    delivery: z.enum(['pending', 'sending', 'accepted', 'failed', 'unknown', 'skipped']).nullable(),
    citations: z.array(
      z.object({
        title: z.string(),
        url: z.string().nullable(),
        sourceId: z.string(),
        version: z.string(),
        paragraph: z.string(),
        quote: z.string(),
        observedAt: z.string(),
        modifiedAt: z.string().nullable(),
      }),
    ),
  }),
]);
export type ProactiveMatter = z.infer<typeof matter>;
const brief = z.array(
  z.object({
    id: z.string().uuid(),
    botId: z.string().uuid(),
    conversationId: z.string().uuid(),
    title: z.string(),
    summary: z.string(),
    waitingFor: z.string().nullable(),
    status: matterStatus,
    availableAt: z.string(),
  }),
);
export type ProactiveBriefEntry = z.infer<typeof brief>[number];
export type ProactiveFeedback =
  | { id: string; command: 'reply'; text: string }
  | { id: string; command: 'stop' | 'brief' | 'later' | 'todo' | 'continue' };

async function get<T>(
  path: string,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  return parseApiData(
    readEnvelope(await fetch(`${base}${path}`, { signal, cache: 'no-store' })),
    schema,
  );
}

function post<T>(path: string, body: object, schema: z.ZodType<T, z.ZodTypeDef, unknown>) {
  return parseApiData(postWithCsrf(`${base}${path}`, body), schema);
}

export const proactiveApi = {
  settings: (signal?: AbortSignal) => get('', settings, signal),
  save: (
    policy: ProactivePolicy,
    selectedDestination: ProactiveSettingsView['availableDestination'],
  ) => post('/settings', { policy, destination: selectedDestination }, settings),
  matter: (id: string, signal?: AbortSignal) =>
    get(`/conversations/${encodeURIComponent(id)}`, matter.nullable(), signal),
  brief: (signal?: AbortSignal, options?: { live?: boolean }) =>
    get(options?.live ? '/brief?live=1' : '/brief', brief, signal),
  feedback: (id: string, value: ProactiveFeedback) =>
    post(
      `/conversations/${encodeURIComponent(id)}/feedback`,
      value,
      z.object({ recorded: z.literal(true) }),
    ),
  draftHref: (id: string, revision: number) =>
    `${base}/matters/${encodeURIComponent(id)}/drafts/${revision}`,
};
