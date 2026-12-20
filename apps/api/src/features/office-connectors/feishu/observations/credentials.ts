import { openEnvelope, sealEnvelope } from '../../../../platform/crypto/index.js';
import type { FeishuBotDocxGrant } from '../docx/grant.js';

/** Decrypt historical user-identity receipts without supporting new v1 writes. */
export function openFeishuObservation(
  key: Buffer,
  ownerId: string,
  invocationId: string,
  ciphertext: string,
): unknown {
  return JSON.parse(
    openEnvelope('feishu-observation/1', [ownerId, invocationId], ciphertext, {
      key,
      layout: 'trailing-tag',
    }),
  );
}

interface BotObservationBinding {
  ownerId: string;
  runId: string;
  invocationId: string;
  grant: FeishuBotDocxGrant;
}

const domain = 'feishu-observation/2';
function botObservationParts({ ownerId, runId, invocationId, grant }: BotObservationBinding) {
  return [
    ownerId,
    runId,
    invocationId,
    grant.kind,
    grant.connectionId,
    grant.revision,
    grant.generation,
    grant.appId,
    grant.sessionId,
    grant.url,
  ];
}

export function sealFeishuBotObservation(
  key: Buffer,
  binding: BotObservationBinding,
  json: string,
) {
  return sealEnvelope(domain, botObservationParts(binding), json, { key, layout: 'trailing-tag' });
}

export function openFeishuBotObservation(
  key: Buffer,
  binding: BotObservationBinding,
  ciphertext: string,
): unknown {
  return JSON.parse(
    openEnvelope(domain, botObservationParts(binding), ciphertext, { key, layout: 'trailing-tag' }),
  );
}
