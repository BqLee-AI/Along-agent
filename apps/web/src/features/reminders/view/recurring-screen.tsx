'use client';

import { useEffect, useReducer, useRef, useState, type FormEvent } from 'react';
import { z } from 'zod';
import { Plus, RefreshCw } from 'lucide-react';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import {
  RecurringCommandSchema,
  type RecurringCommand,
  type RecurringReminder,
  type RecurringRule,
} from '@along/contracts';
import { ApiReadError } from '@/shared/http/client';
import { EmptyState, ErrorNotice } from '@/shared/ui/page';
import Link from '@/shell/view/workspace-link';
import { changeRecurring, listRecurring, recurringError } from '../model/recurring';
import { taskStateLabel } from '../model/data';

type Action = RecurringCommand['action'];
type Editor =
  | { action: 'create' }
  | { action: Exclude<Action, 'create'>; series: RecurringReminder };
const states: Record<RecurringReminder['state'], string> = {
  active: '进行中',
  paused: '已暂停',
  completed: '已结束',
  stopped: '已停止',
  schedule_error: '排期受阻',
};
const weekdays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const fieldClass =
  'min-w-0 w-full rounded-lg border border-separator bg-surface px-3 py-2 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-ring';
const buttonBase =
  'along-control inline-flex min-h-9 cursor-pointer items-center justify-center gap-1 rounded-full border px-3 text-xs font-medium hover:border-brand/40 focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50';
