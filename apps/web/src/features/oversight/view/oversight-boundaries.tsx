'use client';

import { useMemo, useState } from 'react';
import {
  Brain,
  ChevronDown,
  ChevronRight,
  Cpu,
  Plug,
  ShieldCheck,
  Sparkles,
  type LucideIcon,
} from 'lucide-react';
import type { Oversight } from '@along/contracts';
import Link from '@/shell/view/workspace-link';
import { ErrorNotice } from '@/shared/ui/page';
import { safeReturnTo } from '@/shared/session/navigation';

type BoundaryItem = Oversight['boundaries']['items'][number];
type BoundaryCategoryKey = 'connectors' | 'learning' | 'automation' | 'models' | 'other';

const BOUNDARY_CATEGORIES: ReadonlyArray<{
  key: BoundaryCategoryKey;
  label: string;
  icon: LucideIcon;
}> = [
  { key: 'connectors', label: '外部连接', icon: Plug },
  { key: 'learning', label: '学习与记忆', icon: Brain },
  { key: 'automation', label: '主动与委托', icon: Sparkles },
  { key: 'models', label: '模型出站', icon: Cpu },
  { key: 'other', label: '其他授权', icon: ShieldCheck },
];

function classifyBoundary(item: BoundaryItem): BoundaryCategoryKey {
  const { id, href } = item;
  if (
    id.startsWith('office-connection') ||
    id.startsWith('email-connector') ||
    id === 'wechat' ||
    id.startsWith('browser-extension') ||
    id === 'workspace' ||
    href.startsWith('/connectors') ||
    href.startsWith('/channels') ||
    href.startsWith('/account')
  ) {
    return 'connectors';
  }
  if (id.endsWith('-model')) return 'models';
  if (id.startsWith('office-learning') || id.startsWith('memory-')) return 'learning';
  if (id === 'proactive' || id === 'standing-tasks' || href.startsWith('/tasks')) {
    return 'automation';
  }
  return 'other';
}

function boundaryTone(state: string, category?: BoundaryCategoryKey): 'active' | 'warn' | 'idle' {
  const text = state.trim();
  // Explicitly match warning/revoked/unavailable states first; avoid false-positive warnings
  // on aggregate summaries containing "0 项已暂停".
  const withoutZeroPaused = text.replace(/0\s*项已暂停/g, '');
  if (
    /已吊销|需要重新授权|授权不可用|原出站授权已不可用|已失效|不足|失败|暂停|暂不可|不可用|异常|待重连|过期/.test(
      withoutZeroPaused,
    )
  ) {
    return 'warn';
  }
  if (
    /^(?:未|暂未|无|暂无|不|0\s*[个项])/.test(text) ||
    /未连接|未启用|未配置|未登记|未绑定|未开启|未授权|未委托|未配对|未选择|未设置|0 个|暂无/.test(
      text,
    )
  ) {
    return 'idle';
  }
  // Authorized model egress destinations are formatted by the API as "provider · model · origin".
  if (category === 'models' && text.includes(' · ')) {
    return 'active';
  }
  // Only classify as active when positive authorization/connection/enabled phrasing is present;
  // unknown status strings default to idle rather than over-counting enabled boundaries.
  if (
    /已连接|已启用|已配置|已登记|已绑定|已开启|已授权|已配对|可用|正常|进行中|运行中|\d+\s*[个项]/.test(
      text,
    )
  ) {
    return 'active';
  }
  return 'idle';
}

