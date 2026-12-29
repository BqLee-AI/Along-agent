'use client';

import { createContext, useCallback, useContext } from 'react';
import type { ReactNode } from 'react';
import { queryKeys, useAppQuery, useAppQueryClient } from '@/shared/http/query-client';
import { readModelProviders } from '@/shared/http/read-queries';
import type { ModelCatalogSnapshot } from '../model/model-catalog';

export type CatalogChange = (current: ModelCatalogSnapshot) => ModelCatalogSnapshot;

type Catalog = {
  snapshot: ModelCatalogSnapshot;
  state: 'loading' | 'ready' | 'error';
  error: string | null;
  refresh: () => Promise<void>;
  prepareUpdate: () => (change?: CatalogChange) => void;
};

const ModelCatalogContext = createContext<Catalog | null>(null);
const emptySnapshot: ModelCatalogSnapshot = { items: [], default_selection: null };

export function ModelCatalogProvider({ children }: { children: ReactNode }) {
  const queryClient = useAppQueryClient();
  const query = useAppQuery(
    {
      queryKey: queryKeys.modelProviders,
      queryFn: ({ signal }) => readModelProviders(signal),
    },
    queryClient,
  );

  const refresh = useCallback(async () => {
    await query.refetch({ cancelRefetch: false });
  }, [query.refetch]);

  const prepareUpdate = useCallback(() => {
    const key = queryKeys.modelProviders;
    const revision = queryClient.getQueryState(key)?.dataUpdateCount;
    const reconcile = () => {
      // Only a write needs to supersede an in-flight initial read with no data.
      void queryClient.cancelQueries({ queryKey: key, exact: true });
      void refresh();
    };
    return (change?: CatalogChange) => {
      const state = queryClient.getQueryState<ModelCatalogSnapshot>(key);
      if (!change || state?.status !== 'success' || !state.data) return reconcile();

      const current = state.data;
      const next = change(current);
      if (next === current) return;

      // A read or another write overlapping this mutation may have newer data, or
      // may not include this write yet. Only the server can resolve that ordering.
      if (state.fetchStatus !== 'idle' || state.dataUpdateCount !== revision) return reconcile();
      queryClient.setQueryData(key, next);
    };
  }, [queryClient, refresh]);

  const state: Catalog['state'] =
    query.isPending || query.isRefetching ? 'loading' : query.isError ? 'error' : 'ready';
  const error = query.isError
    ? query.error instanceof Error
      ? query.error.message
      : '模型列表读取失败。'
    : null;

  return (
    <ModelCatalogContext
      value={{
        snapshot: query.data ?? emptySnapshot,
        state,
        error,
        refresh,
        prepareUpdate,
      }}
    >
      {children}
    </ModelCatalogContext>
  );
}

export function useModelCatalog(): Catalog {
  const catalog = useContext(ModelCatalogContext);
  if (!catalog) throw new Error('ModelCatalogProvider is required');
  return catalog;
}

/** Optional variant for views rendered in isolated tests without ModelCatalogProvider. */
export function useOptionalModelCatalog(): Catalog | null {
  return useContext(ModelCatalogContext);
}
