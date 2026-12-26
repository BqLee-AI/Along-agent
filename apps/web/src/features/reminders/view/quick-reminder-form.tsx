'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { z } from 'zod';
import { Clock3 } from 'lucide-react';
import { ApiReadError } from '@/shared/http/client';
import { ErrorNotice } from '@/shared/ui/page';
import {
  createManualReminder,
  manualReminderError,
  readTaskCreationDefaults,
  type TaskCreationDefaults,
} from '../model/manual';
import { formatUtcOffset } from '../model/data';
import type { TaskListItem } from '../model/types';

const detailSchema = z.object({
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

const fieldClass =
  'min-w-0 w-full rounded-xl border border-separator bg-surface px-3 py-2 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-ring';
const chipClass =
  'along-control inline-flex h-7 cursor-pointer items-center rounded-full border border-separator/85 bg-surface px-2.5 text-xs font-medium text-secondary-foreground transition-colors hover:border-brand/40 hover:bg-(--along-selection)/45 hover:text-brand-ink disabled:cursor-not-allowed disabled:opacity-50';

function splitWall(wall: string): { date: string; time: string } {
  const [date = '', time = ''] = wall.split('T');
  return { date, time: time.slice(0, 5) };
}

export function QuickReminderForm({
  onCreated,
  onCancel,
}: {
  onCreated: (task: TaskListItem) => void;
  onCancel: () => void;
}) {
  const [defaults, setDefaults] = useState<TaskCreationDefaults | null>(null);
  const [note, setNote] = useState('');
  const [date, setDate] = useState('');
  const [time, setTime] = useState('');
  const [timezone, setTimezone] = useState('Asia/Shanghai');
  const [fold, setFold] = useState<'first' | 'second' | ''>('');
  const [busy, setBusy] = useState(false);
  const [validation, setValidation] = useState('');
  const [error, setError] = useState<unknown>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const keysRef = useRef(new Map<string, string>());
  const touchedRef = useRef({ date: false, time: false, timezone: false });

  useEffect(() => {
    inputRef.current?.focus();
    const ac = new AbortController();
    void readTaskCreationDefaults(ac.signal).then((loaded) => {
      if (ac.signal.aborted || !loaded) return;
      setDefaults(loaded);
      const initial = splitWall(loaded.presets.in_one_hour);
      if (!touchedRef.current.date) setDate(initial.date);
      if (!touchedRef.current.time) setTime(initial.time);
      if (!touchedRef.current.timezone) setTimezone(loaded.timezone_id);
    });
    return () => ac.abort();
  }, []);

  const ambiguous =
    error instanceof ApiReadError && error.code === 'AMBIGUOUS_LOCAL_TIME'
      ? detailSchema.safeParse(error.details)
      : null;
  const candidates = ambiguous?.success ? ambiguous.data.candidates : undefined;

  function applyPreset(wall: string) {
    const next = splitWall(wall);
    touchedRef.current.date = true;
    touchedRef.current.time = true;
    setDate(next.date);
    setTime(next.time);
    setFold('');
    setValidation('');
    setError(null);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const trimmedNote = note.trim();
    const trimmedTz = timezone.trim();
    if (!trimmedNote) {
      setValidation('请填写提醒内容。');
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) {
      setValidation('请选择完整的日期和时间。');
      return;
    }
    if (!trimmedTz) {
      setValidation('请填写时区（例如 Asia/Shanghai）。');
      return;
    }
    const wallTime = `${date}T${time}:00`;
    const signature = JSON.stringify({ note: trimmedNote, wallTime, timezone: trimmedTz, fold });
    const idempotencyKey = keysRef.current.get(signature) ?? crypto.randomUUID();
    keysRef.current.set(signature, idempotencyKey);
    setValidation('');
    setError(null);
    setBusy(true);
    try {
      const created = await createManualReminder({
        idempotency_key: idempotencyKey,
        note: trimmedNote,
        wall_time: wallTime,
        timezone_id: trimmedTz,
        ...(fold ? { fold } : {}),
      });
      keysRef.current.delete(signature);
      onCreated(created);
    } catch (problem) {
      setError(problem);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      onSubmit={submit}
      aria-label="新建提醒"
      className="along-reveal space-y-3.5 rounded-[20px] border border-brand/35 bg-surface p-4 shadow-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
          <Clock3 className="size-4 text-brand-ink" aria-hidden="true" />
          新建一次性提醒
        </h3>
        {defaults ? (
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              className={chipClass}
              onClick={() => applyPreset(defaults.presets.in_one_hour)}
            >
              1 小时后
            </button>
            <button
              type="button"
              className={chipClass}
              onClick={() => applyPreset(defaults.presets.today_evening)}
            >
              今天 18:00
            </button>
            <button
              type="button"
              className={chipClass}
              onClick={() => applyPreset(defaults.presets.tomorrow_morning)}
            >
              明天 09:00
            </button>
          </div>
        ) : null}
      </div>

      <fieldset disabled={busy} className="min-w-0 space-y-3">
        <label className="block space-y-1 text-xs font-medium text-muted-foreground">
          提醒内容
          <input
            ref={inputRef}
            required
            maxLength={2000}
            className={fieldClass}
            placeholder="例如：下午 3 点开项目例会"
            value={note}
            onChange={(e) => {
              setNote(e.target.value);
              setValidation('');
              setError(null);
            }}
          />
        </label>

        <div className="grid gap-2.5 sm:grid-cols-2">
          <label className="block space-y-1 text-xs font-medium text-muted-foreground">
            日期
            <input
              required
              type="date"
              className={fieldClass}
              value={date}
              onChange={(e) => {
                touchedRef.current.date = true;
                setDate(e.target.value);
                setFold('');
                setValidation('');
                setError(null);
              }}
            />
          </label>
          <label className="block space-y-1 text-xs font-medium text-muted-foreground">
            时间
            <input
              required
              type="time"
              className={fieldClass}
              value={time}
              onChange={(e) => {
                touchedRef.current.time = true;
                setTime(e.target.value);
                setFold('');
                setValidation('');
                setError(null);
              }}
            />
          </label>
        </div>

        <details className="along-disclosure rounded-xl border border-separator/75 bg-muted/20 px-3 py-2 text-xs">
          <summary className="cursor-pointer font-medium text-muted-foreground hover:text-foreground">
            更多设置（{timezone}）
          </summary>
          <div className="mt-2.5">
            <label className="block space-y-1 text-xs font-medium text-muted-foreground">
              时区
              <input
                required
                className={fieldClass}
                placeholder="Asia/Shanghai"
                value={timezone}
                onChange={(e) => {
                  touchedRef.current.timezone = true;
                  setTimezone(e.target.value);
                  setFold('');
                  setValidation('');
                  setError(null);
                }}
              />
            </label>
          </div>
        </details>

        {candidates?.length ? (
          <div className="space-y-2 rounded-xl border border-amber-500/35 bg-amber-500/8 p-3 text-xs">
            <p className="font-medium text-amber-800 dark:text-amber-300">
              该时刻遇到夏令时回拨，请选择具体时间：
            </p>
            {candidates.map((c) => (
              <div key={c.fold_choice} className="flex flex-wrap items-center gap-2">
                <span className="text-muted-foreground">
                  {formatUtcOffset(c.offset_seconds)} · {c.fire_at_utc}
                </span>
                <button
                  type="button"
                  className={chipClass}
                  onClick={() => {
                    setFold(c.fold_choice);
                    setError(null);
                  }}
                >
                  选择{c.fold_choice === 'first' ? '第一次' : '第二次'}
                </button>
              </div>
            ))}
          </div>
        ) : null}

        {validation ? <ErrorNotice message={validation} /> : null}
        {error ? <ErrorNotice message={manualReminderError(error)} /> : null}

        <div className="flex flex-wrap gap-2 pt-0.5">
          <button
            type="submit"
            className="along-control inline-flex min-h-9 cursor-pointer items-center justify-center rounded-full border border-brand bg-brand px-4 text-xs font-medium text-primary-foreground hover:opacity-95 disabled:opacity-50"
          >
            {busy ? '正在创建…' : '创建提醒'}
          </button>
          <button
            type="button"
            onClick={onCancel}
            className="along-control inline-flex min-h-9 cursor-pointer items-center justify-center rounded-full border border-separator/90 bg-surface px-3.5 text-xs font-medium text-secondary-foreground hover:border-brand/40 hover:text-foreground"
          >
            取消
          </button>
        </div>
      </fieldset>
    </form>
  );
}
