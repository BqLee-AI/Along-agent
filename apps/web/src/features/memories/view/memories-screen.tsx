'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Brain,
  Briefcase,
  CheckCircle2,
  ChevronRight,
  FolderKanban,
  Heart,
  LoaderCircle,
  MessageSquareText,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Sparkles,
  Target,
  Users,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useOfficeLearningStatus } from '@/features/office-learning/viewmodel/use-office-learning-status';
import WorkspaceLink from '@/shell/view/workspace-link';
import { useHistoryPage } from '@/shared/http/use-page';
import { ErrorNotice, PageHeading } from '@/shared/ui/page';
import { ReadControls } from '@/shared/ui/read-controls';
import {
  accountCategories,
  type AccountMemoryDetail,
  type AccountMemoryFields,
  type AccountMemoryTopic,
} from '../model/account-memory';
import { readMemories, type Memory } from '../model/memory';
import { useAccountMemory } from '../viewmodel/use-account-memory';
import { useMemoryAuthorization } from '../viewmodel/use-memory-authorization';
import {
  MemoryCreateDialog,
  MemoryDetailDialog,
  MemoryLearningDialog,
  type SelectedMemoryTarget,
} from './memory-dialogs';

type MemoryDimensionKey = keyof typeof accountCategories | 'conversation';

interface DimensionSpec {
  key: MemoryDimensionKey;
  label: string;
  hint: string;
  icon: LucideIcon;
}

const DIMENSIONS: ReadonlyArray<DimensionSpec> = [
  { key: 'project', label: '项目', hint: '推进中的事项与背景', icon: FolderKanban },
  { key: 'person', label: '人物', hint: '协作者与关系网络', icon: Users },
  { key: 'goal', label: '目标', hint: '阶段方向与里程碑', icon: Target },
  { key: 'preference', label: '偏好', hint: '沟通习惯与工作风格', icon: Heart },
  { key: 'responsibility', label: '职责', hint: '负责边界与角色分工', icon: Briefcase },
  { key: 'conversation', label: '对话沉淀', hint: '聊天中提炼的要点', icon: MessageSquareText },
];

type UnifiedMemoryEntry = {
  key: string;
  dimension: MemoryDimensionKey | 'unverified';
  title: string;
  subtitle: string | null;
  statusTag: string | null;
  warn?: boolean;
  target: SelectedMemoryTarget;
};

function dimensionForAccount(item: AccountMemoryTopic): MemoryDimensionKey | 'unverified' {
  // Never misclassify temporarily unverified or withdrawn office memories into 对话沉淀.
  return item.topic ? item.topic.category : 'unverified';
}

function dimensionForLegacy(item: Memory): MemoryDimensionKey {
  if (item.sourceKind === 'manual') return item.category;
  return 'conversation';
}

