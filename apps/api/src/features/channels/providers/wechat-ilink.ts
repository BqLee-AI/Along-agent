import { randomBytes } from 'node:crypto';
import QRCode from 'qrcode';
import { z } from 'zod';
import {
  credentialKey,
  decryptCredential,
  encryptCredential,
} from '../../../platform/crypto/index.js';
import { notReady } from '../../../platform/errors.js';
import type { ChannelAdapter, ChannelCapabilities, ChannelSendResult } from '../types.js';

const DEFAULT_ORIGIN = 'https://ilinkai.weixin.qq.com';
const CHANNEL_VERSION = '3.0.0';
const APP_HEADERS = { 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': '196608' };
// Leave room for the start notification inside the Native Host's 35-second request.
export const WECHAT_ILINK_POLL_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * Tencent iLink does not expose a read-only receipt lookup by client_id.
 * Deliveries entering unknown stay unknown without polling or probe resends.
 */
export const WECHAT_ILINK_CAPABILITIES: ChannelCapabilities = Object.freeze({
  supportsReceiptLookup: false,
});

const credentialSchema = z.object({
  origin: z.string(),
  token: z.string().regex(/^[\x21-\x7e]+$/),
  botId: z.string().min(1),
  recipient: z.string().min(1),
});
const pairingSchema = z.discriminatedUnion('status', [
  z.object({
    qrcode: z.string().min(1).max(4096),
    origin: z.string(),
    status: z.enum(['waiting', 'scanned', 'pin_required']),
  }),
  z.object({
    status: z.literal('activation_required'),
    credential: credentialSchema,
    cursor: z.string(),
  }),
]);
const deliveryCredentialSchema = credentialSchema.extend({ contextToken: z.string().min(1) });
const baseInfo = { channel_version: CHANNEL_VERSION, bot_agent: 'Along/1.0.0' };
const qrResponseSchema = z.object({
  qrcode: z.string().min(1).max(4096),
  qrcode_img_content: z.string().min(1).max(2048),
});
const pollResponseSchema = z.object({
  status: z.string(),
  redirect_host: z.string().optional(),
  baseurl: z.string().optional(),
  bot_token: z.string().optional(),
  ilink_bot_id: z.string().optional(),
  ilink_user_id: z.string().optional(),
});
const receiptSchema = z.object({
  ret: z.number().int().optional(),
  errcode: z.number().int().optional(),
  message_id: z.union([z.string(), z.number()]).optional(),
});
const updatesSchema = z.object({
  ret: z.number().optional(),
  errcode: z.number().optional(),
  get_updates_buf: z.string().optional(),
  msgs: z.array(z.unknown()).optional(),
});
const activationMessageSchema = z.object({
  from_user_id: z.string(),
  message_type: z.literal(1),
  group_id: z.literal('').optional(),
  context_token: z.string().min(1),
  item_list: z.array(
    z.object({ type: z.number(), text_item: z.object({ text: z.string() }).optional() }),
  ),
});

export type WechatIlinkPairing = z.infer<typeof pairingSchema>;
export type WechatIlinkCredential = z.infer<typeof deliveryCredentialSchema>;
export type WechatIlinkPoll =
  | { status: WechatIlinkPairing['status']; pairing: WechatIlinkPairing }
  | { status: 'expired' }
  | { status: 'bound'; credential: WechatIlinkCredential };

type FetchWechat = (input: string | URL, init?: RequestInit) => Promise<Response>;

// Provider-supplied hosts must stay within Tencent's WeChat API domain.
function trustedOrigin(value: string): string {
  const url = new URL(value);
  if (
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    !/^(?:[a-z0-9-]+\.)+weixin\.qq\.com$/.test(url.hostname)
  )
    throw new Error('Invalid WeChat API origin');
  return url.origin;
}

function post(body: unknown, token?: string): RequestInit {
  return {
    method: 'POST',
    headers: {
      ...APP_HEADERS,
      'Content-Type': 'application/json',
      AuthorizationType: 'ilink_bot_token',
      'X-WECHAT-UIN': Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64'),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  };
}

function validReceiptMessageId(messageId: string | number | undefined): string | undefined {
  if (typeof messageId === 'string' && /^[1-9][0-9]{0,19}$/.test(messageId)) return messageId;
  // Require safe integers so large JSON numbers are never silently rounded into a wrong receipt ID.
  if (typeof messageId === 'number' && Number.isSafeInteger(messageId) && messageId > 0)
    return String(messageId);
  return undefined;
}

function classifyHttp429(bodyText: string): ChannelSendResult {
  if (bodyText.trim().length === 0) {
    return { status: 'failed', failureCode: 'http_429', retryable: true, transportInvoked: true };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(bodyText);
  } catch {
    return { status: 'unknown', failureCode: 'ambiguous_http_429', transportInvoked: true };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { status: 'unknown', failureCode: 'ambiguous_http_429', transportInvoked: true };
  }
  const record = raw as Record<string, unknown>;
  // Any non-empty message_id (even opaque non-numeric strings) or success code on 429 is ambiguous.
  if (
    record.ret === 0 ||
    record.errcode === 0 ||
    (Object.hasOwn(record, 'message_id') &&
      record.message_id !== null &&
      record.message_id !== undefined &&
      record.message_id !== '')
  ) {
    return { status: 'unknown', failureCode: 'ambiguous_http_429', transportInvoked: true };
  }
  const parsed = receiptSchema.safeParse(raw);
  if (
    !parsed.success ||
    ((parsed.data.ret === undefined || parsed.data.ret === 0) &&
      (parsed.data.errcode === undefined || parsed.data.errcode === 0))
  ) {
    return { status: 'unknown', failureCode: 'ambiguous_http_429', transportInvoked: true };
  }
  return { status: 'failed', failureCode: 'http_429', retryable: true, transportInvoked: true };
}

/** Reuse the legacy purpose strings so migrated ciphertext keeps identical AAD. */
export const wechatIlinkCredentialPurpose = (kind: 'binding' | 'pairing', id: string) =>
  `wechat:${kind}:${id}`;

function openSecret(
  kind: 'binding' | 'pairing',
  ownerId: string,
  id: string,
  ciphertext: string,
): unknown {
  return JSON.parse(
    decryptCredential(credentialKey(), ownerId, wechatIlinkCredentialPurpose(kind, id), ciphertext),
  );
}

function sealSecret(
  kind: 'binding' | 'pairing',
  ownerId: string,
  id: string,
  data: object,
): string {
  return encryptCredential(
    credentialKey(),
    ownerId,
    wechatIlinkCredentialPurpose(kind, id),
    JSON.stringify(data),
  );
}

export function sealWechatIlinkBinding(
  ownerId: string,
  id: string,
  credential: WechatIlinkCredential,
): string {
  return sealSecret('binding', ownerId, id, credential);
}

export function sealWechatIlinkPairing(
  ownerId: string,
  id: string,
  pairing: WechatIlinkPairing,
): string {
  return sealSecret('pairing', ownerId, id, pairing);
}

export function openWechatIlinkPairing(
  ownerId: string,
  id: string,
  ciphertext: string,
): WechatIlinkPairing {
  return pairingSchema.parse(openSecret('pairing', ownerId, id, ciphertext));
}

export function createWechatIlinkProvider(
  fetcher: FetchWechat = (input, init) => fetch(input, init),
) {
  const send: ChannelAdapter['send'] = async (
    ciphertext,
    ownerId,
    bindingId,
    recipient,
    text,
    clientId,
    options,
  ): Promise<ChannelSendResult> => {
    let url: URL;
    let init: RequestInit;
    try {
      const credential = deliveryCredentialSchema.parse(
        openSecret('binding', ownerId, bindingId, ciphertext),
      );
      if (credential.recipient !== recipient) {
        return {
          status: 'failed',
          failureCode: 'recipient_mismatch',
          retryable: false,
          transportInvoked: false,
        };
      }
      url = new URL('/ilink/bot/sendmessage', trustedOrigin(credential.origin));
      init = post(
        {
          msg: {
            from_user_id: '',
            to_user_id: recipient,
            client_id: clientId,
            message_type: 2,
            message_state: 2,
            context_token: credential.contextToken,
            item_list: [{ type: 1, text_item: { text } }],
          },
          base_info: baseInfo,
        },
        credential.token,
      );
    } catch {
      return {
        status: 'failed',
        failureCode: 'credential_unavailable',
        retryable: false,
        transportInvoked: false,
      };
    }

    // Final deadline check immediately before invoking the HTTP transport.
    if (options?.expiresAt) {
      const current = (options.now ?? (() => new Date()))();
      if (options.expiresAt.getTime() <= current.getTime()) {
        return { status: 'skipped', failureCode: 'past_fire_window_after_permit' };
      }
    }

    try {
      const response = await fetcher(url, init);
      if (response.status === 429) {
        // A body read error could hide an upstream receipt; never downgrade it to an empty 429.
        let bodyText: string;
        try {
          bodyText = await response.text();
        } catch {
          return { status: 'unknown', failureCode: 'ambiguous_http_429', transportInvoked: true };
        }
        return classifyHttp429(bodyText);
      }
      if (response.status === 408 || response.status >= 500) {
        return {
          status: 'unknown',
          failureCode: `http_${response.status}`,
          transportInvoked: true,
        };
      }
      if (response.status >= 400) {
        return {
          status: 'failed',
          failureCode: `http_${response.status}`,
          retryable: false,
          transportInvoked: true,
        };
      }
      if (!response.ok) {
        return {
          status: 'unknown',
          failureCode: `http_${response.status}`,
          transportInvoked: true,
        };
      }
      const receipt = receiptSchema.safeParse(await response.json());
      if (!receipt.success) {
        return { status: 'unknown', failureCode: 'invalid_receipt', transportInvoked: true };
      }
      const { ret, errcode, message_id: messageId } = receipt.data;
      if ((ret !== undefined && ret !== 0) || (errcode !== undefined && errcode !== 0)) {
        return {
          status: 'failed',
          failureCode: `ilink_${errcode ?? ret}`,
          retryable: false,
          transportInvoked: true,
        };
      }
      const receiptId = validReceiptMessageId(messageId);
      if (ret === 0 || errcode === 0 || receiptId) {
        return receiptId
          ? { status: 'accepted', receiptId, transportInvoked: true }
          : { status: 'accepted', transportInvoked: true };
      }
      return { status: 'unknown', failureCode: 'missing_receipt', transportInvoked: true };
    } catch {
      return { status: 'unknown', failureCode: 'transport_error', transportInvoked: true };
    }
  };

  return {
    kind: 'wechat_ilink' as const,
    capabilities: WECHAT_ILINK_CAPABILITIES,
    async begin() {
      try {
        const response = await fetcher(
          `${DEFAULT_ORIGIN}/ilink/bot/get_bot_qrcode?bot_type=3`,
          post({ local_token_list: [] }),
        );
        if (!response.ok) throw new Error('WeChat QR request failed');
        const data = qrResponseSchema.parse(await response.json());
        return {
          pairing: {
            qrcode: data.qrcode,
            origin: DEFAULT_ORIGIN,
            status: 'waiting',
          } satisfies WechatIlinkPairing,
          qrDataUrl: await QRCode.toDataURL(data.qrcode_img_content, { width: 256 }),
        };
      } catch {
        throw notReady('WeChat pairing unavailable');
      }
    },

    async poll(pairing: WechatIlinkPairing, pin?: string): Promise<WechatIlinkPoll> {
      const unchanged = { status: pairing.status, pairing };
      try {
        if (pairing.status === 'activation_required') {
          const { credential, cursor } = pairing;
          const response = await fetcher(
            new URL('/ilink/bot/getupdates', trustedOrigin(credential.origin)),
            post({ base_info: baseInfo, get_updates_buf: cursor }, credential.token),
          );
          if (!response.ok) return unchanged;
          const updates = updatesSchema.parse(await response.json());
          if (updates.ret === -14 || updates.errcode === -14) return { status: 'expired' };
          if (updates.ret || updates.errcode) return unchanged;
          for (const candidate of updates.msgs ?? []) {
            const message = activationMessageSchema.safeParse(candidate);
            if (
              message.success &&
              message.data.from_user_id === credential.recipient &&
              message.data.item_list.some(
                (item) => item.type === 1 && item.text_item?.text.trim() === '绑定',
              )
            ) {
              return {
                status: 'bound',
                credential: { ...credential, contextToken: message.data.context_token },
              };
            }
          }
          return {
            status: pairing.status,
            pairing: { ...pairing, cursor: updates.get_updates_buf || cursor },
          };
        }
        const url = new URL('/ilink/bot/get_qrcode_status', trustedOrigin(pairing.origin));
        url.searchParams.set('qrcode', pairing.qrcode);
        if (pin !== undefined) url.searchParams.set('verify_code', pin);
        const response = await fetcher(url, {
          headers: APP_HEADERS,
          redirect: 'error',
          signal: AbortSignal.timeout(WECHAT_ILINK_POLL_TIMEOUT_MS),
        });
        if (!response.ok) return unchanged;
        const data = pollResponseSchema.parse(await response.json());
        if (data.status.includes('need_verifycode')) {
          return { status: 'pin_required', pairing: { ...pairing, status: 'pin_required' } };
        }
        switch (data.status) {
          case 'scaned':
            return { status: 'scanned', pairing: { ...pairing, status: 'scanned' } };
          case 'scaned_but_redirect': {
            const nextOrigin = data.redirect_host
              ? trustedOrigin(`https://${data.redirect_host}`)
              : pairing.origin;
            return {
              status: 'scanned',
              pairing: { ...pairing, origin: nextOrigin, status: 'scanned' },
            };
          }
          case 'expired':
          case 'verify_code_blocked':
          case 'binded_redirect':
            return { status: 'expired' };
          case 'confirmed': {
            const credential = credentialSchema.safeParse({
              origin: data.baseurl ? trustedOrigin(data.baseurl) : pairing.origin,
              token: data.bot_token,
              botId: data.ilink_bot_id,
              recipient: data.ilink_user_id,
            });
            if (!credential.success) return { status: 'expired' };
            const value = credential.data;
            await fetcher(new URL('/ilink/bot/msg/notifystart', trustedOrigin(value.origin)), {
              ...post({ base_info: baseInfo }, value.token),
              signal: AbortSignal.timeout(3000),
            })
              .then((response) => response.body?.cancel())
              .catch(() => undefined);
            return {
              status: 'activation_required',
              pairing: { status: 'activation_required', credential: value, cursor: '' },
            };
          }
          default:
            return unchanged;
        }
      } catch {
        return unchanged;
      }
    },

    send,
  } satisfies ChannelAdapter & {
    begin(): Promise<{ pairing: WechatIlinkPairing; qrDataUrl: string }>;
    poll(pairing: WechatIlinkPairing, pin?: string): Promise<WechatIlinkPoll>;
  };
}

// Callers must hold a committed send permit (or explicit user-triggered /test check) before calling.
export const sendWechatIlink = createWechatIlinkProvider((input, init) => fetch(input, init)).send;
