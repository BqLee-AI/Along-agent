'use client';

import { useEffect, useState } from 'react';
import Link from '@/shell/view/workspace-link';
import { botHref } from '@/features/conversations/model/personal-bot';
import {
  matterStatusLabel,
  proactiveApi,
  type ProactiveBriefEntry,
} from '../model/proactive-service';

export function ProactiveBrief() {
  const [items, setItems] = useState<ProactiveBriefEntry[] | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const abort = new AbortController();
    proactiveApi
      .brief(abort.signal)
      .then((result) => {
        if (!abort.signal.aborted) setItems(result);
      })
      .catch((problem: Error) => {
        if (!abort.signal.aborted) {
          setItems(null);
          setError(problem.message);
        }
      });
    return () => abort.abort();
  }, [attempt]);

  if (!error && !items?.length) return null;
  return (
    <section
      aria-labelledby="proactive-brief-title"
      className="along-workspace-card min-w-0 space-y-3 p-4 [overflow-wrap:anywhere]"
    >
      <header>
        <h2 id="proactive-brief-title" className="text-lg font-semibold">
          主动事项与待办
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          已到简报时间的事项，以及你留在待办里的事项。
        </p>
      </header>
      {error ? (
        <div className="space-y-2" role="alert">
          <p className="text-sm text-destructive">{error}</p>
          <button
            className="along-control min-h-11 text-sm underline"
            type="button"
            onClick={() => {
              setError('');
              setAttempt((value) => value + 1);
            }}
          >
            重新读取
          </button>
        </div>
      ) : (
        <ul className="divide-y divide-border">
          {items?.map((item) => (
            <li key={item.id} className="space-y-1 py-2">
              <div className="flex flex-wrap items-baseline gap-x-3">
                <Link
                  href={botHref(item.botId, item.conversationId)}
                  className="along-control inline-flex min-h-11 items-center font-medium underline underline-offset-2"
                >
                  {item.title}
                </Link>
                <span className="text-sm text-muted-foreground">
                  {matterStatusLabel[item.status]}
                </span>
              </div>
              <p className="whitespace-pre-wrap text-sm">{item.summary}</p>
              {item.waitingFor && (
                <p className="text-sm text-muted-foreground">等待：{item.waitingFor}</p>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
