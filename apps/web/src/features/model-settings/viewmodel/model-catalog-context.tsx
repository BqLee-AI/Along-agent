'use client';

import { createContext, useCallback, useContext } from 'react';
import type { ReactNode } from 'react';
import { queryKeys, useAppQuery, useAppQueryClient } from '@/shared/http/query-client';
import { listModelProviders } from '../model/http-gateway';
import type { ModelCatalogSnapshot } from '../model/model-catalog';

type Catalog = {
  snapshot: ModelCatalogSnapshot;
  state: 'loading' | 'ready' | 'error';
  error: string | null;
  refresh: () => Promise<void>;
  update: (change: (snapshot: ModelCatalogSnapshot) => ModelCatalogSnapshot) => void;
};

const ModelCatalogContext = createContext<Catalog | null>(null);
const emptySnapshot: ModelCatalogSnapshot = { items: [], default_selection: null };

export function ModelCatalogProvider({ children }: { children: ReactNode }) {
  const queryClient = useAppQueryClient();
  const query = useAppQuery(
    {
      queryKey: queryKeys.modelProviders,
      queryFn: () => listModelProviders(),
    },
    queryClient,
  );

  const refresh = useCallback(async () => {
    await query.refetch();
  }, [query.refetch]);

  const update = useCallback(
    (change: (current: ModelCatalogSnapshot) => ModelCatalogSnapshot) => {
      void queryClient.cancelQueries({ queryKey: queryKeys.modelProviders });
      queryClient.setQueryData<ModelCatalogSnapshot>(queryKeys.modelProviders, (prev) =>
        change(prev ?? emptySnapshot),
      );
    },
    [queryClient],
  );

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
        update,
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
