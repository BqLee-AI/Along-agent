import type { Pool } from 'pg';
import type { ProviderRealtimeTest, ProviderRealtimeTestResult } from '@along/contracts';
import { withOwnerTransaction } from '../../../db/transaction.js';
import { ApplicationError, validationError } from '../../../platform/errors.js';
import { credentialKey, decryptCredential } from '../configuration/crypto.js';
import { ownedProvider, validateRealtimeWsUrl } from '../configuration/service.js';
import { lockOwner } from '../run-binding.js';
import { externalFailure } from './errors.js';
import { OutboundError, outboundWsConnect } from './outbound.js';

const DEFAULT_GEMINI_LIVE_WS_BASE =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

export interface RealtimeUpstreamTarget {
  protocol: 'openai_realtime_ws' | 'gemini_live_ws';
  wsUrl: string;
  headers: Record<string, string>;
  model: string;
}

/**
 * Derives the exact upstream WebSocket URL and authentication headers for a realtime
 * model provider. Supports both official endpoints and OpenAI/Gemini-compatible relays.
 */
export function buildRealtimeUpstreamTarget(input: {
  protocol: 'openai_realtime_ws' | 'gemini_live_ws';
  baseUrl: string;
  realtimeWsUrl: string | null;
  model: string;
  apiKey: string | null;
}): RealtimeUpstreamTarget {
  const model = input.model.trim();
  if (!model) {
    throw new ApplicationError(
      502,
      'REALTIME_PROVIDER_UNSUPPORTED',
      '实时模型标识（realtime_model）不能为空。',
    );
  }

  if (input.protocol === 'openai_realtime_ws') {
    let url: URL;
    if (input.realtimeWsUrl) {
      url = new URL(input.realtimeWsUrl);
    } else {
      if (!input.baseUrl) {
        throw new ApplicationError(
          502,
          'REALTIME_PROVIDER_UNSUPPORTED',
          '缺少 OpenAI Realtime WS 地址或 Base URL。',
        );
      }
      const base = new URL(input.baseUrl);
      base.protocol = base.protocol === 'http:' ? 'ws:' : 'wss:';
      const cleaned = base.pathname.replace(/\/+$/, '');
      base.pathname = cleaned.endsWith('/realtime') ? cleaned : `${cleaned}/realtime`;
      url = base;
    }
    url.searchParams.set('model', model);
    const headers: Record<string, string> = {
      'OpenAI-Beta': 'realtime=v1',
    };
    if (input.apiKey) headers.Authorization = `Bearer ${input.apiKey}`;
    return {
      protocol: 'openai_realtime_ws',
      wsUrl: url.toString(),
      headers,
      model,
    };
  }

  // gemini_live_ws
  const url = new URL(input.realtimeWsUrl || DEFAULT_GEMINI_LIVE_WS_BASE);
  const headers: Record<string, string> = {};
  if (input.apiKey) {
    // Official Google AI Studio BidiGenerateContent expects `?key=...`; compatible relays
    // also accept `x-goog-api-key`. Attach both cleanly when key is configured.
    url.searchParams.set('key', input.apiKey);
    headers['x-goog-api-key'] = input.apiKey;
  }
  return {
    protocol: 'gemini_live_ws',
    wsUrl: url.toString(),
    headers,
    model,
  };
}

/**
 * Probes an account's realtime WebSocket endpoint using SSRF-safe DNS-pinned RFC 6455
 * handshake and protocol-level session verification (OpenAI `session.created` or
 * Gemini `setup` -> `setupComplete`). Never returns or logs plaintext API keys.
 */
