import Link from '@/shell/view/workspace-link';
import { Input } from '@lorelum/lumen-ui/components/input';
import type { FoldChoice, StandingOptions } from '../model/standing-task';
import type { StandingDraft } from '../viewmodel/use-standing-task';
import { Field, muted, selectClass, weekdays } from './standing-task-presentation';

const days = Array.from({ length: 31 }, (_, index) => index + 1);

export function StandingScheduleFields({
  id,
  draft,
  options,
  choices,
  change,
}: {
  id: string;
  draft: StandingDraft;
  options: StandingOptions;
  choices: FoldChoice[];
  change: (update: Partial<StandingDraft>) => void;
}) {
  return (
    <>
      <div className="grid min-w-0 gap-4 sm:grid-cols-2">
        <Field label="固定节律" id={`${id}-frequency`}>
          <select
            id={`${id}-frequency`}
            className={selectClass}
            value={draft.cadence.frequency}
            onChange={(event) => {
              const { time } = draft.cadence;
              const value = event.target.value;
              change({
                cadence:
                  value === 'weekly'
                    ? { frequency: 'weekly', time, weekday: 1 }
                    : value === 'monthly'
                      ? { frequency: 'monthly', time, day: 1 }
                      : { frequency: 'daily', time },
              });
            }}
          >
            <option value="daily">每天</option>
            <option value="weekly">每周</option>
            <option value="monthly">每月</option>
          </select>
        </Field>
        {draft.cadence.frequency === 'weekly' ? (
          <Field label="星期" id={`${id}-weekday`}>
            <select
              id={`${id}-weekday`}
              className={selectClass}
              value={draft.cadence.weekday}
              onChange={(event) =>
                change({
                  cadence: {
                    frequency: 'weekly',
                    time: draft.cadence.time,
                    weekday: Number(event.target.value),
                  },
                })
              }
            >
              {weekdays.map((label, index) => (
                <option key={label} value={index + 1}>
                  {label}
                </option>
              ))}
            </select>
          </Field>
        ) : null}
        {draft.cadence.frequency === 'monthly' ? (
          <Field label="月内日期" id={`${id}-day`}>
            <select
              id={`${id}-day`}
              className={selectClass}
              value={draft.cadence.day}
              onChange={(event) =>
                change({
                  cadence: {
                    frequency: 'monthly',
                    time: draft.cadence.time,
                    day: Number(event.target.value),
                  },
                })
              }
            >
              {days.map((day) => (
                <option key={day} value={day}>
                  {day} 日
                </option>
              ))}
            </select>
            <span className={muted}>没有该日期的月份不运行，也不补跑。</span>
          </Field>
        ) : null}
        <Field label="当地时刻（24 小时）" id={`${id}-time`}>
          <Input
            id={`${id}-time`}
            type="time"
            required
            variant="glass"
            value={draft.cadence.time}
            onChange={(event) =>
              change({ cadence: { ...draft.cadence, time: event.target.value } })
            }
          />
        </Field>
        <Field label="确认时区" id={`${id}-timezone`}>
          <select
            id={`${id}-timezone`}
            required
            className={selectClass}
            value={draft.timezone}
            onChange={(event) => change({ timezone: event.target.value })}
          >
            <option value="">请选择时区</option>
            {draft.timezone && !options.timezones.includes(draft.timezone) ? (
              <option value={draft.timezone} disabled>
                {draft.timezone}（当前规则不可用）
              </option>
            ) : null}
            {options.timezones.map((timezone) => (
              <option key={timezone} value={timezone}>
                {timezone}
              </option>
            ))}
          </select>
          <span className={muted}>
            确认后固定，不跟随设备时区。{' '}
            <Link className="underline" href="/account?section=profile">
              查看账户时区偏好
            </Link>
          </span>
        </Field>
      </div>
      {choices.length ? (
        <fieldset className="space-y-2">
          <legend className="font-medium">当地时刻出现两次，请选择</legend>
          {choices.map((candidate) => (
            <label key={candidate.fold_choice} className="flex min-h-8 items-center gap-2 text-sm">
              <input
                type="radio"
                className="size-4 shrink-0 accent-current"
                name={`${id}-fold`}
                checked={draft.fold === candidate.fold_choice}
                onChange={() => change({ fold: candidate.fold_choice })}
              />
              {candidate.fold_choice === 'first' ? '第一次' : '第二次'} · {candidate.display}
            </label>
          ))}
        </fieldset>
      ) : null}
    </>
  );
}