const buttonClass = `${buttonBase} border-separator bg-surface`;
const primaryClass = `${buttonBase} border-brand bg-brand text-primary-foreground`;
const actionLabels = {
  create: '确认创建',
  replace: '确认替换整组',
  pause: '确认暂停',
  resume: '确认恢复',
  stop: '确认停止',
  skip: '确认跳过',
  override: '确认单次改期',
} satisfies Record<Action, string>;
const foldLabels = { ask: '遇重复时刻等待选择', first: '采用第一次出现', second: '采用第二次出现' };
const failureLabels: Record<string, string> = {
  AMBIGUOUS_LOCAL_TIME: '当地时刻出现两次，需要选择。',
  NONEXISTENT_LOCAL_TIME: '当地时刻不存在，需要调整或跳过。',
  UNKNOWN_TIMEZONE: '时区不受支持。',
  TZDB_UNAVAILABLE: '时区规则不可用或超出覆盖范围。',
};
const detailSchema = z.object({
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

function RuleSummary({ rule }: { rule: RecurringRule }) {
  const step = rule.interval ?? 1;
  const cadence =
    rule.frequency === 'daily'
      ? `每 ${step} 天`
      : rule.frequency === 'weekly'
        ? `每 ${step} 周 · ${rule.weekdays?.map((day) => weekdays[day - 1]).join('、')}`
        : `每月 ${rule.day} 日（缺日不排）`;
  return (
    <div className="space-y-1 text-sm text-muted-foreground">
      <p>
        {cadence} · {rule.time} · {rule.timezone_id}
      </p>
      <p>
        从 {rule.start_local_date} 起 ·{' '}
        {rule.count
          ? `共 ${rule.count} 次原槽`
          : rule.until_local_date
            ? `截至 ${rule.until_local_date}（含当日）`
            : '无截止'}{' '}
        · {foldLabels[rule.fold]} ·{' '}
        {rule.skip_nonexistent ? '跳过后续不存在时刻' : '遇不存在时刻暂停排期'}
      </p>
    </div>
  );
}

function SeriesCard({
  item,
  disabled,
  open,
}: {
  item: RecurringReminder;
  disabled: boolean;
  open: (action: Exclude<Action, 'create'>) => void;
}) {
  const current = item.current;
  const terminal = item.state === 'completed' || item.state === 'stopped';
  const details = detailSchema.safeParse(item.error?.details);
  return (
    <li className="min-w-0 space-y-3 rounded-[20px] border border-separator bg-surface px-4 py-3.5 shadow-2xs [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="type-title-sm whitespace-pre-wrap">{item.note}</h3>
        <Badge variant="glass">{states[item.state]}</Badge>
      </div>
      <RuleSummary rule={item.rule} />
      {item.error ? (
        <div className="rounded-lg border border-separator p-3 text-sm" role="status">
          <p className="font-medium">
            排期受阻：{failureLabels[item.error.code] ?? item.error.code}
          </p>
          {details.success && details.data.wall_time ? (
            <p>受阻当地时刻：{details.data.wall_time}</p>
          ) : null}
          {details.success &&
            details.data.candidates?.map((candidate) => (
              <p key={candidate.fold_choice}>
                {candidate.fold_choice === 'first' ? '第一次' : '第二次'} · {candidate.fire_at_utc}{' '}
                · 偏移 {candidate.offset_seconds} 秒
              </p>
            ))}
        </div>
      ) : null}
      {current ? (
        <div className="space-y-1 rounded-lg bg-muted/30 p-3 text-sm">
          <p className="font-medium">
            {['saved', 'pending_schedule', 'scheduled'].includes(current.state)
              ? '下一次安排'
              : '当前实例'}{' '}
            · {taskStateLabel(current.state)}
          </p>
          {/* Wall time, offset, and fold are separate frozen facts; UTC is never used to reconstruct display. */}
          <p>
            <time dateTime={current.fire_at_utc}>{current.wall_time}</time> ·{' '}
            {item.rule.timezone_id}
          </p>
          <p className="text-muted-foreground">
            偏移 {current.resolved_utc_offset_seconds} 秒 · 第 {current.fold + 1} 次出现 · 规则版本{' '}
            {current.tzdb_version}
          </p>
          {current.original_slot_wall_time !== current.wall_time && (
            <p>原槽位：{current.original_slot_wall_time}</p>
          )}
          <Link
            className="font-medium text-brand-ink underline underline-offset-2"
            href={`/tasks/${current.task_id}`}
          >
            查看实例详情
          </Link>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">暂无当前实例</p>
      )}
      {item.exceptions.length > 0 && (
        <div className="space-y-1 text-sm">
          <p className="font-medium">当前规则的单次例外</p>
          <ul className="space-y-1 text-muted-foreground">
            {item.exceptions.map((exception) => (
              <li key={exception.original_slot_wall_time}>
                {exception.original_slot_wall_time} ·{' '}
                {exception.kind === 'skip'
                  ? '跳过'
                  : exception.kind === 'override'
                    ? `改期至 ${exception.wall_time}`
                    : '待按原时间重建'}
              </li>
            ))}
          </ul>
        </div>
      )}
      {!terminal && (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={buttonClass}
            disabled={disabled}
            onClick={() => open('skip')}
          >
            跳过单次
          </button>
          <button
            type="button"
            className={buttonClass}
            disabled={disabled}
            onClick={() => open('override')}
          >
            单次改期
          </button>
          <button
            type="button"
            className={buttonClass}
            disabled={disabled}
            onClick={() => open('replace')}
          >
            编辑整组
          </button>
          {item.state === 'paused' ? (
            <button
              type="button"
              className={buttonClass}
              disabled={disabled}
              onClick={() => open('resume')}
            >
              恢复整组
            </button>
          ) : (
            <button
              type="button"
              className={buttonClass}
              disabled={disabled}
              onClick={() => open('pause')}
            >
              暂停整组
            </button>
          )}
          <button
            type="button"
            className={buttonClass}
            disabled={disabled}
            onClick={() => open('stop')}
          >
            停止整组
          </button>
        </div>
      )}
    </li>
  );
}

function RecurringEditor({
  editor,
  busy,
  error,
  send,
  cancel,
  clearError,
}: {
  editor: Editor;
  busy: boolean;
  error: unknown;
  send: (command: RecurringCommand) => void;
  cancel: () => void;
  clearError: () => void;
}) {
  const series = 'series' in editor ? editor.series : undefined;
  const initial = series?.rule;
  const [note, setNote] = useState(series?.note ?? '');
  const [rule, setRule] = useState<RecurringRule>(
    initial
      ? { ...initial, interval: initial.interval ?? 1 }
      : {
          start_local_date: '',
          time: '',
          timezone_id: '',
          frequency: 'daily',
          interval: 1,
          fold: 'ask',
        },
  );
  const [end, setEnd] = useState(
    initial?.count ? 'count' : initial?.until_local_date ? 'until' : 'none',
  );
  const blocked = detailSchema.safeParse(series?.error?.details);
  const blockedWall = blocked.success ? blocked.data.wall_time : undefined;
  const initialSlot =
    series?.current?.original_slot_wall_time ??
    series?.exceptions.find((e) => e.wall_time === blockedWall)?.original_slot_wall_time ??
    blockedWall ??
    '';
  const [original, setOriginal] = useState(initialSlot);
  const [wall, setWall] = useState(series?.current?.wall_time ?? blockedWall ?? '');
  const [fold, setFold] = useState<'first' | 'second' | ''>('');
  const [validation, setValidation] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  const action = editor.action;
  const editingRule = action === 'create' || action === 'replace';
  const editingSlot = action === 'skip' || action === 'override';
  const timeError =
    error instanceof ApiReadError && error.code === 'AMBIGUOUS_LOCAL_TIME'
      ? detailSchema.safeParse(error.details)
      : null;
  // Existing blocked candidates apply only to their exact local slot, not to newly edited time rules.
  const candidates = timeError?.success
    ? timeError.data.candidates
    : action === 'override' && original === initialSlot && wall === blockedWall && blocked.success
      ? blocked.data.candidates
      : undefined;

  function updateRule(patch: Partial<RecurringRule>) {
    setRule((value) => ({ ...value, ...patch }));
    setValidation('');
    clearError();
  }
  function updateSlot(value: string) {
    setOriginal(value);
    setFold('');
    clearError();
  }
  function submit(event: FormEvent) {
    event.preventDefault();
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
      ...(end === 'count'
        ? { count: rule.count ?? 0 }
        : end === 'until'
          ? { until_local_date: rule.until_local_date ?? '' }
          : {}),
      ...(rule.skip_nonexistent !== undefined ? { skip_nonexistent: rule.skip_nonexistent } : {}),
    };
    // Canonical wall strings carry no device-zone conversion. The server validates real slots and resolves UTC.
    const wallString = (value: string) => (value.length === 16 ? `${value}:00` : value);
    const target = series ? { series_id: series.series_id, revision: series.revision } : {};
    const command = RecurringCommandSchema.safeParse({
      idempotency_key: crypto.randomUUID(),
      action,
      ...target,
      ...(editingRule ? { note, rule: normalizedRule } : {}),
      ...(editingSlot ? { original_slot_wall_time: wallString(original) } : {}),
      ...(action === 'override' ? { wall_time: wallString(wall), ...(fold ? { fold } : {}) } : {}),
    });
    if (!command.success) {
      setValidation('请核对提醒内容、当地日期、时刻、时区、重复规则与结束条件。');
      return;
    }
    setValidation('');
    send(command.data);
  }
  const title =
    action === 'create'
      ? '新建重复提醒'
      : action === 'replace'
        ? '编辑整组'
        : action === 'skip'
          ? '跳过单次'
          : action === 'override'
            ? '单次改期'
            : action === 'pause'
              ? '暂停整组'
              : action === 'resume'
                ? '恢复整组'
                : '停止整组';
  return (
    <form
      onSubmit={submit}
      className="space-y-4 rounded-[20px] border border-brand/40 bg-surface p-4 [overflow-wrap:anywhere]"
      aria-label={title}
    >
      <div>
        <h3 className="type-title-sm" ref={heading} tabIndex={-1}>
          {title}
        </h3>
        {series && (
          <p className="text-sm text-muted-foreground">
            {series.note} · 修订 {series.revision}
          </p>
        )}
      </div>
      <fieldset disabled={busy} className="min-w-0 space-y-3 text-sm">
        {editingRule && (
          <>
            {action === 'replace' && (
              <div className="rounded-lg border border-separator p-3 text-muted-foreground">
                <p>替换整组将撤下原当前安排，并使以下原规则的单次例外失效。历史仍保留。</p>
                {series?.exceptions.length ? (
                  <ul className="mt-1 list-inside list-disc">
                    {series.exceptions.map((e) => (
                      <li key={e.original_slot_wall_time}>
                        {e.original_slot_wall_time} ·{' '}
                        {e.kind === 'skip' ? '跳过' : (e.wall_time ?? '待重建')}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p>无单次例外。</p>
                )}
              </div>
            )}
            <label className="block space-y-1">
              提醒内容
              <textarea
                required
                maxLength={2000}
                className={fieldClass}
                value={note}
                onChange={(e) => {
                  setNote(e.target.value);
                  clearError();
                }}
              />
            </label>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block space-y-1">
                起算当地日期
                <input
                  required
                  type="date"
                  className={fieldClass}
                  value={rule.start_local_date}
                  onChange={(e) => updateRule({ start_local_date: e.target.value })}
                />
              </label>
              <label className="block space-y-1">
                当地时刻
                <input
                  required
                  type="time"
                  className={fieldClass}
                  value={rule.time}
                  onChange={(e) => updateRule({ time: e.target.value })}
                />
              </label>
              <label className="block space-y-1">
                冻结时区
                <input
                  required
                  className={fieldClass}
                  placeholder="Asia/Shanghai"
                  value={rule.timezone_id}
                  onChange={(e) => updateRule({ timezone_id: e.target.value })}
                />
              </label>
              <label className="block space-y-1">
                重复频率
                <select
                  className={fieldClass}
                  value={rule.frequency}
                  onChange={(e) =>
                    updateRule({ frequency: e.target.value as RecurringRule['frequency'] })
                  }
                >
                  <option value="daily">每天</option>
                  <option value="weekly">每周</option>
                  <option value="monthly">每月</option>
                </select>
              </label>
              {rule.frequency !== 'monthly' ? (
                <label className="block space-y-1">
                  重复间隔
                  <input
                    type="number"
                    min={1}
                    step={1}
                    required
                    className={fieldClass}
                    value={rule.interval ?? ''}
                    onChange={(e) =>
                      updateRule({ interval: e.target.value ? Number(e.target.value) : undefined })
                    }
                  />
                </label>
              ) : (
                <label className="block space-y-1">
                  每月日期
                  <input
                    type="number"
                    min={1}
                    max={31}
                    required
                    className={fieldClass}
                    value={rule.day ?? ''}
                    onChange={(e) =>
                      updateRule({ day: e.target.value ? Number(e.target.value) : undefined })
                    }
                  />
                </label>
              )}
            </div>
            {rule.frequency === 'weekly' && (
              <fieldset className="min-w-0 space-y-2 rounded-lg border border-separator p-3">
                <legend>选择星期</legend>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    className={buttonClass}
                    onClick={() => updateRule({ weekdays: [1, 2, 3, 4, 5] })}
                  >
                    工作日
                  </button>
                  {weekdays.map((label, i) => (
                    <label
                      key={label}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-separator px-2 py-1"
                    >
                      <input
                        type="checkbox"
                        checked={rule.weekdays?.includes(i + 1) ?? false}
                        onChange={(e) =>
                          updateRule({
                            weekdays: e.target.checked
                              ? [...(rule.weekdays ?? []), i + 1].sort((a, b) => a - b)
                              : (rule.weekdays ?? []).filter((day) => day !== i + 1),
                          })
                        }
                      />
                      {label}
                    </label>
                  ))}
                </div>
              </fieldset>
            )}
            <p className="text-muted-foreground">
              时区固定，不跟随设备。工作日仅为周一至周五，不含调休规则。每月缺日不计次。
            </p>
            <fieldset className="min-w-0 space-y-2 rounded-lg border border-separator p-3">
              <legend>结束条件（按原槽计数）</legend>
              <div className="flex flex-wrap gap-3">
                {[
                  ['none', '不设截止'],
                  ['count', '指定次数'],
                  ['until', '当地截止日'],
                ].map(([value, label]) => (
                  <label key={value} className="inline-flex items-center gap-1.5">
                    <input
                      type="radio"
                      name="recurring-end"
                      checked={end === value}
                      onChange={() => {
                        setEnd(value!);
                        clearError();
                      }}
                    />
                    {label}
                  </label>
                ))}
              </div>
              {end === 'count' && (
                <label className="block space-y-1">
                  原槽次数
                  <input
                    required
                    type="number"
                    min={1}
                    step={1}
                    className={fieldClass}
                    value={rule.count ?? ''}
                    onChange={(e) =>
                      updateRule({ count: e.target.value ? Number(e.target.value) : undefined })
                    }
                  />
                </label>
              )}
              {end === 'until' && (
                <label className="block space-y-1">
                  截止当地日期
                  <input
                    required
                    type="date"
                    min={rule.start_local_date}
                    className={fieldClass}
                    value={rule.until_local_date ?? ''}
                    onChange={(e) => updateRule({ until_local_date: e.target.value })}
                  />
                </label>
              )}
            </fieldset>
            <fieldset className="min-w-0 space-y-2 rounded-lg border border-separator p-3">
              <legend>夏令时</legend>
              <label className="block space-y-1">
                重复当地时刻
                <select
                  className={fieldClass}
                  value={rule.fold}
                  onChange={(e) => updateRule({ fold: e.target.value as RecurringRule['fold'] })}
                >
                  {Object.entries(foldLabels).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  checked={rule.skip_nonexistent ?? false}
                  onChange={(e) => updateRule({ skip_nonexistent: e.target.checked })}
                />
                跳过以后不存在的当地时刻（首槽仍须有效）
              </label>
            </fieldset>
          </>
        )}
        {editingSlot && (
          <>
            <p className="text-muted-foreground">
              仅改变指定原槽位，不改变整组。可输入尚未物化的原槽位；时区仍为{' '}
              {series?.rule.timezone_id}。
            </p>
            <label className="block space-y-1">
              原槽位
              <input
                required
                className={fieldClass}
                value={original}
                placeholder="2027-01-04T09:00:00"
                onChange={(e) => updateSlot(e.target.value)}
              />
            </label>
            {action === 'override' && (
              <>
                <label className="block space-y-1">
                  改后当地时刻
                  <input
                    required
                    className={fieldClass}
                    value={wall}
                    placeholder="2027-01-04T10:00:00"
                    onChange={(e) => {
                      setWall(e.target.value);
                      setFold('');
                      clearError();
                    }}
                  />
                </label>
                <label className="block space-y-1">
                  单次重复时刻选择
                  <select
                    className={fieldClass}
                    value={fold}
                    onChange={(e) => {
                      setFold(e.target.value as typeof fold);
                      clearError();
                    }}
                  >
                    <option value="">未选择</option>
                    <option value="first">第一次</option>
                    <option value="second">第二次</option>
                  </select>
                </label>
              </>
            )}
          </>
        )}
        {action === 'pause' && <p>撤下当前未触发实例，暂停后续安排。</p>}
        {action === 'resume' && <p>仅重新安排未来有效槽位，不补跑暂停期间错过的提醒。</p>}
        {action === 'stop' && (
          <p className="font-medium">永久停止后续安排，无法恢复。已经发生的事实和历史仍保留。</p>
        )}
        {candidates && (editingRule || action === 'override') && (
          <div className="space-y-2 rounded-lg border border-separator p-3">
            <p>服务端返回的重复时刻候选：</p>
            {candidates.map((c) => (
              <div key={c.fold_choice} className="flex flex-wrap items-center gap-2">
                <span>
                  {c.fire_at_utc} · 偏移 {c.offset_seconds} 秒
                </span>
                <button
                  type="button"
                  className={buttonClass}
                  onClick={() => {
                    if (editingRule) updateRule({ fold: c.fold_choice });
                    else {
                      setFold(c.fold_choice);
                      clearError();
                    }
                  }}
                >
                  选择{c.fold_choice === 'first' ? '第一次' : '第二次'}
                </button>
              </div>
            ))}
          </div>
        )}
        {validation && <ErrorNotice message={validation} />}
        {error ? <ErrorNotice message={recurringError(error)} /> : null}
        <div className="flex flex-wrap gap-2">
          <button className={primaryClass} type="submit">
            {busy ? '正在提交…' : actionLabels[action]}
          </button>
          <button className={buttonClass} type="button" onClick={cancel}>
            返回列表
          </button>
        </div>
      </fieldset>
      {busy && (
        <p role="status" className="text-sm text-muted-foreground">
          正在提交…
        </p>
      )}
    </form>
  );
}

export function RecurringScreen() {
  const [revision, reload] = useReducer((n: number) => n + 1, 0);
  const [items, setItems] = useState<RecurringReminder[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [busy, setBusy] = useState(false);
  const [writeError, setWriteError] = useState<unknown>(null);
  const [notice, setNotice] = useState('');
  const inFlight = useRef(false);
  const keys = useRef(new Map<string, string>());
  useEffect(() => {
    const request = new AbortController();
    setLoading(true);
    setError(null);
    listRecurring(request.signal).then(
      (value) => {
        if (!request.signal.aborted) {
          setItems(value);
          setLoading(false);
        }
      },
      (problem: unknown) => {
        if (!request.signal.aborted) {
          setError(problem);
          setLoading(false);
        }
      },
    );
    return () => request.abort();
  }, [revision]);

  function open(value: Editor) {
    setEditor(value);
    setWriteError(null);
    setNotice('');
  }
  async function send(command: RecurringCommand) {
    if (inFlight.current) return;
    const { idempotency_key, ...intent } = command;
    const signature = JSON.stringify(intent);
    // Transport retries belong to the original user intent, including the seen revision and original slot.
    const key = keys.current.get(signature) ?? idempotency_key;
    keys.current.set(signature, key);
    inFlight.current = true;
    setBusy(true);
    setWriteError(null);
    try {
      const receipt = await changeRecurring({ ...command, idempotency_key: key });
      keys.current.delete(signature);
      setItems((value) =>
        value?.some((item) => item.series_id === receipt.series_id)
          ? value.map((item) => (item.series_id === receipt.series_id ? receipt : item))
          : [receipt, ...(value ?? [])],
      );
      setEditor(null);
      setNotice('已记录变更。实例排期、撤销和接收状态以实际回执为准。');
      reload();
    } catch (problem) {
      setWriteError(problem);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  return (
    <section aria-labelledby="recurring-heading" className="along-stagger min-w-0 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="recurring-heading" className="type-label-sm tracking-wide text-muted-foreground">
          重复提醒列表
        </h2>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={buttonClass} disabled={loading || busy} onClick={reload}>
            <RefreshCw className="size-3.5" aria-hidden="true" />
            刷新重复提醒
          </button>
          <button
            type="button"
            className={primaryClass}
            disabled={!!editor || busy || loading}
            onClick={() => open({ action: 'create' })}
          >
            <Plus className="size-3.5" aria-hidden="true" />
            新建重复提醒
          </button>
        </div>
      </div>
      <p className="text-sm text-muted-foreground">
        按本人确认的当地日历重复提醒，只安排下一有效实例，不运行模型，不补跑错过的期次。
      </p>
      {notice && (
        <p role="status" className="text-sm text-brand-ink">
          {notice}
        </p>
      )}
      {editor && (
        <RecurringEditor
          editor={editor}
          busy={busy}
          error={writeError}
          send={send}
          clearError={() => setWriteError(null)}
          cancel={() => {
            setEditor(null);
            setWriteError(null);
          }}
        />
      )}
      {error ? <ErrorNotice message={recurringError(error)} /> : null}
      {loading ? (
        <p role="status" className="text-sm text-muted-foreground">
          正在读取重复提醒…
        </p>
      ) : null}
      {items?.length === 0 && (
        <EmptyState title="暂无重复提醒" description="新建每天、每周或每月的固定提醒。" />
      )}
      {items?.length ? (
        <ul className="space-y-2.5">
          {items.map((item) => (
            <SeriesCard
              key={item.series_id}
              item={item}
              disabled={!!editor || busy || loading}
              open={(action) => open({ action, series: item })}
            />
          ))}
        </ul>
      ) : null}
    </section>
  );
}
