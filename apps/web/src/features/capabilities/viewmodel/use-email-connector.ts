'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  emailConnectorApi,
  emailConnectorError,
  type EmailConnectionView,
  type EmailDiscoveredFolder,
  type EmailTlsMode,
} from '../model/email-connector';

export type EmailPendingAction = null | 'load' | 'probe' | 'save' | 'update' | 'disconnect';

export interface EmailCreateFormState {
  label: string;
  emailAddress: string;
  imapHost: string;
  imapPort: number;
  tlsMode: EmailTlsMode;
  password: string;
  lookbackDays: number;
  maxMessagesPerRead: number;
}

export interface EmailEditFormState {
  id: string;
  revision: string;
  label: string;
  emailAddress: string;
  imapHost: string;
  imapPort: number;
  tlsMode: EmailTlsMode;
  credentialAction: 'keep' | 'replace';
  password: string;
  selectedFolders: string[];
  discoveredFolders: EmailDiscoveredFolder[];
  lookbackDays: number;
  maxMessagesPerRead: number;
}

const DEFAULT_CREATE: EmailCreateFormState = {
  label: '',
  emailAddress: '',
  imapHost: 'imap.qq.com',
  imapPort: 993,
  tlsMode: 'imaps',
  password: '',
  lookbackDays: 7,
  maxMessagesPerRead: 20,
};

