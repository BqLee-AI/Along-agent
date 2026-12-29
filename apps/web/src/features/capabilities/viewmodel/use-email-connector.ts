'use client';

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import {
  emailConnectorApi,
  emailConnectorError,
  isEmailSessionChanged,
  type EmailConnectionView,
  type EmailDiscoveredFolder,
  type EmailProviderPresetId,
  type EmailTlsMode,
} from '../model/email-connector';

export type EmailPendingAction =
  | null
  | 'load'
  | 'probe'
  | 'save'
  | 'update'
  | 'disableRead'
  | 'revokeWrite'
  | 'disconnect';

export interface EmailCreateFormState {
  presetId: EmailProviderPresetId;
  label: string;
  emailAddress: string;
  imapHost: string;
  imapPort: number;
  tlsMode: EmailTlsMode;
  password: string;
  lookbackDays: number;
  maxMessagesPerRead: number;
}

export interface EditFolderOption extends EmailDiscoveredFolder {
  unavailable?: boolean;
}

export interface EmailEditFormState extends Omit<EmailCreateFormState, 'presetId'> {
  id: string;
  revision: string;
  credentialAction: 'keep' | 'replace';
  selectedFolders: string[];
  discoveredFolders: EditFolderOption[];
}

const DEFAULT_CREATE: EmailCreateFormState = {
  presetId: 'qq',
  label: '',
  emailAddress: '',
  imapHost: 'imap.qq.com',
  imapPort: 993,
  tlsMode: 'imaps',
  password: '',
  lookbackDays: 7,
  maxMessagesPerRead: 20,
};

function normalizeEmailIdentity(raw: string): string {
  const trimmed = raw.trim();
  const at = trimmed.lastIndexOf('@');
  if (at <= 0 || at === trimmed.length - 1) return trimmed;
  return `${trimmed.slice(0, at)}@${trimmed.slice(at + 1).toLowerCase()}`;
}

function imapCreds(
  form: Pick<
    EmailCreateFormState,
    'emailAddress' | 'imapHost' | 'imapPort' | 'tlsMode' | 'password'
  >,
) {
  return {
    emailAddress: form.emailAddress,
    imapHost: form.imapHost,
    imapPort: form.imapPort,
    tlsMode: form.tlsMode,
    password: form.password,
  };
}

