'use client';

import { useEffect, useState } from 'react';
import type { SandboxArtifactView } from '@along/contracts';
import { Download, FileText } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { readRunSandboxArtifacts, sandboxArtifactDownloadUrl } from '../model/sandbox-artifacts';

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function SandboxReplyArtifacts({ runId }: { runId: string }) {
  const [items, setItems] = useState<SandboxArtifactView[]>([]);
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void readRunSandboxArtifacts(runId, controller.signal)
      .then((list) => {
        if (controller.signal.aborted) return;
        setItems(list);
        setError(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [runId, revision]);

  if (!items.length && !error) return null;

  return (
    <section className="mt-2 space-y-2" aria-label="沙箱交付的产物" data-testid="sandbox-artifacts">
      {items.length ? (
        <ul className="space-y-2">
          {items.map((item) => {
            const href = sandboxArtifactDownloadUrl(runId, item.artifact_id);
            const isImage = item.content_type === 'image/png' || item.content_type === 'image/jpeg';
            return (
              <li
                key={item.artifact_id}
                className="rounded-xl border border-separator/80 bg-background/75 p-2.5 text-xs"
              >
                {isImage ? (
                  <img
                    src={href}
                    alt={item.filename}
                    loading="lazy"
                    className="mb-2 max-h-80 max-w-full rounded-lg border border-separator/50 object-contain"
                  />
                ) : null}
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <FileText aria-hidden="true" className="size-4 shrink-0 text-brand-ink" />
                    <div className="min-w-0">
                      <p className="truncate font-medium" title={item.filename}>
                        <bdi>{item.filename}</bdi>
                      </p>
                      <p className="text-[11px] text-muted-foreground">
                        {item.kind.toUpperCase()} · {formatSize(item.byte_size)}
                      </p>
                    </div>
                  </div>
                  <a
                    href={href}
                    download={item.filename}
                    aria-label={`下载 ${item.filename}`}
                    className="along-control inline-flex min-h-8 shrink-0 items-center gap-1 rounded-full px-2.5 text-brand-ink underline hover:bg-muted"
                  >
                    <Download className="size-3.5" aria-hidden="true" />
                    下载
                  </a>
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
      {error ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <p role="status">无法读取沙箱交付的产物。</p>
          <Button
            type="button"
            variant="glass"
            color="default"
            onClick={() => {
              setError(false);
              setRevision((value) => value + 1);
            }}
          >
            重新读取
          </Button>
        </div>
      ) : null}
    </section>
  );
}
