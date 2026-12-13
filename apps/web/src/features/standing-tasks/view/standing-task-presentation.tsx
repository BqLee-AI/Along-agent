import type { StandingDefinition, StandingTask } from '../model/standing-task';
import { foldChoices } from '../model/standing-task';

export const selectClass =
  'along-control min-h-11 w-full min-w-0 rounded-control border border-border bg-background px-3 text-foreground focus-visible:outline-2 focus-visible:outline-ring';
export const muted = 'text-sm text-muted-foreground';
export const deliveryLabels = {
  conversation: '站内私人会话',
  brief: '汇入晚报',
  wechat: '本人微信',
};
export const sourceLabels = { document: '文档', calendar: '日历', memory: '记忆' };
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
      <label className="text-sm font-medium" htmlFor={id}>
        {label}
      </label>
      {children}
    </div>
  );
}
