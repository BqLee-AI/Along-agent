import { BackgroundPauseStateSchema, OversightSchema } from '@along/contracts';
import type { BackgroundPauseAction } from '@along/contracts';
import { getEnvelope, postWithCsrf } from '@/shared/http/client';

const path = '/api/v1/oversight';

export async function readOversight(signal: AbortSignal) {
  return OversightSchema.parse(await getEnvelope(path, signal));
}

export async function writeBackgroundPause(action: BackgroundPauseAction, signal: AbortSignal) {
  return BackgroundPauseStateSchema.parse(
    await postWithCsrf(`${path}/background-pause`, { action }, signal),
  );
}
