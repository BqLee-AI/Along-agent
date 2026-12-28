import 'server-only';

import { OversightSchema, type Oversight } from '@along/contracts';
import { readServerEnvelope, type ApiResult } from '@/shared/http/server';
import { pageReturnTo, type PageQuery } from '@/shared/session/navigation';

export async function loadOversight(query: PageQuery): Promise<ApiResult<Oversight>> {
  return readServerEnvelope((api) => api.api.v1.oversight.get(), {
    returnTo: pageReturnTo('/activity', query),
    schema: OversightSchema,
    invalidStatus: 502,
    invalidCode: null,
    invalidMessage: '行迹与边界响应格式有误。',
  });
}
