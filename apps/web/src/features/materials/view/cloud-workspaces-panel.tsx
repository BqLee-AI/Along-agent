'use client';

import { useState, type ReactNode } from 'react';
import {
  Archive,
  Cloud,
  Download,
  Eye,
  FileText,
  FolderOpen,
  LoaderCircle,
  Plus,
  RefreshCw,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Label } from '@lorelum/lumen-ui/components/label';
import type { Entitlements } from '@/features/billing/model/billing';
import { formatBytes, quotaPercent } from '@/shared/format/bytes';
import { EmptyState, ErrorNotice } from '@/shared/ui/page';
import Link from '@/shell/view/workspace-link';
import {
  MAX_WORKSPACE_FILE_BYTES,
  type CloudFile,
  type CloudWorkspaces,
} from '../model/cloud-workspaces';
import { useCloudWorkspaces } from '../viewmodel/use-cloud-workspaces';
import { CloudFilePreview } from './cloud-file-preview';

function StorageHeader({
  usage,
  entitlements,
  spinning,
  disabled,
  onRefresh,
}: {
  usage: CloudWorkspaces['usage'];
  entitlements: Entitlements | null;
  spinning: boolean;
  disabled: boolean;
  onRefresh: () => void;
}) {
  const maxStorageBytes = entitlements?.limits.maxStorageBytes;
  const total = usage.committed_bytes + usage.pending_bytes;
  const denominator = maxStorageBytes ?? total;
  const committed = total ? quotaPercent(usage.committed_bytes, denominator) : 0;
  const reserved = total ? quotaPercent(total, denominator) - committed : 0;

  return (
    <div className="along-account-hero border-b border-separator/80 px-5 py-4.5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <span
            className="grid size-10 shrink-0 place-items-center rounded-2xl bg-brand text-primary-foreground shadow-xs"
            aria-hidden="true"
          >
            <Cloud className="size-5" strokeWidth={1.9} />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-baseline gap-2">
              <h2 id="cloud-workspaces-heading" className="type-title-sm text-foreground">
                云端工作区
              </h2>
              <span className="text-sm font-semibold text-foreground tabular-nums">
                已用 {formatBytes(usage.committed_bytes)}
              </span>
              {maxStorageBytes !== undefined && (
                <span className="text-xs text-muted-foreground tabular-nums">
                  / {formatBytes(maxStorageBytes)}
                </span>
              )}
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
              {usage.object_count} 个对象
              {entitlements
                ? ` · 活跃工作区 ${entitlements.usage.cloudWorkspacesCount} / ${entitlements.limits.maxCloudWorkspaces ?? '不限'}`
                : ' · 工作区和存储额度暂不可用'}
              {usage.pending_bytes > 0 ? ` · 待入账预留 ${formatBytes(usage.pending_bytes)}` : ''}
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              工作区单文件上限 {formatBytes(MAX_WORKSPACE_FILE_BYTES)}
              ，上传还受账户剩余存储容量限制。
            </p>
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          <Link
            href="/billing"
            className="along-control inline-flex h-8 items-center rounded-full px-2.5 text-xs font-medium text-brand-ink hover:bg-surface/80 focus-visible:outline-2 focus-visible:outline-ring"
          >
            查看套餐
          </Link>
          <button
            type="button"
            aria-label="刷新云端资料"
            title="刷新"
            disabled={disabled}
            onClick={onRefresh}
            className="along-control inline-flex size-8 cursor-pointer items-center justify-center rounded-full border border-separator/80 bg-surface/85 text-muted-foreground hover:border-brand/40 hover:text-foreground disabled:opacity-60"
          >
            <RefreshCw
              className={spinning ? 'along-spinner size-3.5' : 'size-3.5'}
              aria-hidden="true"
            />
          </button>
        </div>
      </div>
      {entitlements && (
        <div
          className="mt-3.5 flex h-1.5 overflow-hidden rounded-full bg-surface/85"
          aria-hidden="true"
        >
          <span className="along-bar-fill bg-brand" style={{ width: `${committed}%` }} />
          <span className="along-bar-fill bg-brand/40" style={{ width: `${reserved}%` }} />
        </div>
      )}
    </div>
  );
}

