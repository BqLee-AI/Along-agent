'use client';

import { useCallback, useEffect, useState } from 'react';
import { searchUnifiedMemories, type UnifiedMemorySearchResult } from '../model/account-memory';

type SearchRequest = { query: string; immediate: boolean };
type Outcome = UnifiedMemorySearchResult | { error: true };

export function useUnifiedSearch() {
  const [request, setRequest] = useState<SearchRequest>({ query: '', immediate: false });
  const [response, setResponse] = useState<{ request: SearchRequest; result: Outcome } | null>(
    null,
  );
  const refresh = useCallback(() => {
    setRequest((current) => (current.query.trim() ? { ...current, immediate: true } : current));
  }, []);

  useEffect(() => {
    const query = request.query.trim();
    if (!query) {
      setResponse(null);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const run = async () => {
      try {
        const result = await searchUnifiedMemories({ query }, signal);
        if (!signal.aborted) setResponse({ request, result });
      } catch {
        if (!signal.aborted) setResponse({ request, result: { error: true } });
      }
    };
    const timer = request.immediate ? undefined : window.setTimeout(run, 240);
    if (request.immediate) void run();
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [request]);

  return {
    query: request.query,
    // Request identity also hides stale hits during a refresh of the same query.
    result: response?.request === request ? response.result : null,
    refresh,
    setQuery(query: string) {
      setRequest({ query, immediate: false });
    },
  };
}