export async function testProviderRealtime(
  pool: Pool,
  ownerId: string,
  id: string,
  input: ProviderRealtimeTest,
  connectWs: typeof outboundWsConnect = outboundWsConnect,
  signal?: AbortSignal,
): Promise<ProviderRealtimeTestResult> {
  const row = await withOwnerTransaction(pool, ownerId, async (client) => {
    await lockOwner(client, ownerId);
    const current = await ownedProvider(client, ownerId, id);
    const action = input.credential?.action ?? 'keep';
    const nextWsUrl =
      input.realtime_ws_url !== undefined
        ? input.realtime_ws_url === ''
          ? null
          : input.realtime_ws_url
        : current.realtime_ws_url;
    const endpointChanged =
      (input.base_url !== undefined && input.base_url !== current.base_url) ||
      (input.realtime_ws_url !== undefined && nextWsUrl !== current.realtime_ws_url);
    if (endpointChanged && current.credential_ciphertext && action === 'keep') {
      throw validationError('changing endpoint requires replacing or clearing the credential');
    }
    return current;
  });

  const protocol = input.realtime_protocol ?? row.realtime_protocol;
  if (protocol === 'none') {
    throw new ApplicationError(
      502,
      'REALTIME_PROVIDER_UNSUPPORTED',
      '请先选择实时协议（OpenAI Realtime WS 或 Gemini Live WS）。',
    );
  }
  const realtimeWsUrl =
    input.realtime_ws_url !== undefined
      ? input.realtime_ws_url === ''
        ? null
        : input.realtime_ws_url
      : row.realtime_ws_url;
  if (realtimeWsUrl) validateRealtimeWsUrl(realtimeWsUrl);

  const baseUrl = input.base_url ?? row.base_url;
  const model =
    (input.realtime_model !== undefined ? input.realtime_model : row.realtime_model) ??
    row.default_model_id ??
    '';

  const action = input.credential ?? { action: 'keep' as const };
  const apiKey =
    action.action === 'replace'
      ? action.api_key
      : action.action === 'clear'
        ? null
        : row.credential_ciphertext
          ? decryptCredential(credentialKey(), ownerId, id, row.credential_ciphertext)
          : null;

  const target = buildRealtimeUpstreamTarget({
    protocol,
    baseUrl,
    realtimeWsUrl,
    model,
    apiKey,
  });

  const probeSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(12_000)])
    : AbortSignal.timeout(12_000);
  const start = performance.now();

  let ws;
  try {
    ws = await connectWs(target.wsUrl, {
      headers: target.headers,
      signal: probeSignal,
      timeoutMs: 12_000,
    });
  } catch (error) {
    if (error instanceof OutboundError) externalFailure(error);
    throw new ApplicationError(502, 'REALTIME_PROVIDER_UNSUPPORTED', '实时模型握手失败。');
  }

  try {
    await new Promise<void>((resolve, reject) => {
      let done = false;
      const finish = (err?: Error) => {
        if (done) return;
        done = true;
        offMsg();
        offClose();
        probeSignal.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve();
      };
      const onAbort = () =>
        finish(new ApplicationError(504, 'MODEL_PROVIDER_TIMEOUT', '实时握手探测超时。'));
      probeSignal.addEventListener('abort', onAbort, { once: true });

      const offMsg = ws.onMessage((raw) => {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          finish(
            new ApplicationError(
              502,
              'REALTIME_PROVIDER_UNSUPPORTED',
              '上游返回的实时消息不是合法 JSON。',
            ),
          );
          return;
        }
        if (target.protocol === 'openai_realtime_ws') {
          if (parsed.type === 'error') {
            finish(
              new ApplicationError(
                502,
                'REALTIME_PROVIDER_UNSUPPORTED',
                '上游 OpenAI Realtime 端点返回错误事件。',
              ),
            );
            return;
          }
          if (parsed.type === 'session.created' || parsed.type === 'session.updated') {
            finish();
            return;
          }
        } else {
          if ('error' in parsed) {
            finish(
              new ApplicationError(
                502,
                'REALTIME_PROVIDER_UNSUPPORTED',
                '上游 Gemini Live 端点返回错误响应。',
              ),
            );
            return;
          }
          if ('setupComplete' in parsed) {
            finish();
            return;
          }
        }
      });

      const offClose = ws.onClose((info) => {
        const cleanReason = info.reason
          .replace(/(?:sk-|AIza)[A-Za-z0-9_-]{8,}/g, '[redacted]')
          .trim()
          .slice(0, 180);
        if (
          info.code === 1008 &&
          /not found|not supported|bidigeneratecontent|model/i.test(cleanReason)
        ) {
          finish(
            new ApplicationError(
              502,
              'REALTIME_PROVIDER_UNSUPPORTED',
              `所选实时模型不支持实时协议或不存在：${cleanReason}`,
            ),
          );
          return;
        }
        if (info.code === 1008 || info.code === 4001 || info.code === 4003) {
          finish(
            new ApplicationError(
              502,
              'MODEL_PROVIDER_AUTHENTICATION',
              cleanReason
                ? `实时端点拒绝连接（code=${info.code}）：${cleanReason}`
                : '实时端点认证被拒绝。',
            ),
          );
          return;
        }
        finish(
          new ApplicationError(
            502,
            'REALTIME_PROVIDER_UNSUPPORTED',
            cleanReason
              ? `实时连接在完成协议确认前关闭（code=${info.code}）：${cleanReason}`
              : `实时连接在完成协议确认前关闭（code=${info.code}）。`,
          ),
        );
      });

      if (target.protocol === 'gemini_live_ws') {
        const modelPath = target.model.startsWith('models/')
          ? target.model
          : `models/${target.model}`;
        try {
          ws.sendText(
            JSON.stringify({
              setup: {
                model: modelPath,
                generationConfig: { responseModalities: ['AUDIO'] },
              },
            }),
          );
        } catch {
          finish(
            new ApplicationError(
              502,
              'REALTIME_PROVIDER_UNSUPPORTED',
              '发送 Gemini Live 握手失败。',
            ),
          );
        }
      }
    });
  } finally {
    ws.close(1000, 'probe_complete');
  }

  return {
    status: 'passed',
    protocol: target.protocol,
    latency_ms: Math.max(0, Math.round(performance.now() - start)),
  };
}
