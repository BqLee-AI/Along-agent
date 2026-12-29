'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApiResult } from '@/shared/http/result';
import { MeSchema, type Me } from '@/shared/session/identity';
import {
  cancellationAllowed,
  readNextPage,
  readReminder,
  readTask,
  submitCancellation,
  TaskEventsPageSchema,
  taskEventsRequest,
  type PageSnapshot,
  type ResourceFailure,
} from '../model/data';
import type { TaskDetail, TaskEventItem } from '../model/types';

export interface ObservedTaskUpdate {
  taskId: string;
  state: string;
  scheduleReceipt?: string | null;
}

type DetailFailure = { error: ResourceFailure; source: 'refresh' | 'read' };
type RequestKind = 'refresh' | 'read' | 'cancel';

export interface ReminderDetailController {
  task: TaskDetail | null;
  failure: DetailFailure | null;
  identity: ApiResult<Me> | null;
  events: { snapshot: PageSnapshot<TaskEventItem>; generation: number } | null;
  busy: RequestKind | null;
  uncertain: boolean;
  accepted: boolean;
  cancelError: ResourceFailure | null;
  canCancel: boolean;
  refresh: () => Promise<void>;
  recover: (resource?: 'identity' | 'state') => Promise<void>;
  cancel: () => Promise<void> | undefined;
}

export function useReminderDetail(
  taskId: string,
  initial?: { detail: ApiResult<TaskDetail>; me: ApiResult<Me> },
  onTaskObserved?: (update: ObservedTaskUpdate) => void,
): ReminderDetailController {
  const [task, setTask] = useState(initial?.detail.ok ? initial.detail.data : null);
  const [failure, setFailure] = useState<DetailFailure | null>(
    initial && !initial.detail.ok ? { error: initial.detail, source: 'refresh' } : null,
  );
  const [identity, setIdentity] = useState(initial?.me ?? null);
  const [events, setEvents] = useState<ReminderDetailController['events']>(null);
  const [busy, setBusy] = useState<RequestKind | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [cancelError, setCancelError] = useState<ResourceFailure | null>(null);
  const key = useRef<string | null>(null);
  const request = useRef<{ kind: RequestKind; controller: AbortController } | null>(null);
  const onTaskObservedRef = useRef(onTaskObserved);
  onTaskObservedRef.current = onTaskObserved;

  useEffect(
    () => () => {
      request.current?.controller.abort();
      request.current = null;
    },
    [],
  );

  // Only an explicit local action may preempt a dialog refresh. Aborting its request
  // generation also guards against fetches that return after their signal was aborted.
  const run = useCallback(
    async (kind: RequestKind, work: (signal: AbortSignal) => Promise<void>) => {
      const active = request.current;
      if (active && (active.kind !== 'refresh' || kind === 'refresh')) return;
      active?.controller.abort();
      const controller = new AbortController();
      request.current = { kind, controller };
      setBusy(kind);
      try {
        await work(controller.signal);
      } catch (cause) {
        if (!controller.signal.aborted) throw cause;
      } finally {
        if (request.current?.controller === controller) {
          request.current = null;
          setBusy(null);
        }
      }
    },
    [],
  );

  const observe = useCallback(
    (result: ApiResult<TaskDetail>, source: DetailFailure['source']) => {
      if (!result.ok) {
        setFailure({ error: result, source });
        return;
      }
      setTask(result.data);
      setFailure(null);
      setUncertain(false);
      setCancelError(null);
      onTaskObservedRef.current?.({
        taskId,
        state: result.data.state,
        scheduleReceipt: result.data.schedule_receipt,
      });
    },
    [taskId],
  );

  const refresh = useCallback(
    () =>
      run('refresh', async (signal) => {
        const [detail, page, me] = await Promise.all([
          readTask(taskId, signal),
          readNextPage(
            taskEventsRequest(taskId),
            { page: null, error: null },
            TaskEventsPageSchema,
            (event) => event.event_id,
            signal,
          ),
          readReminder((api) => api.api.v1.me.get({ fetch: { signal } }), MeSchema, signal),
        ]);
        if (signal.aborted) return;
        observe(detail, 'refresh');
        setIdentity(me);
        setEvents((prev) => ({ snapshot: page, generation: (prev?.generation ?? 0) + 1 }));
      }),
    [observe, run, taskId],
  );

  function recover(resource: 'identity' | 'state' = 'state') {
    return run('read', async (signal) => {
      if (resource === 'identity') {
        const me = await readReminder(
          (api) => api.api.v1.me.get({ fetch: { signal } }),
          MeSchema,
          signal,
        );
        if (!signal.aborted) setIdentity(me);
      } else {
        const detail = await readTask(taskId, signal);
        if (!signal.aborted) observe(detail, 'read');
      }
    });
  }

  const canCancel = Boolean(
    task &&
    identity?.ok &&
    identity.data.csrf_token &&
    cancellationAllowed(task.state) &&
    !uncertain &&
    (busy === null || busy === 'refresh'),
  );

  function cancel() {
    if (!canCancel || !identity?.ok) return;
    return run('cancel', async (signal) => {
      setCancelError(null);
      setFailure((prev) => (prev?.source === 'read' ? null : prev));
      const result = await submitCancellation(
        taskId,
        (key.current ??= crypto.randomUUID()),
        identity.data.csrf_token,
        signal,
      );
      if (signal.aborted) return;
      if (!result.ok) {
        setUncertain(true);
        setCancelError(result);
        if (result.status === 401 || result.status === 403) {
          key.current = null;
          setIdentity({
            ok: false,
            status: result.status,
            code: null,
            requestId: null,
            message: '需要重新核验身份。',
          });
        }
        return;
      }
      const { state } = result.data;
      // The receipt proves only the new state, not a version or a schedule receipt.
      setTask((prev) => (prev ? { ...prev, state } : prev));
      setAccepted(true);
      setUncertain(false);
      onTaskObservedRef.current?.({ taskId, state });
    });
  }

  return {
    task,
    failure,
    identity,
    events,
    busy,
    uncertain,
    accepted,
    cancelError,
    canCancel,
    refresh,
    recover,
    cancel,
  };
}
