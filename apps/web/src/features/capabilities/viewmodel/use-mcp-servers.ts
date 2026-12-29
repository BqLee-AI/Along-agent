'use client';

import { useCallback, useEffect, useState } from 'react';
import type { McpServerAuthKind, McpServerView } from '@along/contracts';
import { useEntitlements } from '@/features/billing/viewmodel/use-entitlements';
import { useAppOwnerId } from '@/shared/http/query-client';
import { useAsyncAction } from '@/shared/http/use-action';
import { useHistoryPage } from '@/shared/http/use-page';
import {
  actOnMcpServer,
  currentMcpSnapshot,
  McpDraftSessionChanged,
  mcpErrorMessage,
  readMcpServer,
  readMcpServers,
  registerMcpServer,
  updateMcpServer,
} from '../model/remote-mcp';

export type CredentialAction = 'keep' | 'replace' | 'clear';
export type DetailTab = 'tools' | 'config';

export interface McpServerDraft {
  slug: string;
  display_name: string;
  endpoint_url: string;
  auth_kind: McpServerAuthKind;
  auth_header_name: string;
}

const BLANK_DRAFT: McpServerDraft = {
  slug: '',
  display_name: '',
  endpoint_url: '',
  auth_kind: 'none',
  auth_header_name: '',
};

