'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { formatBytes } from '@/shared/format/bytes';
import { ApiReadError } from '@/shared/http/client';
import {
  archiveCloudWorkspace,
  cloudFilePathError,
  createCloudWorkspace,
  deleteCloudFile,
  downloadCloudFileUrl,
  isCloudUnavailable,
  MAX_WORKSPACE_FILE_BYTES,
  readCloudFiles,
  readCloudWorkspaces,
  uploadCloudFile,
  type CloudFile,
  type CloudWorkspaces,
  type UploadStage,
} from '../model/cloud-workspaces';

type Mutation = 'create' | 'upload' | 'delete' | 'archive';
type Operation = Mutation | 'load' | 'select' | 'download';
type Notice = { text: string; error?: boolean; budget?: boolean };
type ReadFailure = { kind: 'error' | 'unavailable'; message: string; preferred: string };

const uploadStages: Record<UploadStage, string> = {
  1: '1/3 计算文件摘要并申请签名…',
  2: '2/3 直传对象存储…',
  3: '3/3 提交并保存到工作区…',
};
const operationLabels = {
  create: '正在创建工作区…',
  download: '正在申请下载链接…',
  delete: '正在删除文件…',
  archive: '正在归档工作区…',
};

function errorNotice(error: unknown, operation: Operation): Notice {
  if (error instanceof ApiReadError) {
    if (error.status === 429) {
      return {
        text:
          operation === 'create'
            ? '云端工作区数量已达上限，可归档旧工作区或查看套餐。'
            : '当前存储或操作额度不足，请查看套餐。',
        budget: true,
        error: true,
      };
    }
    if (error.status === 403 || error.status === 404) {
      return { text: '此资料已不可用或当前会话无权操作，请刷新核对。', error: true };
    }
    if (error.status === 409) {
      return {
        text:
          operation === 'create'
            ? '工作区名称已存在。'
            : '资料状态已变化或路径已存在，请刷新核对。',
        error: true,
      };
    }
  }
  return {
    text:
      operation === 'upload'
        ? '未能确认上传完成；尚未完成的上传可能仍占用预留额度，请刷新核对。'
        : '未能确认操作结果，请刷新核对后再试。',
    error: true,
  };
}

