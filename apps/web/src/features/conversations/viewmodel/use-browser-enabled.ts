'use client';

import { queryKeys, useAppQuery } from '@/shared/http/query-client';
import { readMeFlags } from '@/shared/http/read-queries';

export function useBrowserEnabled(check = true): boolean {
  const { data } = useAppQuery({
    queryKey: queryKeys.meFlags,
    queryFn: ({ signal }) => readMeFlags(signal),
    enabled: check,
    staleTime: 60_000,
  });
  return check && data?.interactive_browser_enabled === true;
}
