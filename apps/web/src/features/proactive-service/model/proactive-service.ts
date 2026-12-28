import { z } from 'zod';
import { getEnvelope, postWithCsrf, unwrapApiData } from '@/shared/http/client';
import type { ApiClient, EdenData } from '@/shared/http/eden';

type ProactiveRoutes = ApiClient['api']['v1']['proactive-service'];

export type ProactiveSettingsView = EdenData<ProactiveRoutes['get']>;
export type ProactivePolicy = ProactiveSettingsView['policy'];
export type ProactiveMatter = NonNullable<
  EdenData<ReturnType<ProactiveRoutes['conversations']>['get']>
>;
export type ProactiveBriefEntry = EdenData<ProactiveRoutes['brief']['get']>[number];

export const matterStatus = z.enum(['watching', 'open', 'waiting', 'todo', 'resolved', 'stopped']);
export const matterStatusLabel = {
  watching: '观察中',
  open: '进行中',
  waiting: '等待确认',
  todo: '待办',
  resolved: '已收尾',
  stopped: '已停止',
} satisfies Record<z.infer<typeof matterStatus>, string>;

export type ProactiveFeedback =
  | { id: string; command: 'reply'; text: string }
  | { id: string; command: 'stop' | 'brief' | 'later' | 'todo' | 'continue' };

const base = '/api/v1/proactive-service';

function ensureSettings(data: ProactiveSettingsView): ProactiveSettingsView {
  if (!data || typeof data !== 'object' || !('policy' in data) || !data.policy) {
    throw new Error('主动服务配置响应格式无效。');
  }
  return data;
}

export const proactiveApi = {
  settings: (signal?: AbortSignal) =>
    unwrapApiData(getEnvelope<ProactiveSettingsView>(base, signal).then(ensureSettings)),
  save: (
    policy: ProactivePolicy,
    selectedDestination: ProactiveSettingsView['availableDestination'],
  ) =>
    unwrapApiData(
      postWithCsrf<ProactiveSettingsView>(`${base}/settings`, {
        policy,
        destination: selectedDestination,
      }).then(ensureSettings),
    ),
  matter: (id: string, signal?: AbortSignal) =>
    unwrapApiData(
      getEnvelope<ProactiveMatter | null>(
        `${base}/conversations/${encodeURIComponent(id)}`,
        signal,
      ),
    ),
  brief: (signal?: AbortSignal, options?: { live?: boolean }) =>
    unwrapApiData(
      getEnvelope<ProactiveBriefEntry[]>(
        `${base}${options?.live ? '/brief?live=1' : '/brief'}`,
        signal,
      ),
    ),
  feedback: (id: string, value: ProactiveFeedback) =>
    unwrapApiData(
      postWithCsrf<{ recorded: true }>(
        `${base}/conversations/${encodeURIComponent(id)}/feedback`,
        value,
      ),
    ),
  draftHref: (id: string, revision: number) =>
    `${base}/matters/${encodeURIComponent(id)}/drafts/${revision}`,
};