export function OversightBoundaries({ boundaries }: { boundaries: Oversight['boundaries'] }) {
  const { unavailable } = boundaries;
  const [selectedCategory, setSelectedCategory] = useState<'all' | BoundaryCategoryKey>('all');

  const grouped = useMemo(() => {
    const map = new Map<BoundaryCategoryKey, BoundaryItem[]>();
    for (const item of boundaries.items) {
      const key = classifyBoundary(item);
      const list = map.get(key) ?? [];
      list.push(item);
      map.set(key, list);
    }
    return BOUNDARY_CATEGORIES.filter((cat) => (map.get(cat.key)?.length ?? 0) > 0).map((cat) => ({
      ...cat,
      items: map.get(cat.key)!,
    }));
  }, [boundaries.items]);

  const visibleGroups =
    selectedCategory === 'all'
      ? grouped
      : grouped.filter((group) => group.key === selectedCategory);

  return (
    <>
      <section aria-labelledby="activity-boundaries-title" className="space-y-3.5">
        <header className="flex flex-wrap items-center justify-between gap-2 px-0.5">
          <h2
            id="activity-boundaries-title"
            className="type-label-sm tracking-wide text-muted-foreground"
          >
            授权边界
          </h2>
          {selectedCategory !== 'all' ? (
            <button
              type="button"
              onClick={() => setSelectedCategory('all')}
              className="along-control cursor-pointer rounded-full bg-(--along-selection) px-2.5 py-0.5 text-[11px] font-medium text-brand-ink hover:opacity-85"
            >
              查看全部（{boundaries.items.length}）
            </button>
          ) : null}
        </header>

        {/* Interactive 2x2 Telemetry Status Matrix */}
        {grouped.length > 1 && (
          <div role="group" aria-label="授权分类筛选" className="grid grid-cols-2 gap-2">
            {grouped.map((group) => {
              const Icon = group.icon;
              const active = selectedCategory === group.key;
              const activeCount = group.items.filter(
                (item) => boundaryTone(item.state, group.key) === 'active',
              ).length;
              const ratio =
                group.items.length > 0 ? Math.round((activeCount / group.items.length) * 100) : 0;
              return (
                <button
                  key={group.key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setSelectedCategory(active ? 'all' : group.key)}
                  className={`along-card-interactive flex cursor-pointer flex-col gap-2.5 rounded-2xl border p-3 text-left focus-visible:outline-2 focus-visible:outline-ring ${
                    active
                      ? 'border-brand/55 bg-(--along-selection)/55 shadow-2xs'
                      : 'border-separator/85 bg-surface hover:border-brand/35'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={`grid size-7 shrink-0 place-items-center rounded-lg ${
                        active || activeCount > 0
                          ? 'bg-(--along-selection) text-brand-ink'
                          : 'bg-muted text-muted-foreground'
                      }`}
                      aria-hidden="true"
                    >
                      <Icon className="size-3.5" strokeWidth={2} />
                    </span>
                    <span className="font-mono text-[11px] font-medium tabular-nums text-muted-foreground">
                      <strong className={activeCount > 0 ? 'text-brand-ink' : 'text-foreground'}>
                        {activeCount}
                      </strong>
                      /{group.items.length}
                    </span>
                  </div>
                  <div className="space-y-1.5">
                    <span className="block truncate text-xs font-semibold text-foreground">
                      {group.label}
                    </span>
                    <div className="h-1 overflow-hidden rounded-full bg-muted" aria-hidden="true">
                      <div
                        className="along-bar-fill h-full rounded-full bg-brand"
                        style={{ width: `${ratio}%` }}
                      />
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        )}

        {unavailable.length > 0 && (
          <ErrorNotice message={`以下边界暂不可读取：${unavailable.join('、')}。`} />
        )}

        {visibleGroups.length > 0 ? (
          <div key={selectedCategory} className="along-panel-switch along-stagger space-y-2.5">
            {visibleGroups.map((group) => {
              const Icon = group.icon;
              const activeCount = group.items.filter(
                (item) => boundaryTone(item.state, group.key) === 'active',
              ).length;
              return (
                <details
                  key={group.key}
                  open={selectedCategory !== 'all' || activeCount > 0}
                  className="along-disclosure group overflow-hidden rounded-2xl border border-separator/85 bg-surface shadow-2xs"
                >
                  <summary className="flex cursor-pointer items-center justify-between gap-3 bg-muted/25 px-4 py-3 select-none hover:bg-muted/40 [&::-webkit-details-marker]:hidden">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span
                        className="grid size-7 shrink-0 place-items-center rounded-lg bg-(--along-selection)/80 text-brand-ink"
                        aria-hidden="true"
                      >
                        <Icon className="size-3.5" strokeWidth={2} />
                      </span>
                      <span className="text-xs font-semibold text-foreground">{group.label}</span>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-medium tabular-nums ${
                          activeCount > 0
                            ? 'bg-(--along-selection) text-brand-ink'
                            : 'bg-surface text-muted-foreground shadow-2xs'
                        }`}
                      >
                        {activeCount > 0
                          ? `${activeCount} / ${group.items.length} 已启用`
                          : `${group.items.length} 项`}
                      </span>
                    </div>
                    <ChevronDown
                      className="size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-open:rotate-180"
                      aria-hidden="true"
                    />
                  </summary>

                  <ul className="divide-y divide-separator/65 border-t border-separator/70">
                    {group.items.map(({ id, label, state, href }) => {
                      const rawDestination = safeReturnTo(href);
                      const tone = boundaryTone(state, group.key);
                      // Unconnected Feishu / Tencent Docs jump straight into the 3-step onboarding modal
                      // on /connectors instead of the legacy subpages.
                      const destination =
                        tone === 'idle' && rawDestination === '/connectors?app=feishu'
                          ? '/connectors?open=feishu'
                          : tone === 'idle' && rawDestination === '/connectors?app=tencent-docs'
                            ? '/connectors?open=tencent-docs'
                            : rawDestination;
                      const dotClass =
                        tone === 'active'
                          ? 'bg-brand'
                          : tone === 'warn'
                            ? 'bg-amber-500'
                            : 'bg-muted-foreground/35';
                      return (
                        <li
                          key={id}
                          className="flex items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-muted/20"
                        >
                          <div className="flex min-w-0 flex-1 items-start gap-2.5">
                            <span
                              className={`mt-1.5 size-2 shrink-0 rounded-full ${dotClass}`}
                              aria-hidden="true"
                            />
                            <div className="min-w-0 flex-1">
                              <h3 className="text-xs font-semibold text-foreground">{label}</h3>
                              <p className="mt-0.5 text-xs text-muted-foreground">{state}</p>
                            </div>
                          </div>
                          {destination !== '/' && (
                            <Link
                              href={destination}
                              prefetch={false}
                              aria-label={`管理${label}`}
                              className="along-control inline-flex h-7 shrink-0 items-center gap-0.5 rounded-full border border-separator/85 bg-surface px-2.5 text-[11px] font-medium text-brand-ink hover:border-brand/40 hover:bg-(--along-selection)/45"
                            >
                              管理
                              <ChevronRight className="size-3" aria-hidden="true" />
                            </Link>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </details>
              );
            })}
          </div>
        ) : (
          unavailable.length === 0 && (
            <p className="rounded-2xl border border-dashed border-separator bg-muted/20 px-4 py-3 text-xs text-muted-foreground">
              暂无已登记的边界状态。
            </p>
          )
        )}
      </section>
    </>
  );
}
