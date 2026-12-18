'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { BackgroundPauseAction, Oversight } from '@along/contracts';
import { ApiReadError } from '@/shared/http/client';
import type { ApiResult } from '@/shared/http/result';
import { readOversight, writeBackgroundPause } from '../model/oversight';

type PauseFailure =
  | { kind: 'rejected'; accountTimezoneRequired: boolean; message: string }
  | { kind: 'unknown'; message: string };
type OversightRequest = 'read' | 'write' | null;
const liveMonitorRefreshMs = 15_000;
const timedPauseRefreshMs = 15_000;

export interface OversightViewModel {
  result: ApiResult<Oversight>;
  request: OversightRequest;
  failure: PauseFailure | null;
  refresh: () => Promise<void>;
  changePause: (action: BackgroundPauseAction) => Promise<void>;
}

export function useOversight(initial: ApiResult<Oversight>): OversightViewModel {
  const [result, setResult] = useState(initial);
  const [request, setRequest] = useState<OversightRequest>(null);
  const [failure, setFailure] = useState<PauseFailure | null>(null);
  const current = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      current.current?.abort();
      current.current = null;
    },
    [],
  );

  const refresh = useCallback(async () => {
    if (current.current) return;
    const controller = new AbortController();
    current.current = controller;
    setRequest('read');
    try {
      const data = await readOversight(controller.signal);
      if (current.current === controller) {
        setResult({ ok: true, data });
        setFailure(null);
      }
    } catch (error) {
      if (current.current === controller) {
        const apiFailure = error instanceof ApiReadError ? error : null;
        setResult({
          ok: false,
          status: apiFailure?.status ?? 0,
          code: apiFailure?.code ?? null,
          requestId: apiFailure?.requestId ?? null,
          message: apiFailure?.publicMessage ?? '暂时无法确认最新的行迹与边界。',
        });
      }
    } finally {
      if (current.current === controller) {
        current.current = null;
        setRequest(null);
      }
    }
  }, []);

  async function changePause(action: BackgroundPauseAction) {
    if (current.current) return;
    const controller = new AbortController();
    current.current = controller;
    setRequest('write');
    try {
      const pause = await writeBackgroundPause(action, controller.signal);
      if (current.current === controller) {
        setResult((previous) =>
          previous.ok ? { ok: true, data: { ...previous.data, pause } } : previous,
        );
        setFailure(null);
      }
    } catch (error) {
      if (current.current === controller) {
        const apiFailure = error instanceof ApiReadError ? error : null;
        if (apiFailure?.status === 422) {
          const details = apiFailure.details;
          setFailure({
            kind: 'rejected',
            message: apiFailure.publicMessage,
            accountTimezoneRequired:
              apiFailure.code === 'UNKNOWN_TIMEZONE' &&
              details !== null &&
              typeof details === 'object' &&
              'reason' in details &&
              details.reason === 'ACCOUNT_TIMEZONE_REQUIRED',
          });
        } else {
          setFailure({
            kind: 'unknown',
            message: `${apiFailure ? `${apiFailure.publicMessage} ` : ''}未能确认操作结果。请重新读取状态。`,
          });
        }
      }
    } finally {
      if (current.current === controller) {
        current.current = null;
        setRequest(null);
      }
    }
  }

  // Continuously live-poll /api/v1/oversight while visible so the timeline acts as a real-time
  // monitor; slow down to 15s while a timed pause deadline is being watched.
  const timedPause = result.ok && result.data.pause.paused && result.data.pause.until !== null;
  const paused = result.ok && result.data.pause.paused;
  useEffect(() => {
    if (!result.ok || request || failure?.kind === 'unknown') return;
    if (paused && !timedPause) return;
    const intervalMs = timedPause ? timedPauseRefreshMs : liveMonitorRefreshMs;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [result.ok, paused, timedPause, refresh, request, failure]);

  useEffect(() => {
    function onVisible() {
      if (document.visibilityState === 'visible') void refresh();
    }
    function onPageShow(event: PageTransitionEvent) {
      if (event.persisted) void refresh();
    }
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [refresh]);

  return { result, request, failure, refresh, changePause };
}
