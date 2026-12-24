import type { ActivityEntry, ActivityStatus } from '@along/contracts';

export const categories = {
  all: '全部',
  reminder: '提醒',
  approval: '审批',
  proactive: '主动服务',
  quiet: '静默巡检',
  standing: '常事',
  delivery: '投递',
} satisfies Record<'all' | ActivityEntry['category'], string>;

export type ActivityFilter = keyof typeof categories;
export type TimelineItem = ActivityEntry | { quiet: ActivityEntry[] } | { repeat: ActivityEntry[] };

function isCollapsibleRepeat(entry: ActivityEntry): boolean {
  return (
    entry.category === 'proactive' &&
    (entry.status === 'failed' || entry.status === 'unverifiable' || entry.status === 'skipped') &&
    !entry.href &&
    !entry.detail
  );
}

const statuses: Record<ActivityStatus, string> = {
  recorded: '已记录',
  checked: '已核对',
  draft: '私人草稿',
  pending: '待确认',
  approved: '已确认',
  rejected: '已拒绝',
  accepted: '通道已受理',
  failed: '失败',
  unknown: '结果未知',
  received: '接收端实收',
  revoked: '授权拦截',
  unverifiable: '暂不可核验',
  skipped: '已跳过',
  queued: '已排队',
  running: '运行中',
  silent: '无实质变化 · 静默',
  blocked: '已拦截',
  budget: '后台额度不足',
  interrupted: '执行中断',
  missed: '错过槽位',
  sending: '正在投递',
};

export function activityBadge(entry: ActivityEntry) {
  if (entry.standingDelivery) {
    if (entry.status === 'pending') return '待投递';
    if (entry.status === 'skipped') return '未投递';
    if (entry.status === 'accepted') return '微信已受理（未确认手机实收）';
    if (entry.status === 'unknown') return '投递结果未知（不会自动重发）';
  }
  if (entry.category === 'delivery' && entry.id.startsWith('reminder-channel:')) {
    if (entry.status === 'pending') return '待外推';
    if (entry.status === 'sending') return '正在外推';
    if (entry.status === 'accepted') return '微信已受理（不代表手机实收）';
    if (entry.status === 'unknown') return '投递结果未知（不会自动重发）';
    if (entry.status === 'skipped') return '已跳过';
    if (entry.status === 'failed') return '发送失败';
  }
  if (entry.category === 'delivery') {
    if (entry.status === 'recorded') return '站内已记录';
    if (entry.status === 'pending') return '尚无通道结果';
  }
  return statuses[entry.status];
}

export function timelineItems(entries: ActivityEntry[], filter: ActivityFilter): TimelineItem[] {
  const items: TimelineItem[] = [];
  let quietGroup: ActivityEntry[] | undefined;
  let repeatGroup: ActivityEntry[] | undefined;
  for (const entry of entries) {
    if (
      (filter === 'all' || filter === 'quiet') &&
      entry.category === 'quiet' &&
      entry.status === 'checked'
    ) {
      repeatGroup = undefined;
      if (quietGroup) quietGroup.push(entry);
      else {
        quietGroup = [entry];
        items.push({ quiet: quietGroup });
      }
      continue;
    }
    // A filtered-out record still breaks consecutiveness in the original timeline.
    quietGroup = undefined;
    if (filter !== 'all' && filter !== entry.category) {
      repeatGroup = undefined;
      continue;
    }
    if (isCollapsibleRepeat(entry)) {
      if (repeatGroup) {
        repeatGroup.push(entry);
      } else {
        repeatGroup = [entry];
        items.push({ repeat: repeatGroup });
      }
      continue;
    }
    repeatGroup = undefined;
    items.push(entry);
  }
  return items;
}

const utc = new Intl.DateTimeFormat('zh-CN', {
  dateStyle: 'medium',
  timeStyle: 'medium',
  timeZone: 'UTC',
});

export function utcTime(value: string) {
  return `${utc.format(Date.parse(value))} UTC`;
}
