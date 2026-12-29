'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import {
  RecurringCommandSchema,
  type RecurringCommand,
  type RecurringReminder,
  type RecurringRule,
} from '@along/contracts';
import { ApiReadError } from '@/shared/http/client';
import { useAsyncAction } from '@/shared/http/use-action';
import { changeRecurring, listRecurring, recurringError } from '../model/recurring';
import { readTaskCreationDefaults, type TaskCreationDefaults } from '../model/manual';

export type RecurringAction = RecurringCommand['action'];
export type RecurringEditorState =
  | { action: 'create' }
  | { action: Exclude<RecurringAction, 'create'>; series: RecurringReminder };

export const recurringDetailSchema = z.object({
  wall_time: z.string().optional(),
  candidates: z
    .array(
      z.object({
        fold_choice: z.enum(['first', 'second']),
        offset_seconds: z.number().int(),
        fire_at_utc: z.string(),
      }),
    )
    .optional(),
});

export function parseAmbiguousCandidates(error: unknown) {
  if (!(error instanceof ApiReadError) || error.code !== 'AMBIGUOUS_LOCAL_TIME') return undefined;
  const parsed = recurringDetailSchema.safeParse(error.details);
  return parsed.success ? parsed.data.candidates : undefined;
}

const normalizeWall = (v: string) => {
  const n = v.trim().replace(' ', 'T');
  return n.length === 16 ? `${n}:00` : n;
};

export function buildRecurringCommand(input: {
  action: RecurringAction;
  series?: RecurringReminder;
  note: string;
  rule: RecurringRule;
  end: 'none' | 'count' | 'until';
  original: string;
  wall: string;
  fold: 'first' | 'second' | '';
}) {
  const { action, series, note, rule, end, original, wall, fold } = input;
  const editingRule = action === 'create' || action === 'replace';
  const editingSlot = action === 'skip' || action === 'override';
  const normalizedRule: RecurringRule = {
    start_local_date: rule.start_local_date,
    time: rule.time,
    timezone_id: rule.timezone_id,
    frequency: rule.frequency,
    fold: rule.fold,
    ...(rule.frequency !== 'monthly' && rule.interval !== undefined
      ? { interval: rule.interval }
      : {}),
    ...(rule.frequency === 'weekly' ? { weekdays: rule.weekdays ?? [] } : {}),
    ...(rule.frequency === 'monthly' ? { day: rule.day } : {}),
    ...(end === 'count' ? { count: rule.count ?? 0 } : {}),
    ...(end === 'until' ? { until_local_date: rule.until_local_date ?? '' } : {}),
    ...(rule.skip_nonexistent !== undefined ? { skip_nonexistent: rule.skip_nonexistent } : {}),
  };
  return RecurringCommandSchema.safeParse({
    idempotency_key: crypto.randomUUID(),
    action,
    ...(series ? { series_id: series.series_id, revision: series.revision } : {}),
    ...(editingRule ? { note, rule: normalizedRule } : {}),
    ...(editingSlot ? { original_slot_wall_time: normalizeWall(original) } : {}),
    ...(action === 'override' ? { wall_time: normalizeWall(wall), ...(fold ? { fold } : {}) } : {}),
  });
}

export function useTaskCreationDefaults(
  enabled: boolean,
  onLoaded: (defaults: TaskCreationDefaults) => void,
) {
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;
  useEffect(() => {
    if (!enabled) return;
    const ac = new AbortController();
    void readTaskCreationDefaults(ac.signal).then((loaded) => {
      if (!ac.signal.aborted && loaded) onLoadedRef.current(loaded);
    });
    return () => ac.abort();
  }, [enabled]);
}

export function useRecurringReminders() {
  const [items, setItems] = useState<RecurringReminder[] | null>(null);
  const [editor, setEditor] = useState<RecurringEditorState | null>(null);
  const [writeFailure, setWriteFailure] = useState<unknown>(null);
  const keys = useRef(new Map<string, string>());
  const readAction = useAsyncAction({ formatError: recurringError });
  const writeAction = useAsyncAction({
    formatError: recurringError,
    onError: (failure) => setWriteFailure(failure),
  });

  const reload = useCallback(() => {
    void readAction.run(
      async (signal) => {
        const value = await listRecurring(signal);
        if (!signal.aborted) setItems(value);
      },
      { allowConcurrent: true },
    );
  }, [readAction.run]);

  useEffect(() => {
    reload();
  }, [reload]);

  const open = useCallback(
    (next: RecurringEditorState) => {
      setEditor(next);
      setWriteFailure(null);
      writeAction.clearStatus();
    },
    [writeAction.clearStatus],
  );
  const clearWriteError = useCallback(() => {
    setWriteFailure(null);
    writeAction.setError(null);
  }, [writeAction.setError]);
  const cancel = useCallback(() => {
    setEditor(null);
    clearWriteError();
  }, [clearWriteError]);

  const send = useCallback(
    async (command: RecurringCommand) => {
      const { idempotency_key, ...intent } = command;
      const signature = JSON.stringify(intent);
      const key = keys.current.get(signature) ?? idempotency_key;
      keys.current.set(signature, key);
      await writeAction.run(
        async () => {
          setWriteFailure(null);
          const receipt = await changeRecurring({ ...command, idempotency_key: key });
          keys.current.delete(signature);
          setItems((value) =>
            value?.some((item) => item.series_id === receipt.series_id)
              ? value.map((item) => (item.series_id === receipt.series_id ? receipt : item))
              : [receipt, ...(value ?? [])],
          );
          setEditor(null);
          reload();
        },
        { notice: '已保存更改。' },
      );
    },
    [reload, writeAction.run],
  );

  return {
    items,
    loading: readAction.busy || (items === null && !readAction.error),
    error: readAction.error,
    editor,
    busy: writeAction.busy,
    writeError: writeAction.error,
    writeFailure,
    notice: writeAction.notice,
    reload,
    open,
    cancel,
    clearWriteError,
    send,
  };
}
