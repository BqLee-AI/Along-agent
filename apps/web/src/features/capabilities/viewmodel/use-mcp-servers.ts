'use client';

import { useState } from 'react';
import type { McpServerAuthKind, McpServerView } from '@along/contracts';
import { readEntitlements } from '@/features/billing/model/billing';
import { queryKeys, useAppQuery } from '@/shared/http/query-client';
import { useAsyncAction } from '@/shared/http/use-action';
import { useHistoryPage } from '@/shared/http/use-page';
import {
  actOnMcpServer,
  currentMcpSnapshot,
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
  const { data: entitlements = null } = useAppQuery({
    queryKey: queryKeys.entitlements,
    queryFn: ({ signal }) => readEntitlements(signal),
    staleTime: 60_000,
  });

  const action = useAsyncAction({ formatError: mcpErrorMessage });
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
  const tools = base?.latest_snapshot?.tools ?? [];
  const snapshotCurrent = base ? Boolean(currentMcpSnapshot(base)) : false;
  const selectableCount = tools.filter((t) => t.selectable && snapshotCurrent).length;

  const resetEditor = () => {
    setCredential('');
    setCredentialAction('keep');
    setConfirmDelete(false);
    action.clearStatus();
    setBase(null);
    setDraft(BLANK_DRAFT);
    setDetailTab('tools');
  };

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

  const toggleServerStatus = (server: McpServerView, nextActive: boolean) => {
    if (action.busy || rowBusyId) return;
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
      } finally {
        setRowBusyId(null);
      }
    });
  };

  const submitDraft = () => {
    if (action.conflict || action.busy) return;
    void action.run(async (signal) => {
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
      action.setNotice(isCreate ? '服务已添加，现在可以同步工具目录。' : '配置已保存。');
      void list.read(true);
    });
  };

  const runServerAction = (kind: 'sync' | 'enable' | 'disable' | 'delete') => {
    if (!base || action.conflict) return;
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
    });
  };

  return {
    list,
    quota,
    activeCount,
    atLimit,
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
    rowBusyId,
    conflict: action.conflict,
    error: action.error,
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
      resetEditor();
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
    refreshList: () => void list.read(true),
  };
}
