'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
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
  Sparkles,
  Target,
  Users,
  X,
  type LucideIcon,
} from 'lucide-react';
import WorkspaceLink from '@/shell/view/workspace-link';
import { ErrorNotice, PageHeading } from '@/shared/ui/page';
import { ReadControls } from '@/shared/ui/read-controls';
import { useMemoryBrowser, type MemoryDimensionKey } from '../viewmodel/use-memory-browser';
import { MemorySearchBar, MemorySearchResults } from './memory-search';
import { MemoryCreateDialog, MemoryDetailDialog } from './memory-dialogs';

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
  { key: 'note', label: '对话便签', hint: '聊天中记下的要点', icon: MessageSquareText },
];

export default function MemoriesScreen() {
  const {
    accountVm,
    legacy,
    learning,
    search,
    refresh,
    memoryChanged,
    selectedDimension,
    setSelectedDimension,
    groups,
    visibleDimensions,
    total,
    detailTarget,
    setDetailKey,
    handleAccountDetailVerified,
    reading,
    loaded,
  } = useMemoryBrowser();
  const {
    learningSettings,
    learningReadError,
    chatLearningActive,
    officeLearningActive,
    anyLearningActive,
    anyLearningScopeEnabled,
    feishuScanning,
    feishuDocsConnected,
    feishuRootCount,
    feishuReadDocs,
  } = learning;
  const { refresh: refreshSearch } = search;
  const searching = Boolean(search.query.trim());
  const [notice, setNotice] = useState<{ text: string; fading: boolean } | null>(null);
  const fadeTimer = useRef<number | null>(null);
  const clearTimer = useRef<number | null>(null);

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
    if (accountVm.saved) {
      showToast('记忆已保存。');
      refreshSearch();
    }
  }, [accountVm.saved, showToast, refreshSearch]);

  const defaultCreateCategory =
    selectedDimension !== 'all' && selectedDimension !== 'note' ? selectedDimension : 'preference';

  return (
    <div className="along-stagger min-w-0 space-y-5 pb-4 [overflow-wrap:anywhere]">
      {/* Page Header */}
      <PageHeading
        title="记忆"
        actions={
          <button
            type="button"
            disabled={accountVm.busy}
            onClick={accountVm.toggleEditor}
            className="along-control inline-flex h-8 cursor-pointer items-center gap-1 rounded-full bg-brand px-3.5 text-xs font-medium text-primary-foreground shadow-xs hover:opacity-92 disabled:opacity-50"
          >
            <Plus className="size-3.5" aria-hidden="true" />
            新建记忆
          </button>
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
                  <span className="tabular-nums">{total}</span> 条长期认识
                </h2>
                {feishuScanning && officeLearningActive ? (
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-surface/95 px-2.5 py-0.5 text-[11px] font-medium text-brand-ink shadow-2xs">
                    <LoaderCircle className="along-spinner size-3 shrink-0" aria-hidden="true" />
                    正在从飞书学习记忆
                  </span>
                ) : learningSettings === null ? (
                  learningReadError ? (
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
                  ? `已自动发现 ${feishuRootCount} 个飞书资料空间${feishuReadDocs > 0 ? `，覆盖 ${feishuReadDocs} 篇文档` : ''}，提炼完成后将自动出现`
                  : learningSettings === null
                    ? '沉淀后的认识会服务所有本人 Bot 与每日简报'
                    : anyLearningActive
                      ? '已授权来源的认识会自动沉淀，服务所有本人 Bot 与每日简报'
                      : anyLearningScopeEnabled
                        ? '尚未授权后台学习模型，暂不会自动提炼新记忆；配置默认模型后将自动开启，或点击右上角手动新建'
                        : '当前未开启自动学习，已有记忆仍可查看与手动维护；配置默认模型后将自动开启'}
              </p>
            </div>
          </div>

          <button
            type="button"
            aria-label="刷新记忆"
            title="刷新记忆"
            disabled={reading}
            onClick={refresh}
            className="along-control inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full border border-separator/80 bg-surface/90 text-muted-foreground shadow-2xs hover:border-brand/40 hover:text-foreground disabled:opacity-50"
          >
            <RefreshCw
              className={`size-3.5 ${reading ? 'along-spinner' : ''}`}
              aria-hidden="true"
            />
          </button>
        </div>

        {!searching && (
          <div
            role="group"
            aria-label="按维度浏览记忆"
            className="mt-4 grid grid-cols-2 gap-2 @sm/workspace:grid-cols-3"
          >
            {DIMENSIONS.map((dim) => {
              const Icon = dim.icon;
              const count = groups[dim.key].length;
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
        )}
      </header>

      <MemorySearchBar search={search} />
      {searching && !search.result ? (
        <p role="status" className="type-body-sm flex items-center gap-2 text-muted-foreground">
          <LoaderCircle className="along-spinner size-4" aria-hidden="true" />
          正在搜索记忆…
        </p>
      ) : search.result && 'error' in search.result ? (
        <ErrorNotice message="暂时无法完成搜索，不能据此判断是否有相关记忆。">
          <button
            type="button"
            className="along-control cursor-pointer underline"
            onClick={refreshSearch}
          >
            重新搜索
          </button>
        </ErrorNotice>
      ) : search.result ? (
        <MemorySearchResults
          result={search.result}
          onOpen={({ store, id }) =>
            setDetailKey({ kind: store === 'note' ? 'legacy' : 'account', id })
          }
        />
      ) : null}

      {!searching && (
        <>
          {(total > 0 || selectedDimension !== 'all') && (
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
            </div>
          )}

          {accountVm.state.error ? <ErrorNotice message={accountVm.state.error} /> : null}
          {legacy.state.error ? <ErrorNotice message={legacy.state.error} /> : null}

          {/* Unified Grouped Memory Feed */}
          {visibleDimensions.length > 0 ? (
            <div key={selectedDimension} className="along-panel-switch along-stagger space-y-4">
              {visibleDimensions.map((key) => {
                const { icon: Icon, label } =
                  key === 'unverified'
                    ? { icon: Brain, label: '来源待核验' }
                    : DIMENSIONS.find((dim) => dim.key === key)!;
                const entries = groups[key];
                return (
                  <section key={key} aria-label={label} className="space-y-2">
                    {selectedDimension === 'all' ? (
                      <div className="flex items-center gap-1.5 px-1">
                        <Icon className="size-3.5 text-brand-ink" aria-hidden="true" />
                        <h3 className="text-xs font-semibold text-foreground">{label}</h3>
                        <span className="text-[11px] tabular-nums text-muted-foreground">
                          {entries.length}
                        </span>
                      </div>
                    ) : null}

                    <ul className="along-stagger space-y-2">
                      {entries.map((entry) => (
                        <li key={entry.target.id}>
                          <button
                            type="button"
                            onClick={() => setDetailKey(entry.target)}
                            className="along-card-interactive group flex w-full cursor-pointer items-center justify-between gap-3 rounded-2xl border border-separator/90 bg-surface px-4 py-3 text-left shadow-2xs focus-visible:outline-2 focus-visible:outline-ring"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="line-clamp-2 text-sm font-medium leading-5 text-foreground group-hover:text-brand-ink">
                                  {entry.title}
                                </span>
                                {key === 'unverified' ? (
                                  <span className="shrink-0 rounded-full border border-amber-500/30 bg-amber-500/12 px-2 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-200">
                                    待核验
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
          ) : loaded && !reading && !accountVm.state.error && !legacy.state.error ? (
            <div
              key={selectedDimension}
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
                {selectedDimension === 'all'
                  ? '还没有沉淀记忆'
                  : `「${DIMENSIONS.find((d) => d.key === selectedDimension)?.label}」下暂无记忆`}
              </p>
              <p className="mt-1 max-w-xs text-[11px] leading-4.5 text-muted-foreground">
                {feishuScanning && officeLearningActive
                  ? '正在扫描你的飞书云盘与知识库，稍等片刻记忆就会自动出现在这里。'
                  : learningSettings === null
                    ? learningReadError
                      ? '暂无法核验自动学习设置，可稍后重试或点击右上角手动新建。'
                      : '正在读取学习设置，也可以点击右上角手动新建。'
                    : anyLearningActive
                      ? '已授权来源的要点会自动沉淀到这里，也可以点击右上角手动新建。'
                      : anyLearningScopeEnabled
                        ? '尚未授权后台学习模型，暂不会自动提炼新记忆；配置默认模型后将自动开启，或点击右上角手动新建。'
                        : '当前未开启自动学习，配置默认模型后将自动开启，或点击右上角手动新建。'}
              </p>
              {selectedDimension === 'all' && !feishuDocsConnected && officeLearningActive ? (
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
              label="账号共享记忆"
              compact
              showRefresh={false}
            />
          ) : null}
          {legacy.state.nextCursor !== null ? (
            <ReadControls
              state={legacy.state}
              read={legacy.read}
              label="显式便签"
              compact
              showRefresh={false}
            />
          ) : null}
        </>
      )}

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
          memoryChanged(stoppedId);
          showToast(msg);
        }}
        onClose={() => setDetailKey(null)}
      />
    </div>
  );
}
