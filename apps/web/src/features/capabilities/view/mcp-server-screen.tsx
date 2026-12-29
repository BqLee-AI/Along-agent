'use client';

import type { FormEvent } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  KeyRound,
  LoaderCircle,
  Plus,
  RefreshCw,
  Server,
  SlidersHorizontal,
  Trash2,
  Wrench,
} from 'lucide-react';
import type { McpServerAuthKind } from '@along/contracts';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Switch } from '@lorelum/lumen-ui/components/switch';
import { formatFrozenUtc } from '@/shared/time/frozen-format';
import { EmptyState, ErrorNotice } from '@/shared/ui/page';
import { SecretInput } from '@/shared/ui/secret-input';
import { SelectField } from '@/shared/ui/select-field';
import { useMcpServers, type CredentialAction } from '../viewmodel/use-mcp-servers';
import { ConnectorPageHeader } from './connector-page-header';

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
}: { showBackToConnectors?: boolean } = {}) {
  const vm = useMcpServers();

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    vm.submitDraft();
  };

  return (
    <section className="along-stagger w-full min-w-0 max-w-3xl space-y-5 [overflow-wrap:anywhere]">
      <ConnectorPageHeader
        showBack={showBackToConnectors}
        title="MCP 服务"
        description="接入外部 HTTPS 工具服务，同步后可在助手设置中按需分配。"
        error={!vm.dialogOpen ? vm.error : null}
        notice={!vm.dialogOpen ? vm.notice : null}
        actions={
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="glass"
              color="default"
              size="icon"
              disabled={vm.busy || vm.sessionChanged || vm.list.state.reading}
              onClick={vm.refreshList}
              aria-label="刷新服务列表"
              title="刷新"
              className="along-control size-9 rounded-control!"
            >
              <RefreshCw
                className={`size-4 ${vm.list.state.reading ? 'along-spinner' : ''}`}
                aria-hidden="true"
              />
            </Button>
            <Button
              type="button"
              variant="solid"
              size="sm"
              disabled={vm.busy || !vm.canOpenCreate}
              onClick={vm.openCreateDialog}
              className="along-brand-action along-control min-h-9 gap-1.5 rounded-control! px-3.5!"
            >
              <Plus className="size-4" aria-hidden="true" />
              添加服务
            </Button>
          </div>
        }
      />

      {vm.list.state.error && !vm.sessionChanged ? (
        <ErrorNotice message={vm.list.state.error} />
      ) : null}
      {vm.quotaFailed && !vm.sessionChanged && !vm.dialogOpen ? (
        <ErrorNotice message="暂时无法读取 MCP 额度。请刷新服务列表后再添加或启用服务。" />
      ) : null}

      <div hidden={vm.sessionChanged} className="space-y-2.5">
        <div className="flex items-center justify-between gap-2 px-0.5">
          <h2 className="type-label-md text-muted-foreground">已接入服务</h2>
          <div className="flex items-center gap-2 text-xs tabular-nums text-muted-foreground">
            <span>
              {vm.activeCount} / {vm.quota === null ? '不限' : (vm.quota ?? '—')} 启用
            </span>
            {vm.atLimit ? (
              <span className="rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-400">
                已达上限
              </span>
            ) : null}
          </div>
        </div>

        {!vm.list.state.loaded && vm.list.state.reading ? (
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

        {vm.list.state.loaded && !vm.list.state.items.length && !vm.list.state.error ? (
          <EmptyState
            icon={Server}
            title="暂无已接入的 MCP 服务"
            description="点击右上角「添加服务」接入 HTTPS 工具端点，同步后即可分配给助手。"
          />
        ) : null}

        {vm.list.state.items.length > 0 ? (
          <ul
            aria-label="已接入 MCP 服务列表"
            className="along-record-list along-stagger overflow-hidden rounded-2xl!"
          >
            {vm.list.state.items.map((server) => {
              const active = server.status === 'active';
              const toggling = vm.rowBusyId === server.id;
              return (
                <li
                  key={server.id}
                  className="flex items-center justify-between gap-3 px-4 py-3.5 transition-colors duration-150 hover:bg-muted/30"
                >
                  <button
                    type="button"
                    disabled={vm.busy}
                    onClick={() => vm.openDetail(server)}
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left focus-visible:rounded-lg focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    <div
                      className={`relative flex size-9 shrink-0 items-center justify-center rounded-xl transition-colors duration-200 ${active ? 'bg-(--along-selection) text-brand-ink' : 'bg-muted/70 text-muted-foreground'}`}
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
                      disabled={vm.busy || toggling || (!active && !vm.canEnable)}
                      onCheckedChange={(checked) => vm.toggleServerStatus(server, checked)}
                    />
                    <Button
                      type="button"
                      variant="glass"
                      color="default"
                      size="sm"
                      disabled={vm.busy || toggling}
                      onClick={() => vm.openDetail(server)}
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

      <Dialog
        open={vm.dialogOpen}
        onOpenChange={(next) => {
          if (!next) vm.closeDialog();
        }}
      >
        <Dialog.Content className="along-dialog-surface max-h-[88dvh] max-w-[500px] overflow-x-hidden overflow-y-auto rounded-2xl border border-separator bg-surface p-5 shadow-xl sm:p-6">
          <div className="space-y-4">
            <div className="flex items-center gap-3 pr-7">
              <span
                className={`grid size-10 shrink-0 place-items-center rounded-xl transition-colors ${vm.base?.status === 'active' ? 'along-avatar-live bg-(--along-selection) text-brand-ink' : 'bg-muted/70 text-foreground'}`}
              >
                <Server className="size-5" aria-hidden="true" />
              </span>
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <Dialog.Title className="type-title-md truncate">
                    {vm.base ? vm.base.display_name : '添加 MCP 服务'}
                  </Dialog.Title>
                  {vm.base ? (
                    <span
                      className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${vm.base.status === 'active' ? 'bg-(--along-selection) text-brand-ink' : 'bg-muted text-muted-foreground'}`}
                    >
                      {vm.base.status === 'active' ? (
                        <span className="along-presence-dot" aria-hidden="true" />
                      ) : null}
                      {vm.base.status === 'active' ? '已启用' : '已停用'}
                    </span>
                  ) : null}
                </div>
                <Dialog.Description className="type-body-sm text-muted-foreground">
                  {vm.base
                    ? `${vm.base.slug} · 仅信任你了解的 HTTPS 服务`
                    : '仅连接你信任的 HTTPS 服务，凭据加密存储且不会回显。'}
                </Dialog.Description>
              </div>
            </div>

            {vm.error ? <ErrorNotice message={vm.error} /> : null}
            {vm.quotaFailed && !vm.sessionChanged ? (
              <ErrorNotice message="暂时无法读取 MCP 额度。请关闭弹窗并刷新服务列表后再添加或启用服务。" />
            ) : null}
            {vm.notice ? (
              <p
                role="status"
                className="flex items-center gap-2 rounded-xl border border-brand/25 bg-(--along-selection)/55 px-3 py-2 text-xs font-medium text-brand-ink"
              >
                <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
                {vm.notice}
              </p>
            ) : null}

            {vm.conflict && vm.base ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-2.5 text-xs">
                <span className="text-foreground">服务配置已在其他地方更新。</span>
                <Button
                  type="button"
                  variant="glass"
                  color="default"
                  size="sm"
                  disabled={vm.busy}
                  onClick={() => vm.openDetail(vm.base!, true)}
                  className="along-control h-7 rounded-lg! px-2.5! text-xs"
                >
                  读取最新并保留草稿
                </Button>
              </div>
            ) : null}

            {vm.base ? (
              <div
                role="tablist"
                aria-label="MCP 服务详情视图"
                className="inline-flex rounded-xl border border-separator bg-muted/50 p-0.5"
              >
                {(
                  [
                    { id: 'tools', label: `工具目录 (${vm.tools.length})`, icon: Wrench },
                    { id: 'config', label: '服务配置', icon: SlidersHorizontal },
                  ] as const
                ).map(({ id, label, icon: Icon }) => {
                  const selected = vm.detailTab === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      onClick={() => vm.setDetailTab(id)}
                      className={`along-control inline-flex cursor-pointer items-center gap-1.5 rounded-[10px] px-3 py-1.5 text-xs font-medium focus-visible:outline-2 focus-visible:outline-ring ${selected ? 'border border-border/70 bg-surface text-foreground shadow-2xs' : 'border border-transparent text-muted-foreground hover:text-foreground'}`}
                    >
                      <Icon
                        className={`size-3.5 ${selected ? 'text-brand-ink' : 'opacity-75'}`}
                        aria-hidden="true"
                      />
                      <span>{label}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}

            {vm.base && vm.detailTab === 'tools' ? (
              <div className="space-y-3">
                <div className="along-settings-surface flex flex-wrap items-center justify-between gap-2.5 rounded-2xl! px-3.5 py-3">
                  <div className="min-w-0 space-y-0.5 text-xs">
                    <p className="font-medium text-foreground">
                      {vm.base.latest_snapshot
                        ? `共 ${vm.tools.length} 个工具 · ${vm.selectableCount} 个可分配`
                        : '尚未同步工具目录'}
                    </p>
                    <p className="text-muted-foreground">
                      {vm.base.last_sync_error_code
                        ? '上次同步失败，请检查服务地址与凭据'
                        : vm.base.latest_snapshot && !vm.snapshotCurrent
                          ? '配置已变动，需要重新同步目录'
                          : vm.base.last_synced_at
                            ? `最近同步：${formatFrozenUtc(vm.base.last_synced_at)}`
                            : '同步后即可在助手设置里勾选使用'}
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="solid"
                    size="sm"
                    disabled={vm.busy || vm.conflict || vm.base.status !== 'active'}
                    onClick={() => vm.runServerAction('sync')}
                    className="along-brand-action along-control h-8 gap-1.5 rounded-control! px-3!"
                  >
                    {vm.busy ? (
                      <LoaderCircle className="along-spinner size-3.5" aria-hidden="true" />
                    ) : (
                      <RefreshCw className="size-3.5" aria-hidden="true" />
                    )}
                    同步目录
                  </Button>
                </div>

                {vm.tools.length > 0 ? (
                  <ul className="along-record-list max-h-64 divide-y divide-separator overflow-y-auto rounded-2xl!">
                    {vm.tools.map((tool) => {
                      const usable = tool.selectable && vm.snapshotCurrent;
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
                    {vm.base.status !== 'active'
                      ? '请先启用该服务，再同步工具目录。'
                      : '点击上方「同步目录」获取该服务提供的只读工具。'}
                  </div>
                )}
              </div>
            ) : null}

            {!vm.base || vm.detailTab === 'config' ? (
              <form onSubmit={handleSubmit} className="space-y-3.5">
                <fieldset disabled={vm.busy} className="space-y-3">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="block space-y-1 text-xs font-medium text-foreground">
                      显示名称
                      <Input
                        required
                        placeholder="如 文档检索服务"
                        value={vm.draft.display_name}
                        onChange={(e) => vm.patchDraft({ display_name: e.currentTarget.value })}
                      />
                    </label>
                    <label className="block space-y-1 text-xs font-medium text-foreground">
                      服务标识
                      <Input
                        required
                        readOnly={Boolean(vm.base)}
                        placeholder="如 docs-search"
                        value={vm.draft.slug}
                        onChange={(e) => vm.patchDraft({ slug: e.currentTarget.value })}
                        className={vm.base ? 'opacity-65' : ''}
                      />
                    </label>
                  </div>

                  <label className="block space-y-1 text-xs font-medium text-foreground">
                    HTTPS 服务地址
                    <Input
                      required
                      type="url"
                      placeholder="https://example.com/mcp"
                      value={vm.draft.endpoint_url}
                      onChange={(e) => vm.patchDraft({ endpoint_url: e.currentTarget.value })}
                    />
                  </label>

                  <div className={`grid gap-3 ${vm.base ? 'sm:grid-cols-2' : ''}`}>
                    <div className="space-y-1">
                      <span className="block text-xs font-medium text-foreground">认证方式</span>
                      <SelectField
                        ariaLabel="认证方式"
                        variant="glass"
                        triggerClassName={SELECT_TRIGGER_CLASS}
                        items={AUTH_KIND_OPTIONS}
                        value={vm.draft.auth_kind}
                        disabled={vm.busy}
                        onValueChange={vm.changeAuthKind}
                      />
                    </div>
                    {vm.base ? (
                      <div className="space-y-1">
                        <span className="block text-xs font-medium text-foreground">
                          凭据（{vm.base.has_credential ? '已配置' : '未配置'}）
                        </span>
                        <SelectField
                          ariaLabel="凭据操作"
                          variant="glass"
                          triggerClassName={SELECT_TRIGGER_CLASS}
                          items={CREDENTIAL_ACTION_OPTIONS}
                          value={vm.credentialAction}
                          disabled={vm.busy}
                          onValueChange={vm.changeCredentialAction}
                        />
                      </div>
                    ) : null}
                  </div>

                  {vm.draft.auth_kind === 'header' ? (
                    <label className="block space-y-1 text-xs font-medium text-foreground">
                      请求头名称
                      <Input
                        required
                        placeholder="如 X-API-Key"
                        value={vm.draft.auth_header_name}
                        onChange={(e) => vm.patchDraft({ auth_header_name: e.currentTarget.value })}
                      />
                    </label>
                  ) : null}

                  {(vm.base ? vm.credentialAction === 'replace' : vm.draft.auth_kind !== 'none') ? (
                    <div className="space-y-1">
                      <label
                        htmlFor="mcp-credential-field"
                        className="block text-xs font-medium text-foreground"
                      >
                        {vm.base ? '新访问凭据' : '访问凭据'}
                      </label>
                      <SecretInput
                        id="mcp-credential-field"
                        required
                        autoComplete="new-password"
                        placeholder="粘贴 Token 或密钥"
                        value={vm.credential}
                        onValueChange={vm.setCredential}
                        clearOnPageHide
                        showLabel="显示凭据"
                        hideLabel="隐藏凭据"
                      />
                    </div>
                  ) : null}

                  <div className="flex items-center justify-end gap-2 pt-1">
                    {!vm.base ? (
                      <Button
                        type="button"
                        variant="clear"
                        size="sm"
                        disabled={vm.busy}
                        onClick={vm.closeDialog}
                        className="along-control min-h-9 rounded-control!"
                      >
                        取消
                      </Button>
                    ) : null}
                    <Button
                      type="submit"
                      variant="solid"
                      size="sm"
                      disabled={vm.busy || vm.conflict || (!vm.base && !vm.canOpenCreate)}
                      className="along-brand-action along-control min-h-9 gap-1.5 rounded-control! px-4!"
                    >
                      {vm.busy ? (
                        <LoaderCircle className="along-spinner size-3.5" aria-hidden="true" />
                      ) : null}
                      {vm.base ? '保存修改' : '添加服务'}
                    </Button>
                  </div>
                </fieldset>
              </form>
            ) : null}

            {vm.base ? (
              <div className="pt-1">
                {vm.confirmDelete ? (
                  <div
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
                        disabled={vm.busy}
                        onClick={() => vm.setConfirmDelete(false)}
                        className="along-control h-8 rounded-control!"
                      >
                        取消
                      </Button>
                      <Button
                        type="button"
                        color="danger"
                        size="sm"
                        disabled={vm.busy}
                        onClick={() => vm.runServerAction('delete')}
                        className="along-control h-8 rounded-control!"
                      >
                        确认删除
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center justify-between gap-2 border-t border-separator pt-3.5">
                    <Button
                      type="button"
                      variant="glass"
                      color="default"
                      size="sm"
                      disabled={
                        vm.busy || vm.conflict || (vm.base.status !== 'active' && !vm.canEnable)
                      }
                      onClick={() =>
                        vm.runServerAction(vm.base!.status === 'active' ? 'disable' : 'enable')
                      }
                      className="along-control min-h-9 rounded-control! px-3.5!"
                    >
                      {vm.base.status === 'active' ? '停用服务' : '启用服务'}
                    </Button>
                    <Button
                      type="button"
                      variant="clear"
                      color="danger"
                      size="sm"
                      disabled={vm.busy || vm.conflict}
                      onClick={() => vm.setConfirmDelete(true)}
                      className="along-control min-h-9 gap-1.5 rounded-control! px-3! text-muted-foreground hover:text-destructive"
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                      删除服务
                    </Button>
                  </div>
                )}
              </div>
            ) : null}
          </div>
        </Dialog.Content>
      </Dialog>
    </section>
  );
}
