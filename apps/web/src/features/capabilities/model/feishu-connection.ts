import { readCsrfToken } from '@/shared/http/client';
import type { ApiClient, EdenData } from '@/shared/http/eden';

const base = '/api/v1/office/feishu/bot';

export type FeishuBotStatus = EdenData<ApiClient['api']['v1']['office']['feishu']['bot']['get']>;
export type FeishuBotAction = 'scan' | 'cancel' | 'disconnect';

const PNG_DATA_URL = /^data:image\/png;base64,[A-Za-z0-9+/=]+$/;

function assertFeishuBotStatus(data: unknown): FeishuBotStatus {
  if (!data || typeof data !== 'object' || !('state' in data)) {
    throw new Error('飞书机器人状态格式无效。');
  }
  const value = data as FeishuBotStatus;
  if (value.state === 'waiting') {
    const target = URL.parse(value.scan?.url ?? '');
    if (
      target?.origin !== 'https://open.feishu.cn' ||
      target.pathname !== '/page/launcher' ||
      target.username ||
      target.password ||
      !PNG_DATA_URL.test(value.scan?.qr ?? '')
    ) {
      throw new Error('飞书扫码链接校验失败。');
    }
  }
  return value;
}

async function readStatus(response: Response, message: string): Promise<FeishuBotStatus> {
  if (!response.ok) throw new Error(message);
  const body = (await response.json()) as { data?: unknown };
  return assertFeishuBotStatus(body?.data);
}

export async function readFeishuBotStatus(signal: AbortSignal) {
  return readStatus(
    await fetch(base, { signal, cache: 'no-store' }),
    '无法查看机器人连接，请重试。',
  );
}

export async function changeFeishuBotConnection(action: FeishuBotAction, signal?: AbortSignal) {
  const csrf = await readCsrfToken(signal);
  return readStatus(
    await fetch(`${base}/${action}`, {
      method: 'POST',
      headers: { 'x-csrf-token': csrf },
      signal,
    }),
    '操作失败，请重试。',
  );
}
