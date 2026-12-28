'use client';

import { useState, type FormEvent } from 'react';
import { motion } from 'motion/react';
import {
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
import { Input } from '@lorelum/lumen-ui/components/input';
import { Switch } from '@lorelum/lumen-ui/components/switch';
import { readEntitlements } from '@/features/billing/model/billing';
import { queryKeys, useAppQuery, useAppQueryClient } from '@/shared/http/query-client';
import { useAsyncAction } from '@/shared/http/use-action';
import { instant, pillSpring, useReducedContentMotion } from '@/shared/ui/content-motion';
import { EmptyState } from '@/shared/ui/page';
import { SelectField } from '@/shared/ui/select-field';
import { formatFrozenUtc } from '@/shared/time/frozen-format';
import {
  actOnMcpServer,
  currentMcpSnapshot,
  mcpErrorMessage,
  readMcpServer,
  readMcpServers,
  registerMcpServer,
  updateMcpServer,
} from '../model/remote-mcp';
import {
  CollapsibleSection,
  ConfirmableFooter,
  ConnectorPageShell,
  DialogNoticeBanner,
  OnboardingWizardDialog,
  SecretPasswordInput,
  WizardHeader,
} from './connector-shell';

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

const SELECT_TRIGGER_CLASS =
  'along-control h-9! min-h-9! w-full rounded-control! border-separator! bg-surface! px-3 text-xs font-medium text-foreground';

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
  const queryClient = useAppQueryClient();
  const serversQuery = useAppQuery(
    {
      queryKey: queryKeys.mcpServers,
      queryFn: ({ signal }) => readMcpServers(null, signal).then((page) => page.items),
    },
    queryClient,
  );
  const { data: entitlements = null } = useAppQuery(
    {
      queryKey: queryKeys.entitlements,
      queryFn: ({ signal }) => readEntitlements(signal),
      staleTime: 60_000,
    },
    queryClient,
  );

  const [base, setBase] = useState<McpServerView | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [detailTab, setDetailTab] = useState<DetailTab>('tools');
  const [draft, setDraft] = useState(blank);
  const [credentialAction, setCredentialAction] = useState<CredentialAction>('keep');
  const [credential, setCredential] = useState('');
  const [rowBusyId, setRowBusyId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const mutation = useAsyncAction({ formatError: mcpErrorMessage });

  const items = serversQuery.data ?? [];
  const quota = entitlements?.limits.maxMcpServers;
  const activeCount = items.filter((item) => item.status === 'active').length;
  const atLimit = typeof quota === 'number' && activeCount >= quota;
  const busy = mutation.busy;
  const listError = serversQuery.isError
    ? serversQuery.error instanceof Error
      ? serversQuery.error.message
      : '读取失败。'
    : null;

  function resetEditorState() {
    setCredential('');
    setCredentialAction('keep');
    setConfirmDelete(false);
    mutation.clearFeedback();
    setBase(null);
    setDraft(blank);
    setDetailTab('tools');
  }

  function closeDialog() {
    mutation.abort();
    setDialogOpen(false);
    resetEditorState();
  }

  function applyServer(server: McpServerView, preserveDraft: boolean) {
    setBase(server);
    mutation.setConflict(false);
    if (!preserveDraft) {
      setDraft({
        slug: server.slug,
        display_name: server.display_name,
        endpoint_url: server.endpoint_url,
        auth_kind: server.auth_kind,
        auth_header_name: server.auth_header_name ?? '',
      });
      setCredential('');
      setCredentialAction('keep');
    }
  }

  function openDetail(server: McpServerView, preserveDraft = false) {
    if (!preserveDraft) {
      applyServer(server, false);
      setDetailTab('tools');
    }
    setDialogOpen(true);
    void mutation.run(async (signal) => {
      const latest = await readMcpServer(server.id, signal);
      if (!signal.aborted) applyServer(latest, preserveDraft);
    });
  }

  function toggleServerStatus(server: McpServerView, nextActive: boolean) {
    if (busy || rowBusyId) return;
    setRowBusyId(server.id);
    void mutation
      .run(
        async (signal) => {
          const updated = await actOnMcpServer(server, nextActive ? 'enable' : 'disable', signal);
          if (signal.aborted) return;
          if (updated && base?.id === updated.id) applyServer(updated, false);
          mutation.setNotice(
            nextActive
              ? `已启用「${server.display_name}」。`
              : `已停用「${server.display_name}」。`,
          );
        },
        { invalidateKeys: [queryKeys.mcpServers] },
      )
      .finally(() => setRowBusyId(null));
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (mutation.conflict || busy) return;
    void mutation.run(
      async (signal) => {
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
              {
                ...common,
                slug: draft.slug,
                ...(draft.auth_kind !== 'none' ? { credential } : {}),
              },
              signal,
            );
        if (signal.aborted) return;
        applyServer(server, false);
        if (isCreate) setDetailTab('tools');
        mutation.setNotice(isCreate ? '服务已添加，现在可以同步工具目录。' : '配置已保存。');
      },
      { invalidateKeys: [queryKeys.mcpServers] },
    );
  }

  function runAction(kind: 'sync' | 'enable' | 'disable' | 'delete') {
    if (!base || mutation.conflict) return;
    const name = base.display_name;
    void mutation.run(
      async (signal) => {
        const server = await actOnMcpServer(base, kind, signal);
        if (signal.aborted) return;
        if (server) {
          applyServer(server, false);
          mutation.setNotice(
            kind === 'sync'
              ? '工具目录已同步。'
              : kind === 'enable'
                ? `已启用「${name}」。`
                : `已停用「${name}」。`,
          );
        } else {
          setDialogOpen(false);
          resetEditorState();
          mutation.setNotice(`已删除「${name}」。`);
        }
        setConfirmDelete(false);
      },
      { invalidateKeys: [queryKeys.mcpServers] },
    );
  }

  const tools = base?.latest_snapshot?.tools ?? [];
  const snapshotCurrent = base ? Boolean(currentMcpSnapshot(base)) : false;
  const selectableCount = tools.filter((t) => t.selectable && snapshotCurrent).length;

  return (
    <ConnectorPageShell
      title="MCP 服务"
      description="接入外部 HTTPS 工具服务，同步后可在助手设置中按需分配。"
      showBack={showBackToConnectors}
      className="along-stagger [overflow-wrap:anywhere]"
      error={!dialogOpen ? (mutation.error ?? listError) : listError}
      notice={!dialogOpen ? mutation.notice : null}
      actions={
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="glass"
            color="default"
            size="icon"
            disabled={busy || serversQuery.isFetching}
            onClick={() => void serversQuery.refetch()}
            aria-label="刷新服务列表"
            title="刷新"
            className="along-control size-9 rounded-control!"
          >
            <RefreshCw
              className={`size-4 ${serversQuery.isFetching ? 'along-spinner' : ''}`}
              aria-hidden="true"
            />
          </Button>
          <Button
            type="button"
            variant="solid"
            size="sm"
            disabled={busy || atLimit}
            onClick={() => {
              resetEditorState();
              setDetailTab('config');
              setDialogOpen(true);
            }}
            className="along-brand-action along-control min-h-9 gap-1.5 rounded-control! px-3.5!"
          >
            <Plus className="size-4" aria-hidden="true" />
            添加服务
          </Button>
        </div>
      }
    >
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

        {serversQuery.isPending ? (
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

        {serversQuery.isSuccess && !items.length ? (
          <EmptyState
            icon={Server}
            title="暂无已接入的 MCP 服务"
            description="点击右上角「添加服务」接入 HTTPS 工具端点，同步后即可分配给助手。"
          />
        ) : null}

        {items.length > 0 ? (
          <ul
            aria-label="已接入 MCP 服务列表"
            className="along-record-list along-stagger overflow-hidden rounded-2xl!"
          >
            {items.map((server) => {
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

      <OnboardingWizardDialog
        open={dialogOpen}
        onOpenChange={(next) => {
          if (!next) closeDialog();
        }}
        maxWidthClassName="max-w-[500px]"
      >
        <div className="along-stagger space-y-4">
          <WizardHeader
            className="gap-3 pr-7"
            logo={
              <span
                className={`grid size-10 shrink-0 place-items-center rounded-xl transition-colors ${
                  base?.status === 'active'
                    ? 'along-avatar-live bg-(--along-selection) text-brand-ink'
                    : 'bg-muted/70 text-foreground'
                }`}
              >
                <Server className="size-5" aria-hidden="true" />
              </span>
            }
            title={base ? base.display_name : '添加 MCP 服务'}
            badge={
              base ? (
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
              ) : null
            }
            description={
              base
                ? `${base.slug} · 仅信任你了解的 HTTPS 服务`
                : '仅连接你信任的 HTTPS 服务，凭据加密存储且不会回显。'
            }
          />

          <DialogNoticeBanner error={mutation.error} notice={mutation.notice} />

          {mutation.conflict && base ? (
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
                  disabled={busy || mutation.conflict || base.status !== 'active'}
                  onClick={() => runAction('sync')}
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
                      onChange={(event) => setDraft({ ...draft, slug: event.currentTarget.value })}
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
                      triggerClassName={SELECT_TRIGGER_CLASS}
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
                        triggerClassName={SELECT_TRIGGER_CLASS}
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

                <CollapsibleSection
                  open={draft.auth_kind === 'header'}
                  motionKey="mcp-header-name"
                  spring
                >
                  <label className="block space-y-1 text-xs font-medium text-foreground">
                    请求头名称
                    <Input
                      required
                      placeholder="如 X-API-Key"
                      value={draft.auth_header_name}
                      onChange={(event) =>
                        setDraft({ ...draft, auth_header_name: event.currentTarget.value })
                      }
                    />
                  </label>
                </CollapsibleSection>

                <CollapsibleSection
                  open={base ? credentialAction === 'replace' : draft.auth_kind !== 'none'}
                  motionKey="mcp-credential-input"
                  spring
                >
                  <div className="space-y-1">
                    <label
                      htmlFor="mcp-credential-field"
                      className="block text-xs font-medium text-foreground"
                    >
                      {base ? '新访问凭据' : '访问凭据'}
                    </label>
                    <SecretPasswordInput
                      id="mcp-credential-field"
                      required
                      autoComplete="new-password"
                      placeholder="粘贴 Token 或密钥"
                      value={credential}
                      onChange={setCredential}
                      disabled={busy}
                      showLabel="显示凭据"
                      hideLabel="隐藏凭据"
                      clearOnPageHide
                      onPageHideClear={() => setCredential('')}
                    />
                  </div>
                </CollapsibleSection>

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
                    disabled={busy || mutation.conflict || (!base && atLimit)}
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

          {base ? (
            <ConfirmableFooter
              confirming={confirmDelete}
              message="删除后助手的相关工具绑定会失效"
              confirmLabel="确认删除"
              busy={busy}
              onConfirm={() => runAction('delete')}
              onCancel={() => setConfirmDelete(false)}
            >
              <Button
                type="button"
                variant="glass"
                color="default"
                size="sm"
                disabled={busy || mutation.conflict || (base.status !== 'active' && atLimit)}
                onClick={() => runAction(base.status === 'active' ? 'disable' : 'enable')}
                className="along-control min-h-9 rounded-control! px-3.5!"
              >
                {base.status === 'active' ? '停用服务' : '启用服务'}
              </Button>
              <Button
                type="button"
                variant="clear"
                color="danger"
                size="sm"
                disabled={busy || mutation.conflict}
                onClick={() => setConfirmDelete(true)}
                className="along-control min-h-9 gap-1.5 rounded-control! px-3! text-muted-foreground hover:text-destructive"
              >
                <Trash2 className="size-3.5" aria-hidden="true" />
                删除服务
              </Button>
            </ConfirmableFooter>
          ) : null}
        </div>
      </OnboardingWizardDialog>
    </ConnectorPageShell>
  );
}
