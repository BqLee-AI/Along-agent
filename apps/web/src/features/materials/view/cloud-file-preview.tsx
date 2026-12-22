'use client';

import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Download, LoaderCircle, X } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { formatBytes } from '@/shared/format/bytes';
import { ErrorNotice } from '@/shared/ui/page';
import { downloadCloudFileUrl, readCloudFileText, type CloudFile } from '../model/cloud-workspaces';

const MAX_TEXT_PREVIEW_BYTES = 512 * 1024;
const textExtension =
  /\.(?:md|markdown|txt|csv|tsv|json|ya?ml|xml|log|ini|toml|sql|sh|ts|tsx|js|jsx|mjs|cjs|css|html|py|go|rs)$/i;

type Preview =
  | { kind: 'loading' }
  | { kind: 'text'; text: string }
  | { kind: 'image'; url: string }
  | { kind: 'error' };

function CopyContent({ text }: { text: string }) {
  const [feedback, setFeedback] = useState<'idle' | 'pending' | 'copied' | 'failed'>('idle');
  const timer = useRef<number | undefined>(undefined);
  const attempt = useRef(0);
  useEffect(
    () => () => {
      // Clipboard promises cannot be aborted. Ignore late completions after closing the target.
      attempt.current++;
      window.clearTimeout(timer.current);
    },
    [],
  );

  async function copy() {
    const current = ++attempt.current;
    window.clearTimeout(timer.current);
    setFeedback('pending');
    try {
      await navigator.clipboard.writeText(text);
      if (attempt.current !== current) return;
      setFeedback('copied');
      timer.current = window.setTimeout(() => setFeedback('idle'), 1600);
    } catch {
      if (attempt.current === current) setFeedback('failed');
    }
  }

  return (
    <Button
      type="button"
      size="sm"
      variant="clear"
      color="default"
      disabled={feedback === 'pending'}
      onClick={copy}
      className="h-8 rounded-full px-2.5 text-xs text-secondary-foreground"
    >
      {feedback === 'copied' ? (
        <Check className="size-3.5 text-brand-ink" aria-hidden="true" />
      ) : (
        <Copy className="size-3.5" aria-hidden="true" />
      )}
      {feedback === 'failed' ? (
        <span role="alert" className="text-destructive">
          复制失败，请重试
        </span>
      ) : (
        <span aria-live="polite">{feedback === 'copied' ? '已复制' : '复制内容'}</span>
      )}
    </Button>
  );
}

interface PreviewProps {
  file: CloudFile;
  locked: boolean;
  onClose: () => void;
  download: (file: CloudFile) => void;
}

export function CloudFilePreview({ file, locked, onClose, download }: PreviewProps) {
  const [preview, setPreview] = useState<Preview>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const image = /\.(?:png|jpe?g|webp|gif)$/i.test(file.relative_path);
  const text = textExtension.test(file.relative_path);
  const supported = image || (text && file.byte_size <= MAX_TEXT_PREVIEW_BYTES);

  useEffect(() => {
    if (!supported) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function read() {
      try {
        const result: Preview = image
          ? { kind: 'image', url: await downloadCloudFileUrl(file.object_id, signal) }
          : { kind: 'text', text: await readCloudFileText(file.object_id, signal) };
        if (!signal.aborted) setPreview(result);
      } catch {
        if (!signal.aborted) setPreview({ kind: 'error' });
      }
    }
    void read();
    return () => controller.abort();
  }, [file.object_id, image, supported, attempt]);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog.Content
        material="panel"
        showCloseButton={false}
        className="flex max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-2xl! flex-col gap-0 overflow-hidden! rounded-[22px] border border-border p-0 shadow-xl"
      >
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-separator/80 bg-(--along-sidebar) px-5 py-3.5">
          <div className="min-w-0">
            <Dialog.Title className="truncate text-sm! font-semibold text-foreground">
              {file.relative_path}
            </Dialog.Title>
            <Dialog.Description className="mt-0.5 text-xs text-muted-foreground tabular-nums">
              {formatBytes(file.byte_size)} · v{file.revision} · SHA-256{' '}
              <span className="font-mono">{file.version_sha256.slice(0, 12)}</span>
            </Dialog.Description>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {preview.kind === 'text' ? <CopyContent text={preview.text} /> : null}
            <Button
              type="button"
              size="sm"
              variant="clear"
              color="default"
              disabled={locked}
              onClick={() => download(file)}
              className="h-8 rounded-full px-2.5 text-xs text-secondary-foreground"
            >
              <Download className="size-3.5" aria-hidden="true" /> 下载
            </Button>
            <Dialog.Close
              aria-label="关闭文件预览"
              render={
                <Button
                  color="default"
                  variant="clear"
                  size="icon"
                  className="size-8 rounded-full"
                />
              }
            >
              <X className="size-4" aria-hidden="true" />
            </Dialog.Close>
          </div>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {!supported ? (
            <div className="space-y-3 py-8 text-center">
              <p className="text-sm text-secondary-foreground">
                {text
                  ? `文件大小 ${formatBytes(file.byte_size)} 超过在线预览上限（${formatBytes(MAX_TEXT_PREVIEW_BYTES)}），请下载到本地查看。`
                  : '此文件格式暂不支持在线预览，请下载到本地查看。'}
              </p>
              <Button
                type="button"
                disabled={locked}
                className="along-brand-action"
                onClick={() => download(file)}
              >
                <Download className="size-4" aria-hidden="true" /> 下载到本地查看
              </Button>
            </div>
          ) : preview.kind === 'loading' ? (
            <div
              role="status"
              className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground"
            >
              <LoaderCircle className="along-spinner size-4" aria-hidden="true" />
              正在从对象存储读取文件…
            </div>
          ) : preview.kind === 'text' ? (
            <pre className="type-code overflow-x-auto rounded-xl border border-separator/75 bg-muted/35 p-4 text-xs leading-6 text-foreground">
              {preview.text}
            </pre>
          ) : preview.kind === 'image' ? (
            <div className="flex justify-center rounded-xl border border-separator/75 bg-muted/25 p-3">
              <img
                src={preview.url}
                referrerPolicy="no-referrer"
                alt={file.relative_path}
                onError={() => setPreview({ kind: 'error' })}
                className="max-h-[60vh] max-w-full rounded-lg object-contain"
              />
            </div>
          ) : (
            <ErrorNotice message="暂时无法读取文件内容，请重试或直接下载查看。">
              <Button
                type="button"
                variant="glass"
                onClick={() => {
                  setPreview({ kind: 'loading' });
                  setAttempt((value) => value + 1);
                }}
              >
                重试读取
              </Button>
              <Button
                type="button"
                disabled={locked}
                className="along-brand-action"
                onClick={() => download(file)}
              >
                直接下载
              </Button>
            </ErrorNotice>
          )}
        </div>
      </Dialog.Content>
    </Dialog>
  );
}
