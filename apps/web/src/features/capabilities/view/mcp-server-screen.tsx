'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { McpServerAuthKind, McpServerView } from '@along/contracts';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Input } from '@lorelum/lumen-ui/components/input';
import { readEntitlements, type Entitlements } from '@/features/billing/model/billing';
import { ApiReadError } from '@/shared/http/client';
import { useHistoryPage } from '@/shared/http/use-page';
import { ErrorNotice, PageHeading } from '@/shared/ui/page';
import { ReadControls } from '@/shared/ui/read-controls';
import Link from '@/shell/view/workspace-link';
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

export function McpServerScreen() {
  const list = useHistoryPage('mcp-servers', readMcpServers);
  const [entitlements, setEntitlements] = useState<Entitlements | null>(null);
  const [base, setBase] = useState<McpServerView | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(blank);
  const [credentialAction, setCredentialAction] = useState<CredentialAction>('keep');
  // Credentials are write-only, ephemeral and never sourced from a response, URL or storage.
  const [credential, setCredential] = useState('');
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [error, setError] = useState<string | null>(null);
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

  function clearEditor() {
    setCredential('');
    setCredentialAction('keep');
    setConfirmDelete(false);
    setConflict(false);
    setError(null);
    setEditing(false);
    setBase(null);
    setDraft(blank);
  }

  function applyServer(server: McpServerView, preserveDraft: boolean) {
    setBase(server);
    setEditing(true);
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
      setCredentialAction('keep');
    }
  }

  async function run(work: (signal: AbortSignal) => Promise<void>) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError(null);
    try {
      await work(controller.signal);
    } catch (failure) {
      if (!controller.signal.aborted) {
        setError(mcpErrorMessage(failure));
        if (failure instanceof ApiReadError && failure.status === 409) setConflict(true);
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function open(id: string, preserveDraft = false) {
    void run(async (signal) => {
      const server = await readMcpServer(id, signal);
      if (!signal.aborted) applyServer(server, preserveDraft);
    });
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
      void list.read(true);
    });
  }

  function action(kind: 'sync' | 'enable' | 'disable' | 'delete') {
    if (!base || conflict) return;
    void run(async (signal) => {
      const server = await actOnMcpServer(base, kind, signal);
      if (signal.aborted) return;
      if (server) applyServer(server, false);
      else clearEditor();
      setConfirmDelete(false);
      void list.read(true);
    });
  }

  return (
    <div className="along-stagger w-full min-w-0 space-y-5">
      <PageHeading
        title="远程 MCP 服务"
        description="注册、同步并管理可分配给 Bot 的只读远程工具。"
        actions={
          <Link href="/connectors" className="text-brand-ink underline">
            返回连接应用
          </Link>
        }
      />
      <p className="rounded-xl border border-separator bg-muted/35 p-3 text-sm text-muted-foreground">
        只信任你了解的 HTTPS
        服务。远程服务可能获得请求中的信息，工具的只读声明由服务提供，并不保证无副作用；请勿发送敏感信息。所有调用仍受服务端资格与预算限制。
      </p>
      <section className="space-y-3 rounded-2xl border border-separator bg-surface p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">
            已登记服务 · {activeCount} / {quota === null ? '不限' : (quota ?? '服务端配额')}
          </h2>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="glass"
              color="default"
              disabled={busy}
              onClick={() => void list.read(true)}
            >
              刷新列表
            </Button>
            <Button
              type="button"
              disabled={busy || atLimit || editing}
              onClick={() => {
                clearEditor();
                setEditing(true);
              }}
            >
              注册 MCP 服务
            </Button>
          </div>
        </div>
        {atLimit ? (
          <p className="text-xs text-muted-foreground">已达到活跃服务配额，请先停用其他服务。</p>
        ) : null}
        {list.state.items.map((server) => (
          <div
            key={server.id}
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-separator p-3 [overflow-wrap:anywhere]"
          >
            <div>
              <p className="font-medium">
                {server.display_name} · {server.status === 'active' ? '已启用' : '已停用'}
              </p>
              <p className="text-xs text-muted-foreground">
                {server.slug} ·{' '}
                {server.latest_catalog_revision
                  ? `目录 v${server.latest_catalog_revision}`
                  : '未同步'}{' '}
                · {server.has_credential ? '已配置凭据' : '无凭据'}
              </p>
            </div>
            <Button
              type="button"
              variant="glass"
              color="default"
              disabled={busy || editing}
              onClick={() => open(server.id)}
            >
              查看详情
            </Button>
          </div>
        ))}
        {list.state.loaded && !list.state.items.length ? (
          <p className="text-sm text-muted-foreground">暂无已登记的 MCP 服务。</p>
        ) : null}
        <ReadControls state={list.state} read={list.read} label="MCP 服务" compact />
      </section>
      {error ? <ErrorNotice message={error} /> : null}
      {editing ? (
        <section className="space-y-4 rounded-2xl border border-separator bg-surface p-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-semibold">
              {base ? `${base.display_name} · 版本 ${base.revision}` : '注册 MCP 服务'}
            </h2>
            <Button
              type="button"
              variant="glass"
              color="default"
              disabled={busy}
              onClick={clearEditor}
            >
              关闭
            </Button>
          </div>
          {conflict && base ? (
            <Button type="button" disabled={busy} onClick={() => open(base.id, true)}>
              读取最新版本并保留草稿
            </Button>
          ) : null}
          <form onSubmit={submit} className="space-y-3">
            <fieldset disabled={busy} className="space-y-3">
              <label className="block space-y-1 text-sm">
                服务标识
                <Input
                  required
                  readOnly={Boolean(base)}
                  value={draft.slug}
                  onChange={(event) => setDraft({ ...draft, slug: event.currentTarget.value })}
                />
                <span className="block text-xs text-muted-foreground">
                  注册后不可更改，用于精确工具名。
                </span>
              </label>
              <label className="block space-y-1 text-sm">
                显示名称
                <Input
                  required
                  value={draft.display_name}
                  onChange={(event) =>
                    setDraft({ ...draft, display_name: event.currentTarget.value })
                  }
                />
              </label>
              <label className="block space-y-1 text-sm">
                HTTPS 端点
                <Input
                  required
                  type="url"
                  value={draft.endpoint_url}
                  onChange={(event) =>
                    setDraft({ ...draft, endpoint_url: event.currentTarget.value })
                  }
                />
              </label>
              <label className="block space-y-1 text-sm">
                认证方式
                <select
                  className="block w-full rounded-lg border border-separator bg-background p-2"
                  value={draft.auth_kind}
                  onChange={(event) => {
                    setDraft({
                      ...draft,
                      auth_kind: event.currentTarget.value as McpServerAuthKind,
                    });
                    setCredential('');
                  }}
                >
                  <option value="none">无认证</option>
                  <option value="bearer">Bearer Token</option>
                  <option value="header">自定义请求头</option>
                </select>
              </label>
              {draft.auth_kind === 'header' ? (
                <label className="block space-y-1 text-sm">
                  请求头名称
                  <Input
                    required
                    value={draft.auth_header_name}
                    onChange={(event) =>
                      setDraft({ ...draft, auth_header_name: event.currentTarget.value })
                    }
                  />
                </label>
              ) : null}
              {base ? (
                <label className="block space-y-1 text-sm">
                  凭据操作（{base.has_credential ? '已配置' : '未配置'}）
                  <select
                    className="block w-full rounded-lg border border-separator bg-background p-2"
                    value={credentialAction}
                    onChange={(event) => {
                      setCredentialAction(event.currentTarget.value as CredentialAction);
                      setCredential('');
                    }}
                  >
                    <option value="keep">保留现有凭据</option>
                    <option value="replace">替换凭据</option>
                    <option value="clear">清除凭据</option>
                  </select>
                </label>
              ) : null}
              {base ? (
                <p className="text-xs text-muted-foreground">
                  修改端点或认证请求头时，必须重新提供凭据。取消认证时须显式选择清除凭据。
                </p>
              ) : null}
              {base ? (
                credentialAction === 'replace' ? (
                  <label className="block space-y-1 text-sm">
                    新凭据
                    <Input
                      required
                      type="password"
                      autoComplete="new-password"
                      value={credential}
                      onChange={(event) => setCredential(event.currentTarget.value)}
                    />
                  </label>
                ) : null
              ) : draft.auth_kind !== 'none' ? (
                <label className="block space-y-1 text-sm">
                  凭据
                  <Input
                    required
                    type="password"
                    autoComplete="new-password"
                    value={credential}
                    onChange={(event) => setCredential(event.currentTarget.value)}
                  />
                </label>
              ) : null}
              <Button type="submit" disabled={busy || conflict || (!base && atLimit)}>
                {base ? '保存配置' : '注册服务'}
              </Button>
            </fieldset>
          </form>
          {base ? (
            <div className="space-y-3 border-t border-separator pt-4">
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="glass"
                  color="default"
                  disabled={busy || conflict || base.status !== 'active'}
                  onClick={() => action('sync')}
                >
                  同步工具目录
                </Button>
                <Button
                  type="button"
                  variant="glass"
                  color="default"
                  disabled={busy || conflict || (base.status !== 'active' && atLimit)}
                  onClick={() => action(base.status === 'active' ? 'disable' : 'enable')}
                >
                  {base.status === 'active' ? '停用服务' : '启用服务'}
                </Button>
                <Button
                  type="button"
                  variant="glass"
                  color="default"
                  disabled={busy || conflict}
                  onClick={() => setConfirmDelete(true)}
                >
                  删除服务
                </Button>
              </div>
              {confirmDelete ? (
                <div className="space-y-2" role="alert">
                  <p>删除后，原有 Bot 绑定将失效，需要显式移除。确认删除此服务？</p>
                  <Button type="button" disabled={busy} onClick={() => action('delete')}>
                    确认删除
                  </Button>
                  <Button
                    type="button"
                    variant="glass"
                    color="default"
                    onClick={() => setConfirmDelete(false)}
                  >
                    取消
                  </Button>
                </div>
              ) : null}
              <p className="text-xs text-muted-foreground">
                {base.last_synced_at ? `最近同步：${base.last_synced_at}` : '尚未同步'}
                {base.last_sync_error_code ? ' · 最近同步失败' : ''}
                {base.latest_snapshot && !currentMcpSnapshot(base)
                  ? ' · 目录已失效，请重新同步'
                  : ''}
              </p>
              {base.latest_snapshot?.tools.map((tool) => (
                <div
                  key={tool.original_name}
                  className="rounded-xl border border-separator p-3 text-sm [overflow-wrap:anywhere]"
                >
                  <p className="font-medium">
                    {tool.original_name} ·{' '}
                    {tool.selectable && currentMcpSnapshot(base) ? '可选' : '不可选'}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {tool.model_name ?? '无模型工具名'} · {tool.unselectable_reasons.join(', ')}
                  </p>
                  <p className="whitespace-pre-wrap">{tool.description}</p>
                </div>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
