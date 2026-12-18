'use client';

import { useEffect, useRef, useState } from 'react';
import { EnvelopeSchema } from '@along/contracts';
import { requireClientSession } from '@/shared/session/navigation';
import type { ApiResult } from '@/shared/http/result';
import { api, writeOptions } from '@/shared/http/eden';
import { MeSchema } from '@/shared/session/identity';
import type { Me } from '@/shared/session/identity';
import {
  cancelReceipt,
  cancellationAllowed,
  invalidResponse,
  readReminder,
  readTask,
} from '../model/data';
import type { ResourceFailure } from '../model/data';

export interface CancelSyncVersion {
  state?: number;
  me?: number;
}

export function useCancelReminder(
  taskId: string,
  initialState: string,
  initialMe: ApiResult<Me>,
  syncVersion?: CancelSyncVersion,
  onStateChange?: (state: string, scheduleReceipt?: string | null) => void,
  onMutationBusyChange?: (busy: boolean) => void,
) {
  const [identity, setIdentity] = useState(initialMe);
  const [state, setState] = useState(initialState);
  const [error, setError] = useState<ResourceFailure | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState<'cancel' | 'read' | null>(null);
  const key = useRef<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const onStateChangeRef = useRef(onStateChange);
  onStateChangeRef.current = onStateChange;
  const onMutationBusyChangeRef = useRef(onMutationBusyChange);
  onMutationBusyChangeRef.current = onMutationBusyChange;
  const latestPropsRef = useRef({
    state: initialState,
    me: initialMe,
    stateVersion: syncVersion?.state,
    meVersion: syncVersion?.me,
  });
  latestPropsRef.current = {
    state: initialState,
    me: initialMe,
    stateVersion: syncVersion?.state,
    meVersion: syncVersion?.me,
  };
  const prevSyncRef = useRef({
    state: initialState,
    me: initialMe,
    stateVersion: syncVersion?.state,
    meVersion: syncVersion?.me,
  });

  useEffect(
    () => () => {
      if (request.current) {
        request.current.abort();
        request.current = null;
        onMutationBusyChangeRef.current?.(false);
      }
    },
    [],
  );

  // Reconcile parent-driven refreshes (e.g. dialog reload) without resetting an in-flight cancel
  // or marking refreshes received during a mutation as already consumed.
  useEffect(() => {
    if (request.current) return;
    const prev = prevSyncRef.current;
    const stateRefreshed =
      syncVersion?.state !== undefined
        ? syncVersion.state !== prev.stateVersion
        : initialState !== prev.state;
    const meRefreshed =
      syncVersion?.me !== undefined ? syncVersion.me !== prev.meVersion : initialMe !== prev.me;
    prevSyncRef.current = {
      state: initialState,
      me: initialMe,
      stateVersion: syncVersion?.state,
      meVersion: syncVersion?.me,
    };
    if (stateRefreshed) {
      setState(initialState);
      setUncertain(false);
      setError(null);
    }
    if (meRefreshed) {
      setIdentity(initialMe);
    }
  }, [initialState, initialMe, syncVersion?.state, syncVersion?.me, busy]);
  const canCancel =
    identity.ok &&
    Boolean(identity.data.csrf_token) &&
    cancellationAllowed(state) &&
    !uncertain &&
    !busy;
  async function recover(resource: 'identity' | 'state' = 'state') {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    onMutationBusyChangeRef.current?.(true);
    setBusy('read');
    try {
      if (resource === 'identity') {
        const me = await readReminder(
          (api) => api.api.v1.me.get({ fetch: { signal: controller.signal } }),
          MeSchema,
          controller.signal,
        );
        if (!controller.signal.aborted) {
          prevSyncRef.current = { ...latestPropsRef.current };
          setIdentity(me);
        }
      } else {
        const task = await readTask(taskId, controller.signal);
        if (!controller.signal.aborted) {
          if (task.ok) {
            prevSyncRef.current = { ...latestPropsRef.current };
            setState(task.data.state);
            onStateChangeRef.current?.(task.data.state, task.data.schedule_receipt);
            setUncertain(false);
            setError(null);
          } else setError(task);
        }
      }
    } catch (cause) {
      if (!controller.signal.aborted) throw cause;
    } finally {
      if (request.current === controller) {
        request.current = null;
        onMutationBusyChangeRef.current?.(false);
      }
      if (!controller.signal.aborted) setBusy(null);
    }
  }
  async function cancel() {
    if (!canCancel || request.current || !identity.ok) return;
    const controller = new AbortController();
    request.current = controller;
    onMutationBusyChangeRef.current?.(true);
    setBusy('cancel');
    setError(null);
    key.current ??= crypto.randomUUID();
    try {
      const result = await api.api.v1
        .tasks({ id: encodeURIComponent(taskId) })
        .actions.cancel.post(
          { idempotency_key: key.current },
          writeOptions(identity.data.csrf_token, controller.signal),
        );
      const { response } = result;
      requireClientSession(response);
      const envelope = EnvelopeSchema.safeParse(result.error ? result.error.value : result.data);
      if (controller.signal.aborted) return;
      if (response.ok && envelope.success && envelope.data.code === 0) {
        const receipt = cancelReceipt(envelope.data.data, taskId);
        if (receipt) {
          prevSyncRef.current = { ...latestPropsRef.current };
          setState(receipt.state);
          onStateChangeRef.current?.(receipt.state);
          setAccepted(true);
          setUncertain(false);
        } else {
          setError(invalidResponse);
          setUncertain(true);
        }
      } else {
        setError({
          ok: false,
          status: response.status,
          code: envelope.success ? (envelope.data.error?.code ?? null) : null,
          requestId: envelope.success
            ? envelope.data.request_id
            : response.headers.get('x-request-id'),
          message: '取消请求未确认。',
        });
        setUncertain(true);
        if (response.status === 401 || response.status === 403) {
          key.current = null;
          setIdentity({
            ok: false,
            status: response.status,
            code: null,
            requestId: null,
            message: '需要重新核验身份。',
          });
        }
      }
    } catch {
      if (!controller.signal.aborted) {
        setUncertain(true);
        setError({ ok: false, status: 0, code: null, requestId: null, message: '取消结果未知。' });
      }
    } finally {
      if (request.current === controller) {
        request.current = null;
        onMutationBusyChangeRef.current?.(false);
      }
      if (!controller.signal.aborted) setBusy(null);
    }
  }
  return { identity, state, error, uncertain, accepted, busy, canCancel, recover, cancel };
}
