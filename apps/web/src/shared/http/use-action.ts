'use client';

import type { QueryKey } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { isConflictError, readCsrfToken, requireOwnerCsrf } from './client';
import { useAppQueryClient } from './query-client';

export interface AsyncActionOptions {
  /** Convert caught errors into user-visible copy. */
  formatError?: (error: unknown, fallback?: string) => string;
  /** Called on 409 / STATE_CONFLICT before the default error is displayed. Return true to suppress default error. */
  onConflict?: (error: unknown, signal: AbortSignal) => Promise<boolean | void> | boolean | void;
  /** Called whenever a session-change/CSRF failure occurs. */
  onError?: (error: unknown) => void;
  /** Query keys invalidated after a successful run. */
  invalidateKeys?: readonly QueryKey[];
}

export interface RunActionOptions<TAction extends string = string> {
  action?: TAction;
  fallbackError?: string;
  /** Keep existing error/notice instead of clearing at start. */
  preserveFeedback?: boolean;
  /** Additional query keys to invalidate on success. */
  invalidateKeys?: readonly QueryKey[];
}

const defaultFormatError = (error: unknown, fallback?: string) =>
  error instanceof Error && error.name !== 'ZodError' && error.message
    ? error.message
    : (fallback ?? '操作失败，请重试。');

/**
 * Single-flight async action controller with AbortController lifecycle,
 * unmount cleanup, 409 conflict tracking, and optional TanStack Query invalidation.
 * Never auto-retries mutations.
 */
export function useAsyncAction<TAction extends string = string>(options?: AsyncActionOptions) {
  const queryClient = useAppQueryClient();
  const [pending, setPending] = useState<TAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);

  const controllerRef = useRef<AbortController | null>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const abort = useCallback(() => {
    const active = controllerRef.current;
    if (!active) return;
    controllerRef.current = null;
    active.abort();
    setPending(null);
  }, []);

  useEffect(() => abort, [abort]);

  const clearFeedback = useCallback(() => {
    setError(null);
    setNotice(null);
    setConflict(false);
  }, []);

  const run = useCallback(
    async <T>(
      work: (signal: AbortSignal) => Promise<T>,
      runOpts?: RunActionOptions<TAction>,
    ): Promise<T | undefined> => {
      if (controllerRef.current) return undefined;
      const controller = new AbortController();
      const { signal } = controller;
      controllerRef.current = controller;
      setPending((runOpts?.action ?? ('busy' as TAction)) as TAction);
      if (!runOpts?.preserveFeedback) {
        setError(null);
        setNotice(null);
      }
      try {
        const result = await work(signal);
        if (signal.aborted) return undefined;
        setConflict(false);
        const keys = [
          ...(optionsRef.current?.invalidateKeys ?? []),
          ...(runOpts?.invalidateKeys ?? []),
        ];
        if (keys.length > 0) {
          await Promise.all(keys.map((queryKey) => queryClient.invalidateQueries({ queryKey })));
        }
        return result;
      } catch (failure) {
        if (signal.aborted) return undefined;
        optionsRef.current?.onError?.(failure);
        if (isConflictError(failure)) {
          setConflict(true);
          const handled = await optionsRef.current?.onConflict?.(failure, signal);
          if (handled || signal.aborted) return undefined;
        }
        const formatter = optionsRef.current?.formatError ?? defaultFormatError;
        setError(formatter(failure, runOpts?.fallbackError));
        return undefined;
      } finally {
        if (controllerRef.current === controller) {
          controllerRef.current = null;
          setPending(null);
        }
      }
    },
    [queryClient],
  );

  return {
    busy: pending !== null,
    pending,
    error,
    notice,
    conflict,
    setError,
    setNotice,
    setConflict,
    clearFeedback,
    abort,
    run,
  };
}

export interface CsrfMutationOptions extends AsyncActionOptions {
  /** When provided, verifies the signed-in Along owner matches before obtaining CSRF. */
  ownerId?: string | null;
  missingSessionMessage?: string;
  ownerMismatchMessage?: string;
  onSessionChanged?: (message: string) => Error;
}

/**
 * Single-flight CSRF-bound mutation hook.
 * Resolves either `readCsrfToken` or owner-bound `requireOwnerCsrf` before running
 * the mutation, never retries on failure, tracks 409 conflicts, and invalidates queries.
 */
export function useCsrfMutation<TAction extends string = string>(options?: CsrfMutationOptions) {
  const action = useAsyncAction<TAction>(options);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const mutate = useCallback(
    async <T>(
      work: (csrf: string, signal: AbortSignal) => Promise<T>,
      runOpts?: RunActionOptions<TAction> & { ownerId?: string | null },
    ): Promise<T | undefined> => {
      return action.run(async (signal) => {
        const opts = optionsRef.current;
        const expectedOwner = runOpts && 'ownerId' in runOpts ? runOpts.ownerId : opts?.ownerId;
        const csrf =
          expectedOwner !== undefined && expectedOwner !== null
            ? await requireOwnerCsrf(
                expectedOwner,
                signal,
                opts?.onSessionChanged ?? ((msg) => new Error(msg)),
                opts?.ownerMismatchMessage,
              )
            : await readCsrfToken(signal, opts?.missingSessionMessage);
        signal.throwIfAborted();
        return work(csrf, signal);
      }, runOpts);
    },
    [action],
  );

  return {
    ...action,
    mutate,
  };
}
