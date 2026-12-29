'use client';

import {
  useEffect,
  useReducer,
  useRef,
  useState,
  type FormEvent,
  type InputHTMLAttributes,
} from 'react';
import { z } from 'zod';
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
import Link from '@/shell/view/workspace-link';
import { changeRecurring, listRecurring, recurringError } from '../model/recurring';
import { readTaskCreationDefaults } from '../model/manual';
import { formatFrozenWallTime, formatUtcOffset, taskStateLabel } from '../model/data';

type Action = RecurringCommand['action'];
type Editor =
  | { action: 'create' }
  | { action: Exclude<Action, 'create'>; series: RecurringReminder };

const stateMeta: Record<RecurringReminder['state'], { label: string; badge: string }> = {
  active: { label: '进行中', badge: 'bg-(--along-selection) text-brand-ink' },
  paused: { label: '已暂停', badge: 'bg-muted text-muted-foreground' },
  completed: { label: '已结束', badge: 'bg-muted text-muted-foreground' },
  stopped: { label: '已停止', badge: 'bg-muted text-muted-foreground' },
  schedule_error: {
    label: '需要处理',
    badge: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
  },
};

const actionMeta: Record<Action, { title: string; submit: string; note?: string; bold?: boolean }> =
  {
    create: { title: '新建重复提醒', submit: '保存提醒' },
    replace: { title: '编辑重复提醒', submit: '保存修改' },
    skip: { title: '跳过本次提醒', submit: '确认跳过' },
    override: { title: '单次改期', submit: '确认改期' },
    pause: {
      title: '暂停重复提醒',
      submit: '确认暂停',
      note: '暂停后不再继续提醒，后续可随时恢复。',
    },
    resume: {
      title: '恢复重复提醒',
      submit: '确认恢复',
      note: '恢复后将按原计划继续下一次提醒，不会补发暂停期间错过的提醒。',
    },
    stop: {
      title: '停止重复提醒',
      submit: '确认停止',
      note: '停止后将不再提醒且无法恢复，历史记录仍会保留。',
      bold: true,
    },
  };

const weekdays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const fieldClass =
  'min-w-0 w-full rounded-xl border border-separator bg-surface px-3 py-2 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-ring';
const selectTriggerClass =
  'along-control h-9.5! min-h-9.5! w-full rounded-xl! border-separator! bg-surface! px-3 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-ring';
const selectContentClass = 'z-[60] border border-separator bg-popover! shadow-lg';
const btnBase =
  'along-control inline-flex min-h-8 cursor-pointer items-center justify-center gap-1.5 rounded-full border px-3 text-xs font-medium hover:border-brand/40 disabled:cursor-not-allowed disabled:opacity-50';
const buttonClass = `${btnBase} border-separator/90 bg-surface text-secondary-foreground hover:text-foreground`;
const dangerButtonClass = `${btnBase} border-separator/80 bg-surface text-muted-foreground hover:border-destructive/45 hover:text-destructive`;
const primaryClass = `${btnBase} min-h-9 border-brand bg-brand px-3.5 text-primary-foreground hover:opacity-95`;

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
  ['none', '永不结束'],
  ['count', '指定次数'],
  ['until', '截止日期'],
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

const numVal = (v: string) => (v ? Number(v) : undefined);

function formatCadence(rule: RecurringRule): string {
  const step = rule.interval ?? 1;
  if (rule.frequency === 'daily') return step === 1 ? '每天' : `每 ${step} 天`;
  if (rule.frequency === 'weekly') {
    const days = [...(rule.weekdays ?? [])].sort((a, b) => a - b);
    if (step === 1) {
      if (days.length === 7) return '每天';
      if (days.length === 5 && days.every((d, i) => d === i + 1)) return '每个工作日';
      if (days.length === 2 && days[0] === 6 && days[1] === 7) return '每周末';
      return `每${days.map((d) => weekdays[d - 1]).join('、')}`;
    }
    return `每 ${step} 周 · ${days.map((d) => weekdays[d - 1]).join('、')}`;
  }
  return `每月 ${rule.day} 日`;
}

function formatRuleSummary(rule: RecurringRule): string {
  const parts = [`${formatCadence(rule)} ${rule.time}`, rule.timezone_id];
  if (rule.count) parts.push(`共 ${rule.count} 次`);
  else if (rule.until_local_date) parts.push(`至 ${rule.until_local_date}`);
  return parts.join(' · ');
}

function formatException(e: RecurringReminder['exceptions'][number], fallback: string): string {
  const detail =
    e.kind === 'skip'
      ? '已跳过'
      : e.kind === 'override' && e.wall_time
        ? `改至 ${formatFrozenWallTime(e.wall_time)}`
        : fallback;
  return `${formatFrozenWallTime(e.original_slot_wall_time)} · ${detail}`;
}