export function useEmailConnector() {
  const [ownerId, setOwnerId] = useState<string | null>(null);
  const [items, setItems] = useState<EmailConnectionView[] | null>(null);
  const [pending, setPending] = useState<EmailPendingAction>('load');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Create workflow state
  const [createForm, setCreateForm] = useState<EmailCreateFormState>(DEFAULT_CREATE);
  const [probedFolders, setProbedFolders] = useState<EmailDiscoveredFolder[] | null>(null);
  const [selectedCreateFolders, setSelectedCreateFolders] = useState<string[]>([]);
  const [addingAnother, setAddingAnother] = useState(false);

  // Edit & disconnect state
  const [editing, setEditing] = useState<EmailEditFormState | null>(null);
  const [confirmDisconnectId, setConfirmDisconnectId] = useState<string | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setPending('load');
    setError(null);
    try {
      const data = await emailConnectorApi.list(signal);
      setOwnerId(data.ownerId);
      setItems(data.items);
    } catch (err) {
      if (signal?.aborted) return;
      setError(emailConnectorError(err, '暂时无法查看个人邮箱连接状态。'));
    } finally {
      if (!signal?.aborted) setPending(null);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const updateCreateField = useCallback(
    <K extends keyof EmailCreateFormState>(key: K, value: EmailCreateFormState[K]) => {
      setError(null);
      setNotice(null);
      setCreateForm((prev) => ({ ...prev, [key]: value }));
      if (
        key === 'emailAddress' ||
        key === 'imapHost' ||
        key === 'imapPort' ||
        key === 'tlsMode' ||
        key === 'password'
      ) {
        setProbedFolders(null);
        setSelectedCreateFolders([]);
      }
    },
    [],
  );

  const applyPreset = useCallback(
    (preset: { imapHost: string; imapPort: number; tlsMode: EmailTlsMode }) => {
      setError(null);
      setNotice(null);
      setCreateForm((prev) => ({
        ...prev,
        imapHost: preset.imapHost,
        imapPort: preset.imapPort,
        tlsMode: preset.tlsMode,
      }));
      setProbedFolders(null);
      setSelectedCreateFolders([]);
    },
    [],
  );

  const probeNew = useCallback(async () => {
    if (!ownerId) return;
    setPending('probe');
    setError(null);
    setNotice(null);
    try {
      const csrf = await emailConnectorApi.csrfForOwner(ownerId);
      const { folders } = await emailConnectorApi.probeCredentials(
        {
          emailAddress: createForm.emailAddress,
          imapHost: createForm.imapHost,
          imapPort: createForm.imapPort,
          tlsMode: createForm.tlsMode,
          password: createForm.password,
        },
        csrf,
      );
      setProbedFolders(folders);
      const selectable = folders.filter((f) => f.selectable);
      const defaultInbox = selectable.find((f) => f.name.toUpperCase() === 'INBOX');
      setSelectedCreateFolders(
        defaultInbox ? [defaultInbox.name] : selectable[0] ? [selectable[0].name] : [],
      );
      setNotice(
        `连接探测成功，已发现 ${selectable.length} 个可只读打开的文件夹。请确认允许读取的范围。`,
      );
    } catch (err) {
      setProbedFolders(null);
      setSelectedCreateFolders([]);
      setError(emailConnectorError(err, '连接探测失败，请检查配置后重试。'));
    } finally {
      setPending(null);
    }
  }, [ownerId, createForm]);

  const toggleCreateFolder = useCallback((folderName: string) => {
    setSelectedCreateFolders((prev) =>
      prev.includes(folderName)
        ? prev.filter((name) => name !== folderName)
        : [...prev, folderName],
    );
  }, []);

  const saveNew = useCallback(async () => {
    if (!ownerId || !probedFolders) return;
    if (!selectedCreateFolders.length) {
      setError('请至少勾选一个允许读取的文件夹。');
      return;
    }
    setPending('save');
    setError(null);
    setNotice(null);
    try {
      const csrf = await emailConnectorApi.csrfForOwner(ownerId);
      const folderMap = new Map(probedFolders.map((f) => [f.name, f.displayName]));
      const created = await emailConnectorApi.create(
        {
          label: createForm.label.trim() || undefined,
          emailAddress: createForm.emailAddress,
          imapHost: createForm.imapHost,
          imapPort: createForm.imapPort,
          tlsMode: createForm.tlsMode,
          password: createForm.password,
          folders: selectedCreateFolders.map((name) => ({
            name,
            displayName: folderMap.get(name) ?? name,
          })),
          lookbackDays: createForm.lookbackDays,
          maxMessagesPerRead: createForm.maxMessagesPerRead,
        },
        csrf,
      );
      setItems((prev) => [...(prev ?? []), created]);
      setCreateForm(DEFAULT_CREATE);
      setProbedFolders(null);
      setSelectedCreateFolders([]);
      setAddingAnother(false);
      setNotice('个人邮箱只读连接与文件夹范围已保存。');
    } catch (err) {
      setError(emailConnectorError(err, '保存个人邮箱连接失败。'));
    } finally {
      setPending(null);
    }
  }, [ownerId, probedFolders, selectedCreateFolders, createForm]);

  const startEdit = useCallback((conn: EmailConnectionView) => {
    setError(null);
    setNotice(null);
    setConfirmDisconnectId(null);
    setEditing({
      id: conn.id,
      revision: conn.revision,
      label: conn.label,
      emailAddress: conn.emailAddress,
      imapHost: conn.imapHost,
      imapPort: conn.imapPort,
      tlsMode: conn.tlsMode,
      credentialAction: 'keep',
      password: '',
      selectedFolders: conn.folders.map((f) => f.name),
      discoveredFolders: conn.folders.map((f) => ({
        name: f.name,
        displayName: f.displayName,
        delimiter: null,
        selectable: true,
      })),
      lookbackDays: conn.lookbackDays,
      maxMessagesPerRead: conn.maxMessagesPerRead,
    });
  }, []);

  const refreshEditFolders = useCallback(async () => {
    if (!ownerId || !editing) return;
    setPending('probe');
    setError(null);
    setNotice(null);
    try {
      const csrf = await emailConnectorApi.csrfForOwner(ownerId);
      const { folders } =
        editing.credentialAction === 'replace' && editing.password
          ? await emailConnectorApi.probeCredentials(
              {
                emailAddress: editing.emailAddress,
                imapHost: editing.imapHost,
                imapPort: editing.imapPort,
                tlsMode: editing.tlsMode,
                password: editing.password,
              },
              csrf,
            )
          : await emailConnectorApi.probeSaved(editing.id, editing.revision, csrf);
      setEditing((prev) => (prev ? { ...prev, discoveredFolders: folders } : prev));
      setNotice('已刷新邮箱文件夹列表。');
    } catch (err) {
      setError(emailConnectorError(err, '刷新文件夹列表失败。'));
    } finally {
      setPending(null);
    }
  }, [ownerId, editing]);

  const saveEdit = useCallback(async () => {
    if (!ownerId || !editing) return;
    if (!editing.selectedFolders.length) {
      setError('请至少保留一个允许读取的文件夹；如需彻底停止访问，请点击“断开连接”。');
      return;
    }
    const original = items?.find((item) => item.id === editing.id);
    if (!original) return;
    const targetChanged =
      editing.emailAddress.trim().toLowerCase() !== original.emailAddress.toLowerCase() ||
      editing.imapHost.trim().toLowerCase() !== original.imapHost.toLowerCase() ||
      editing.imapPort !== original.imapPort ||
      editing.tlsMode !== original.tlsMode;
    if (targetChanged && editing.credentialAction !== 'replace') {
      setError('修改邮箱地址、IMAP 主机、端口或加密模式时，必须选择“替换为新授权码”并填写新凭据。');
      return;
    }
    setPending('update');
    setError(null);
    setNotice(null);
    try {
      const csrf = await emailConnectorApi.csrfForOwner(ownerId);
      const nameToDisplay = new Map(editing.discoveredFolders.map((f) => [f.name, f.displayName]));
      const updated = await emailConnectorApi.update(
        editing.id,
        {
          revision: editing.revision,
          label: editing.label.trim(),
          emailAddress: editing.emailAddress,
          imapHost: editing.imapHost,
          imapPort: editing.imapPort,
          tlsMode: editing.tlsMode,
          credential:
            editing.credentialAction === 'replace'
              ? { action: 'replace', password: editing.password }
              : { action: 'keep' },
          folders: editing.selectedFolders.map((name) => ({
            name,
            displayName: nameToDisplay.get(name) ?? name,
          })),
          lookbackDays: editing.lookbackDays,
          maxMessagesPerRead: editing.maxMessagesPerRead,
        },
        csrf,
      );
      setItems((prev) => (prev ?? []).map((item) => (item.id === updated.id ? updated : item)));
      setEditing(null);
      setNotice('个人邮箱只读范围与设置已更新。');
    } catch (err) {
      setError(emailConnectorError(err, '更新个人邮箱设置失败。'));
    } finally {
      setPending(null);
    }
  }, [ownerId, editing, items]);

  const disconnect = useCallback(
    async (conn: EmailConnectionView) => {
      if (!ownerId) return;
      setPending('disconnect');
      setError(null);
      setNotice(null);
      try {
        const csrf = await emailConnectorApi.csrfForOwner(ownerId);
        await emailConnectorApi.disconnect(conn.id, conn.revision, csrf);
        setItems((prev) => (prev ?? []).filter((item) => item.id !== conn.id));
        setConfirmDisconnectId(null);
        if (editing?.id === conn.id) setEditing(null);
        setNotice('已断开该个人邮箱连接并撤销授权。相关常事与历史草稿已停止访问。');
      } catch (err) {
        setError(emailConnectorError(err, '断开个人邮箱连接失败。'));
      } finally {
        setPending(null);
      }
    },
    [ownerId, editing],
  );

  return {
    items,
    pending,
    error,
    notice,
    createForm,
    probedFolders,
    selectedCreateFolders,
    addingAnother,
    setAddingAnother,
    editing,
    setEditing,
    confirmDisconnectId,
    setConfirmDisconnectId,
    load,
    updateCreateField,
    applyPreset,
    probeNew,
    toggleCreateFolder,
    saveNew,
    startEdit,
    refreshEditFolders,
    saveEdit,
    disconnect,
  };
}
