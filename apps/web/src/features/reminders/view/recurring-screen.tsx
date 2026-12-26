'use client';

import { useEffect, useReducer, useRef, useState, type FormEvent } from 'react';
import { z } from 'zod';
import { motion } from 'motion/react';
import {
  AlertTriangle,
  CalendarClock,
  ChevronRight,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Repeat,
  SkipForward,
  Square,
} from 'lucide-react';
import { Select } from '@lorelum/lumen-ui/components/select';
import { Checkbox } from '@lorelum/lumen-ui/components/checkbox';
import {
  RecurringCommandSchema,
  type RecurringCommand,
  type RecurringReminder,
  type RecurringRule,
} from '@along/contracts';
import { ApiReadError } from '@/shared/http/client';
import { EmptyState, ErrorNotice } from '@/shared/ui/page';
import { instant, pillSpring, useReducedContentMotion } from '@/shared/ui/content-motion';
import Link from '@/shell/view/workspace-link';
import { changeRecurring, listRecurring, recurringError } from '../model/recurring';
import { readTaskCreationDefaults } from '../model/manual';
import { formatFrozenWallTime, formatUtcOffset, taskStateLabel } from '../model/data';

type Action = RecurringCommand['action'];
type Editor =
  | { action: 'create' }
  | { action: Exclude<Action, 'create'>; series: RecurringReminder };

const states: Record<RecurringReminder['state'], string> = {
  active: '进行中',
  paused: '已暂停',
  completed: '已结束',
  stopped: '已停止',
  schedule_error: '需要处理',
};

const stateBadgeClass: Record<RecurringReminder['state'], string> = {
  active: 'bg-(--along-selection) text-brand-ink',
  paused: 'bg-muted text-muted-foreground',
  completed: 'bg-muted text-muted-foreground',
  stopped: 'bg-muted text-muted-foreground',
  schedule_error: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
};

const weekdays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const fieldClass =
  'min-w-0 w-full rounded-xl border border-separator bg-surface px-3 py-2 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-ring';
const selectTriggerClass =
  'along-control h-9.5! min-h-9.5! w-full rounded-xl! border-separator! bg-surface! px-3 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-ring';
const selectContentClass = 'z-[60] border border-separator bg-popover! shadow-lg';
const buttonBase =
  'along-control inline-flex min-h-8 cursor-pointer items-center justify-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors hover:border-brand/40 focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50';
const buttonClass = `${buttonBase} border-separator/90 bg-surface text-secondary-foreground hover:text-foreground`;
const dangerButtonClass = `${buttonBase} border-separator/80 bg-surface text-muted-foreground hover:border-destructive/45 hover:bg-destructive/8 hover:text-destructive`;
const primaryClass = `${buttonBase} min-h-9 border-brand bg-brand px-3.5 text-primary-foreground hover:opacity-95`;

const actionLabels = {
  create: '保存提醒',
  replace: '保存修改',
  pause: '确认暂停',
  resume: '确认恢复',
  stop: '确认停止',
  skip: '确认跳过',
  override: '确认改期',
} satisfies Record<Action, string>;

const frequencyItems: Array<{ value: RecurringRule['frequency']; label: string }> = [
  { value: 'daily', label: '每天' },
  { value: 'weekly', label: '每周' },
  { value: 'monthly', label: '每月' },
];

const foldItems: Array<{ value: RecurringRule['fold']; label: string }> = [
  { value: 'ask', label: '遇夏令时重复时刻时询问我' },
  { value: 'first', label: '默认按第一次出现执行' },
  { value: 'second', label: '默认按第二次出现执行' },
];

const overrideFoldItems: Array<{ value: 'none' | 'first' | 'second'; label: string }> = [
  { value: 'none', label: '请选择' },
  { value: 'first', label: '第一次' },
  { value: 'second', label: '第二次' },
];

const endModes = [
  { value: 'none', label: '永不结束' },
  { value: 'count', label: '指定次数' },
  { value: 'until', label: '截止日期' },
] as const;

