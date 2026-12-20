import { createHash, createHmac, randomUUID } from 'node:crypto';

export type RunnerScope = { ownerId: string; runId?: string };

export function runnerHeaders(
  secret: string,
  path: string,
  body: string,
  { ownerId, runId }: RunnerScope,
) {
  const timestamp = String(Date.now());
  const nonce = randomUUID();
  // Sign the exact UTF-8 payload sent by fetch, not a re-encoded JSON object.
  const digest = createHash('sha256').update(body).digest('hex');
  const signature = createHmac('sha256', secret)
    .update(['POST', path, timestamp, nonce, ownerId, runId ?? '', digest].join('\n'))
    .digest('hex');
  return {
    'X-Along-Runner-Timestamp': timestamp,
    'X-Along-Runner-Nonce': nonce,
    'X-Along-Runner-Owner': ownerId,
    ...(runId && { 'X-Along-Runner-Run': runId }),
    'X-Along-Runner-Signature': signature,
  };
}