export default function MemoriesScreen() {
  const accountVm = useAccountMemory();
  const officeStatus = useOfficeLearningStatus(true);
  const [notice, setNotice] = useState<{ text: string; fading: boolean } | null>(null);
  const fadeTimer = useRef<number | null>(null);
  const clearTimer = useRef<number | null>(null);
  const wasScanningRef = useRef(false);
  const [selectedDimension, setSelectedDimension] = useState<'all' | MemoryDimensionKey>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [detailKey, setDetailKey] = useState<{ kind: 'account' | 'legacy'; id: string } | null>(
    null,
  );
  const [stoppedLegacyIds, setStoppedLegacyIds] = useState<string[]>([]);
  // Reconcile verified detail snapshots back into the list so a source withdrawal discovered
  // inside the detail dialog immediately redacts the list row too (even when paginated).
  const [verifiedAccountSnapshots, setVerifiedAccountSnapshots] = useState<
    Record<string, AccountMemoryTopic>
  >({});
  const accountReadingRef = useRef(false);
  accountReadingRef.current = accountVm.state.reading;

  // Clear verified snapshots only after a full reset refresh succeeds (never on pagination appends).
  useEffect(() => {
    if (accountVm.state.resetting && !accountVm.state.reading && !accountVm.state.error) {
      setVerifiedAccountSnapshots({});
    }
  }, [
    accountVm.state.items,
    accountVm.state.resetting,
    accountVm.state.reading,
    accountVm.state.error,
  ]);

  const handleAccountDetailVerified = useCallback((detail: AccountMemoryDetail) => {
    const latest = detail.revisions[0];
    if (!latest) return;
    const reconciled: AccountMemoryTopic = {
      id: detail.id,
      revision: detail.revision,
      status: latest.status,
      topic: latest.fields
        ? { category: latest.fields.category, title: latest.fields.title }
        : null,
    };
    setVerifiedAccountSnapshots((prev) => {
      const existing = prev[detail.id];
      if (
        existing &&
        existing.revision === reconciled.revision &&
        existing.status === reconciled.status &&
        (existing.topic?.category ?? null) === (reconciled.topic?.category ?? null) &&
        (existing.topic?.title ?? null) === (reconciled.topic?.title ?? null)
      ) {
        return prev;
      }
      return { ...prev, [detail.id]: reconciled };
    });
  }, []);
  const memoryAuth = useMemoryAuthorization(() => {
    void accountVm.read(true);
  });

  const feishuDocsConnected =
    Boolean(officeStatus.status?.configured) &&
    officeStatus.status?.connections.documents.state === 'connected';
  const feishuDocRoots = useMemo(
    () => (officeStatus.status?.roots ?? []).filter((root) => root.kind !== 'calendar'),
    [officeStatus.status],
  );
  const feishuScanning =
    feishuDocsConnected &&
    feishuDocRoots.some((root) => root.status === 'pending' || root.status === 'scanning');
  const learningSettings = memoryAuth.settings;
  const hasLearningModel =
    learningSettings?.binding !== null && learningSettings?.binding !== undefined;
  const chatLearningActive = Boolean(learningSettings?.chat && hasLearningModel);
  const officeLearningActive = Boolean(learningSettings?.office && hasLearningModel);
  const anyLearningActive = chatLearningActive || officeLearningActive;
  const anyLearningScopeEnabled = Boolean(learningSettings?.chat || learningSettings?.office);
  const feishuReadDocs = useMemo(
    () =>
      feishuDocRoots.reduce(
        (total, root) =>
          total +
          root.coverage
            .filter((item) => item.state === 'read')
            .reduce((sum, item) => sum + item.count, 0),
        0,
      ),
    [feishuDocRoots],
  );

  // While Feishu documents are actively scanning, refresh the first page sequentially after
  // each read settles so newly extracted memories appear without overlapping requests or
  // collapsing extra pages the user has already loaded.
  useEffect(() => {
    if (feishuScanning) {
      wasScanningRef.current = true;
      let cancelled = false;
      let timer: number | null = null;
      const schedule = () => {
        timer = window.setTimeout(() => {
          if (cancelled) return;
          if (!accountReadingRef.current && !accountVm.isPaginated()) {
            void Promise.resolve(accountVm.read(true)).finally(() => {
              if (!cancelled) schedule();
            });
          } else {
            schedule();
          }
        }, 6_000);
      };
      schedule();
      return () => {
        cancelled = true;
        if (timer !== null) window.clearTimeout(timer);
      };
    }
    if (wasScanningRef.current) {
      wasScanningRef.current = false;
      if (!accountReadingRef.current && !accountVm.isPaginated()) {
        void accountVm.read(true);
      }
    }
  }, [feishuScanning, accountVm.read, accountVm.isPaginated]);

  const showToast = useCallback((text: string) => {
    if (fadeTimer.current !== null) window.clearTimeout(fadeTimer.current);
    if (clearTimer.current !== null) window.clearTimeout(clearTimer.current);
    setNotice({ text, fading: false });
    fadeTimer.current = window.setTimeout(() => {
      setNotice((current) => (current ? { ...current, fading: true } : null));
    }, 2800);
    clearTimer.current = window.setTimeout(() => {
      setNotice(null);
    }, 3200);
  }, []);

  useEffect(() => {
    return () => {
      if (fadeTimer.current !== null) window.clearTimeout(fadeTimer.current);
      if (clearTimer.current !== null) window.clearTimeout(clearTimer.current);
    };
  }, []);

  useEffect(() => {
    if (accountVm.saved) showToast('记忆已保存。');
  }, [accountVm.saved, showToast]);

  const legacyLoader = useCallback(async (cursor: string | null, signal: AbortSignal) => {
    const page = await readMemories(cursor, signal);
    return { items: page.items, nextCursor: page.nextCursor };
  }, []);
  const legacy = useHistoryPage<Memory>('memories', legacyLoader);

  const allEntries = useMemo<UnifiedMemoryEntry[]>(() => {
    const entries: UnifiedMemoryEntry[] = [];
    for (const rawItem of accountVm.state.items) {
      const item = verifiedAccountSnapshots[rawItem.id] ?? rawItem;
      const withdrawn = item.status !== 'available';
      entries.push({
        key: `account:${item.id}`,
        dimension: dimensionForAccount(item),
        title:
          item.topic?.title ??
          (item.status === 'withdrawn' ? '来源已撤回或改版' : '暂无法核验来源'),
        subtitle: item.topic
          ? `${accountCategories[item.topic.category]} · v${item.revision}`
          : null,
        statusTag: withdrawn ? '待核验' : null,
        warn: withdrawn,
        target: { kind: 'account', item },
      });
    }
    const stoppedSet = new Set(stoppedLegacyIds);
    for (const item of legacy.state.items) {
      if (stoppedSet.has(item.id) || item.status === 'stopped') continue;
      const singleLine = item.content.replace(/\s+/g, ' ').trim();
      entries.push({
        key: `legacy:${item.id}`,
        dimension: dimensionForLegacy(item),
        title: singleLine,
        subtitle:
          item.sourceKind === 'manual'
            ? `手动记录 · v${item.revision}`
            : `对话提取 · v${item.revision}`,
        statusTag: null,
        target: { kind: 'legacy', item },
      });
    }
    return entries;
  }, [accountVm.state.items, verifiedAccountSnapshots, legacy.state.items, stoppedLegacyIds]);

  const countsByDimension = useMemo(() => {
    const counts: Record<MemoryDimensionKey, number> = {
      project: 0,
      person: 0,
      goal: 0,
      preference: 0,
      responsibility: 0,
      conversation: 0,
    };
    for (const entry of allEntries) {
      if (entry.dimension !== 'unverified') counts[entry.dimension] += 1;
    }
    return counts;
  }, [allEntries]);

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const visibleEntries = useMemo(() => {
    return allEntries.filter((entry) => {
      if (selectedDimension !== 'all' && entry.dimension !== selectedDimension) return false;
      if (!normalizedQuery) return true;
      return (
        entry.title.toLowerCase().includes(normalizedQuery) ||
        (entry.subtitle?.toLowerCase().includes(normalizedQuery) ?? false)
      );
    });
  }, [allEntries, selectedDimension, normalizedQuery]);

  const groupedVisible = useMemo(() => {
    const map = new Map<MemoryDimensionKey | 'unverified', UnifiedMemoryEntry[]>();
    for (const entry of visibleEntries) {
      const bucket = map.get(entry.dimension);
      if (bucket) bucket.push(entry);
      else map.set(entry.dimension, [entry]);
    }
    const groups: Array<{
      key: MemoryDimensionKey | 'unverified';
      label: string;
      icon: LucideIcon;
      items: UnifiedMemoryEntry[];
    }> = DIMENSIONS.filter((dim) => (map.get(dim.key)?.length ?? 0) > 0).map((dim) => ({
      key: dim.key,
      label: dim.label,
      icon: dim.icon,
      items: map.get(dim.key)!,
    }));
    const unverified = map.get('unverified');
    if (unverified?.length) {
      groups.push({
        key: 'unverified',
        label: '来源待核验',
        icon: Brain,
        items: unverified,
      });
    }
    return groups;
  }, [visibleEntries]);

  const detailTarget = useMemo<SelectedMemoryTarget | null>(() => {
    if (!detailKey) return null;
    if (detailKey.kind === 'account') {
      const rawItem = accountVm.state.items.find((entry) => entry.id === detailKey.id);
      if (!rawItem) return null;
      const item = verifiedAccountSnapshots[rawItem.id] ?? rawItem;
      return { kind: 'account', item };
    }
    if (stoppedLegacyIds.includes(detailKey.id)) return null;
    const item = legacy.state.items.find(
      (entry) => entry.id === detailKey.id && entry.status !== 'stopped',
    );
    return item ? { kind: 'legacy', item } : null;
  }, [
    detailKey,
    accountVm.state.items,
    verifiedAccountSnapshots,
    legacy.state.items,
    stoppedLegacyIds,
  ]);

  const reading = accountVm.state.reading || legacy.state.reading;
  const loaded = accountVm.state.loaded || legacy.state.loaded;

  const defaultCreateCategory: AccountMemoryFields['category'] =
    selectedDimension !== 'all' && selectedDimension !== 'conversation'
      ? selectedDimension
      : 'preference';

  return (
    <div className="along-stagger min-w-0 space-y-5 pb-4 [overflow-wrap:anywhere]">
      {/* Page Header */}
      <PageHeading
        title="记忆"
        actions={
          <div className="flex items-center gap-2">
            <button
              type="button"
              aria-label="学习与主动服务设置"
              title="学习与主动服务设置"
              disabled={memoryAuth.busy}
              onClick={memoryAuth.toggle}
              className="along-control inline-flex size-8 cursor-pointer items-center justify-center rounded-full border border-separator/85 bg-surface text-muted-foreground shadow-2xs hover:border-brand/40 hover:text-foreground disabled:opacity-50"
            >
              <SlidersHorizontal className="size-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              disabled={accountVm.busy}
              onClick={accountVm.toggleEditor}
              className="along-control inline-flex h-8 cursor-pointer items-center gap-1 rounded-full bg-brand px-3.5 text-xs font-medium text-primary-foreground shadow-xs hover:opacity-92 disabled:opacity-50"
            >
              <Plus className="size-3.5" aria-hidden="true" />
              新建记忆
            </button>
          </div>
        }
      />

      {/* Auto-fading animated toast notice */}
      {notice ? (
        <div
          role="status"
          aria-live="polite"
          className={`along-toast-enter flex items-center justify-between gap-2 rounded-2xl border border-brand/25 bg-(--along-selection)/85 px-3.5 py-2.5 text-xs font-medium text-brand-ink transition-all duration-300 ${
            notice.fading ? 'pointer-events-none -translate-y-1 opacity-0' : 'opacity-100'
          }`}
        >
          <span className="inline-flex items-center gap-1.5">
            <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
            {notice.text}
          </span>
          <button
            type="button"
            aria-label="关闭提示"
            onClick={() => setNotice(null)}
            className="inline-flex size-5 cursor-pointer items-center justify-center rounded-full hover:bg-surface/60"
          >
            <X className="size-3" aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {/* Semantic Memory Overview Hero Card */}
      <header
        data-testid="memories-overview-card"
        className="along-account-hero overflow-hidden rounded-[22px] border border-border/75 p-4.5"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <span
              className="grid size-10 shrink-0 place-items-center rounded-2xl bg-brand text-primary-foreground shadow-xs"
              aria-hidden="true"
            >
              <Brain className="size-5" strokeWidth={1.9} />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="type-title-md text-foreground">
                  <span className="tabular-nums">{allEntries.length}</span> 条长期认识
                </h2>
                {feishuScanning && officeLearningActive ? (
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-surface/95 px-2.5 py-0.5 text-[11px] font-medium text-brand-ink shadow-2xs">
                    <LoaderCircle className="along-spinner size-3 shrink-0" aria-hidden="true" />
                    正在从飞书学习记忆
                  </span>
                ) : learningSettings === null ? (
                  memoryAuth.readError ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-surface/90 px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground shadow-2xs">
                      <span className="size-1.5 rounded-full bg-amber-500" aria-hidden="true" />
                      学习状态暂不可核验
                    </span>
                  ) : null
                ) : anyLearningActive ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-surface/90 px-2.5 py-0.5 text-[11px] font-medium text-brand-ink shadow-2xs">
                    <span className="size-1.5 rounded-full bg-brand" aria-hidden="true" />
                    {officeLearningActive && feishuDocsConnected && chatLearningActive
                      ? '已连飞书 · 自动沉淀中'
                      : officeLearningActive && feishuDocsConnected
                        ? '已连飞书 · 资料自动沉淀中'
                        : chatLearningActive
                          ? '对话自动沉淀中'
                          : '已授权资料学习 · 待连飞书'}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded-full bg-surface/90 px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground shadow-2xs">
                    <span
                      className={`size-1.5 rounded-full ${anyLearningScopeEnabled ? 'bg-amber-500' : 'bg-muted-foreground/50'}`}
                      aria-hidden="true"
                    />
                    {anyLearningScopeEnabled ? '待授权后台模型' : '自动学习未开启'}
                  </span>
                )}
              </div>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {feishuScanning && officeLearningActive
                  ? `已自动发现 ${feishuDocRoots.length} 个飞书资料空间${feishuReadDocs > 0 ? `，覆盖 ${feishuReadDocs} 篇文档` : ''}，提炼完成后将自动出现`
                  : learningSettings === null
                    ? '沉淀后的认识会服务所有本人 Bot 与每日简报'
                    : anyLearningActive
                      ? '已授权来源的认识会自动沉淀，服务所有本人 Bot 与每日简报'
                      : anyLearningScopeEnabled
                        ? '尚未授权后台学习模型，暂不会自动提炼新记忆；可在右上角设置中选择模型或手动新建'
                        : '当前未开启自动学习，已有记忆仍可查看与手动维护；可在右上角设置中随时开启'}
              </p>
            </div>
          </div>

          <button
            type="button"
            aria-label="刷新记忆"
            title="刷新记忆"
            disabled={reading}
            onClick={() => {
              void accountVm.read(true);
              void legacy.read(true);
            }}
            className="along-control inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full border border-separator/80 bg-surface/90 text-muted-foreground shadow-2xs hover:border-brand/40 hover:text-foreground disabled:opacity-50"
          >
            <RefreshCw
              className={`size-3.5 ${reading ? 'along-spinner' : ''}`}
              aria-hidden="true"
            />
          </button>
        </div>

        {/* 3x2 Semantic Dimension Matrix */}
        <div
          role="group"
          aria-label="按维度浏览记忆"
          className="mt-4 grid grid-cols-2 gap-2 @sm/workspace:grid-cols-3"
        >
          {DIMENSIONS.map((dim) => {
            const Icon = dim.icon;
            const count = countsByDimension[dim.key];
            const active = selectedDimension === dim.key;
            return (
              <button
                key={dim.key}
                type="button"
                aria-pressed={active}
                onClick={() => setSelectedDimension(active ? 'all' : dim.key)}
                className={`along-card-interactive flex cursor-pointer flex-col gap-2 rounded-2xl border px-3 py-2.5 text-left focus-visible:outline-2 focus-visible:outline-ring ${
                  active
                    ? 'border-brand/55 bg-surface shadow-xs'
                    : 'border-separator/75 bg-surface/85 hover:bg-surface'
                }`}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <span
                    className={`grid size-6 shrink-0 place-items-center rounded-lg ${
                      active || count > 0
                        ? 'bg-(--along-selection) text-brand-ink'
                        : 'bg-muted text-muted-foreground'
                    }`}
                    aria-hidden="true"
                  >
                    <Icon className="size-3.5" strokeWidth={1.9} />
                  </span>
                  <span
                    className={`font-mono text-sm font-semibold tabular-nums ${
                      count > 0 || active ? 'text-foreground' : 'text-muted-foreground'
                    }`}
                  >
                    {count}
                  </span>
                </div>
                <div className="min-w-0">
                  <span className="block truncate text-xs font-semibold text-foreground">
                    {dim.label}
                  </span>
                  <span className="block truncate text-[10px] text-muted-foreground">
                    {dim.hint}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </header>

      {/* Inline filter bar when memories exist or a dimension is focused */}
      {(allEntries.length > 0 || selectedDimension !== 'all') && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
          <div className="flex items-center gap-2">
            <h2 className="type-label-sm tracking-wide text-muted-foreground">
              {selectedDimension === 'all'
                ? '全部认识'
                : DIMENSIONS.find((d) => d.key === selectedDimension)?.label}
            </h2>
            {selectedDimension !== 'all' ? (
              <button
                type="button"
                onClick={() => setSelectedDimension('all')}
                className="along-control inline-flex cursor-pointer items-center gap-1 rounded-full bg-(--along-selection) px-2.5 py-0.5 text-[11px] font-medium text-brand-ink hover:opacity-85"
              >
                查看全部
                <X className="size-3" aria-hidden="true" />
              </button>
            ) : null}
          </div>

          {allEntries.length > 0 ? (
            <div className="relative w-full max-w-[200px]">
              <Search
                className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground/80"
                aria-hidden="true"
              />
              <input
                type="search"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.currentTarget.value)}
                placeholder="筛选记忆…"
                aria-label="筛选记忆"
                className="h-8 w-full rounded-full border border-separator/85 bg-surface ps-8 pe-7 text-xs text-foreground placeholder:text-muted-foreground/75 focus-visible:border-brand focus-visible:outline-none"
              />
              {searchQuery ? (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => setSearchQuery('')}
                  className="absolute end-1.5 top-1/2 inline-flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      )}

      {accountVm.state.error ? <ErrorNotice message={accountVm.state.error} /> : null}
      {legacy.state.error ? <ErrorNotice message={legacy.state.error} /> : null}

      {/* Unified Grouped Memory Feed */}
      {groupedVisible.length > 0 ? (
        <div
          key={`${selectedDimension}:${normalizedQuery}`}
          className="along-panel-switch along-stagger space-y-4"
        >
          {groupedVisible.map((group) => {
            const Icon = group.icon;
            return (
              <section key={group.key} aria-label={group.label} className="space-y-2">
                {selectedDimension === 'all' ? (
                  <div className="flex items-center gap-1.5 px-1">
                    <Icon className="size-3.5 text-brand-ink" aria-hidden="true" />
                    <h3 className="text-xs font-semibold text-foreground">{group.label}</h3>
                    <span className="text-[11px] tabular-nums text-muted-foreground">
                      {group.items.length}
                    </span>
                  </div>
                ) : null}

                <ul className="along-stagger space-y-2">
                  {group.items.map((entry) => (
                    <li key={entry.key}>
                      <button
                        type="button"
                        onClick={() =>
                          setDetailKey({ kind: entry.target.kind, id: entry.target.item.id })
                        }
                        className="along-card-interactive group flex w-full cursor-pointer items-center justify-between gap-3 rounded-2xl border border-separator/90 bg-surface px-4 py-3 text-left shadow-2xs focus-visible:outline-2 focus-visible:outline-ring"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="line-clamp-2 text-sm font-medium leading-5 text-foreground group-hover:text-brand-ink">
                              {entry.title}
                            </span>
                            {entry.statusTag ? (
                              <span
                                className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                                  entry.warn
                                    ? 'border border-amber-500/30 bg-amber-500/12 text-amber-800 dark:text-amber-200'
                                    : 'bg-muted text-muted-foreground'
                                }`}
                              >
                                {entry.statusTag}
                              </span>
                            ) : null}
                          </div>
                          {entry.subtitle ? (
                            <p className="mt-1 text-[11px] text-muted-foreground">
                              {entry.subtitle}
                            </p>
                          ) : null}
                        </div>
                        <ChevronRight
                          className="size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-brand-ink"
                          aria-hidden="true"
                        />
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
        </div>
      ) : loaded && !accountVm.state.error && !legacy.state.error ? (
        <div
          key={`${selectedDimension}:${normalizedQuery}`}
          data-testid="memories-empty-state"
          className="along-panel-switch flex flex-col items-center justify-center rounded-[22px] border border-dashed border-border/85 bg-muted/20 px-6 py-10 text-center"
        >
          <div
            className="grid size-14 place-items-center rounded-full bg-(--along-selection)/45"
            aria-hidden="true"
          >
            <div className="grid size-10 place-items-center rounded-full bg-surface text-brand-ink shadow-2xs">
              <Brain className="size-5" strokeWidth={1.8} />
            </div>
          </div>
          <p className="mt-3 text-xs font-medium text-foreground" role="status">
            {normalizedQuery
              ? '没有匹配的记忆'
              : selectedDimension === 'all'
                ? '还没有沉淀记忆'
                : `「${DIMENSIONS.find((d) => d.key === selectedDimension)?.label}」下暂无记忆`}
          </p>
          <p className="mt-1 max-w-xs text-[11px] leading-4.5 text-muted-foreground">
            {normalizedQuery
              ? '可以换个关键词，或清空搜索查看全部记忆。'
              : feishuScanning && officeLearningActive
                ? '正在扫描你的飞书云盘与知识库，稍等片刻记忆就会自动出现在这里。'
                : learningSettings === null
                  ? memoryAuth.readError
                    ? '暂无法核验自动学习设置，可稍后重试或点击右上角手动新建。'
                    : '正在读取学习设置，也可以点击右上角手动新建。'
                  : anyLearningActive
                    ? '已授权来源的要点会自动沉淀到这里，也可以点击右上角手动新建。'
                    : anyLearningScopeEnabled
                      ? '尚未授权后台学习模型，暂不会自动提炼新记忆；可在右上角设置中选择模型，或点击手动新建。'
                      : '当前未开启自动学习，可在右上角设置中随时开启，或点击右上角手动新建。'}
          </p>
          {!normalizedQuery &&
          selectedDimension === 'all' &&
          !feishuDocsConnected &&
          officeLearningActive ? (
            <WorkspaceLink
              href="/connectors?app=feishu"
              className="along-control mt-3.5 inline-flex items-center gap-1.5 rounded-full border border-brand/30 bg-surface px-3.5 py-1.5 text-xs font-medium text-brand-ink shadow-2xs hover:bg-(--along-selection)/40"
            >
              <Sparkles className="size-3.5" aria-hidden="true" />
              扫码连接飞书，开始整理资料记忆
              <ChevronRight className="size-3.5" aria-hidden="true" />
            </WorkspaceLink>
          ) : null}
        </div>
      ) : null}

      {/* Bounded pagination controls when more pages exist */}
      {accountVm.state.nextCursor !== null ? (
        <ReadControls
          state={accountVm.state}
          read={accountVm.read}
          label="记忆"
          compact
          showRefresh={false}
        />
      ) : null}
      {legacy.state.nextCursor !== null ? (
        <ReadControls
          state={legacy.state}
          read={legacy.read}
          label="更多记忆"
          compact
          showRefresh={false}
        />
      ) : null}

      {/* Floating Panel Dialogs */}
      <MemoryCreateDialog
        open={accountVm.adding}
        busy={accountVm.busy}
        error={accountVm.error}
        defaultCategory={defaultCreateCategory}
        onSave={(fields) => void accountVm.create(fields)}
        onClose={accountVm.toggleEditor}
      />

      <MemoryDetailDialog
        target={detailTarget}
        onAccountDetailVerified={handleAccountDetailVerified}
        onChanged={(msg, stoppedId) => {
          if (stoppedId) {
            setStoppedLegacyIds((current) =>
              current.includes(stoppedId) ? current : [...current, stoppedId],
            );
            void legacy.read(true);
          } else {
            void accountVm.read(true);
            void legacy.read(true);
          }
          showToast(msg);
        }}
        onClose={() => setDetailKey(null)}
      />

      <MemoryLearningDialog
        open={memoryAuth.open}
        settings={memoryAuth.settings}
        readError={memoryAuth.readError}
        saveError={memoryAuth.saveError}
        busy={memoryAuth.busy}
        saved={memoryAuth.saved}
        onRetry={memoryAuth.retry}
        onSave={(input) => void memoryAuth.save(input)}
        onClose={memoryAuth.toggle}
      />
    </div>
  );
}
