'use client';

import { useCallback, useEffect, useState } from 'react';
import type { BackgroundPauseAction, Oversight } from '@along/contracts';
import { ApiReadError, apiErrorReason } from '@/shared/http/client';
import type { ApiResult } from '@/shared/http/result';
import { useAsyncAction } from '@/shared/http/use-action';
import { readOversight, writeBackgroundPause } from '../model/oversight';

type PauseFailure =
  | { kind: 'rejected'; accountTimezoneRequired: boolean; message: string }
  | { kind: 'unknown'; message: string };
type OversightRequest = 'read' | 'write' | null;
const refreshMs = 15_000;

export interface OversightViewModel {
  result: ApiResult<Oversight>;
  request: OversightRequest;
  failure: PauseFailure | null;
  refresh: () => Promise<void>;
  changePause: (action: BackgroundPauseAction) => Promise<void>;
}

export function useOversight(initial: ApiResult<Oversight>): OversightViewModel {
  const [result, setResult] = useState(initial);
  const [failure, setFailure] = useState<PauseFailure | null>(null);
  const action = useAsyncAction<'read' | 'write'>();

  const refresh = useCallback(async () => {
    await action.run(
      async (signal) => {
        try {
          const data = await readOversight(signal);
          if (!signal.aborted) {
            setResult({ ok: true, data });
            setFailure(null);
          }
        } catch (error) {
          if (signal.aborted) return;
          const apiFailure = error instanceof ApiReadError ? error : null;
          setResult({
            ok: false,
            status: apiFailure?.status ?? 0,
            code: apiFailure?.code ?? null,
            requestId: apiFailure?.requestId ?? null,
            message: apiFailure?.publicMessage ?? '暂时无法确认最新的行迹与边界。',
          });
        }
      },
      { action: 'read' },
    );
  }, [action]);

  async function changePause(pauseAction: BackgroundPauseAction) {
    await action.run(
      async (signal) => {
        try {
          const pause = await writeBackgroundPause(pauseAction, signal);
          if (!signal.aborted) {
            setResult((prev) => (prev.ok ? { ok: true, data: { ...prev.data, pause } } : prev));
            setFailure(null);
          }
        } catch (error) {
          if (signal.aborted) return;
          const apiFailure = error instanceof ApiReadError ? error : null;
          if (apiFailure?.status === 422) {
            setFailure({
              kind: 'rejected',
              message: apiFailure.publicMessage,
              accountTimezoneRequired:
                apiFailure.code === 'UNKNOWN_TIMEZONE' &&
                apiErrorReason(apiFailure) === 'ACCOUNT_TIMEZONE_REQUIRED',
            });
          } else {
            setFailure({
              kind: 'unknown',
              message: `${apiFailure ? `${apiFailure.publicMessage} ` : ''}未能确认操作结果。请重新读取状态。`,
            });
          }
        }
      },
      { action: 'write' },
    );
  }

  const timedPause = result.ok && result.data.pause.paused && result.data.pause.until !== null;
  const paused = result.ok && result.data.pause.paused;
  useEffect(() => {
    if (!result.ok || action.pending || failure?.kind === 'unknown') return;
    if (paused && !timedPause) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, refreshMs);
    return () => window.clearInterval(timer);
  }, [result.ok, paused, timedPause, refresh, action.pending, failure]);

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) void refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [refresh]);

  return { result, request: action.pending, failure, refresh, changePause };
}
