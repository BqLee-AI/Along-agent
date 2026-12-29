'use client';

import {
  QueryClient,
  QueryClientContext,
  QueryClientProvider,
  useInfiniteQuery,
  useQuery,
  type DefaultError,
  type InfiniteData,
  type QueryKey,
  type UseInfiniteQueryOptions,
  type UseInfiniteQueryResult,
  type UseQueryOptions,
  type UseQueryResult,
} from '@tanstack/react-query';
import { createContext, useContext, useState, type ReactNode } from 'react';

// Undefined means there is no route identity (standalone consumers); null means signed out.
const OwnerContext = createContext<string | null | undefined>(undefined);

export function useAppOwnerId() {
  return useContext(OwnerContext);
}

export const queryKeys = {
  /** Strictly read-only capability flags from `/api/v1/me`. Never use for CSRF or owner checks. */
  meFlags: ['me', 'flags'] as const,
  modelProviders: ['model-providers'] as const,
  entitlements: ['billing', 'entitlements'] as const,
  subscription: ['billing', 'subscription'] as const,
  billingIdentity: ['billing', 'identity'] as const,
  billingUsage: ['billing', 'usage'] as const,
  workspaces: ['workspaces'] as const,
  officeLearningStatus: ['office-learning', 'status'] as const,
  feishuBotStatus: ['feishu', 'bot-status'] as const,
  accountCollection: (path: string) => ['account', 'collection', path] as const,
} as const;

export function createAppQueryClient(overrides?: { gcTime?: number }): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        refetchOnWindowFocus: false,
        staleTime: 0,
        gcTime: overrides?.gcTime ?? 5 * 60_000,
      },
      mutations: {
        // Hard invariant: mutating requests must NEVER auto-retry silently.
        retry: false,
      },
    },
  });
}

function OwnedQueryProvider({ children }: { children: ReactNode }) {
  const [client] = useState(() => createAppQueryClient());
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

export function AppQueryProvider({
  children,
  client,
  ownerId,
}: {
  children?: ReactNode;
  client?: QueryClient;
  ownerId?: string | null;
}) {
  return (
    <OwnerContext.Provider value={ownerId}>
      {client ? (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ) : (
        // Key by ownerId so switching signed-in identity discards all cached read queries.
        <OwnedQueryProvider key={ownerId ?? 'anon'}>{children}</OwnedQueryProvider>
      )}
    </OwnerContext.Provider>
  );
}

/**
 * Returns the nearest `QueryClient` from `AppQueryProvider`, or an isolated per-mount
 * fallback client (`gcTime: 0`) for standalone unit tests that mount components directly
 * without the app layout wrapper.
 */
export function useAppQueryClient(): QueryClient {
  const existing = useContext(QueryClientContext);
  const [fallback] = useState<QueryClient | null>(() =>
    existing ? null : createAppQueryClient({ gcTime: 0 }),
  );
  return existing ?? fallback!;
}

export function useAppQuery<
  TQueryFnData = unknown,
  TError = DefaultError,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(
  options: UseQueryOptions<TQueryFnData, TError, TData, TQueryKey>,
  explicitClient?: QueryClient,
): UseQueryResult<TData, TError> {
  const client = useAppQueryClient();
  return useQuery(options, explicitClient ?? client);
}

export function useAppInfiniteQuery<
  TQueryFnData,
  TError = DefaultError,
  TData = InfiniteData<TQueryFnData>,
  TQueryKey extends QueryKey = QueryKey,
  TPageParam = unknown,
>(
  options: UseInfiniteQueryOptions<TQueryFnData, TError, TData, TQueryKey, TPageParam>,
): UseInfiniteQueryResult<TData, TError> {
  const client = useAppQueryClient();
  return useInfiniteQuery(options, client);
}
