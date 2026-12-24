'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { LocalBrowserLeaseView } from '@along/contracts';
import { listLocalBrowserLeases } from '../model/local-browser';

const POLL_INTERVAL_MS = 15_000;

/**
 * Loads active `open` local Chrome/Edge tab leases for the current account.
 * Silently degrades to an empty list when none exist or when the endpoint is unavailable
 * so the composer occupies zero extra space unless the user actively opened a local lease.
 */
export function useLocalBrowserLeases(enabled: boolean): {
  openLeases: readonly LocalBrowserLeaseView[];
  refreshLeases: () => Promise<void>;
} {
  const [openLeases, setOpenLeases] = useState<LocalBrowserLeaseView[]>([]);
  const mountedRef = useRef(true);
  const inflightRef = useRef<AbortController | null>(null);

  const refreshLeases = useCallback(async () => {
    if (!enabled) return;
    inflightRef.current?.abort();
    const controller = new AbortController();
    inflightRef.current = controller;
    try {
      const items = await listLocalBrowserLeases(controller.signal);
      if (!mountedRef.current || controller.signal.aborted) return;
      const open = items.filter((item) => item.status === 'open');
      setOpenLeases((previous) => {
        if (
          previous.length === open.length &&
          previous.every(
            (item, index) =>
              item.id === open[index]?.id &&
              item.updated_at === open[index]?.updated_at &&
              item.current_url === open[index]?.current_url &&
              item.tab_title === open[index]?.tab_title,
          )
        ) {
          return previous;
        }
        return open;
      });
    } catch {
      if (!mountedRef.current || controller.signal.aborted) return;
      setOpenLeases((previous) => (previous.length === 0 ? previous : []));
    } finally {
      if (inflightRef.current === controller) inflightRef.current = null;
    }
  }, [enabled]);

  useEffect(() => {
    mountedRef.current = true;
    if (!enabled) {
      setOpenLeases([]);
      return () => {
        mountedRef.current = false;
        inflightRef.current?.abort();
      };
    }
    void refreshLeases();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void refreshLeases();
      }
    }, POLL_INTERVAL_MS);
    const onFocus = () => {
      void refreshLeases();
    };
    window.addEventListener('focus', onFocus);
    return () => {
      mountedRef.current = false;
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      inflightRef.current?.abort();
    };
  }, [enabled, refreshLeases]);

  return { openLeases, refreshLeases };
}
