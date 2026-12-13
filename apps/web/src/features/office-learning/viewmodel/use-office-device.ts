'use client';

import { useEffect, useRef, useState } from 'react';
import { officeLearningApi, type DeviceAttempt, type Purpose } from '../model/office-learning';

const oauthNotices = {
  connected: '本人授权已完成。连接办公资料后，请选择知识空间或云盘文件夹。',
  denied: '已取消飞书授权，已有连接不变。',
  expired: '授权请求已过期，或当前 Along 登录会话已改变。请回到这里重新连接。',
  wrong_identity:
    '本 Along 账号已绑定另一个飞书身份。请使用已绑定的本人账号，或先断开其所有本人授权。',
  permission_denied: '飞书未授予必要的只读或离线访问权限。请检查租户应用的权限，再重新连接。',
  temporary_failure: '飞书暂时无法完成授权，请稍后重试。',
};
export type OfficeDevice = {
  purpose: Purpose;
  challenge?: { attempt: DeviceAttempt; deadline: number };
};

export function useOfficeDevice(onResult: (message: string, connected: boolean) => void) {
  const [device, setDevice] = useState<OfficeDevice>();
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  function stop() {
    active.current?.abort();
    active.current = null;
    setDevice(undefined);
  }

  async function start(purpose: Purpose) {
    stop();
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    setDevice({ purpose });

    function finish(result: keyof typeof oauthNotices) {
      if (signal.aborted) return;
      stop();
      onResult(
        result === 'connected' && purpose === 'calendar'
          ? '飞书主日历的本人授权已完成。'
          : oauthNotices[result],
        result === 'connected',
      );
    }

    try {
      const attempt = await officeLearningApi.startDevice(purpose, signal);
      if (signal.aborted) return;
      if (!attempt.remainingMs) return finish('expired');
      // Use the server lifetime measured on a monotonic client clock.
      setDevice({
        purpose,
        challenge: { attempt, deadline: performance.now() + attempt.remainingMs },
      });

      let pollTimer: ReturnType<typeof setTimeout>;
      const expiryTimer = setTimeout(() => finish('expired'), attempt.remainingMs);
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(pollTimer);
          clearTimeout(expiryTimer);
        },
        { once: true },
      );

      function schedule(seconds: number) {
        pollTimer = setTimeout(() => void check(), seconds * 1000);
      }

      async function check() {
        if (signal.aborted) return;
        try {
          const { status, retryAfterSeconds } = await officeLearningApi.checkDevice(
            attempt.attemptId,
            signal,
          );
          if (signal.aborted) return;
          if (status === 'pending' || (status === 'temporary_failure' && retryAfterSeconds)) {
            schedule(retryAfterSeconds ?? attempt.intervalSeconds);
          } else {
            finish(status);
          }
        } catch {
          finish('temporary_failure');
        }
      }

      schedule(attempt.intervalSeconds);
    } catch {
      finish('temporary_failure');
    }
  }

  return { device, start, stop };
}

export function readOfficeOAuthNotice() {
  const url = new URL(window.location.href);
  const result = url.searchParams.get('office_oauth');
  if (!result) return;
  url.searchParams.delete('office_oauth');
  window.history.replaceState(window.history.state, '', url);
  if (Object.hasOwn(oauthNotices, result)) return oauthNotices[result as keyof typeof oauthNotices];
}
