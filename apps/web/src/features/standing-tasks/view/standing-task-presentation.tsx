import { Select } from '@lorelum/lumen-ui/components/select';
import type { StandingDefinition, StandingTask } from '../model/standing-task';
import { foldChoices } from '../model/standing-task';

export const controlFocus = 'focus-visible:outline-2 focus-visible:outline-ring';
export const choiceLabel =
  'type-body-sm flex min-h-8 cursor-pointer items-center gap-2 max-lg:min-h-11';
export const muted = 'type-body-sm text-muted-foreground';
export const editorPanel = (embedded?: boolean) =>
  `@container min-w-0 space-y-4 [overflow-wrap:anywhere] ${
    embedded ? 'border-t border-separator pt-4' : 'along-workspace-card p-4'
  }`;
export const deliveryLabels = {
  conversation: '站内私人会话',
  brief: '汇入晚报',
  wechat: '本人微信',
};
export const sourceLabels = {
  document: '文档',
  calendar: '日历',
  memory: '记忆',
  email: '个人邮箱',
};
export const weekdays = ['星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '星期日'];
export function cadenceLabel(cadence: StandingDefinition['cadence']) {
  const frequency =
    cadence.frequency === 'daily'
      ? '每天'
      : cadence.frequency === 'weekly'
        ? `每周${weekdays[cadence.weekday - 1] ?? ''}`
        : `每月 ${cadence.day} 日`;
  return `${frequency} ${cadence.time}`;
}

export const taskLabels = { active: '已启用', paused: '已暂停', stopped: '已停用' };
export const linkClass =
  'along-control inline-flex min-h-8 items-center text-sm text-brand-ink underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-ring max-lg:min-h-11';
export function StandingSchedule({ task }: { task: StandingTask }) {
  const choices = foldChoices(task.scheduleError?.details);
  return (
    <div className={muted}>
      <p>
        下一次有效触发点：
        {task.next ? <time dateTime={task.next.fireAt}>{task.next.display}</time> : '未安排'}
      </p>
      {task.scheduleError ? <p>{task.scheduleError.message}</p> : null}
      {choices.length ? (
        <ul className="list-disc pl-5">
          {choices.map((candidate) => (
            <li key={candidate.fold_choice}>{candidate.display}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

type StandingSelectOption = { value: string; label: string; disabled?: boolean };

export function StandingSelect({
  id,
  value,
  items,
  required,
  onChange,
}: {
  id: string;
  value: string;
  items: StandingSelectOption[];
  required?: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <Select
      items={items}
      value={value}
      required={required}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
    >
      <Select.Trigger
        id={id}
        variant="glass"
        className={`w-full min-w-0 max-lg:min-h-11 ${controlFocus}`}
      >
        <Select.Value />
      </Select.Trigger>
      <Select.Content className="!bg-popover">
        {items.map((item) => (
          <Select.Item key={item.value} value={item.value} disabled={item.disabled}>
            {item.label}
          </Select.Item>
        ))}
      </Select.Content>
    </Select>
  );
}

export function Field({
  label,
  id,
  children,
}: {
  label: string;
  id: string;
  children: React.ReactNode;
}) {
  return (
    <div className="grid min-w-0 content-start gap-1.5">
      <label className="type-label-md" htmlFor={id}>
        {label}
      </label>
      {children}
    </div>
  );
}
