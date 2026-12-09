'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { browserFileHref, readBrowserTask, type BrowserTaskState } from '../model/browser-task';

export function BrowserReplyFiles({
  runId,
  wrap,
}: {
  runId: string;
  wrap?: (content: ReactNode) => ReactNode;
}) {
  const [files, setFiles] = useState<BrowserTaskState['files']>([]);
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void readBrowserTask(runId, controller.signal).then(
      (state) => {
        if (controller.signal.aborted) return;
        setFiles(state.files);
        setError(false);
      },
      () => {
        if (!controller.signal.aborted) setError(true);
      },
    );
    return () => controller.abort();
  }, [runId, revision]);

  if (!files.length && !error) return null;
  const content = (
    <section className="space-y-1" aria-label="浏览器任务交付的文件">
      {files.length ? (
        <ul>
          {files.map((file) => (
            <li key={file.id}>
              <a
                href={browserFileHref(runId, file.id)}
                download
                className="along-control inline-flex min-h-8 items-center text-brand-ink underline [overflow-wrap:anywhere] max-lg:min-h-11"
              >
                下载 <bdi className="ml-1">{file.name}</bdi>
              </a>
            </li>
          ))}
        </ul>
      ) : null}
      {error ? (
        <div className="flex flex-wrap items-center gap-2">
          <p role="status">无法读取已交付的文件。</p>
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
  return wrap ? wrap(content) : content;
}
