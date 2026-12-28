'use client';

import { useCallback, useMemo } from 'react';
import type { z } from 'zod';
import { queryKeys, useAppInfiniteQuery } from '@/shared/http/query-client';
import { readAccountCollection } from '../model/account-actions';
import type { AccountCollection } from '../model/account-actions';

/** Read-only cursor pagination over a protected account collection; never replays a write. */
export function useAccountCollection<T extends { id: string }>(
  path: AccountCollection,
  schema: z.ZodType<{ items: T[]; next_cursor: string | null }>,
) {
  const query = useAppInfiniteQuery({
    queryKey: queryKeys.accountCollection(path),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => readAccountCollection(path, schema, undefined, pageParam),
    getNextPageParam: (lastPage) => lastPage.next_cursor ?? undefined,
  });

  const items = useMemo(() => query.data?.pages.flatMap((page) => page.items) ?? [], [query.data]);
  const cursor = query.data?.pages.at(-1)?.next_cursor ?? null;
  const busy = query.isPending || query.isFetchingNextPage || query.isRefetching;
  const error = query.isError
    ? query.error instanceof Error
      ? query.error.message
      : '读取失败'
    : null;

  const load = useCallback(
    async (next: string | null = null) => {
      if (next) await query.fetchNextPage();
      else await query.refetch();
    },
    [query.fetchNextPage, query.refetch],
  );

  return { items, cursor, busy, error, load };
}