export function useCloudWorkspaces() {
  const [snapshot, setSnapshot] = useState<CloudWorkspaces | null>(null);
  const [selectedId, setSelectedId] = useState('');
  const [files, setFiles] = useState<CloudFile[] | null>(null);
  const [failure, setFailure] = useState<ReadFailure | null>(null);
  const [busy, setBusy] = useState<Operation | null>('load');
  const [notice, setNotice] = useState<Notice | null>(null);
  const [creating, setCreating] = useState(false);
  const [label, setLabel] = useState('');
  const [upload, setUpload] = useState<File | null>(null);
  const [relativePath, setRelativePath] = useState('');
  const [stage, setStage] = useState<UploadStage>(1);
  // Commit can start before React paints the next progress label. The abort
  // handler must use the dispatched stage, not the last rendered one.
  const uploadStage = useRef<UploadStage | null>(null);
  const active = useRef<AbortController | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const clearUpload = useCallback(() => {
    setUpload(null);
    setRelativePath('');
    if (input.current) input.current.value = '';
  }, []);

  const run = useCallback(
    async (operation: Operation, action: (signal: AbortSignal) => Promise<void>) => {
      // The ref locks synchronously, including two submits before React renders disabled controls.
      if (active.current) return;
      const request = new AbortController();
      active.current = request;
      setBusy(operation);
      setNotice(null);
      try {
        await action(request.signal);
      } catch (error) {
        if (!request.signal.aborted) setNotice(errorNotice(error, operation));
      } finally {
        if (active.current === request) {
          active.current = null;
          setBusy(null);
        }
      }
    },
    [],
  );

  const load = useCallback(
    async (
      signal: AbortSignal,
      preferred: string,
      mode: 'reload' | 'select' | 'afterWrite' = 'reload',
    ) => {
      setBusy(mode === 'select' ? 'select' : 'load');
      setFailure(null);
      let id = preferred;
      try {
        if (mode !== 'select') {
          const next = await readCloudWorkspaces(signal);
          signal.throwIfAborted();
          setSnapshot(next);
          id =
            next.workspaces.find((item) => item.workspace_id === preferred)?.workspace_id ??
            next.workspaces[0]?.workspace_id ??
            '';
        }
        // Never present the previous workspace's files under another tab, even during a failed read.
        if (mode === 'select' || id !== preferred || !id) {
          clearUpload();
          setFiles(null);
        }
        setSelectedId(id);
        if (id) {
          const items = await readCloudFiles(id, signal);
          signal.throwIfAborted();
          setFiles(items);
        }
        return true;
      } catch (error) {
        signal.throwIfAborted();
        const unavailable = isCloudUnavailable(error);
        const denied =
          error instanceof ApiReadError && (error.status === 403 || error.status === 404);
        if (denied) setFiles(null);
        const reason = unavailable
          ? '云端资料暂不可用或尚未配置；本地受管目录和离线办公工具不受影响。'
          : denied
            ? '此目录不是可操作的云端工作区，或已不可用。'
            : '暂时无法读取云端资料，请重试。';
        setFailure({
          kind: unavailable ? 'unavailable' : 'error',
          message: (mode === 'afterWrite' ? '操作已完成，但列表和用量未能刷新。' : '') + reason,
          preferred: id,
        });
        return false;
      }
    },
    [clearUpload],
  );

  useEffect(() => {
    void run('load', async (signal) => {
      await load(signal, '');
    });
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [load, run]);

  const selected = snapshot?.workspaces.find((item) => item.workspace_id === selectedId);
  const csrf = snapshot?.csrfToken;
  const locked = busy !== null;
  const canCreate = Boolean(csrf && !locked && !failure);
  const canWrite = Boolean(canCreate && selected && files !== null);
  const uploadError =
    upload && upload.size > MAX_WORKSPACE_FILE_BYTES
      ? `工作区单个文件不能超过 ${formatBytes(MAX_WORKSPACE_FILE_BYTES)}。`
      : upload
        ? cloudFilePathError(relativePath, files ?? [])
        : null;
  const status =
    busy === 'load' || busy === 'select'
      ? snapshot
        ? 'refreshing'
        : 'loading'
      : (failure?.kind ?? 'ready');
  const progress =
    busy === 'upload'
      ? uploadStages[stage]
      : busy && busy !== 'load' && busy !== 'select'
        ? operationLabels[busy]
        : null;

  function reload() {
    void run('load', async (signal) => {
      await load(signal, failure?.preferred ?? selectedId);
    });
  }

  function select(id: string) {
    if (id === selectedId) return;
    void run('select', async (signal) => {
      if (failure) {
        clearUpload();
        setFiles(null);
        await load(signal, id);
      } else {
        await load(signal, id, 'select');
      }
    });
  }

  function mutate(
    operation: Mutation,
    success: string,
    action: (signal: AbortSignal) => Promise<string>,
  ) {
    void run(operation, async (signal) => {
      let preferred: string;
      try {
        preferred = await action(signal);
        signal.throwIfAborted();
      } catch (error) {
        signal.throwIfAborted();
        setNotice(errorNotice(error, operation));
        await load(signal, selectedId);
        return;
      }
      if (preferred !== selectedId) setFiles(null);
      if (await load(signal, preferred, 'afterWrite')) {
        signal.throwIfAborted();
        setNotice({ text: success });
      }
    });
  }

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!csrf || !label.trim() || !canCreate) return;
    mutate('create', '云端工作区已创建。', async (signal) => {
      const item = await createCloudWorkspace(label, csrf, signal);
      signal.throwIfAborted();
      setLabel('');
      setCreating(false);
      clearUpload();
      return item.workspace_id;
    });
  }

  function submitFile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canWrite || !csrf || !upload || uploadError) return;
    mutate('upload', '文件已上传并保存到工作区。', async (signal) => {
      try {
        await uploadCloudFile(
          selectedId,
          upload,
          csrf,
          (next) => {
            uploadStage.current = next;
            setStage(next);
          },
          relativePath,
          signal,
        );
        signal.throwIfAborted();
        clearUpload();
      } finally {
        if (!signal.aborted) uploadStage.current = null;
      }
      return selectedId;
    });
  }

  function abortUpload() {
    if (busy !== 'upload' || uploadStage.current === null) return;
    const uncertain = uploadStage.current === 3;
    uploadStage.current = null;
    active.current?.abort();
    active.current = null;
    clearUpload();
    // A stopped fetch cannot roll back an already dispatched commit/binding. Reconcile
    // with a fresh signal; a late response from the old run cannot unlock this read.
    void run('load', async (signal) => {
      setNotice(
        uncertain
          ? { text: '已停止等待，但服务端提交结果未确认，请核对文件列表。', error: true }
          : { text: '已中止上传。未提交的预留额度将在过期后释放。' },
      );
      await load(signal, selectedId);
    });
  }

  function download(file: CloudFile) {
    void run('download', async (signal) => {
      const url = await downloadCloudFileUrl(file.object_id, signal);
      signal.throwIfAborted();
      const link = document.createElement('a');
      link.href = url;
      link.referrerPolicy = 'no-referrer';
      link.download = file.relative_path.split('/').at(-1)!;
      link.click();
      setNotice({ text: '已开始下载文件。' });
    });
  }

  function remove(target: CloudFile | 'archive') {
    if (!canWrite || !csrf) return;
    if (target !== 'archive') {
      mutate('delete', '文件已删除。', async (signal) => {
        await deleteCloudFile(selectedId, target.relative_path, csrf, signal);
        return selectedId;
      });
      return;
    }
    mutate('archive', '工作区已归档，历史批准记录仍保留。', async (signal) => {
      await archiveCloudWorkspace(selectedId, csrf, signal);
      signal.throwIfAborted();
      clearUpload();
      return '';
    });
  }

  return {
    snapshot,
    selected,
    selectedId,
    files,
    status,
    failure,
    locked,
    notice,
    progress,
    reload,
    select,
    canCreate,
    canWrite,
    creating,
    setCreating,
    label,
    setLabel,
    create,
    input,
    upload,
    uploading: busy === 'upload',
    relativePath,
    setRelativePath,
    uploadError,
    chooseFile(file: File) {
      setUpload(file);
      setRelativePath(file.name);
    },
    clearUpload,
    submitFile,
    abortUpload,
    download,
    remove,
  };
}
