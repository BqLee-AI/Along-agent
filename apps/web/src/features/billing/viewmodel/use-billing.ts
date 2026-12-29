'use client';

import { useEffect, useRef, useState } from 'react';
import { ApiReadError } from '@/shared/http/client';
import { queryKeys, useAppQuery, useAppQueryClient } from '@/shared/http/query-client';
import type { Me } from '@/shared/session/identity';
import {
  readBillingIdentity,
  readSubscription,
  readUsage,
  resolveSubscriptionActions,
  writeBilling,
  type BillingAction,
  type Entitlements,
  type Subscription,
} from '../model/billing';
import { useEntitlements } from './use-entitlements';

interface BillingRead<T> {
  data: T | null;
  loading: boolean;
  failed: boolean;
}

export interface BillingPlan {
  subscription: BillingRead<Subscription>;
  identity: BillingRead<Me>;
  entitlements: BillingRead<Entitlements>;
  sessionChanged: boolean;
  actions: { checkout: boolean; portal: boolean } | null;
}

function useBillingQuery<T>(
  queryKey: readonly unknown[],
  load: (signal: AbortSignal) => Promise<T>,
  recheckOnFocus = false,
) {
  const query = useAppQuery({
    queryKey,
    queryFn: ({ signal }) => load(signal),
    refetchOnWindowFocus: recheckOnFocus ? 'always' : false,
  });
  return { ...billingRead(query), refresh: query.refetch };
}

function billingRead<T>(query: {
  data: T | undefined;
  isError: boolean;
  isPending: boolean;
  isFetching: boolean;
}): BillingRead<T> {
  return {
    data: query.isError ? null : (query.data ?? null),
    loading: query.isPending || query.isFetching,
    failed: query.isError,
  };
}

export function useBilling() {
  const entitlements = useEntitlements();
  const { recheck, sessionChanged } = entitlements;
  const subscription = useBillingQuery(queryKeys.subscription, readSubscription, !sessionChanged);
  const identity = useBillingQuery(queryKeys.billingIdentity, readBillingIdentity);
  const usage = useBillingQuery(queryKeys.billingUsage, readUsage);
  const refreshSubscription = subscription.refresh;

  useEffect(() => {
    if (sessionChanged) return;
    let timer: number | undefined;
    function schedulePoll() {
      window.clearInterval(timer);
      if (document.visibilityState !== 'visible') return;
      // Focus already rechecks both queries; space the next billing-only poll from that.
      timer = window.setInterval(() => {
        void refreshSubscription({ cancelRefetch: false });
        recheck();
      }, 30_000);
    }
    schedulePoll();
    document.addEventListener('visibilitychange', schedulePoll);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', schedulePoll);
    };
  }, [refreshSubscription, recheck, sessionChanged]);

  function refresh() {
    if (sessionChanged) return;
    void subscription.refresh();
    void identity.refresh();
    recheck();
    void usage.refresh();
  }

  const actions =
    !sessionChanged && subscription.data
      ? resolveSubscriptionActions(subscription.data, entitlements.data)
      : null;
  return { subscription, identity, entitlements, usage, actions, refresh, sessionChanged };
}

export function useSubscriptionAction(csrf: string) {
  const client = useAppQueryClient();
  const [interval, setInterval] = useState<'monthly' | 'yearly'>('monthly');
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [message, setMessage] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function submit(action: BillingAction) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setMessage('');
    try {
      const result = await writeBilling(action, csrf, controller.signal);
      if (controller.signal.aborted) return;
      if ('url' in result) {
        window.location.assign(result.url);
        return;
      }
      void client.invalidateQueries({ queryKey: queryKeys.subscription });
      void client.invalidateQueries({ queryKey: queryKeys.entitlements });
      setConflict(false);
      setMessage(
        result.canceled
          ? '已取消待支付结账，可重新选择周期。'
          : '没有待支付的结账，请刷新核对订阅状态。',
      );
    } catch (error) {
      if (controller.signal.aborted) return;
      if (
        (action === 'monthly' || action === 'yearly') &&
        error instanceof ApiReadError &&
        error.status === 409
      ) {
        // A 409 can also mean a subscription became active in another tab.
        setConflict(true);
        setMessage('存在未完成的结账，请先取消待支付结账或刷新状态后再试。');
      } else {
        setMessage('未能确认操作结果，请刷新核对订阅状态后再试。');
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return { interval, setInterval, busy, conflict, message, submit };
}