const failureLabels: Record<string, string> = {
  AMBIGUOUS_LOCAL_TIME: '这个时间遇到夏令时回拨，会出现两次，需要选择一次。',
  NONEXISTENT_LOCAL_TIME: '这个时间在当地因夏令时跳表不存在，需要调整或跳过。',
  UNKNOWN_TIMEZONE: '不支持该时区，请更换有效时区。',
  TZDB_UNAVAILABLE: '时区规则暂不可用，请稍后重试。',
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

function formatCadence(rule: RecurringRule): string {
  const step = rule.interval ?? 1;
  if (rule.frequency === 'daily') {
    return step === 1 ? '每天' : `每 ${step} 天`;
  }
  if (rule.frequency === 'weekly') {
    const days = [...(rule.weekdays ?? [])].sort((a, b) => a - b);
    if (step === 1) {
      if (days.length === 7) return '每天';
      if (days.length === 5 && days.every((d, i) => d === i + 1)) return '每个工作日';
      if (days.length === 2 && days[0] === 6 && days[1] === 7) return '每周末';
      return `每${days.map((day) => weekdays[day - 1]).join('、')}`;
    }
    return `每 ${step} 周 · ${days.map((day) => weekdays[day - 1]).join('、')}`;
  }
  return `每月 ${rule.day} 日`;
}

function RuleSummary({ rule }: { rule: RecurringRule }) {
  const cadence = formatCadence(rule);
  const parts = [`${cadence} ${rule.time}`, rule.timezone_id];
  if (rule.count) parts.push(`共 ${rule.count} 次`);
  else if (rule.until_local_date) parts.push(`至 ${rule.until_local_date}`);
  return <p className="mt-1 text-xs leading-5 text-muted-foreground">{parts.join(' · ')}</p>;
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
  const isActive = item.state === 'active';
  const rescheduled = current && current.original_slot_wall_time !== current.wall_time;

  return (
    <li className="min-w-0">
      <article className="along-card-interactive min-w-0 space-y-3 rounded-[20px] border border-separator/90 bg-surface p-4 shadow-2xs [overflow-wrap:anywhere]">
        <div className="flex min-w-0 items-start gap-3">
          <span
            aria-hidden="true"
            className={`mt-0.5 grid size-9 shrink-0 place-items-center rounded-xl ${
              item.state === 'schedule_error'
                ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                : isActive
                  ? 'bg-(--along-selection) text-brand-ink'
                  : 'bg-muted text-muted-foreground'
            }`}
          >
            {item.state === 'schedule_error' ? (
              <AlertTriangle className="size-4" strokeWidth={1.9} />
            ) : (
              <Repeat className="size-4" strokeWidth={1.9} />
            )}
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="type-title-sm whitespace-pre-wrap text-foreground">{item.note}</h3>
              <span
                className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-medium ${stateBadgeClass[item.state]}`}
              >
                {states[item.state]}
              </span>
            </div>
            <RuleSummary rule={item.rule} />
          </div>
        </div>

        {item.error ? (
          <div
            className="space-y-1.5 rounded-xl border border-amber-500/35 bg-amber-500/8 px-3.5 py-2.5 text-xs text-foreground"
            role="status"
          >
            <p className="font-medium text-amber-800 dark:text-amber-300">
              {failureLabels[item.error.code] ?? item.error.code}
            </p>
            {details.success && details.data.wall_time ? (
              <p className="text-muted-foreground">
                受影响时间：{formatFrozenWallTime(details.data.wall_time)}
              </p>
            ) : null}
            {details.success &&
              details.data.candidates?.map((candidate) => (
                <p key={candidate.fold_choice} className="text-muted-foreground">
                  {candidate.fold_choice === 'first' ? '第一次' : '第二次'} ·{' '}
                  {formatUtcOffset(candidate.offset_seconds)}（{candidate.fire_at_utc}）
                </p>
              ))}
          </div>
        ) : null}

        {current ? (
          <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-separator/65 bg-muted/30 px-3.5 py-2.5 text-xs">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <CalendarClock className="size-3.5 shrink-0 text-brand-ink" aria-hidden="true" />
              <span className="text-muted-foreground">下次提醒</span>
              {/* Frozen wall time is formatted as plain text; UTC is never used to reconstruct display. */}
              <time
                dateTime={current.fire_at_utc}
                className="font-mono text-sm font-semibold tabular-nums text-foreground"
              >
                {formatFrozenWallTime(current.wall_time)}
              </time>
              <span className="rounded-full bg-surface px-2 py-0.5 text-[11px] font-medium text-secondary-foreground ring-1 ring-separator/70">
                {taskStateLabel(current.state)}
              </span>
              {rescheduled ? (
                <span className="text-[11px] text-muted-foreground">
                  原 {formatFrozenWallTime(current.original_slot_wall_time)}
                </span>
              ) : null}
              {current.fold === 1 ? (
                <span className="text-[11px] text-muted-foreground">夏令时第二次</span>
              ) : null}
            </div>
            <Link
              className="inline-flex items-center gap-0.5 text-xs font-medium text-brand-ink hover:underline hover:underline-offset-4"
              href={`/tasks/${current.task_id}`}
            >
              查看详情
              <ChevronRight className="size-3.5" aria-hidden="true" />
            </Link>
          </div>
        ) : !item.error && !terminal ? (
          <p className="rounded-xl bg-muted/25 px-3.5 py-2 text-xs text-muted-foreground">
            {item.state === 'paused' ? '已暂停，恢复后将继续安排下一次提醒' : '暂无待触发提醒'}
          </p>
        ) : null}

        {item.exceptions.length > 0 && (
          <div className="space-y-1 rounded-xl border border-separator/60 bg-muted/20 px-3.5 py-2 text-xs">
            <p className="font-medium text-secondary-foreground">单次调整</p>
            <ul className="space-y-0.5 text-muted-foreground">
              {item.exceptions.map((exception) => (
                <li key={exception.original_slot_wall_time}>
                  {formatFrozenWallTime(exception.original_slot_wall_time)} ·{' '}
                  {exception.kind === 'skip'
                    ? '已跳过'
                    : exception.kind === 'override' && exception.wall_time
                      ? `改至 ${formatFrozenWallTime(exception.wall_time)}`
                      : '待按原时间恢复'}
                </li>
              ))}
            </ul>
          </div>
        )}

        {!terminal && (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-separator/65 pt-3">
            <button
              type="button"
              className={buttonClass}
              disabled={disabled}
              onClick={() => open('skip')}
            >
              <SkipForward className="size-3.5" aria-hidden="true" />
              跳过下次
            </button>
            <button
              type="button"
              className={buttonClass}
              disabled={disabled}
              onClick={() => open('override')}
            >
              <CalendarClock className="size-3.5" aria-hidden="true" />
              改期一次
            </button>
            <button
              type="button"
              className={buttonClass}
              disabled={disabled}
              onClick={() => open('replace')}
            >
              <Pencil className="size-3.5" aria-hidden="true" />
              编辑
            </button>
            {item.state === 'paused' ? (
              <button
                type="button"
                className={buttonClass}
                disabled={disabled}
                onClick={() => open('resume')}
              >
                <Play className="size-3.5" aria-hidden="true" />
                恢复
              </button>
            ) : (
              <button
                type="button"
                className={buttonClass}
                disabled={disabled}
                onClick={() => open('pause')}
              >
                <Pause className="size-3.5" aria-hidden="true" />
                暂停
              </button>
            )}
            <button
              type="button"
              className={`${dangerButtonClass} ml-auto`}
              disabled={disabled}
              onClick={() => open('stop')}
            >
              <Square className="size-3" aria-hidden="true" />
              停止
            </button>
          </div>
        )}
      </article>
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
  const reduced = useReducedContentMotion();
  const series = 'series' in editor ? editor.series : undefined;
  const initial = series?.rule;
  const [defaultWeekday, setDefaultWeekday] = useState(1);
  const [defaultDayOfMonth, setDefaultDayOfMonth] = useState(1);
  const [note, setNote] = useState(series?.note ?? '');
  const [rule, setRule] = useState<RecurringRule>(
    initial
      ? { ...initial, interval: initial.interval ?? 1 }
      : {
          start_local_date: '',
          time: '09:00',
          timezone_id: 'Asia/Shanghai',
          frequency: 'daily',
          interval: 1,
          fold: 'ask',
        },
  );
  const touchedRef = useRef({
    startDate: Boolean(initial),
    timezone: Boolean(initial),
  });
  useEffect(() => {
    if (initial) return;
    const ac = new AbortController();
    void readTaskCreationDefaults(ac.signal).then((loaded) => {
      if (ac.signal.aborted || !loaded) return;
      setDefaultWeekday(loaded.today_weekday);
      setDefaultDayOfMonth(loaded.today_day_of_month);
      setRule((prev) => ({
        ...prev,
        start_local_date: touchedRef.current.startDate
          ? prev.start_local_date
          : loaded.today_local_date,
        timezone_id: touchedRef.current.timezone ? prev.timezone_id : loaded.timezone_id,
      }));
    });
    return () => ac.abort();
  }, [initial]);
  const [end, setEnd] = useState<'none' | 'count' | 'until'>(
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
    const wallString = (value: string) => {
      const normalized = value.trim().replace(' ', 'T');
      return normalized.length === 16 ? `${normalized}:00` : normalized;
    };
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
      setValidation('请检查提醒内容、开始日期、时间、时区与重复设置是否填写完整。');
      return;
    }
    setValidation('');
    send(command.data);
  }

  const title =
    action === 'create'
      ? '新建重复提醒'
      : action === 'replace'
        ? '编辑重复提醒'
        : action === 'skip'
          ? '跳过本次提醒'
          : action === 'override'
            ? '单次改期'
            : action === 'pause'
              ? '暂停重复提醒'
              : action === 'resume'
                ? '恢复重复提醒'
                : '停止重复提醒';

  return (
    <form
      onSubmit={submit}
      className="along-reveal space-y-4 rounded-[20px] border border-brand/35 bg-surface p-4 shadow-sm [overflow-wrap:anywhere]"
      aria-label={title}
    >
      <div>
        <h3 className="type-title-sm" ref={heading} tabIndex={-1}>
          {title}
        </h3>
        {series && <p className="mt-0.5 text-xs text-muted-foreground">{series.note}</p>}
      </div>
      <fieldset disabled={busy} className="min-w-0 space-y-3.5 text-sm">
        {editingRule && (
          <>
            {action === 'replace' && series?.exceptions.length ? (
              <div className="rounded-xl border border-separator/80 bg-muted/25 p-3 text-xs text-muted-foreground">
                <p>修改整组规则后，以下之前的单次调整将会失效（历史记录仍会保留）：</p>
                <ul className="mt-1 list-inside list-disc">
                  {series.exceptions.map((e) => (
                    <li key={e.original_slot_wall_time}>
                      {formatFrozenWallTime(e.original_slot_wall_time)} ·{' '}
                      {e.kind === 'skip'
                        ? '已跳过'
                        : e.wall_time
                          ? `改至 ${formatFrozenWallTime(e.wall_time)}`
                          : '待恢复'}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">
              提醒内容
              <input
                required
                maxLength={2000}
                placeholder="例如：写周报、吃药、交房租"
                className={fieldClass}
                value={note}
                onChange={(e) => {
                  setNote(e.target.value);
                  clearError();
                }}
              />
            </label>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="block space-y-1.5">
                <span
                  id="recurring-frequency-label"
                  className="block text-xs font-medium text-muted-foreground"
                >
                  重复频率
                </span>
                <Select
                  items={frequencyItems}
                  value={rule.frequency}
                  disabled={busy}
                  onValueChange={(value) => {
                    if (value === 'daily' || value === 'weekly' || value === 'monthly') {
                      updateRule({
                        frequency: value,
                        ...(value === 'weekly' && !rule.weekdays?.length
                          ? { weekdays: [defaultWeekday] }
                          : {}),
                        ...(value === 'monthly' && !rule.day ? { day: defaultDayOfMonth } : {}),
                      });
                    }
                  }}
                >
                  <Select.Trigger
                    aria-labelledby="recurring-frequency-label"
                    variant="glass"
                    className={selectTriggerClass}
                  >
                    <Select.Value />
                  </Select.Trigger>
                  <Select.Content className={selectContentClass}>
                    {frequencyItems.map((item) => (
                      <Select.Item key={item.value} value={item.value}>
                        {item.label}
                      </Select.Item>
                    ))}
                  </Select.Content>
                </Select>
              </div>
              <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">
                提醒时间
                <input
                  required
                  type="time"
                  className={fieldClass}
                  value={rule.time}
                  onChange={(e) => updateRule({ time: e.target.value })}
                />
              </label>
            </div>
            {rule.frequency === 'monthly' && (
              <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">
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
            {rule.frequency === 'weekly' && (
              <div className="space-y-2 rounded-xl border border-separator/80 bg-muted/15 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-muted-foreground">选择星期</span>
                  <button
                    type="button"
                    className="along-control cursor-pointer rounded-full border border-separator/85 bg-surface px-2.5 py-0.5 text-[11px] font-medium text-secondary-foreground hover:border-brand/40 hover:text-brand-ink"
                    onClick={() => updateRule({ weekdays: [1, 2, 3, 4, 5] })}
                  >
                    工作日
                  </button>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {weekdays.map((label, i) => {
                    const dayNum = i + 1;
                    const active = rule.weekdays?.includes(dayNum) ?? false;
                    return (
                      <button
                        key={label}
                        type="button"
                        aria-pressed={active}
                        onClick={() =>
                          updateRule({
                            weekdays: active
                              ? (rule.weekdays ?? []).filter((day) => day !== dayNum)
                              : [...(rule.weekdays ?? []), dayNum].sort((a, b) => a - b),
                          })
                        }
                        className={`along-control cursor-pointer rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                          active
                            ? 'border-brand/45 bg-(--along-selection) text-brand-ink shadow-2xs'
                            : 'border-separator/85 bg-surface text-secondary-foreground hover:border-brand/35 hover:text-foreground'
                        }`}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            <details className="along-disclosure rounded-xl border border-separator/75 bg-muted/20 px-3.5 py-2.5 text-xs">
              <summary className="cursor-pointer font-medium text-muted-foreground hover:text-foreground">
                更多设置（{rule.start_local_date || '今天'} 开始 · {rule.timezone_id || '选择时区'}
                {end === 'count' && rule.count
                  ? ` · 共 ${rule.count} 次`
                  : end === 'until' && rule.until_local_date
                    ? ` · 至 ${rule.until_local_date}`
                    : ' · 永不结束'}
                ）
              </summary>
              <div className="mt-3 space-y-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">
                    开始日期
                    <input
                      required
                      type="date"
                      className={fieldClass}
                      value={rule.start_local_date}
                      onChange={(e) => {
                        touchedRef.current.startDate = true;
                        updateRule({ start_local_date: e.target.value });
                      }}
                    />
                  </label>
                  <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">
                    时区
                    <input
                      required
                      className={fieldClass}
                      placeholder="Asia/Shanghai"
                      value={rule.timezone_id}
                      onChange={(e) => {
                        touchedRef.current.timezone = true;
                        updateRule({ timezone_id: e.target.value });
                      }}
                    />
                  </label>
                  {rule.frequency !== 'monthly' ? (
                    <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">
                      间隔
                      <input
                        type="number"
                        min={1}
                        step={1}
                        required
                        className={fieldClass}
                        value={rule.interval ?? ''}
                        onChange={(e) =>
                          updateRule({
                            interval: e.target.value ? Number(e.target.value) : undefined,
                          })
                        }
                      />
                    </label>
                  ) : null}
                </div>
                <div className="space-y-2.5">
                  <span className="block text-xs font-medium text-muted-foreground">结束方式</span>
                  <div className="inline-flex rounded-full border border-separator/80 bg-surface/80 p-0.5">
                    {endModes.map((mode) => {
                      const active = end === mode.value;
                      return (
                        <button
                          key={mode.value}
                          type="button"
                          aria-pressed={active}
                          onClick={() => {
                            setEnd(mode.value);
                            clearError();
                          }}
                          className={`relative cursor-pointer rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                            active
                              ? 'text-brand-ink'
                              : 'text-muted-foreground hover:text-foreground'
                          }`}
                        >
                          {active ? (
                            <motion.span
                              layoutId="recurring-end-mode-pill"
                              transition={reduced ? instant : pillSpring}
                              className="absolute inset-0 rounded-full bg-(--along-selection)"
                            />
                          ) : null}
                          <span className="relative z-10">{mode.label}</span>
                        </button>
                      );
                    })}
                  </div>
                  {end === 'count' && (
                    <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">
                      提醒次数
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
                    <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">
                      截止日期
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
                </div>
                <div className="space-y-2.5 border-t border-separator/60 pt-2.5">
                  <div className="space-y-1.5">
                    <span
                      id="recurring-fold-label"
                      className="block text-xs font-medium text-muted-foreground"
                    >
                      夏令时重复时刻处理
                    </span>
                    <Select
                      items={foldItems}
                      value={rule.fold}
                      disabled={busy}
                      onValueChange={(value) => {
                        if (value === 'ask' || value === 'first' || value === 'second') {
                          updateRule({ fold: value });
                        }
                      }}
                    >
                      <Select.Trigger
                        aria-labelledby="recurring-fold-label"
                        variant="glass"
                        className={selectTriggerClass}
                      >
                        <Select.Value />
                      </Select.Trigger>
                      <Select.Content className={selectContentClass}>
                        {foldItems.map((item) => (
                          <Select.Item key={item.value} value={item.value}>
                            {item.label}
                          </Select.Item>
                        ))}
                      </Select.Content>
                    </Select>
                  </div>
                  <label className="flex cursor-pointer items-center gap-2.5 text-muted-foreground">
                    <Checkbox
                      checked={rule.skip_nonexistent ?? false}
                      onCheckedChange={(checked) =>
                        updateRule({ skip_nonexistent: checked === true })
                      }
                    />
                    <span>遇到夏令时跳表不存在的时刻时自动跳过</span>
                  </label>
                </div>
              </div>
            </details>
          </>
        )}
        {editingSlot && (
          <>
            <p className="text-xs text-muted-foreground">
              仅调整这一次提醒，不影响后续周期（时区保持 {series?.rule.timezone_id}）。
            </p>
            <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">
              原提醒时间
              <input
                required
                className={fieldClass}
                value={original}
                placeholder="2027-01-04 09:00"
                onChange={(e) => updateSlot(e.target.value)}
              />
            </label>
            {action === 'override' && (
              <>
                <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">
                  改至时间
                  <input
                    required
                    className={fieldClass}
                    value={wall}
                    placeholder="2027-01-04 10:00"
                    onChange={(e) => {
                      setWall(e.target.value);
                      setFold('');
                      clearError();
                    }}
                  />
                </label>
                {candidates ? (
                  <div className="space-y-1.5">
                    <span
                      id="recurring-override-fold-label"
                      className="block text-xs font-medium text-muted-foreground"
                    >
                      夏令时重复时刻选择
                    </span>
                    <Select
                      items={overrideFoldItems}
                      value={fold || 'none'}
                      disabled={busy}
                      onValueChange={(value) => {
                        setFold(value === 'first' || value === 'second' ? value : '');
                        clearError();
                      }}
                    >
                      <Select.Trigger
                        aria-labelledby="recurring-override-fold-label"
                        variant="glass"
                        className={selectTriggerClass}
                      >
                        <Select.Value />
                      </Select.Trigger>
                      <Select.Content className={selectContentClass}>
                        {overrideFoldItems.map((item) => (
                          <Select.Item key={item.value} value={item.value}>
                            {item.label}
                          </Select.Item>
                        ))}
                      </Select.Content>
                    </Select>
                  </div>
                ) : null}
              </>
            )}
          </>
        )}
        {action === 'pause' && (
          <p className="text-xs text-muted-foreground">暂停后不再继续提醒，后续可随时恢复。</p>
        )}
        {action === 'resume' && (
          <p className="text-xs text-muted-foreground">
            恢复后将按原计划继续下一次提醒，不会补发暂停期间错过的提醒。
          </p>
        )}
        {action === 'stop' && (
          <p className="text-xs font-medium text-foreground">
            停止后将不再提醒且无法恢复，历史记录仍会保留。
          </p>
        )}
        {candidates && (editingRule || action === 'override') && (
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
        <div className="flex flex-wrap gap-2 pt-1">
          <button className={primaryClass} type="submit">
            {busy ? '正在保存…' : actionLabels[action]}
          </button>
          <button className={buttonClass} type="button" onClick={cancel}>
            取消
          </button>
        </div>
      </fieldset>
      {busy && (
        <p role="status" className="text-xs text-muted-foreground">
          正在保存…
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
      setNotice('已保存更改。');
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
          重复提醒
        </h2>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={buttonClass} disabled={loading || busy} onClick={reload}>
            <RefreshCw className="size-3.5" aria-hidden="true" />
            刷新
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
      {notice && (
        <p role="status" className="along-toast-enter text-xs font-medium text-brand-ink">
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
        <p role="status" className="text-xs text-muted-foreground">
          正在加载…
        </p>
      ) : null}
      {items?.length === 0 && (
        <EmptyState title="暂无重复提醒" description="新建每天、每周或每月的固定提醒。" />
      )}
      {items?.length ? (
        <ul className="along-stagger space-y-2.5">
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
