import 'server-only';

import { OversightSchema } from '@along/contracts';
import type { Oversight } from '@along/contracts';
import { apiGet } from '@/shared/http/server';
import type { ApiResult } from '@/shared/http/server';
import { pageReturnTo } from '@/shared/session/navigation';
import type { PageQuery } from '@/shared/session/navigation';

export async function loadOversight(query: PageQuery): Promise<ApiResult<Oversight>> {
  const result = await apiGet(
    (api) => api.api.v1.oversight.get(),
    pageReturnTo('/activity', query),
  );
  if (!result.ok) return result;
  const parsed = OversightSchema.safeParse(result.data);
  return parsed.success
    ? { ok: true, data: parsed.data }
    : { ok: false, status: 502, code: null, requestId: null, message: '行迹与边界响应格式有误。' };
}
