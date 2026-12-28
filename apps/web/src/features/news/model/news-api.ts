import { z } from 'zod';
import { getEnvelope, readCsrfToken, sendEnvelope } from '@/shared/http/client';
import type { ApiClient, EdenData } from '@/shared/http/eden';

type WechatRoutes = ApiClient['api']['v1']['channels']['wechat'];
type NewsRoutes = ApiClient['api']['v1']['news'];

export type Subscription = EdenData<NewsRoutes['subscription']['get']>;
export type NewsPreferences = Omit<Subscription, 'timezone_id'>;
export type Edition = EdenData<NewsRoutes['editions']['get']>['items'][number];
export type EditionDetail = EdenData<ReturnType<NewsRoutes['editions']>['get']>;
export type WechatPair = EdenData<WechatRoutes['pair']['post']>;
export type WechatPoll = EdenData<WechatRoutes['poll']['post']>;
export type WechatTestStatus = Exclude<EdenData<WechatRoutes['test']['post']>['status'], 'skipped'>;
export type WechatChannelPreferences = EdenData<WechatRoutes['preferences']['get']>;
export type WechatInboundState = EdenData<WechatRoutes['inbound']['get']>;
export type WechatBotOption = { id: string; name: string };

const wechat = '/api/v1/channels/wechat';
const news = '/api/v1/news';
const uuid = z.string().uuid();
const qrDataUrl = z.string().regex(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/);
const httpSourceUrl = z
  .string()
  .url()
  .regex(/^https?:\/\//i);

export function readNewsCsrf(signal: AbortSignal) {
  return readCsrfToken(signal, '请重新登录 Along。');
}

export const readWechat = (signal: AbortSignal) =>
  getEnvelope<{ binding_id: string | null }>(wechat, signal);

export async function pairWechat(csrf: string, signal: AbortSignal): Promise<WechatPair> {
  const result = await sendEnvelope<WechatPair>(`${wechat}/pair`, {
    method: 'POST',
    csrf,
    signal,
  });
  qrDataUrl.parse(result.qr_data_url);
  return result;
}

export const pollWechat = (pairId: string, csrf: string, signal: AbortSignal, pin?: string) =>
  sendEnvelope<WechatPoll>(`${wechat}/poll`, {
    method: 'POST',
    csrf,
    signal,
    body: { pair_id: pairId, pin },
  });

export const testWechat = (csrf: string, signal: AbortSignal) =>
  sendEnvelope<{ status: WechatTestStatus }>(`${wechat}/test`, { method: 'POST', csrf, signal });

export const unbindWechat = (csrf: string, signal: AbortSignal) =>
  sendEnvelope<{ binding_id: string | null }>(wechat, { method: 'DELETE', csrf, signal });

export const readWechatPreferences = (signal: AbortSignal) =>
  getEnvelope<WechatChannelPreferences>(`${wechat}/preferences`, signal);

export const readWechatInbound = (signal: AbortSignal) =>
  getEnvelope<WechatInboundState>(`${wechat}/inbound`, signal);

export const writeWechatInbound = (
  body:
    | { enabled: true; binding_id: string; default_bot_id: string }
    | { enabled: false; binding_id: string },
  csrf: string,
  signal: AbortSignal,
) => sendEnvelope<WechatInboundState>(`${wechat}/inbound`, { method: 'PUT', csrf, signal, body });

export async function listWechatBots(signal: AbortSignal): Promise<WechatBotOption[]> {
  const page = await getEnvelope<{
    items: { id: string; read_only?: boolean; config: { name: string } }[];
  }>('/api/v1/bots', signal);
  return page.items
    .filter((bot) => !bot.read_only)
    .map((bot) => ({ id: bot.id, name: bot.config.name }));
}

export const writeWechatPreference = (
  body:
    | { source_kind: 'reminder' | 'approval_notice'; enabled: true; binding_id: string }
    | { source_kind: 'reminder' | 'approval_notice'; enabled: false; binding_id?: string },
  csrf: string,
  signal: AbortSignal,
) =>
  sendEnvelope<EdenData<WechatRoutes['preferences']['put']>>(`${wechat}/preferences`, {
    method: 'PUT',
    csrf,
    signal,
    body,
  });

export const readSubscription = (signal: AbortSignal) =>
  getEnvelope<Subscription>(`${news}/subscription`, signal);

export const writeSubscription = (body: NewsPreferences, csrf: string, signal: AbortSignal) =>
  sendEnvelope<Subscription>(`${news}/subscription`, { method: 'PUT', csrf, signal, body });

export const readEditions = (signal: AbortSignal) =>
  getEnvelope<{ items: Edition[] }>(`${news}/editions`, signal);

export function readEdition(id: string, signal: AbortSignal): Promise<EditionDetail> {
  const validId = uuid.parse(id);
  return getEnvelope<EditionDetail>(`${news}/editions/${validId}`, signal).then((detail) => {
    for (const item of detail.items) {
      for (const source of item.sources) {
        httpSourceUrl.parse(source.url);
      }
    }
    return detail;
  });
}
