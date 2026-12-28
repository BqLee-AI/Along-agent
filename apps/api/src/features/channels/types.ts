export const CHANNEL_KINDS = ['wechat_ilink', 'feishu_bot'] as const;
export type ChannelKind = (typeof CHANNEL_KINDS)[number];

export const DELIVERY_SOURCE_KINDS = [
  'reminder',
  'news',
  'bot_run',
  'standing',
  'proactive',
  'approval_notice',
  'im_run_reply',
  'im_cmd_reply',
] as const;
export type DeliverySourceKind = (typeof DELIVERY_SOURCE_KINDS)[number];

export const NOTIFICATION_SOURCE_KINDS = [
  'reminder',
  'news',
  'standing',
  'proactive',
  'approval_notice',
] as const;
export type NotificationSourceKind = (typeof NOTIFICATION_SOURCE_KINDS)[number];

export const DELIVERY_STATUSES = [
  'pending',
  'sending',
  'accepted',
  'failed',
  'unknown',
  'skipped',
] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];
export type ChannelDeliveryRecordStatus = DeliveryStatus | 'unbound';

export const INBOUND_STATUSES = [
  'received',
  'processing',
  'admitted',
  'handled',
  'replied',
  'rejected',
  'ignored',
  'expired',
] as const;
export type InboundStatus = (typeof INBOUND_STATUSES)[number];

export type ChannelSendResult =
  | { status: 'accepted'; receiptId?: string; transportInvoked?: boolean }
  | { status: 'failed'; failureCode?: string; retryable?: boolean; transportInvoked?: boolean }
  | { status: 'unknown'; failureCode?: string; transportInvoked?: boolean }
  | { status: 'skipped'; failureCode: 'past_fire_window_after_permit'; transportInvoked?: false };

export interface ChannelSendOptions {
  /** Final deadline rechecked immediately before invoking the HTTP transport. */
  expiresAt?: Date | null;
  now?: () => Date;
}

export interface ChannelCapabilities {
  /** True only when the upstream protocol exposes a read-only lookup by client_id. */
  readonly supportsReceiptLookup: boolean;
}

export interface ChannelAdapter {
  readonly kind: ChannelKind;
  readonly capabilities: ChannelCapabilities;
  send(
    ciphertext: string,
    ownerId: string,
    bindingId: string,
    recipient: string,
    text: string,
    clientId: string,
    options?: ChannelSendOptions,
  ): Promise<ChannelSendResult>;
}