function RowAction({
  label,
  disabled,
  danger,
  onClick,
  children,
}: {
  label: string;
  disabled?: boolean;
  danger?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Button
      variant="clear"
      color="default"
      type="button"
      size="sm"
      disabled={disabled}
      onClick={onClick}
      aria-label={label}
      className={`h-8 rounded-full px-2.5 text-xs text-muted-foreground ${danger ? 'hover:text-destructive' : 'hover:text-foreground'}`}
    >
      {children}
    </Button>
  );
}

export function CloudWorkspacesPanel() {
  const ws = useCloudWorkspaces();
  const [confirmation, setConfirmation] = useState<CloudFile | 'archive' | null>(null);
  const [preview, setPreview] = useState<CloudFile | null>(null);
  const showCreateForm = ws.creating || ws.snapshot?.workspaces.length === 0;

  if (ws.sessionChanged) {
    return <ErrorNotice message="登录会话已更改，请刷新页面后查看云端资料。" />;
  }

  return (
    <section
      aria-label={ws.snapshot ? undefined : '云端工作区'}
      aria-labelledby={ws.snapshot ? 'cloud-workspaces-heading' : undefined}
      className="overflow-hidden rounded-[22px] border border-border/80 bg-surface shadow-2xs"
    >
      {ws.snapshot ? (
        <>
          <StorageHeader
            usage={ws.snapshot.usage}
            entitlements={ws.entitlements}
            spinning={ws.status === 'refreshing'}
            disabled={ws.locked}
            onRefresh={ws.reload}
          />

          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-separator/75 bg-(--along-sidebar) px-4 py-2.5 sm:px-5">
            {ws.snapshot.workspaces.length ? (
              <ul className="flex flex-wrap items-center gap-1.5" aria-label="可选工作区">
                {ws.snapshot.workspaces.map((item) => {
                  const activeWs = item.workspace_id === ws.selectedId;
                  return (
                    <li key={item.workspace_id} className="min-w-0 max-w-full">
                      <button
                        type="button"
                        disabled={ws.locked}
                        aria-pressed={activeWs}
                        onClick={() => ws.select(item.workspace_id)}
                        className={`along-control inline-flex h-8 max-w-full cursor-pointer items-center gap-1.5 rounded-full px-3 text-xs font-medium focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-60 ${
                          activeWs
                            ? 'bg-(--along-selection) text-brand-ink'
                            : 'text-secondary-foreground hover:bg-muted hover:text-foreground'
                        }`}
                      >
                        <FolderOpen className="size-3.5 shrink-0" aria-hidden="true" />
                        <span className="truncate">{item.label}</span>
                      </button>
                    </li>
                  );
                })}
                <li>
                  <button
                    type="button"
                    disabled={!ws.canCreate}
                    onClick={() => ws.setCreating((open) => !open)}
                    className="along-control inline-flex h-8 cursor-pointer items-center gap-1 rounded-full px-2.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
                  >
                    <Plus className="size-3.5" aria-hidden="true" />
                    新建
                  </button>
                </li>
              </ul>
            ) : (
              <span className="text-xs text-muted-foreground">
                暂无云端工作区，先创建一个开始使用
              </span>
            )}

            {ws.selected && ws.files !== null ? (
              <div className="flex items-center gap-1.5">
                <input
                  id="cloud-upload-file"
                  ref={ws.input}
                  type="file"
                  aria-label="选择待上传文件"
                  className="sr-only"
                  disabled={!ws.canWrite}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) ws.chooseFile(file);
                  }}
                />
                <Button
                  type="button"
                  size="sm"
                  className="along-brand-action h-8 rounded-full px-3 text-xs"
                  disabled={!ws.canWrite}
                  onClick={() => ws.input.current?.click()}
                >
                  <Upload className="size-3.5" aria-hidden="true" />
                  上传文件
                </Button>
                <Button
                  type="button"
                  variant="clear"
                  color="default"
                  size="sm"
                  disabled={!ws.canWrite}
                  onClick={() => setConfirmation('archive')}
                  className="h-8 rounded-full px-2.5 text-xs text-muted-foreground hover:text-foreground"
                >
                  <Archive className="size-3.5" aria-hidden="true" />
                  归档
                </Button>
              </div>
            ) : null}
          </div>

          {showCreateForm ? (
            <form
              onSubmit={ws.create}
              className="flex flex-col gap-2 border-b border-separator/75 bg-muted/20 px-4 py-3 sm:flex-row sm:items-center sm:px-5"
            >
              <Label htmlFor="cloud-workspace-label" className="sr-only">
                新建云端工作区
              </Label>
              <Input
                id="cloud-workspace-label"
                value={ws.label}
                onChange={(e) => ws.setLabel(e.target.value)}
                maxLength={200}
                placeholder="输入新工作区名称，如：项目资料"
                disabled={!ws.canCreate}
                required
                className="min-w-0 flex-1"
              />
              <div className="flex items-center gap-1.5">
                <Button
                  type="submit"
                  size="sm"
                  className="along-brand-action shrink-0"
                  disabled={!ws.canCreate || !ws.label.trim()}
                >
                  <Plus className="size-3.5" aria-hidden="true" /> 创建工作区
                </Button>
                {ws.snapshot.workspaces.length > 0 ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="clear"
                    color="default"
                    onClick={() => {
                      ws.setCreating(false);
                      ws.setLabel('');
                    }}
                  >
                    取消
                  </Button>
                ) : null}
              </div>
            </form>
          ) : null}

          {ws.upload && ws.selected ? (
            <form
              onSubmit={ws.submitFile}
              className="space-y-2 border-b border-separator/75 bg-(--along-selection)/35 px-4 py-3 sm:px-5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">
                  {ws.uploading ? '正在上传' : '准备上传'}：{ws.upload.name}（
                  {formatBytes(ws.upload.size)}）
                </span>
                {ws.uploading ? (
                  <Button
                    type="button"
                    variant="glass"
                    color="danger"
                    size="sm"
                    onClick={ws.abortUpload}
                  >
                    中止上传
                  </Button>
                ) : (
                  <button
                    type="button"
                    aria-label="取消选择"
                    onClick={ws.clearUpload}
                    className="inline-flex size-8 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-surface/70 hover:text-foreground"
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </button>
                )}
              </div>
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <Label htmlFor="cloud-upload-path" className="sr-only">
                  工作区相对路径
                </Label>
                <Input
                  id="cloud-upload-path"
                  value={ws.relativePath}
                  disabled={!ws.canWrite}
                  required
                  placeholder="工作区相对路径，如 docs/report.md"
                  aria-invalid={Boolean(ws.uploadError)}
                  aria-describedby={ws.uploadError ? 'cloud-upload-error' : undefined}
                  onChange={(e) => ws.setRelativePath(e.target.value)}
                  className="min-w-0 flex-1 bg-surface"
                />
                <Button
                  type="submit"
                  size="sm"
                  className="along-brand-action shrink-0"
                  disabled={!ws.canWrite || Boolean(ws.uploadError)}
                >
                  <Upload className="size-3.5" aria-hidden="true" /> 确认上传
                </Button>
              </div>
              {ws.uploadError ? (
                <p id="cloud-upload-error" className="text-xs text-destructive">
                  {ws.uploadError}
                </p>
              ) : null}
            </form>
          ) : null}

          {ws.selected ? (
            <div>
              {ws.files === null ? (
                ws.failure ? null : (
                  <div className="flex items-center gap-2 px-5 py-8 text-xs text-muted-foreground">
                    <LoaderCircle className="along-spinner size-4" aria-hidden="true" />
                    正在读取文件…
                  </div>
                )
              ) : ws.files.length ? (
                <ul className="divide-y divide-separator/70">
                  {ws.files.map((file) => (
                    <li
                      key={file.relative_path}
                      className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 transition-colors hover:bg-muted/35 sm:px-5"
                    >
                      <button
                        type="button"
                        onClick={() => setPreview(file)}
                        aria-label={`查看 ${file.relative_path}`}
                        className="group flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-xl py-1 text-left focus-visible:outline-2 focus-visible:outline-ring"
                      >
                        <span
                          className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted text-secondary-foreground transition-colors group-hover:bg-(--along-selection) group-hover:text-brand-ink"
                          aria-hidden="true"
                        >
                          <FileText className="size-4" strokeWidth={1.8} />
                        </span>
                        <div className="min-w-0">
                          <p className="truncate text-sm font-medium text-foreground group-hover:text-brand-ink">
                            {file.relative_path}
                          </p>
                          <p className="text-xs text-muted-foreground tabular-nums">
                            {formatBytes(file.byte_size)} · v{file.revision}
                          </p>
                        </div>
                      </button>
                      <div className="flex shrink-0 items-center gap-1">
                        <RowAction
                          label={`预览 ${file.relative_path}`}
                          onClick={() => setPreview(file)}
                        >
                          <Eye className="size-3.5" aria-hidden="true" /> 查看
                        </RowAction>
                        <RowAction
                          label={`下载 ${file.relative_path}`}
                          disabled={ws.locked}
                          onClick={() => ws.download(file)}
                        >
                          <Download className="size-3.5" aria-hidden="true" /> 下载
                        </RowAction>
                        <RowAction
                          label={`删除 ${file.relative_path}`}
                          disabled={!ws.canWrite}
                          danger
                          onClick={() => setConfirmation(file)}
                        >
                          <Trash2 className="size-3.5" aria-hidden="true" /> 删除
                        </RowAction>
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <EmptyState
                  title="这个工作区还没有文件"
                  description="点击右上角「上传文件」，浏览器将直传到私有对象存储。"
                />
              )}
            </div>
          ) : null}
        </>
      ) : ws.status === 'loading' ? (
        <div
          role="status"
          className="flex items-center gap-2 px-5 py-8 text-xs text-muted-foreground"
        >
          <LoaderCircle className="along-spinner size-4" aria-hidden="true" />
          正在读取云端资料…
        </div>
      ) : null}

      {ws.failure ? (
        <ErrorNotice message={ws.failure.message}>
          <Button type="button" size="sm" variant="glass" disabled={ws.locked} onClick={ws.reload}>
            {ws.status === 'unavailable' ? '重新检查' : '重试'}
          </Button>
        </ErrorNotice>
      ) : null}
      {ws.progress ? (
        <p
          role="status"
          className="flex items-center gap-2 border-t border-separator/75 bg-(--along-sidebar)/60 px-5 py-2.5 text-xs text-secondary-foreground"
        >
          <LoaderCircle className="along-spinner size-3.5 shrink-0" aria-hidden="true" />
          {ws.progress}
        </p>
      ) : ws.notice?.error ? (
        <ErrorNotice message={ws.notice.text}>
          {ws.notice.budget ? (
            <Link href="/billing" className="font-medium underline underline-offset-4">
              查看套餐
            </Link>
          ) : null}
        </ErrorNotice>
      ) : ws.notice ? (
        <p
          role="status"
          className="along-feedback border-t border-separator/75 bg-(--along-sidebar)/60 px-5 py-2.5 text-xs text-secondary-foreground"
        >
          {ws.notice.text}
        </p>
      ) : null}

      {preview ? (
        <CloudFilePreview
          key={preview.object_id}
          file={preview}
          locked={ws.locked}
          download={ws.download}
          onClose={() => setPreview(null)}
        />
      ) : null}
      <Dialog open={confirmation !== null} onOpenChange={(open) => !open && setConfirmation(null)}>
        <Dialog.Content material="panel" className="max-w-md! rounded-2xl p-6 wrap-anywhere">
          <Dialog.Header>
            <Dialog.Title>
              {confirmation === 'archive' ? '归档云端工作区？' : '删除文件？'}
            </Dialog.Title>
            <Dialog.Description className="type-body-sm leading-6 text-secondary-foreground">
              {confirmation === 'archive'
                ? `「${ws.selected?.label}」将停止读写，文件会被移除且无法再下载，请先备份。归档会释放存储和工作区额度，保留历史批准记录。`
                : `「${confirmation?.relative_path}」将从工作区移除，释放对应存储额度。此操作不可撤销。`}
            </Dialog.Description>
          </Dialog.Header>
          <Dialog.Footer>
            <Dialog.Close render={<Button variant="glass" color="default" />}>取消</Dialog.Close>
            <Button
              color="danger"
              disabled={!ws.canWrite}
              onClick={() => {
                if (!confirmation) return;
                setConfirmation(null);
                setPreview(null);
                ws.remove(confirmation);
              }}
            >
              {confirmation === 'archive' ? '确认归档' : '确认删除'}
            </Button>
          </Dialog.Footer>
        </Dialog.Content>
      </Dialog>
    </section>
  );
}
