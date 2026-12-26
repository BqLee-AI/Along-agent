'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  LoaderCircle,
  Plus,
  RefreshCw,
  Server,
  SlidersHorizontal,
  Trash2,
  Wrench,
} from 'lucide-react';
import type { McpServerAuthKind, McpServerView } from '@along/contracts';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Switch } from '@lorelum/lumen-ui/components/switch';
import { SelectField } from '@/shared/ui/select-field';
import { readEntitlements, type Entitlements } from '@/features/billing/model/billing';
import { ApiReadError } from '@/shared/http/client';
import { useHistoryPage } from '@/shared/http/use-page';
import {
  instant,
  pillSpring,
  softSpring,
  useReducedContentMotion,
} from '@/shared/ui/content-motion';
import { EmptyState, ErrorNotice, PageHeading } from '@/shared/ui/page';
import { formatFrozenUtc } from '@/shared/time/frozen-format';
import WorkspaceLink from '@/shell/view/workspace-link';
import {
  actOnMcpServer,
  currentMcpSnapshot,
  mcpErrorMessage,
  readMcpServer,
  readMcpServers,
  registerMcpServer,
  updateMcpServer,
} from '../model/remote-mcp';

const blank = {
  slug: '',
  display_name: '',
  endpoint_url: '',
  auth_kind: 'none' as McpServerAuthKind,
  auth_header_name: '',
};

type CredentialAction = 'keep' | 'replace' | 'clear';
type DetailTab = 'tools' | 'config';

const AUTH_KIND_OPTIONS: ReadonlyArray<{ value: McpServerAuthKind; label: string }> = [
  { value: 'none', label: '无需认证' },
  { value: 'bearer', label: 'Bearer Token' },
  { value: 'header', label: '自定义请求头' },
];

const CREDENTIAL_ACTION_OPTIONS: ReadonlyArray<{ value: CredentialAction; label: string }> = [
  { value: 'keep', label: '保持现有凭据' },
  { value: 'replace', label: '更换凭据' },
  { value: 'clear', label: '清除凭据' },
];

