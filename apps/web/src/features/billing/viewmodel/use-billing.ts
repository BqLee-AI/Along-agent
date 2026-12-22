'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiReadError } from '@/shared/http/client';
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

function useBillingRead<T>(load: (signal: AbortSignal) => Promise<T>) {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | null>(null);
  const refresh = useCallback(
    async (background = false) => {
      // A slow read must not starve other panels or be restarted by every poll.
      if (background && request.current) return;
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      setLoading(true);
      try {
        const next = await load(controller.signal);
        if (controller.signal.aborted) return;
        setData(next);
        setFailed(false);
      } catch {
        if (controller.signal.aborted) return;
        setData(null);
        setFailed(true);
      } finally {
        if (!controller.signal.aborted) {
          request.current = null;
          setLoading(false);
        }
      }
    },
    [load],
  );

  useEffect(() => {
    void refresh();
    return () => request.current?.abort();
  }, [refresh]);
  return { data, loading, failed, refresh };
}

export function useBilling() {
  const subscription = useBillingRead(readSubscription);
  const identity = useBillingRead(readBillingIdentity);
  const entitlements = useBillingRead(readEntitlements);
  const usage = useBillingRead(readUsage);
  const refreshSubscription = subscription.refresh;
  const refreshEntitlements = entitlements.refresh;

  useEffect(() => {
    // The subscription record and effective rights both change on renewal or
    // downgrade. Inference history is independent and only refreshed on demand.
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
