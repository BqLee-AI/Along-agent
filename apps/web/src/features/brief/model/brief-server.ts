import { apiGet } from '@/shared/http/server';
import type { ApiResult } from '@/shared/http/result';
import { pageReturnTo } from '@/shared/session/navigation';
import type { PageQuery } from '@/shared/session/navigation';
import { describeCard } from '@/features/reminders/model/presentation';
import type { CardView } from '@/features/reminders/model/presentation';
import { BriefSchema } from './types';
import type { Brief } from './types';

export interface BriefGroup {
  id: string;
  title: string;
  href: string | null;
  empty: string;
  items: (CardView & { id: string })[];
}

export interface BriefWorkspace {
  brief: Pick<Brief, 'date' | 'timezone_id' | 'meta'> & { firedCount: number };
  groups: BriefGroup[];
}

export interface TodayWorkspace {
  refreshHref: string;
  result: Promise<ApiResult<BriefWorkspace>>;
}

function assembleBrief({ date, timezone_id, meta, summary, cards }: Brief): BriefWorkspace {
  const reminders: BriefGroup = {
    id: 'reminders',
    title: '今日提醒',
    href: '/tasks',
    empty: '本次简报没有提醒',
    items: [],
  };
  const other: BriefGroup = {
    id: 'other',
    title: '其他简报记录',
    href: null,
    empty: '',
    items: [],
  };
  // Send only visible projections across the server/client boundary, not the raw cards.
  for (const card of cards) {
    if (card.kind === 'approval') continue;
    const group = card.kind === 'task' ? reminders : other;
    group.items.push({ id: card.card_id, ...describeCard(card) });
  }
  return {
    brief: { date, timezone_id, meta, firedCount: summary.fired_count },
    groups: other.items.length ? [reminders, other] : [reminders],
  };
}

async function readBrief(
  query: { date?: string; timezone?: string },
  returnTo: string,
): Promise<ApiResult<BriefWorkspace>> {
  const response = await apiGet((api) => api.api.v1.brief.get({ query }), returnTo);
  if (!response.ok) return response;
  const parsed = BriefSchema.safeParse(response.data);
  if (!parsed.success) {
    return {
      ok: false,
      status: 200,
      code: 'INVALID_RESPONSE',
      requestId: null,
      message: '简报响应无法核验，请重新读取。此错误不代表没有事项。',
    };
  }
  return { ok: true, data: assembleBrief(parsed.data) };
}

export function loadTodayWorkspace(query: PageQuery): TodayWorkspace {
  const params: { date?: string; timezone?: string } = {};
  for (const key of ['date', 'timezone'] as const) {
    const raw = query[key];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (value !== undefined) params[key] = value;
  }
  const refreshHref = pageReturnTo('/', query);
  return {
    refreshHref,
    result: readBrief(params, refreshHref),
  };
}
