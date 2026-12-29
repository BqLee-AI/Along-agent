'use client';

import { useCallback, useMemo } from 'react';
import { queryOptions, useQuery } from '@tanstack/react-query';
import { queryKeys, useAppOwnerId, useAppQueryClient } from '@/shared/http/query-client';
import { EntitlementsSessionChanged, readEntitlements } from '../model/billing';

export function useEntitlements() {
  const client = useAppQueryClient();
  const ownerId = useAppOwnerId();
  const options = useMemo(
    () =>
      queryOptions({
        queryKey: queryKeys.entitlements,
        queryFn: ({ signal }) => readEntitlements(ownerId, signal),
        enabled: (query) => !(query.state.error instanceof EntitlementsSessionChanged),
        staleTime: 30_000,
        // Use the QueryClient's shared focus handling; don't start a timer in each consumer.
        refetchOnWindowFocus: 'always',
      }),
    [ownerId],
  );
  const query = useQuery(options, client);
  const recheck = useCallback(
    () =>
      void client.refetchQueries(
        { queryKey: queryKeys.entitlements, exact: true },
        {
          cancelRefetch: false,
        },
      ),
    [client],
  );
  const read = useCallback(async () => {
    const error = client.getQueryState(options.queryKey)?.error;
    if (error instanceof EntitlementsSessionChanged) throw error;
    return client.fetchQuery(options);
  }, [client, options]);
  const refresh = useCallback(async () => {
    const filter = { queryKey: queryKeys.entitlements, exact: true };
    // A pre-write GET may still be in flight. Do not reuse it to reconcile usage.
    await client.cancelQueries(filter);
    await client.invalidateQueries({ ...filter, refetchType: 'none' });
    return read();
  }, [client, read]);

  return {
    data: query.isError ? null : (query.data ?? null),
    failed: query.isError,
    loading: query.isPending || query.isFetching,
    sessionChanged: query.error instanceof EntitlementsSessionChanged,
    recheck,
    read,
    refresh,
  };
}