export function useMcpServers() {
  const list = useHistoryPage('mcp-servers', readMcpServers);
  const {
    data: entitlements,
    failed: quotaFailed,
    sessionChanged: quotaSessionChanged,
    recheck,
    refresh,
  } = useEntitlements();
  const ownerId = useAppOwnerId();
  const [createOwnerId, setCreateOwnerId] = useState<string | null>(null);
  const [writeSessionChanged, setWriteSessionChanged] = useState(false);
  const sessionChanged = writeSessionChanged || quotaSessionChanged;

  const action = useAsyncAction({
    formatError: mcpErrorMessage,
    onError(error) {
      if (!(error instanceof McpDraftSessionChanged)) return;
      setDialogOpen(false);
      resetEditor(false);
      setWriteSessionChanged(true);
    },
  });
  const [base, setBase] = useState<McpServerView | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [detailTab, setDetailTab] = useState<DetailTab>('tools');
  const [draft, setDraft] = useState<McpServerDraft>(BLANK_DRAFT);
  const [credentialAction, setCredentialAction] = useState<CredentialAction>('keep');
  // Credentials are write-only, ephemeral and never sourced from a response, URL or storage.
  const [credential, setCredential] = useState('');
  const [rowBusyId, setRowBusyId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const quota = entitlements?.limits.maxMcpServers;
  const activeCount = list.state.items.filter((item) => item.status === 'active').length;
  const atLimit = typeof quota === 'number' && activeCount >= quota;
  const canEnable = quota !== undefined && !atLimit;
  const canOpenCreate = Boolean(ownerId && !sessionChanged && canEnable);
  const tools = base?.latest_snapshot?.tools ?? [];
  const snapshotCurrent = base ? Boolean(currentMcpSnapshot(base)) : false;
  const selectableCount = tools.filter((t) => t.selectable && snapshotCurrent).length;

  const { abort, clearStatus } = action;
  const resetEditor = useCallback(
    (clear = true) => {
      setCredential('');
      setCreateOwnerId(null);
      setCredentialAction('keep');
      setConfirmDelete(false);
      if (clear) clearStatus();
      setBase(null);
      setDraft(BLANK_DRAFT);
      setDetailTab('tools');
    },
    [clearStatus],
  );

  useEffect(() => {
    if (!quotaSessionChanged) return;
    abort();
    setDialogOpen(false);
    resetEditor();
  }, [abort, quotaSessionChanged, resetEditor]);

  const applyServer = (server: McpServerView, preserveDraft: boolean) => {
    setBase(server);
    action.setConflict(false);
    if (preserveDraft) return;
    setDraft({
      slug: server.slug,
      display_name: server.display_name,
      endpoint_url: server.endpoint_url,
      auth_kind: server.auth_kind,
      auth_header_name: server.auth_header_name ?? '',
    });
    setCredential('');
    setCredentialAction('keep');
  };

  const openDetail = (server: McpServerView, preserveDraft = false) => {
    if (sessionChanged) return;
    if (!preserveDraft) {
      applyServer(server, false);
      setDetailTab('tools');
    }
    setDialogOpen(true);
    void action.run(async (signal) => {
      const latest = await readMcpServer(server.id, signal);
      if (!signal.aborted) applyServer(latest, preserveDraft);
    });
  };

  const refreshUsage = () => {
    void refresh().catch(() => {
      // The shared query retains its read error; the server write succeeded.
    });
  };

  const toggleServerStatus = (server: McpServerView, nextActive: boolean) => {
    if (sessionChanged || action.busy || rowBusyId || (nextActive && !canEnable)) return;
    setRowBusyId(server.id);
    void action.run(async (signal) => {
      try {
        const updated = await actOnMcpServer(server, nextActive ? 'enable' : 'disable', signal);
        if (signal.aborted) return;
        if (updated && base?.id === updated.id) applyServer(updated, false);
        action.setNotice(
          nextActive ? `已启用「${server.display_name}」。` : `已停用「${server.display_name}」。`,
        );
        void list.read(true);
        refreshUsage();
      } finally {
        setRowBusyId(null);
      }
    });
  };

  const submitDraft = () => {
    const target = base ?? createOwnerId;
    if (sessionChanged || action.conflict || action.busy || !target) return;
    if (typeof target === 'string' && !canOpenCreate) return;
    void action.run(async (signal) => {
      const common = {
        display_name: draft.display_name,
        endpoint_url: draft.endpoint_url,
        auth_kind: draft.auth_kind,
        auth_header_name: draft.auth_kind === 'header' ? draft.auth_header_name : null,
      };
      const isCreate = typeof target === 'string';
      const server = isCreate
        ? await registerMcpServer(
            { ...common, slug: draft.slug, ...(draft.auth_kind !== 'none' ? { credential } : {}) },
            target,
            signal,
          )
        : await updateMcpServer(
            target.id,
            {
              ...common,
              expected_revision: target.revision,
              credential:
                credentialAction === 'replace'
                  ? { action: 'replace', value: credential }
                  : { action: credentialAction },
            },
            signal,
          );
      if (signal.aborted) return;
      applyServer(server, false);
      if (isCreate) {
        setCreateOwnerId(null);
        setDetailTab('tools');
        refreshUsage();
      }
      action.setNotice(isCreate ? '服务已添加，现在可以同步工具目录。' : '配置已保存。');
      void list.read(true);
    });
  };

  const runServerAction = (kind: 'sync' | 'enable' | 'disable' | 'delete') => {
    if (sessionChanged || !base || action.conflict || (kind === 'enable' && !canEnable)) return;
    const name = base.display_name;
    void action.run(async (signal) => {
      const server = await actOnMcpServer(base, kind, signal);
      if (signal.aborted) return;
      if (server) {
        applyServer(server, false);
        action.setNotice(
          kind === 'sync'
            ? '工具目录已同步。'
            : kind === 'enable'
              ? `已启用「${name}」。`
              : `已停用「${name}」。`,
        );
      } else {
        setDialogOpen(false);
        resetEditor();
        action.setNotice(`已删除「${name}」。`);
      }
      setConfirmDelete(false);
      void list.read(true);
      if (kind !== 'sync') refreshUsage();
    });
  };

  return {
    list,
    quota,
    activeCount,
    atLimit,
    quotaFailed,
    canEnable,
    base,
    tools,
    snapshotCurrent,
    selectableCount,
    dialogOpen,
    detailTab,
    setDetailTab,
    draft,
    credentialAction,
    credential,
    setCredential,
    busy: action.busy,
    sessionChanged,
    canOpenCreate,
    rowBusyId,
    conflict: action.conflict,
    error: quotaSessionChanged ? '登录会话已更改，请刷新页面后管理 MCP 服务。' : action.error,
    notice: action.notice,
    confirmDelete,
    setConfirmDelete,
    openDetail,
    toggleServerStatus,
    submitDraft,
    runServerAction,
    closeDialog: () => {
      action.abort();
      setDialogOpen(false);
      resetEditor();
    },
    openCreateDialog: () => {
      if (!ownerId || !canOpenCreate) return;
      resetEditor();
      setCreateOwnerId(ownerId);
      setDetailTab('config');
      setDialogOpen(true);
    },
    patchDraft: (patch: Partial<McpServerDraft>) => setDraft((prev) => ({ ...prev, ...patch })),
    changeAuthKind: (next: string | null) => {
      if (!next) return;
      setDraft((p) => ({ ...p, auth_kind: next as McpServerAuthKind }));
      setCredential('');
    },
    changeCredentialAction: (next: string | null) => {
      if (!next) return;
      setCredentialAction(next as CredentialAction);
      setCredential('');
    },
    refreshList: () => {
      if (sessionChanged) return;
      void list.read(true);
      recheck();
    },
  };
}