function displayEndpoint(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`;
  } catch {
    return rawUrl;
  }
}

export function McpServerScreen({
  showBackToConnectors = false,
}: {
  showBackToConnectors?: boolean;
} = {}) {
  const reduced = useReducedContentMotion();
  const list = useHistoryPage('mcp-servers', readMcpServers);
  const [entitlements, setEntitlements] = useState<Entitlements | null>(null);
  const [base, setBase] = useState<McpServerView | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [detailTab, setDetailTab] = useState<DetailTab>('tools');
  const [draft, setDraft] = useState(blank);
  const [credentialAction, setCredentialAction] = useState<CredentialAction>('keep');
  // Credentials are write-only, ephemeral and never sourced from a response, URL or storage.
  const [credential, setCredential] = useState('');
  const [showCredential, setShowCredential] = useState(false);
  const [busy, setBusy] = useState(false);
  const [rowBusyId, setRowBusyId] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const request = useRef<AbortController | null>(null);

  const quota = entitlements?.limits.maxMcpServers;
  const activeCount = list.state.items.filter((item) => item.status === 'active').length;
  const atLimit = typeof quota === 'number' && activeCount >= quota;

  useEffect(() => {
    const controller = new AbortController();
    void readEntitlements(controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) setEntitlements(value);
      },
      () => {},
    );
    return () => controller.abort();
  }, []);
  useEffect(() => () => request.current?.abort(), []);

  function resetEditorState() {
    setCredential('');
    setShowCredential(false);
    setCredentialAction('keep');
    setConfirmDelete(false);
    setConflict(false);
    setError(null);
    setNotice(null);
    setBase(null);
    setDraft(blank);
    setDetailTab('tools');
  }

  function closeDialog() {
    request.current?.abort();
    request.current = null;
    setBusy(false);
    setDialogOpen(false);
    resetEditorState();
  }

  function openCreateDialog() {
    resetEditorState();
    setDetailTab('config');
    setDialogOpen(true);
  }

  function applyServer(server: McpServerView, preserveDraft: boolean) {
    setBase(server);
    setConflict(false);
    if (!preserveDraft) {
      setDraft({
        slug: server.slug,
        display_name: server.display_name,
        endpoint_url: server.endpoint_url,
        auth_kind: server.auth_kind,
        auth_header_name: server.auth_header_name ?? '',
      });
      setCredential('');
      setShowCredential(false);
      setCredentialAction('keep');
    }
  }

  async function run(work: (signal: AbortSignal) => Promise<void>) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await work(controller.signal);
    } catch (failure) {
      if (!controller.signal.aborted) {
        setError(mcpErrorMessage(failure));
        if (failure instanceof ApiReadError && failure.status === 409) setConflict(true);
      }
    } finally {
      if (request.current === controller) request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function openDetail(server: McpServerView, preserveDraft = false) {
    if (!preserveDraft) {
      applyServer(server, false);
      setDetailTab('tools');
    }
    setDialogOpen(true);
    void run(async (signal) => {
      const latest = await readMcpServer(server.id, signal);
      if (!signal.aborted) applyServer(latest, preserveDraft);
    });
  }

  function toggleServerStatus(server: McpServerView, nextActive: boolean) {
    if (busy || rowBusyId) return;
    setRowBusyId(server.id);
    setError(null);
    setNotice(null);
    void (async () => {
      const controller = new AbortController();
      request.current = controller;
      try {
        const updated = await actOnMcpServer(
          server,
          nextActive ? 'enable' : 'disable',
          controller.signal,
        );
        if (controller.signal.aborted) return;
        if (updated && base?.id === updated.id) applyServer(updated, false);
        setNotice(
          nextActive ? `已启用「${server.display_name}」。` : `已停用「${server.display_name}」。`,
        );
        void list.read(true);
      } catch (failure) {
        if (!controller.signal.aborted) setError(mcpErrorMessage(failure));
      } finally {
        if (request.current === controller) request.current = null;
        if (!controller.signal.aborted) setRowBusyId(null);
      }
    })();
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (conflict || busy) return;
    void run(async (signal) => {
      const common = {
        display_name: draft.display_name,
        endpoint_url: draft.endpoint_url,
        auth_kind: draft.auth_kind,
        auth_header_name: draft.auth_kind === 'header' ? draft.auth_header_name : null,
      };
      const isCreate = !base;
      const server = base
        ? await updateMcpServer(
            base.id,
            {
              ...common,
              expected_revision: base.revision,
              credential:
                credentialAction === 'replace'
                  ? { action: 'replace', value: credential }
                  : { action: credentialAction },
            },
            signal,
          )
        : await registerMcpServer(
            { ...common, slug: draft.slug, ...(draft.auth_kind !== 'none' ? { credential } : {}) },
            signal,
          );
      if (signal.aborted) return;
      applyServer(server, false);
      if (isCreate) setDetailTab('tools');
      setNotice(isCreate ? '服务已添加，现在可以同步工具目录。' : '配置已保存。');
      void list.read(true);
    });
  }

  function action(kind: 'sync' | 'enable' | 'disable' | 'delete') {
    if (!base || conflict) return;
    const name = base.display_name;
    void run(async (signal) => {
      const server = await actOnMcpServer(base, kind, signal);
      if (signal.aborted) return;
      if (server) {
        applyServer(server, false);
        setNotice(
          kind === 'sync'
            ? '工具目录已同步。'
            : kind === 'enable'
              ? `已启用「${name}」。`
              : `已停用「${name}」。`,
        );
      } else {
        setDialogOpen(false);
        resetEditorState();
        setNotice(`已删除「${name}」。`);
      }
      setConfirmDelete(false);
      void list.read(true);
    });
  }

  const tools = base?.latest_snapshot?.tools ?? [];
  const snapshotCurrent = base ? Boolean(currentMcpSnapshot(base)) : false;
  const selectableCount = tools.filter((t) => t.selectable && snapshotCurrent).length;

  return (
    <section className="along-stagger w-full min-w-0 max-w-3xl space-y-5 [overflow-wrap:anywhere]">
      {showBackToConnectors ? (
        <Button
          render={<WorkspaceLink href="/connectors" />}
          nativeButton={false}
          role="link"
          variant="clear"
          size="sm"
          className="along-control -ml-2 min-h-9 gap-1.5 text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          返回连接应用
        </Button>
      ) : null}

      <PageHeading
        title="MCP 服务"
        description="接入外部 HTTPS 工具服务，同步后可在助手设置中按需分配。"
        actions={
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="glass"
              color="default"
              size="icon"
              disabled={busy || list.state.reading}
              onClick={() => void list.read(true)}
              aria-label="刷新服务列表"
              title="刷新"
              className="along-control size-9 rounded-control!"
            >
              <RefreshCw
                className={`size-4 ${list.state.reading ? 'along-spinner' : ''}`}
                aria-hidden="true"
              />
            </Button>
            <Button
              type="button"
              variant="solid"
              size="sm"
              disabled={busy || atLimit}
              onClick={openCreateDialog}
              className="along-brand-action along-control min-h-9 gap-1.5 rounded-control! px-3.5!"
            >
              <Plus className="size-4" aria-hidden="true" />
              添加服务
            </Button>
          </div>
        }
      />

      {!dialogOpen && error ? (
        <div className="along-pop-in">
          <ErrorNotice message={error} />
        </div>
      ) : null}

      {!dialogOpen && notice ? (
        <p
          key={notice}
          role="status"
          className="along-toast-enter inline-flex items-center gap-1.5 rounded-full bg-(--along-selection)/75 px-3.5 py-1.5 text-xs font-medium text-brand-ink"
        >
          <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
          {notice}
        </p>
      ) : null}

      {list.state.error ? <ErrorNotice message={list.state.error} /> : null}

      <div className="space-y-2.5">
        <div className="flex items-center justify-between gap-2 px-0.5">
          <h2 className="type-label-md text-muted-foreground">已接入服务</h2>
          <div className="flex items-center gap-2 text-xs tabular-nums text-muted-foreground">
            <span>
              {activeCount} / {quota === null ? '不限' : (quota ?? '—')} 启用
            </span>
            {atLimit ? (
              <span className="rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-400">
                已达上限
              </span>
            ) : null}
          </div>
        </div>

        {!list.state.loaded && list.state.reading ? (
          <div
            role="status"
            aria-label="正在加载 MCP 服务"
            className="along-record-list along-pulse divide-y divide-separator overflow-hidden rounded-2xl!"
          >
            {[0, 1].map((idx) => (
              <div key={idx} className="flex items-center justify-between gap-3 px-4 py-3.5">
                <div className="flex items-center gap-3">
                  <div className="size-9 rounded-xl bg-muted/70" />
                  <div className="space-y-1.5">
                    <div className="h-3.5 w-32 rounded-md bg-muted/70" />
                    <div className="h-2.5 w-48 rounded-md bg-muted/50" />
                  </div>
                </div>
                <div className="h-7 w-16 rounded-lg bg-muted/50" />
              </div>
            ))}
          </div>
        ) : null}

        {list.state.loaded && !list.state.items.length && !list.state.error ? (
          <EmptyState
            icon={Server}
            title="暂无已接入的 MCP 服务"
            description="点击右上角「添加服务」接入 HTTPS 工具端点，同步后即可分配给助手。"
          />
        ) : null}

        {list.state.items.length > 0 ? (
          <ul
            aria-label="已接入 MCP 服务列表"
            className="along-record-list along-stagger overflow-hidden rounded-2xl!"
          >
            {list.state.items.map((server) => {
              const active = server.status === 'active';
              const toggling = rowBusyId === server.id;
              return (
                <li
                  key={server.id}
                  className="flex items-center justify-between gap-3 px-4 py-3.5 transition-colors duration-150 hover:bg-muted/30"
                >
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => openDetail(server)}
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left focus-visible:rounded-lg focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    <div
                      className={`relative flex size-9 shrink-0 items-center justify-center rounded-xl transition-colors duration-200 ${
                        active
                          ? 'bg-(--along-selection) text-brand-ink'
                          : 'bg-muted/70 text-muted-foreground'
                      }`}
                    >
                      <Server className="size-4" aria-hidden="true" />
                      {active ? (
                        <span className="along-presence-dot absolute! -right-0.5 -bottom-0.5 size-2.5! border-2 border-surface" />
                      ) : (
                        <span className="absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-surface bg-muted-foreground/40" />
                      )}
                    </div>
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-sm font-medium text-foreground">
                          {server.display_name}
                        </span>
                        <span className="rounded-md bg-muted/70 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                          {server.slug}
                        </span>
                        {server.latest_catalog_revision ? (
                          <span className="rounded-md bg-(--along-selection)/80 px-1.5 py-0.5 text-[11px] font-medium text-brand-ink">
                            目录 v{server.latest_catalog_revision}
                          </span>
                        ) : (
                          <span className="rounded-md bg-muted/60 px-1.5 py-0.5 text-[11px] text-muted-foreground">
                            未同步
                          </span>
                        )}
                        {server.has_credential ? (
                          <KeyRound
                            className="size-3 text-muted-foreground"
                            aria-label="已配置凭据"
                          />
                        ) : null}
                      </div>
                      <p className="truncate font-mono text-xs text-muted-foreground">
                        {displayEndpoint(server.endpoint_url)}
                      </p>
                    </div>
                  </button>

                  <div className="flex shrink-0 items-center gap-3">
                    <Switch
                      color="success"
                      aria-label={`启用 ${server.display_name}`}
                      checked={active}
                      disabled={busy || toggling || (!active && atLimit)}
                      onCheckedChange={(checked) => toggleServerStatus(server, checked)}
                    />
                    <Button
                      type="button"
                      variant="glass"
                      color="default"
                      size="sm"
                      disabled={busy || toggling}
                      onClick={() => openDetail(server)}
                      className="along-control h-8 rounded-control! px-3! text-xs"
                    >
                      管理
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>

      {/* Add / Manage MCP Server Dialog */}
      <Dialog
        open={dialogOpen}
        onOpenChange={(next) => {
          if (!next) closeDialog();
        }}
      >
        <Dialog.Content className="along-dialog-surface max-h-[88dvh] max-w-[500px] overflow-x-hidden overflow-y-auto rounded-2xl border border-separator bg-surface p-5 shadow-xl sm:p-6">
          <div className="along-stagger space-y-4">
            {/* Dialog Header */}
            <div className="flex items-center gap-3 pr-7">
              <span
                className={`grid size-10 shrink-0 place-items-center rounded-xl transition-colors ${
                  base?.status === 'active'
                    ? 'along-avatar-live bg-(--along-selection) text-brand-ink'
                    : 'bg-muted/70 text-foreground'
                }`}
              >
                <Server className="size-5" aria-hidden="true" />
              </span>
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <Dialog.Title className="type-title-md truncate">
                    {base ? base.display_name : '添加 MCP 服务'}
                  </Dialog.Title>
                  {base ? (
                    <span
                      className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                        base.status === 'active'
                          ? 'bg-(--along-selection) text-brand-ink'
                          : 'bg-muted text-muted-foreground'
                      }`}
                    >
                      {base.status === 'active' ? (
                        <span className="along-presence-dot" aria-hidden="true" />
                      ) : null}
                      {base.status === 'active' ? '已启用' : '已停用'}
                    </span>
                  ) : null}
                </div>
                <Dialog.Description className="type-body-sm text-muted-foreground">
                  {base
                    ? `${base.slug} · 仅信任你了解的 HTTPS 服务`
                    : '仅连接你信任的 HTTPS 服务，凭据加密存储且不会回显。'}
                </Dialog.Description>
              </div>
            </div>

            {error ? (
              <div className="along-pop-in">
                <ErrorNotice message={error} />
              </div>
            ) : null}

            {notice ? (
              <p
                key={notice}
                role="status"
                className="along-toast-enter flex items-center gap-2 rounded-xl border border-brand/25 bg-(--along-selection)/55 px-3 py-2 text-xs font-medium text-brand-ink"
              >
                <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
                {notice}
              </p>
            ) : null}

            {conflict && base ? (
              <div className="along-pop-in flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-2.5 text-xs">
                <span className="text-foreground">服务配置已在其他地方更新。</span>
                <Button
                  type="button"
                  variant="glass"
                  color="default"
                  size="sm"
                  disabled={busy}
                  onClick={() => openDetail(base, true)}
                  className="along-control h-7 rounded-lg! px-2.5! text-xs"
                >
                  读取最新并保留草稿
                </Button>
              </div>
            ) : null}

            {/* Segmented Tab Switcher for Existing Server */}
            {base ? (
              <div
                role="tablist"
                aria-label="MCP 服务详情视图"
                className="inline-flex rounded-xl border border-separator bg-muted/50 p-0.5"
              >
                {(
                  [
                    { id: 'tools', label: `工具目录 (${tools.length})`, icon: Wrench },
                    { id: 'config', label: '服务配置', icon: SlidersHorizontal },
                  ] as const
                ).map(({ id, label, icon: Icon }) => {
                  const selected = detailTab === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      onClick={() => setDetailTab(id)}
                      className={`along-control relative inline-flex cursor-pointer items-center gap-1.5 rounded-[10px] px-3 py-1.5 text-xs font-medium focus-visible:outline-2 focus-visible:outline-ring ${
                        selected ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      {selected ? (
                        <motion.span
                          layoutId="along-mcp-dialog-tab"
                          transition={reduced ? instant : pillSpring}
                          aria-hidden="true"
                          className="pointer-events-none absolute inset-0 rounded-[10px] border border-border/70 bg-surface shadow-2xs"
                        />
                      ) : null}
                      <Icon
                        className={`relative z-10 size-3.5 ${selected ? 'text-brand-ink' : 'opacity-75'}`}
                        aria-hidden="true"
                      />
                      <span className="relative z-10">{label}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}

            {/* Tab 1: Tool Catalog (Existing Server) */}
            {base && detailTab === 'tools' ? (
              <div key="tab-tools" className="along-panel-switch space-y-3">
                <div className="along-settings-surface flex flex-wrap items-center justify-between gap-2.5 rounded-2xl! px-3.5 py-3">
                  <div className="min-w-0 space-y-0.5 text-xs">
                    <p className="font-medium text-foreground">
                      {base.latest_snapshot
                        ? `共 ${tools.length} 个工具 · ${selectableCount} 个可分配`
                        : '尚未同步工具目录'}
                    </p>
                    <p className="text-muted-foreground">
                      {base.last_sync_error_code
                        ? '上次同步失败，请检查服务地址与凭据'
                        : base.latest_snapshot && !snapshotCurrent
                          ? '配置已变动，需要重新同步目录'
                          : base.last_synced_at
                            ? `最近同步：${formatFrozenUtc(base.last_synced_at)}`
                            : '同步后即可在助手设置里勾选使用'}
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="solid"
                    size="sm"
                    disabled={busy || conflict || base.status !== 'active'}
                    onClick={() => action('sync')}
                    className="along-brand-action along-control h-8 gap-1.5 rounded-control! px-3!"
                  >
                    {busy ? (
                      <LoaderCircle className="along-spinner size-3.5" aria-hidden="true" />
                    ) : (
                      <RefreshCw className="size-3.5" aria-hidden="true" />
                    )}
                    同步目录
                  </Button>
                </div>

                {tools.length > 0 ? (
                  <ul className="along-record-list along-stagger max-h-64 divide-y divide-separator overflow-y-auto rounded-2xl!">
                    {tools.map((tool) => {
                      const usable = tool.selectable && snapshotCurrent;
                      return (
                        <li
                          key={tool.original_name}
                          className="space-y-1 px-3.5 py-2.5 text-xs [overflow-wrap:anywhere]"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono font-medium text-foreground">
                              {tool.original_name}
                            </span>
                            <Badge
                              variant="glass"
                              className={
                                usable
                                  ? 'bg-(--along-selection) text-brand-ink'
                                  : 'bg-muted text-muted-foreground'
                              }
                            >
                              {usable ? '可用' : '不可选'}
                            </Badge>
                          </div>
                          {tool.description ? (
                            <p className="line-clamp-2 leading-4.5 text-muted-foreground">
                              {tool.description}
                            </p>
                          ) : null}
                          {!usable && tool.unselectable_reasons.length > 0 ? (
                            <p className="text-[11px] text-amber-600 dark:text-amber-400">
                              原因：{tool.unselectable_reasons.join('、')}
                            </p>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <div className="rounded-2xl border border-dashed border-separator py-8 text-center text-xs text-muted-foreground">
                    {base.status !== 'active'
                      ? '请先启用该服务，再同步工具目录。'
                      : '点击上方「同步目录」获取该服务提供的只读工具。'}
                  </div>
                )}
              </div>
            ) : null}

            {/* Tab 2 (or Create Mode): Config Form */}
            {!base || detailTab === 'config' ? (
              <form key="tab-config" onSubmit={submit} className="along-panel-switch space-y-3.5">
                <fieldset disabled={busy} className="space-y-3">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="block space-y-1 text-xs font-medium text-foreground">
                      显示名称
                      <Input
                        required
                        placeholder="如 文档检索服务"
                        value={draft.display_name}
                        onChange={(event) =>
                          setDraft({ ...draft, display_name: event.currentTarget.value })
                        }
                      />
                    </label>
                    <label className="block space-y-1 text-xs font-medium text-foreground">
                      服务标识
                      <Input
                        required
                        readOnly={Boolean(base)}
                        placeholder="如 docs-search"
                        value={draft.slug}
                        onChange={(event) =>
                          setDraft({ ...draft, slug: event.currentTarget.value })
                        }
                        className={base ? 'opacity-65' : ''}
                      />
                    </label>
                  </div>

                  <label className="block space-y-1 text-xs font-medium text-foreground">
                    HTTPS 服务地址
                    <Input
                      required
                      type="url"
                      placeholder="https://example.com/mcp"
                      value={draft.endpoint_url}
                      onChange={(event) =>
                        setDraft({ ...draft, endpoint_url: event.currentTarget.value })
                      }
                    />
                  </label>

                  <div className={`grid gap-3 ${base ? 'sm:grid-cols-2' : ''}`}>
                    <div className="space-y-1">
                      <span className="block text-xs font-medium text-foreground">认证方式</span>
                      <SelectField
                        ariaLabel="认证方式"
                        variant="glass"
                        triggerClassName="along-control h-9! min-h-9! w-full rounded-control! border-separator! bg-surface! px-3 text-xs font-medium text-foreground"
                        items={AUTH_KIND_OPTIONS}
                        value={draft.auth_kind}
                        disabled={busy}
                        onValueChange={(next) => {
                          if (!next) return;
                          setDraft({ ...draft, auth_kind: next as McpServerAuthKind });
                          setCredential('');
                        }}
                      />
                    </div>

                    {base ? (
                      <div className="space-y-1">
                        <span className="block text-xs font-medium text-foreground">
                          凭据（{base.has_credential ? '已配置' : '未配置'}）
                        </span>
                        <SelectField
                          ariaLabel="凭据操作"
                          variant="glass"
                          triggerClassName="along-control h-9! min-h-9! w-full rounded-control! border-separator! bg-surface! px-3 text-xs font-medium text-foreground"
                          items={CREDENTIAL_ACTION_OPTIONS}
                          value={credentialAction}
                          disabled={busy}
                          onValueChange={(next) => {
                            if (!next) return;
                            setCredentialAction(next as CredentialAction);
                            setCredential('');
                          }}
                        />
                      </div>
                    ) : null}
                  </div>

                  <AnimatePresence initial={false}>
                    {draft.auth_kind === 'header' ? (
                      <motion.label
                        key="mcp-header-name"
                        initial={reduced ? false : { opacity: 0, height: 0 }}
                        animate={{
                          opacity: 1,
                          height: 'auto',
                          transition: reduced ? instant : softSpring,
                        }}
                        exit={
                          reduced
                            ? { opacity: 0 }
                            : { opacity: 0, height: 0, transition: { duration: 0.14 } }
                        }
                        className="block space-y-1 overflow-hidden text-xs font-medium text-foreground"
                      >
                        请求头名称
                        <Input
                          required
                          placeholder="如 X-API-Key"
                          value={draft.auth_header_name}
                          onChange={(event) =>
                            setDraft({ ...draft, auth_header_name: event.currentTarget.value })
                          }
                        />
                      </motion.label>
                    ) : null}
                  </AnimatePresence>

                  <AnimatePresence initial={false}>
                    {(base ? credentialAction === 'replace' : draft.auth_kind !== 'none') ? (
                      <motion.div
                        key="mcp-credential-input"
                        initial={reduced ? false : { opacity: 0, height: 0 }}
                        animate={{
                          opacity: 1,
                          height: 'auto',
                          transition: reduced ? instant : softSpring,
                        }}
                        exit={
                          reduced
                            ? { opacity: 0 }
                            : { opacity: 0, height: 0, transition: { duration: 0.14 } }
                        }
                        className="space-y-1 overflow-hidden"
                      >
                        <label
                          htmlFor="mcp-credential-field"
                          className="block text-xs font-medium text-foreground"
                        >
                          {base ? '新访问凭据' : '访问凭据'}
                        </label>
                        <div className="relative">
                          <Input
                            id="mcp-credential-field"
                            required
                            type={showCredential ? 'text' : 'password'}
                            autoComplete="new-password"
                            placeholder="粘贴 Token 或密钥"
                            value={credential}
                            onChange={(event) => setCredential(event.currentTarget.value)}
                            className="pr-9"
                          />
                          <button
                            type="button"
                            aria-label={showCredential ? '隐藏凭据' : '显示凭据'}
                            onClick={() => setShowCredential((v) => !v)}
                            className="along-control absolute top-1/2 right-2 grid size-7 -translate-y-1/2 cursor-pointer place-items-center rounded-md text-muted-foreground hover:text-foreground"
                          >
                            {showCredential ? (
                              <EyeOff className="size-3.5" aria-hidden="true" />
                            ) : (
                              <Eye className="size-3.5" aria-hidden="true" />
                            )}
                          </button>
                        </div>
                      </motion.div>
                    ) : null}
                  </AnimatePresence>

                  <div className="flex items-center justify-end gap-2 pt-1">
                    {!base ? (
                      <Button
                        type="button"
                        variant="clear"
                        size="sm"
                        disabled={busy}
                        onClick={closeDialog}
                        className="along-control min-h-9 rounded-control!"
                      >
                        取消
                      </Button>
                    ) : null}
                    <Button
                      type="submit"
                      variant="solid"
                      size="sm"
                      disabled={busy || conflict || (!base && atLimit)}
                      className="along-brand-action along-control min-h-9 gap-1.5 rounded-control! px-4!"
                    >
                      {busy ? (
                        <LoaderCircle className="along-spinner size-3.5" aria-hidden="true" />
                      ) : null}
                      {base ? '保存修改' : '添加服务'}
                    </Button>
                  </div>
                </fieldset>
              </form>
            ) : null}

            {/* Existing Server Footer Actions (Enable/Disable + Delete Confirm) */}
            {base ? (
              <div className="pt-1">
                <AnimatePresence mode="wait" initial={false}>
                  {confirmDelete ? (
                    <motion.div
                      key="confirm-delete"
                      initial={reduced ? false : { opacity: 0, y: 6, scale: 0.985 }}
                      animate={{
                        opacity: 1,
                        y: 0,
                        scale: 1,
                        transition: reduced ? instant : softSpring,
                      }}
                      exit={
                        reduced
                          ? { opacity: 0 }
                          : { opacity: 0, y: 4, scale: 0.985, transition: { duration: 0.14 } }
                      }
                      role="alert"
                      className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-destructive/30 bg-destructive/8 px-3.5 py-3 text-xs"
                    >
                      <div className="flex items-center gap-2 text-foreground">
                        <AlertTriangle
                          className="size-4 shrink-0 text-destructive"
                          aria-hidden="true"
                        />
                        <span className="font-medium">删除后助手的相关工具绑定会失效</span>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <Button
                          type="button"
                          variant="clear"
                          size="sm"
                          disabled={busy}
                          onClick={() => setConfirmDelete(false)}
                          className="along-control h-8 rounded-control!"
                        >
                          取消
                        </Button>
                        <Button
                          type="button"
                          color="danger"
                          size="sm"
                          disabled={busy}
                          onClick={() => action('delete')}
                          className="along-control h-8 rounded-control!"
                        >
                          确认删除
                        </Button>
                      </div>
                    </motion.div>
                  ) : (
                    <motion.div
                      key="footer-actions"
                      initial={reduced ? false : { opacity: 0, y: -4 }}
                      animate={{
                        opacity: 1,
                        y: 0,
                        transition: reduced ? instant : { duration: 0.16 },
                      }}
                      exit={
                        reduced ? { opacity: 0 } : { opacity: 0, transition: { duration: 0.1 } }
                      }
                      className="flex items-center justify-between gap-2 border-t border-separator pt-3.5"
                    >
                      <Button
                        type="button"
                        variant="glass"
                        color="default"
                        size="sm"
                        disabled={busy || conflict || (base.status !== 'active' && atLimit)}
                        onClick={() => action(base.status === 'active' ? 'disable' : 'enable')}
                        className="along-control min-h-9 rounded-control! px-3.5!"
                      >
                        {base.status === 'active' ? '停用服务' : '启用服务'}
                      </Button>

                      <Button
                        type="button"
                        variant="clear"
                        color="danger"
                        size="sm"
                        disabled={busy || conflict}
                        onClick={() => setConfirmDelete(true)}
                        className="along-control min-h-9 gap-1.5 rounded-control! px-3! text-muted-foreground hover:text-destructive"
                      >
                        <Trash2 className="size-3.5" aria-hidden="true" />
                        删除服务
                      </Button>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            ) : null}
          </div>
        </Dialog.Content>
      </Dialog>
    </section>
  );
}