function TextField({
  label,
  onValue,
  ...props
}: { label: string; onValue: (value: string) => void } & Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'onChange'
>) {
  return (
    <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">
      {label}
      <input className={fieldClass} {...props} onChange={(e) => onValue(e.target.value)} />
    </label>
  );
}

function LabeledSelect<T extends string>({
  labelId,
  label,
  items,
  value,
  disabled,
  onChange,
}: {
  labelId: string;
  label: string;
  items: Array<{ value: T; label: string }>;
  value: T;
  disabled: boolean;
  onChange: (value: T) => void;
}) {
  return (
    <div className="space-y-1.5">
      <span id={labelId} className="block text-xs font-medium text-muted-foreground">
        {label}
      </span>
      <Select
        items={items}
        value={value}
        disabled={disabled}
        onValueChange={(next) => {
          if (items.some((item) => item.value === next)) onChange(next as T);
        }}
      >
        <Select.Trigger aria-labelledby={labelId} variant="glass" className={selectTriggerClass}>
          <Select.Value />
        </Select.Trigger>
        <Select.Content className={selectContentClass}>
          {items.map((item) => (
            <Select.Item key={item.value} value={item.value}>
              {item.label}
            </Select.Item>
          ))}
        </Select.Content>
      </Select>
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
  const badge = stateMeta[item.state];
  const cardActions: Array<[Exclude<Action, 'create'>, string, string?]> = [
    ['skip', '跳过下次'],
    ['override', '改期一次'],
    ['replace', '编辑'],
    item.state === 'paused' ? ['resume', '恢复'] : ['pause', '暂停'],
    ['stop', '停止', `${dangerButtonClass} ml-auto`],
  ];

  return (
    <li className="min-w-0">
      <article className="along-card-interactive min-w-0 space-y-3 rounded-[20px] border border-separator/90 bg-surface p-4 shadow-2xs [overflow-wrap:anywhere]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="type-title-sm whitespace-pre-wrap text-foreground">{item.note}</h3>
          <span className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${badge.badge}`}>
            {badge.label}
          </span>
        </div>
        <p className="text-xs leading-5 text-muted-foreground">{formatRuleSummary(item.rule)}</p>

        {item.error && (
          <div
            className="space-y-1 rounded-xl border border-amber-500/35 bg-amber-500/8 px-3.5 py-2.5 text-xs"
            role="status"
          >
            <p className="font-medium text-amber-800 dark:text-amber-300">
              {failureLabels[item.error.code] ?? item.error.code}
            </p>
            {details.success && details.data.wall_time && (
              <p className="text-muted-foreground">
                受影响时间：{formatFrozenWallTime(details.data.wall_time)}
              </p>
            )}
            {details.success &&
              details.data.candidates?.map((c) => (
                <p key={c.fold_choice} className="text-muted-foreground">
                  {c.fold_choice === 'first' ? '第一次' : '第二次'} ·{' '}
                  {formatUtcOffset(c.offset_seconds)}（{c.fire_at_utc}）
                </p>
              ))}
          </div>
        )}

        {current ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-separator/65 bg-muted/30 px-3.5 py-2.5 text-xs">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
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
              {current.original_slot_wall_time !== current.wall_time && (
                <span className="text-[11px] text-muted-foreground">
                  原 {formatFrozenWallTime(current.original_slot_wall_time)}
                </span>
              )}
              {current.fold === 1 && (
                <span className="text-[11px] text-muted-foreground">夏令时第二次</span>
              )}
            </div>
            <Link
              className="text-xs font-medium text-brand-ink hover:underline"
              href={`/tasks/${current.task_id}`}
            >
              查看详情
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
              {item.exceptions.map((e) => (
                <li key={e.original_slot_wall_time}>{formatException(e, '待按原时间恢复')}</li>
              ))}
            </ul>
          </div>
        )}

        {!terminal && (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-separator/65 pt-3">
            {cardActions.map(([action, label, className]) => (
              <button
                key={action}
                type="button"
                className={className ?? buttonClass}
                disabled={disabled}
                onClick={() => open(action)}
              >
                {label}
              </button>
            ))}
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
  const series = 'series' in editor ? editor.series : undefined;
  const initial = series?.rule;
  const [defaults, setDefaults] = useState({ weekday: 1, dayOfMonth: 1 });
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
  const touchedRef = useRef({ startDate: Boolean(initial), timezone: Boolean(initial) });
  useEffect(() => {
    if (initial) return;
    const ac = new AbortController();
    void readTaskCreationDefaults(ac.signal).then((loaded) => {
      if (ac.signal.aborted || !loaded) return;
      setDefaults({ weekday: loaded.today_weekday, dayOfMonth: loaded.today_day_of_month });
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
  const meta = actionMeta[action];
  const editingRule = action === 'create' || action === 'replace';
  const editingSlot = action === 'skip' || action === 'override';
  const timeError =
    error instanceof ApiReadError && error.code === 'AMBIGUOUS_LOCAL_TIME'
      ? detailSchema.safeParse(error.details)
      : null;
  const candidates = timeError?.success
    ? timeError.data.candidates
    : action === 'override' && original === initialSlot && wall === blockedWall && blocked.success
      ? blocked.data.candidates
      : undefined;

  function updateRule(patch: Partial<RecurringRule>) {
    setRule((v) => ({ ...v, ...patch }));
    setValidation('');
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
      ...(end === 'count' ? { count: rule.count ?? 0 } : {}),
      ...(end === 'until' ? { until_local_date: rule.until_local_date ?? '' } : {}),
      ...(rule.skip_nonexistent !== undefined ? { skip_nonexistent: rule.skip_nonexistent } : {}),
    };
    const wallStr = (v: string) => {
      const n = v.trim().replace(' ', 'T');
      return n.length === 16 ? `${n}:00` : n;
    };
    const command = RecurringCommandSchema.safeParse({
      idempotency_key: crypto.randomUUID(),
      action,
      ...(series ? { series_id: series.series_id, revision: series.revision } : {}),
      ...(editingRule ? { note, rule: normalizedRule } : {}),
      ...(editingSlot ? { original_slot_wall_time: wallStr(original) } : {}),
      ...(action === 'override' ? { wall_time: wallStr(wall), ...(fold ? { fold } : {}) } : {}),
    });
    if (!command.success) {
      setValidation('请检查提醒内容、开始日期、时间、时区与重复设置是否填写完整。');
      return;
    }
    setValidation('');
    send(command.data);
  }

  return (
    <form
      onSubmit={submit}
      className="along-reveal space-y-4 rounded-[20px] border border-brand/35 bg-surface p-4 shadow-sm [overflow-wrap:anywhere]"
      aria-label={meta.title}
    >
      <div>
        <h3 className="type-title-sm" ref={heading} tabIndex={-1}>
          {meta.title}
        </h3>
        {series && <p className="mt-0.5 text-xs text-muted-foreground">{series.note}</p>}
      </div>
      <fieldset disabled={busy} className="min-w-0 space-y-3.5 text-sm">
        {editingRule && (
          <>
            {action === 'replace' && series && series.exceptions.length > 0 && (
              <div className="rounded-xl border border-separator/80 bg-muted/25 p-3 text-xs text-muted-foreground">
                <p>修改整组规则后，以下之前的单次调整将会失效（历史记录仍会保留）：</p>
                <ul className="mt-1 list-inside list-disc">
                  {series.exceptions.map((e) => (
                    <li key={e.original_slot_wall_time}>{formatException(e, '待恢复')}</li>
                  ))}
                </ul>
              </div>
            )}
            <TextField
              label="提醒内容"
              required
              maxLength={2000}
              placeholder="例如：写周报、吃药、交房租"
              value={note}
              onValue={(v) => {
                setNote(v);
                clearError();
              }}
            />
            <div className="grid gap-3 sm:grid-cols-2">
              <LabeledSelect
                labelId="recurring-frequency-label"
                label="重复频率"
                items={frequencyItems}
                value={rule.frequency}
                disabled={busy}
                onChange={(frequency) =>
                  updateRule({
                    frequency,
                    ...(frequency === 'weekly' && !rule.weekdays?.length
                      ? { weekdays: [defaults.weekday] }
                      : {}),
                    ...(frequency === 'monthly' && !rule.day ? { day: defaults.dayOfMonth } : {}),
                  })
                }
              />
              <TextField
                label="提醒时间"
                required
                type="time"
                value={rule.time}
                onValue={(time) => updateRule({ time })}
              />
            </div>
            {rule.frequency === 'monthly' && (
              <TextField
                label="每月日期"
                type="number"
                min={1}
                max={31}
                required
                value={rule.day ?? ''}
                onValue={(v) => updateRule({ day: numVal(v) })}
              />
            )}
            {rule.frequency === 'weekly' && (
              <div className="space-y-2 rounded-xl border border-separator/80 bg-muted/15 p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-muted-foreground">选择星期</span>
                  <button
                    type="button"
                    className="cursor-pointer rounded-full border border-separator/85 bg-surface px-2.5 py-0.5 text-[11px] font-medium text-secondary-foreground"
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
                              ? (rule.weekdays ?? []).filter((d) => d !== dayNum)
                              : [...(rule.weekdays ?? []), dayNum].sort((a, b) => a - b),
                          })
                        }
                        className={`cursor-pointer rounded-full border px-3 py-1 text-xs font-medium ${active ? 'border-brand/45 bg-(--along-selection) text-brand-ink' : 'border-separator/85 bg-surface text-secondary-foreground'}`}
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
                  <TextField
                    label="开始日期"
                    required
                    type="date"
                    value={rule.start_local_date}
                    onValue={(start_local_date) => {
                      touchedRef.current.startDate = true;
                      updateRule({ start_local_date });
                    }}
                  />
                  <TextField
                    label="时区"
                    required
                    placeholder="Asia/Shanghai"
                    value={rule.timezone_id}
                    onValue={(timezone_id) => {
                      touchedRef.current.timezone = true;
                      updateRule({ timezone_id });
                    }}
                  />
                  {rule.frequency !== 'monthly' && (
                    <TextField
                      label="间隔"
                      type="number"
                      min={1}
                      step={1}
                      required
                      value={rule.interval ?? ''}
                      onValue={(v) => updateRule({ interval: numVal(v) })}
                    />
                  )}
                </div>
                <span className="block text-xs font-medium text-muted-foreground">结束方式</span>
                <div className="inline-flex rounded-full border border-separator/80 bg-surface/80 p-0.5">
                  {endModes.map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={end === value}
                      onClick={() => {
                        setEnd(value);
                        clearError();
                      }}
                      className={`cursor-pointer rounded-full px-3 py-1 text-xs font-medium ${end === value ? 'bg-(--along-selection) text-brand-ink' : 'text-muted-foreground'}`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {end === 'count' && (
                  <TextField
                    label="提醒次数"
                    required
                    type="number"
                    min={1}
                    step={1}
                    value={rule.count ?? ''}
                    onValue={(v) => updateRule({ count: numVal(v) })}
                  />
                )}
                {end === 'until' && (
                  <TextField
                    label="截止日期"
                    required
                    type="date"
                    min={rule.start_local_date}
                    value={rule.until_local_date ?? ''}
                    onValue={(until_local_date) => updateRule({ until_local_date })}
                  />
                )}
                <LabeledSelect
                  labelId="recurring-fold-label"
                  label="夏令时重复时刻处理"
                  items={foldItems}
                  value={rule.fold}
                  disabled={busy}
                  onChange={(f) => updateRule({ fold: f })}
                />
                <label className="flex cursor-pointer items-center gap-2.5 text-muted-foreground">
                  <Checkbox
                    checked={rule.skip_nonexistent ?? false}
                    onCheckedChange={(c) => updateRule({ skip_nonexistent: c === true })}
                  />
                  <span>遇到夏令时跳表不存在的时刻时自动跳过</span>
                </label>
              </div>
            </details>
          </>
        )}

        {editingSlot && (
          <>
            <p className="text-xs text-muted-foreground">
              仅调整这一次提醒，不影响后续周期（时区保持 {series?.rule.timezone_id}）。
            </p>
            <TextField
              label="原提醒时间"
              required
              value={original}
              placeholder="2027-01-04 09:00"
              onValue={(v) => {
                setOriginal(v);
                setFold('');
                clearError();
              }}
            />
            {action === 'override' && (
              <>
                <TextField
                  label="改至时间"
                  required
                  value={wall}
                  placeholder="2027-01-04 10:00"
                  onValue={(v) => {
                    setWall(v);
                    setFold('');
                    clearError();
                  }}
                />
                {candidates && (
                  <LabeledSelect
                    labelId="recurring-override-fold-label"
                    label="夏令时重复时刻选择"
                    items={overrideFoldItems}
                    value={fold || 'none'}
                    disabled={busy}
                    onChange={(v) => {
                      setFold(v === 'none' ? '' : v);
                      clearError();
                    }}
                  />
                )}
              </>
            )}
          </>
        )}

        {meta.note && (
          <p
            className={`text-xs ${meta.bold ? 'font-medium text-foreground' : 'text-muted-foreground'}`}
          >
            {meta.note}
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
            {busy ? '正在保存…' : meta.submit}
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
            刷新
          </button>
          <button
            type="button"
            className={primaryClass}
            disabled={!!editor || busy || loading}
            onClick={() => open({ action: 'create' })}
          >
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
      {loading && (
        <p role="status" className="text-xs text-muted-foreground">
          正在加载…
        </p>
      )}
      {items?.length === 0 && (
        <EmptyState title="暂无重复提醒" description="新建每天、每周或每月的固定提醒。" />
      )}
      {items && items.length > 0 && (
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
      )}
    </section>
  );
}
