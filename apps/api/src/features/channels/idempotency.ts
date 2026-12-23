import type { ChannelKind } from './types.js';

export type DeliveryIdempotencyInput =
  | { sourceKind: 'reminder'; taskId: string; fireAtUtc: string; channelKind: ChannelKind }
  | { sourceKind: 'news'; editionId: string; channelKind: ChannelKind }
  | { sourceKind: 'bot_run'; runId: string; channelKind: ChannelKind }
  | { sourceKind: 'standing'; runId: string; channelKind: ChannelKind }
  | { sourceKind: 'proactive'; matterId: string; revision: number; channelKind: ChannelKind }
  | {
      sourceKind: 'approval_notice';
      approvalKind: 'reminder' | 'document' | 'external_action';
      approvalId: string;
      channelKind: ChannelKind;
    }
  | { sourceKind: 'im_run_reply'; runId: string; channelKind: ChannelKind }
  | { sourceKind: 'im_cmd_reply'; inboundMessageId: string; channelKind: ChannelKind };

/** Derive the deterministic upstream client_id bound to a persistent delivery row. */
export function deriveClientId(deliveryId: string): string {
  return `along-dlv-${deliveryId}`;
}

/**
 * Split idempotency keys by business fact so multiple approvals, replies, and
 * background events from the same Run never collapse into one delivery row.
 */
export function buildDeliveryIdempotencyKey(input: DeliveryIdempotencyInput): string {
  switch (input.sourceKind) {
    case 'reminder':
      return `reminder:${input.taskId}:${input.fireAtUtc}:${input.channelKind}`;
    case 'news':
      return `news:${input.editionId}:${input.channelKind}`;
    case 'bot_run':
      return `bot_run:${input.runId}:${input.channelKind}`;
    case 'standing':
      return `standing:${input.runId}:${input.channelKind}`;
    case 'proactive':
      return `proactive:${input.matterId}:${input.revision}:${input.channelKind}`;
    case 'approval_notice':
      return `approval_notice:${input.approvalKind}:${input.approvalId}:${input.channelKind}`;
    case 'im_run_reply':
      return `im_run_reply:${input.runId}:${input.channelKind}`;
    case 'im_cmd_reply':
      return `im_cmd_reply:${input.inboundMessageId}:${input.channelKind}`;
  }
}
