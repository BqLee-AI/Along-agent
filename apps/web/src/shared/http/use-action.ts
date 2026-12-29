'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiReadError } from './client';

export interface AsyncActionOptions {
  formatError?: (error: unknown) => string;
  onError?: (error: unknown) => void;
}

const defaultFormatError = (error: unknown) =>
  error instanceof ApiReadError
    ? error.publicMessage
    : error instanceof Error && error.message
      ? error.message
      : '请求未确认完成，请重试。';

/**
 * Single-flight async action controller with automatic unmount cancellation.
 * Keeps `AbortController`, busy lock, 409 conflict, error, and notice state out of view components.
 */
export function useAsyncAction(options: AsyncActionOptions = {}) {
  const formatRef = useRef(options.formatError ?? defaultFormatError);
  formatRef.current = options.formatError ?? defaultFormatError;
  const onErrorRef = useRef(options.onError);
  onErrorRef.current = options.onError;

  const controllerRef = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);

  const abort = useCallback(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    setBusy(false);
  }, []);

  useEffect(() => () => controllerRef.current?.abort(), []);

  const clearStatus = useCallback(() => {
    setError(null);
    setNotice(null);
    setConflict(false);
  }, []);

  const run = useCallback(
    async <T = void>(
      work: (signal: AbortSignal) => Promise<T>,
      runOptions?: { notice?: string; keepNotice?: boolean; allowConcurrent?: boolean },
    ): Promise<T | undefined> => {
      if (!runOptions?.allowConcurrent && controllerRef.current) return undefined;
      if (runOptions?.allowConcurrent) controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;
      setBusy(true);
      setError(null);
      if (!runOptions?.keepNotice) setNotice(null);
      try {
        const result = await work(controller.signal);
        if (!controller.signal.aborted && runOptions?.notice) setNotice(runOptions.notice);
        return result;
      } catch (failure) {
        if (!controller.signal.aborted) {
          setError(formatRef.current(failure));
          if (failure instanceof ApiReadError && failure.status === 409) setConflict(true);
          onErrorRef.current?.(failure);
        }
        return undefined;
      } finally {
        if (controllerRef.current === controller) controllerRef.current = null;
        if (!controller.signal.aborted) setBusy(false);
      }
    },
    [],
  );

  return {
    busy,
    error,
    notice,
    conflict,
    setError,
    setNotice,
    setConflict,
    clearStatus,
    abort,
    run,
  };
}
