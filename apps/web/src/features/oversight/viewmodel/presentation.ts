import type { ActivityEntry, ActivityStatus } from '@along/contracts';

export const categories = {
  all: '全部',
  reminder: '提醒',
  approval: '审批',
  proactive: '主动服务',
  quiet: '静默巡检',
  delivery: '投递',
} satisfies Record<'all' | ActivityEntry['category'], string>;

export type ActivityFilter = keyof typeof categories;
export type TimelineItem = ActivityEntry | { quiet: ActivityEntry[] };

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
};

export function activityBadge(entry: ActivityEntry) {
  if (entry.category === 'delivery') {
    if (entry.status === 'recorded') return '站内已记录';
    if (entry.status === 'pending') return '尚无通道结果';
  }
  return statuses[entry.status];
}

export function timelineItems(entries: ActivityEntry[], filter: ActivityFilter): TimelineItem[] {
  const items: TimelineItem[] = [];
  let group: ActivityEntry[] | undefined;
  for (const entry of entries) {
    if (
      (filter === 'all' || filter === 'quiet') &&
      entry.category === 'quiet' &&
      entry.status === 'checked'
    ) {
      if (group) group.push(entry);
      else {
        group = [entry];
        items.push({ quiet: group });
      }
      continue;
    }
    // A filtered-out record still breaks consecutiveness in the original timeline.
    group = undefined;
    if (filter === 'all' || filter === entry.category) items.push(entry);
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