export function useEmailConnector() {
  const [ownerId, setOwnerId] = useState<string | null>(null);
  const [items, setItems] = useState<EmailConnectionView[] | null>(null);
  const [pending, setPending] = useState<EmailPendingAction>('load');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [createForm, setCreateForm] = useState<EmailCreateFormState>(DEFAULT_CREATE);
  const [probedFolders, setProbedFolders] = useState<EmailDiscoveredFolder[] | null>(null);
  const [selectedCreateFolders, setSelectedCreateFolders] = useState<string[]>([]);
  const [addingAnother, setAddingAnother] = useState(false);

  const [editing, setEditing] = useState<EmailEditFormState | null>(null);
  const [confirmDisableReadId, setConfirmDisableReadId] = useState<string | null>(null);
  const [confirmRevokeWriteId, setConfirmRevokeWriteId] = useState<string | null>(null);
  const [confirmDisconnectId, setConfirmDisconnectId] = useState<string | null>(null);

  const probeAbortRef = useRef<AbortController | null>(null);
  const savePreflightAbortRef = useRef<AbortController | null>(null);
  const [sessionResetSeq, setSessionResetSeq] = useState(0);

  const abortRef = useCallback(
    (ref: RefObject<AbortController | null>, action: EmailPendingAction) => {
      if (!ref.current) return;
      ref.current.abort();
      ref.current = null;
      // Release pending lock immediately so pagehide/cancel/reset cannot leave the UI stuck.
      setPending((prev) => (prev === action ? null : prev));
    },
    [],
  );

  const abortActiveProbe = useCallback(() => abortRef(probeAbortRef, 'probe'), [abortRef]);
  const abortSavePreflight = useCallback(() => abortRef(savePreflightAbortRef, 'save'), [abortRef]);
  const clearProbed = useCallback(() => {
    setProbedFolders(null);
    setSelectedCreateFolders([]);
  }, []);
  const clearStatus = useCallback(() => {
    setError(null);
    setNotice(null);
  }, []);

  /** Clear all in-memory secret inputs & cancel any in-flight probe or unsubmitted save preflight. */
  const clearSecrets = useCallback(() => {
    abortActiveProbe();
    abortSavePreflight();
    setCreateForm((prev) => ({ ...prev, password: '' }));
    clearProbed();
    setEditing((prev) => (prev ? { ...prev, password: '' } : prev));
  }, [abortActiveProbe, abortSavePreflight, clearProbed]);

  const handleSessionResetIfNeeded = useCallback(
    (err: unknown) => {
      if (!isEmailSessionChanged(err)) return;
      abortActiveProbe();
      abortSavePreflight();
      setOwnerId(null);
      setItems(null);
      setCreateForm(DEFAULT_CREATE);
      clearProbed();
      setEditing(null);
      setConfirmDisconnectId(null);
      setSessionResetSeq((seq) => seq + 1);
    },
    [abortActiveProbe, abortSavePreflight, clearProbed],
  );

  const runPending = useCallback(
    async <T>(
      action: Exclude<EmailPendingAction, null>,
      fallbackError: string,
      work: () => Promise<T>,
      options?: { keepNotice?: boolean; signal?: AbortSignal },
    ): Promise<T | undefined> => {
      setPending(action);
      setError(null);
      if (!options?.keepNotice) setNotice(null);
      try {
        return await work();
      } catch (err) {
        if (options?.signal?.aborted) return undefined;
        handleSessionResetIfNeeded(err);
        setError(emailConnectorError(err, fallbackError));
        return undefined;
      } finally {
        if (!options?.signal?.aborted) setPending(null);
      }
    },
    [handleSessionResetIfNeeded],
  );

  const runOwnerAction = useCallback(
    async (
      action: Exclude<EmailPendingAction, null>,
      fallbackError: string,
      work: (csrf: string) => Promise<void>,
    ) => {
      if (!ownerId) return;
      await runPending(action, fallbackError, async () => {
        await work(await emailConnectorApi.csrfForOwner(ownerId));
      });
    },
    [ownerId, runPending],
  );

  const runProbe = useCallback(
    async (
      fallbackError: string,
      work: (csrf: string, signal: AbortSignal) => Promise<void>,
      onError?: () => void,
    ) => {
      if (!ownerId) return false;
      abortActiveProbe();
      const controller = new AbortController();
      probeAbortRef.current = controller;
      setPending('probe');
      setError(null);
      setNotice(null);
      try {
        const csrf = await emailConnectorApi.csrfForOwner(ownerId, controller.signal);
        await work(csrf, controller.signal);
        return !controller.signal.aborted;
      } catch (err) {
        if (controller.signal.aborted) return false;
        handleSessionResetIfNeeded(err);
        onError?.();
        setError(emailConnectorError(err, fallbackError));
        return false;
      } finally {
        if (probeAbortRef.current === controller) {
          probeAbortRef.current = null;
          setPending((prev) => (prev === 'probe' ? null : prev));
        }
      }
    },
    [ownerId, abortActiveProbe, handleSessionResetIfNeeded],
  );

  const load = useCallback(
    async (signal?: AbortSignal) => {
      await runPending(
        'load',
        '暂时无法查看个人邮箱连接状态。',
        async () => {
          const data = await emailConnectorApi.list(signal);
          setOwnerId(data.ownerId);
          setItems(data.items);
        },
        { keepNotice: true, signal },
      );
    },
    [runPending],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => {
      controller.abort();
      abortActiveProbe();
      abortSavePreflight();
    };
  }, [load, abortActiveProbe, abortSavePreflight]);

  const updateCreateField = useCallback(
    <K extends keyof EmailCreateFormState>(key: K, value: EmailCreateFormState[K]) => {
      clearStatus();
      const isTargetChange = key === 'imapHost' || key === 'imapPort' || key === 'tlsMode';
      if (key === 'emailAddress' || key === 'password' || isTargetChange) {
        abortActiveProbe();
        clearProbed();
      }
      setCreateForm((prev) => {
        const next: EmailCreateFormState = {
          ...prev,
          [key]: value,
          ...(isTargetChange ? { password: '' } : {}),
        };
        // Auto-match 163/126 host only while password is empty so no typed secret can be redirected.
        if (key === 'emailAddress' && prev.presetId === '163' && !prev.password) {
          const lower = String(value).trim().toLowerCase();
          if (lower.endsWith('@126.com') && prev.imapHost === 'imap.163.com')
            next.imapHost = 'imap.126.com';
          else if (lower.endsWith('@163.com') && prev.imapHost === 'imap.126.com')
            next.imapHost = 'imap.163.com';
        }
        return next;
      });
    },
    [abortActiveProbe, clearProbed, clearStatus],
  );

  const applyPreset = useCallback(
    ({
      id,
      imapHost,
      imapPort,
      tlsMode,
    }: {
      id?: EmailProviderPresetId;
      imapHost: string;
      imapPort: number;
      tlsMode: EmailTlsMode;
    }) => {
      abortActiveProbe();
      clearStatus();
      setCreateForm((prev) => ({
        ...prev,
        presetId: id ?? prev.presetId,
        imapHost,
        imapPort,
        tlsMode,
        password: '',
      }));
      clearProbed();
    },
    [abortActiveProbe, clearProbed, clearStatus],
  );

  const resetCreateFlow = useCallback(
    (preset?: {
      id: EmailProviderPresetId;
      imapHost: string;
      imapPort: number;
      tlsMode: EmailTlsMode;
    }) => {
      abortActiveProbe();
      abortSavePreflight();
      setCreateForm(
        preset
          ? {
              ...DEFAULT_CREATE,
              presetId: preset.id,
              imapHost: preset.imapHost,
              imapPort: preset.imapPort,
              tlsMode: preset.tlsMode,
            }
          : DEFAULT_CREATE,
      );
      clearProbed();
      clearStatus();
    },
    [abortActiveProbe, abortSavePreflight, clearProbed, clearStatus],
  );

  const cancelAddAnother = useCallback(() => {
    resetCreateFlow();
    setAddingAnother(false);
  }, [resetCreateFlow]);

  const probeNew = useCallback(async (): Promise<boolean> => {
    if (!ownerId) {
      setError('当前未获取账号状态，请先刷新邮箱连接状态后再试。');
      return false;
    }
    return runProbe(
      '连接验证失败，请检查邮箱地址与授权码后重试。',
      async (csrf, signal) => {
        const { folders } = await emailConnectorApi.probeCredentials(
          imapCreds(createForm),
          csrf,
          signal,
        );
        if (signal.aborted) return;
        setProbedFolders(folders);
        const selectable = folders.filter((f) => f.selectable);
        const defaultInbox = selectable.find((f) => f.name.toUpperCase() === 'INBOX');
        setSelectedCreateFolders(
          defaultInbox ? [defaultInbox.name] : selectable[0] ? [selectable[0].name] : [],
        );
        setNotice(`验证成功，已发现 ${selectable.length} 个可只读打开的文件夹。请确认读取范围。`);
      },
      clearProbed,
    );
  }, [ownerId, createForm, runProbe, clearProbed]);

  const toggleCreateFolder = useCallback((folderName: string) => {
    setSelectedCreateFolders((prev) =>
      prev.includes(folderName)
        ? prev.filter((name) => name !== folderName)
        : [...prev, folderName],
    );
  }, []);

  const saveNew = useCallback(async (): Promise<EmailConnectionView | null> => {
    if (!ownerId || !probedFolders) {
      setError('请先完成邮箱验证后再保存只读范围。');
      return null;
    }
    if (!selectedCreateFolders.length) {
      setError('请至少勾选一个允许读取的文件夹。');
      return null;
    }
    abortSavePreflight();
    const preflight = new AbortController();
    savePreflightAbortRef.current = preflight;
    setPending('save');
    setError(null);
    setNotice(null);
    const snapshot = { ...createForm };
    const folderMap = new Map(probedFolders.map((f) => [f.name, f.displayName]));
    const selected = [...selectedCreateFolders];
    try {
      const csrf = await emailConnectorApi.csrfForOwner(ownerId, preflight.signal);
      if (preflight.signal.aborted) return null;
      // Detach preflight abort before dispatching the persistent create POST.
      if (savePreflightAbortRef.current === preflight) savePreflightAbortRef.current = null;
      const created = await emailConnectorApi.create(
        {
          label: snapshot.label.trim() || undefined,
          ...imapCreds(snapshot),
          folders: selected.map((name) => ({ name, displayName: folderMap.get(name) ?? name })),
          lookbackDays: snapshot.lookbackDays,
          maxMessagesPerRead: snapshot.maxMessagesPerRead,
        },
        csrf,
      );
      setItems((prev) => [...(prev ?? []), created]);
      setCreateForm(DEFAULT_CREATE);
      clearProbed();
      setAddingAnother(false);
      setNotice('个人邮箱只读连接与文件夹范围已保存。');
      return created;
    } catch (err) {
      if (preflight.signal.aborted) return null;
      handleSessionResetIfNeeded(err);
      setError(emailConnectorError(err, '保存个人邮箱连接失败。'));
      return null;
    } finally {
      if (savePreflightAbortRef.current === preflight) savePreflightAbortRef.current = null;
      setPending((prev) => (prev === 'save' ? null : prev));
    }
  }, [
    ownerId,
    probedFolders,
    selectedCreateFolders,
    createForm,
    abortSavePreflight,
    clearProbed,
    handleSessionResetIfNeeded,
  ]);

  const startEdit = useCallback(
    (conn: EmailConnectionView) => {
      abortActiveProbe();
      clearStatus();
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
    },
    [abortActiveProbe, clearStatus],
  );

  const cancelEdit = useCallback(() => {
    abortActiveProbe();
    setEditing(null);
    clearStatus();
  }, [abortActiveProbe, clearStatus]);

  const updateEditTargetField = useCallback(
    (
      patch: Partial<
        Pick<EmailEditFormState, 'emailAddress' | 'imapHost' | 'imapPort' | 'tlsMode'>
      >,
    ) => {
      abortActiveProbe();
      setError(null);
      setEditing((prev) => (prev ? { ...prev, ...patch, password: '' } : prev));
    },
    [abortActiveProbe],
  );

  const refreshEditFolders = useCallback(async () => {
    if (!editing) return;
    await runProbe('刷新文件夹列表失败。', async (csrf, signal) => {
      const { folders } =
        editing.credentialAction === 'replace' && editing.password
          ? await emailConnectorApi.probeCredentials(imapCreds(editing), csrf, signal)
          : await emailConnectorApi.probeSaved(editing.id, editing.revision, csrf, signal);
      if (signal.aborted) return;
      // Retain previously selected folders that disappeared remotely so they can be unchecked.
      setEditing((prev) => {
        if (!prev) return prev;
        const remoteSelectable = new Set(folders.filter((f) => f.selectable).map((f) => f.name));
        const prevDisplay = new Map(prev.discoveredFolders.map((f) => [f.name, f.displayName]));
        const missingSelected: EditFolderOption[] = prev.selectedFolders
          .filter((name) => !remoteSelectable.has(name))
          .map((name) => ({
            name,
            displayName: prevDisplay.get(name) ?? name,
            delimiter: null,
            selectable: true,
            unavailable: true,
          }));
        return { ...prev, discoveredFolders: [...folders, ...missingSelected] };
      });
      setNotice('已刷新邮箱文件夹列表。');
    });
  }, [editing, runProbe]);

  const saveEdit = useCallback(async () => {
    if (!editing) return;
    if (!editing.selectedFolders.length) {
      setError('请至少保留一个允许读取的文件夹；如需彻底停止访问，请点击“断开连接”。');
      return;
    }
    const original = items?.find((item) => item.id === editing.id);
    if (!original) return;
    const targetChanged =
      normalizeEmailIdentity(editing.emailAddress) !==
        normalizeEmailIdentity(original.emailAddress) ||
      editing.imapHost.trim().toLowerCase() !== original.imapHost.toLowerCase() ||
      editing.imapPort !== original.imapPort ||
      editing.tlsMode !== original.tlsMode;
    if (targetChanged && editing.credentialAction !== 'replace') {
      setError('修改邮箱地址、IMAP 主机、端口或加密模式时，必须选择“替换为新授权码”并填写新凭据。');
      return;
    }
    await runOwnerAction('update', '更新个人邮箱设置失败。', async (csrf) => {
      const visibleSelectable = new Map(
        editing.discoveredFolders.filter((f) => f.selectable).map((f) => [f.name, f.displayName]),
      );
      const visibleChecked = editing.selectedFolders.filter((name) => visibleSelectable.has(name));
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
          folders: visibleChecked.map((name) => ({
            name,
            displayName: visibleSelectable.get(name) ?? name,
          })),
          lookbackDays: editing.lookbackDays,
          maxMessagesPerRead: editing.maxMessagesPerRead,
        },
        csrf,
      );
      setItems((prev) => (prev ?? []).map((item) => (item.id === updated.id ? updated : item)));
      setEditing(null);
      setNotice('个人邮箱只读范围与设置已更新。');
    });
  }, [editing, items, runOwnerAction]);

  const disableRead = useCallback(
    async (conn: EmailConnectionView) => {
      await runOwnerAction('disableRead', '停用邮箱读取失败。', async (csrf) => {
        await emailConnectorApi.disableRead(conn.id, conn.revision, csrf);
        setConfirmDisableReadId(null);
        if (editing?.id === conn.id) setEditing(null);
        await load();
        setNotice('已停用只读读取并撤销 IMAP 文件夹范围；独立的 SMTP 发信授权未受影响。');
      });
    },
    [editing, load, runOwnerAction],
  );

  const revokeWrite = useCallback(
    async (conn: EmailConnectionView) => {
      if (!conn.writeGrant || conn.writeGrant.status !== 'connected') return;
      const writeRevision = conn.writeGrant.revision;
      await runOwnerAction('revokeWrite', '撤销 SMTP 发信授权失败。', async (csrf) => {
        await emailConnectorApi.revokeWrite(conn.id, writeRevision, csrf);
        setConfirmRevokeWriteId(null);
        await load();
        setNotice('已独立撤销 SMTP 发信授权；原有的只读 IMAP 范围仍可继续使用。');
      });
    },
    [load, runOwnerAction],
  );

  const disconnect = useCallback(
    async (conn: EmailConnectionView) => {
      await runOwnerAction('disconnect', '断开个人邮箱连接失败。', async (csrf) => {
        await emailConnectorApi.disconnect(conn.id, conn.revision, csrf);
        setItems((prev) => (prev ?? []).filter((item) => item.id !== conn.id));
        setConfirmDisconnectId(null);
        setConfirmDisableReadId(null);
        setConfirmRevokeWriteId(null);
        if (editing?.id === conn.id) setEditing(null);
        setNotice('已断开整个邮箱连接并撤销读取与发信全部授权。');
      });
    },
    [editing, runOwnerAction],
  );

  return {
    ownerId,
    sessionResetSeq,
    items,
    pending,
    error,
    notice,
    createForm,
    probedFolders,
    selectedCreateFolders,
    addingAnother,
    setAddingAnother,
    cancelAddAnother,
    resetCreateFlow,
    editing,
    setEditing,
    cancelEdit,
    updateEditTargetField,
    confirmDisableReadId,
    setConfirmDisableReadId,
    confirmRevokeWriteId,
    setConfirmRevokeWriteId,
    confirmDisconnectId,
    setConfirmDisconnectId,
    clearSecrets,
    load,
    updateCreateField,
    applyPreset,
    probeNew,
    toggleCreateFolder,
    saveNew,
    startEdit,
    refreshEditFolders,
    saveEdit,
    disableRead,
    revokeWrite,
    disconnect,
  };
}
