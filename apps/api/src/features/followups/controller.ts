import { FollowupNoticesSchema } from '@along/contracts';
import { Elysia } from 'elysia';
import type { Pool } from 'pg';
import type { HttpAccess } from '../../http/access.js';
import { okEnvelope } from '../../http/errors.js';
import { responses } from '../../http/model.js';
import { getRecentFollowupNotices } from './controls.js';

export const followupNoticesPath = '/api/v1/followup-notices';

export function createFollowupNoticeController(pool: Pool | null, access: HttpAccess) {
  return new Elysia({ name: 'followup-notices', strictPath: true }).get(
    followupNoticesPath,
    async ({ request }) => {
      const actor = await access.requireActor(request);
      return okEnvelope(await getRecentFollowupNotices(pool, actor), access.requestId(request));
    },
    { response: responses(FollowupNoticesSchema) },
  );
}
