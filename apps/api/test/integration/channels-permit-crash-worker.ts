import { appendFile } from 'node:fs/promises';
import { Pool } from 'pg';
import {
  deliverOneChannelItem,
  type ChannelDeliveryCandidate,
} from '../../src/features/channels/public.js';

const [connectionString, candidateJson, sendLogPath] = process.argv.slice(2);
if (!connectionString || !candidateJson || !sendLogPath) {
  throw new Error('missing crash worker arguments');
}
const candidate = JSON.parse(candidateJson) as ChannelDeliveryCandidate;
const pool = new Pool({ connectionString, max: 2 });

async function main() {
  try {
    await deliverOneChannelItem(pool, candidate, {
      verifySource: async () => ({ ok: true }),
      send: async (_ciphertext, _ownerId, _bindingId, _recipient, _text, clientId) => {
        // Record the single outbound call, signal the parent that permit COMMIT succeeded,
        // and stay blocked until the parent kills this process with SIGKILL.
        await appendFile(sendLogPath, `${clientId}\n`, 'utf8');
        process.send?.({ phase: 'permit_committed', clientId });
        await new Promise(() => undefined);
        return { status: 'accepted', receiptId: 'unreachable' };
      },
    });
  } finally {
    await pool.end();
  }
}

void main();
