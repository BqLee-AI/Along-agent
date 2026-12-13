import Link from '@/shell/view/workspace-link';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Radio } from '@lorelum/lumen-ui/components/radio';
import type { FoldChoice, StandingOptions } from '../model/standing-task';
import type { StandingDraft } from '../viewmodel/use-standing-task';
import {
  choiceLabel,
  controlFocus,
  Field,
  linkClass,
  muted,
  StandingSelect,
  weekdays,
} from './standing-task-presentation';

const weekdaysOptions = weekdays.map((label, index) => ({ value: String(index + 1), label }));
const dayOptions = Array.from({ length: 31 }, (_, index) => ({
  value: String(index + 1),
  label: `${index + 1} 日`,
}));
const frequencies = [
  { value: 'daily', label: '每天' },
  { value: 'weekly', label: '每周' },
  { value: 'monthly', label: '每月' },
];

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
  const unavailableZone = draft.timezone && !options.timezones.includes(draft.timezone);
  return (
    <>
      <div className="grid min-w-0 gap-4 @lg:grid-cols-2">
        <Field label="固定节律" id={`${id}-frequency`}>
          <StandingSelect
            id={`${id}-frequency`}
            items={frequencies}
            value={draft.cadence.frequency}
            onChange={(value) => {
              const { time } = draft.cadence;
              change({
                cadence:
                  value === 'weekly'
                    ? { frequency: 'weekly', time, weekday: 1 }
                    : value === 'monthly'
                      ? { frequency: 'monthly', time, day: 1 }
                      : { frequency: 'daily', time },
              });
            }}
          />
        </Field>
        {draft.cadence.frequency === 'weekly' ? (
          <Field label="星期" id={`${id}-weekday`}>
            <StandingSelect
              id={`${id}-weekday`}
              items={weekdaysOptions}
              value={String(draft.cadence.weekday)}
              onChange={(weekday) =>
                change({
                  cadence: {
                    frequency: 'weekly',
                    time: draft.cadence.time,
                    weekday: Number(weekday),
                  },
                })
              }
            />
          </Field>
        ) : null}
        {draft.cadence.frequency === 'monthly' ? (
          <Field label="月内日期" id={`${id}-day`}>
            <StandingSelect
              id={`${id}-day`}
              items={dayOptions}
              value={String(draft.cadence.day)}
              onChange={(day) =>
                change({
                  cadence: { frequency: 'monthly', time: draft.cadence.time, day: Number(day) },
                })
              }
            />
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
          <StandingSelect
            id={`${id}-timezone`}
            required
            value={draft.timezone}
            onChange={(timezone) => change({ timezone })}
            items={[
              { value: '', label: '请选择时区' },
              ...(unavailableZone
                ? [
                    {
                      value: draft.timezone,
                      label: `${draft.timezone}（当前规则不可用）`,
                      disabled: true,
                    },
                  ]
                : []),
              ...options.timezones.map((timezone) => ({ value: timezone, label: timezone })),
            ]}
          />
          <span className={muted}>
            确认后固定，不跟随设备时区。{' '}
            <Link className={linkClass} href="/account?section=profile">
              查看账户时区偏好
            </Link>
          </span>
        </Field>
      </div>
      {choices.length ? (
        <fieldset className="space-y-2">
          <legend id={`${id}-fold-label`} className="type-label-md">
            当地时刻出现两次，请选择
          </legend>
          <Radio.Group<StandingDraft['fold']>
            name={`${id}-fold`}
            aria-labelledby={`${id}-fold-label`}
            value={draft.fold}
            onValueChange={(fold) => change({ fold })}
          >
            {choices.map((candidate) => (
              <label key={candidate.fold_choice} className={choiceLabel}>
                <Radio value={candidate.fold_choice} className={`shrink-0 ${controlFocus}`} />
                {candidate.fold_choice === 'first' ? '第一次' : '第二次'} · {candidate.display}
              </label>
            ))}
          </Radio.Group>
        </fieldset>
      ) : null}
    </>
  );
}
