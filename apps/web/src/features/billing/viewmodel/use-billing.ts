'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiReadError } from '@/shared/http/client';
import { queryKeys, useAppQuery } from '@/shared/http/query-client';
import { useAsyncAction } from '@/shared/http/use-action';
import type { Me } from '@/shared/session/identity';
import {
  readBillingIdentity,
  readEntitlements,
  readSubscription,
  readUsage,
  resolveSubscriptionActions,
  writeBilling,
  type BillingAction,
  type Entitlements,
  type Subscription,
} from '../model/billing';

interface BillingRead<T> {
  data: T | null;
  loading: boolean;
  failed: boolean;
}

export interface BillingPlan {
  subscription: BillingRead<Subscription>;
  identity: BillingRead<Me>;
  entitlements: BillingRead<Entitlements>;
  actions: { checkout: boolean; portal: boolean } | null;
}

function useBillingQuery<T>(
  queryKey: readonly unknown[],
  load: (signal: AbortSignal) => Promise<T>,
) {
  const query = useAppQuery({ queryKey, queryFn: ({ signal }) => load(signal) });
  const isFetchingRef = useRef(query.isFetching);
  isFetchingRef.current = query.isFetching;

  const refresh = useCallback(
    async (background = false) => {
      if (background && isFetchingRef.current) return;
      await query.refetch();
    },
    [query.refetch],
  );

  return {
    data: query.isError ? null : (query.data ?? null),
    loading: query.isPending || query.isFetching,
    failed: query.isError,
    refresh,
  };
}

export function useBilling() {
  const subscription = useBillingQuery(queryKeys.subscription, readSubscription);
  const identity = useBillingQuery(queryKeys.billingIdentity, readBillingIdentity);
  const entitlements = useBillingQuery(queryKeys.entitlements, readEntitlements);
  const usage = useBillingQuery(queryKeys.billingUsage, readUsage);
  const refreshSubscription = subscription.refresh;
  const refreshEntitlements = entitlements.refresh;

  useEffect(() => {
    function poll() {
      if (document.visibilityState !== 'visible') return;
      void refreshSubscription(true);
      void refreshEntitlements(true);
    }
    const timer = window.setInterval(poll, 30_000);
    document.addEventListener('visibilitychange', poll);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [refreshSubscription, refreshEntitlements]);

  function refresh() {
    void subscription.refresh();
    void identity.refresh();
    void entitlements.refresh();
    void usage.refresh();
  }

  const actions =
    subscription.data && resolveSubscriptionActions(subscription.data, entitlements.data);
  return { subscription, identity, entitlements, usage, actions, refresh };
}

export function useSubscriptionAction(csrf: string) {
  const [interval, setInterval] = useState<'monthly' | 'yearly'>('monthly');
  const lastActionRef = useRef<BillingAction>('monthly');
  const action = useAsyncAction({
    formatError: () => '未能确认操作结果，请刷新核对订阅状态后再试。',
    onConflict: (error) => {
      if (
        (lastActionRef.current === 'monthly' || lastActionRef.current === 'yearly') &&
        error instanceof ApiReadError &&
        error.status === 409
      ) {
        action.setError('存在未完成的结账，请先取消待支付结账或刷新状态后再试。');
        return true;
      }
      action.setConflict(false);
      return false;
    },
  });

  async function submit(kind: BillingAction) {
    lastActionRef.current = kind;
    await action.run(async (signal) => {
      const result = await writeBilling(kind, csrf, signal);
      if (signal.aborted) return;
      if ('url' in result) {
        window.location.assign(result.url);
        return;
      }
      action.setConflict(false);
      action.setNotice(
        result.canceled
          ? '已取消待支付结账，可重新选择周期。'
          : '没有待支付的结账，请刷新核对订阅状态。',
      );
    });
  }

  return {
    interval,
    setInterval,
    busy: action.busy,
    conflict: action.conflict,
    message: action.error ?? action.notice ?? '',
    submit,
  };
}
