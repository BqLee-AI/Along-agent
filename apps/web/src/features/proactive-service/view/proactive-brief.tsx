'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { Button } from '@lorelum/lumen-ui/components/button';
import Link from '@/shell/view/workspace-link';
import { botHref } from '@/features/conversations/model/personal-bot';
import { formatLocalTime } from '@/shared/format/local-time';
import { ErrorNotice } from '@/shared/ui/page';
import {
  matterStatusLabel,
  proactiveApi,
  type ProactiveBriefEntry,
} from '../model/proactive-service';

export function ProactiveBrief() {
  const [items, setItems] = useState<ProactiveBriefEntry[]>([]);
  const [error, setError] = useState('');
  const [reading, setReading] = useState(false);
  const [refreshFocused, setRefreshFocused] = useState(false);
  const request = useRef<AbortController | null>(null);

  const refresh = useCallback(async () => {
    // A tab switch can emit focus and visibilitychange together.
    if (request.current) return;
    const abort = new AbortController();
    request.current = abort;
    setReading(true);
    try {
      const result = await proactiveApi.brief(abort.signal);
      if (abort.signal.aborted) return;
      setItems(result);
      setError('');
    } catch (problem) {
      if (!abort.signal.aborted) {
        setError(problem instanceof Error ? problem.message : '暂时无法读取主动事项。');
      }
    } finally {
      if (!abort.signal.aborted) {
        request.current = null;
        setReading(false);
      }
    }
  }, []);

  useEffect(() => {
    function refreshWhenVisible() {
      if (document.visibilityState === 'visible') void refresh();
    }

    void refresh();
    document.addEventListener('visibilitychange', refreshWhenVisible);
    window.addEventListener('focus', refreshWhenVisible);
    return () => {
      request.current?.abort();
      request.current = null;
      document.removeEventListener('visibilitychange', refreshWhenVisible);
      window.removeEventListener('focus', refreshWhenVisible);
    };
  }, [refresh]);

  // An empty success normally hides the section, but must not remove a focused retry.
  if (!error && !items.length && !refreshFocused) return null;
  return (
    <section aria-labelledby="proactive-brief-title" className="min-w-0 space-y-3">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id="proactive-brief-title" className="type-title-md">
            主动事项与待办
          </h2>
          <p className="type-body-sm mt-1 text-muted-foreground">
            已到简报时间的事项，以及你留在待办里的事项。
          </p>
        </div>
        <Button
          type="button"
          variant="clear"
          color="default"
          size="sm"
          className="max-lg:min-h-11"
          aria-disabled={reading}
          aria-busy={reading}
          onClick={() => void refresh()}
          onFocus={() => setRefreshFocused(true)}
          onBlur={() => setRefreshFocused(false)}
        >
          <RefreshCw
            aria-hidden="true"
            className={reading ? 'size-4 motion-safe:animate-spin' : 'size-4'}
          />
          {error ? '重新读取' : '刷新'}
        </Button>
      </header>
      {error && <ErrorNotice message={error} />}
      {items.length > 0 ? (
        <ul className="along-workspace-card divide-y divide-separator">
          {items.map((item) => {
            const availableAt = formatLocalTime(item.availableAt);
            return (
              <li key={item.id} className="min-w-0 px-4 py-3">
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1">
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2">
                    <Link
                      href={botHref(item.botId, item.conversationId)}
                      className="type-title-sm min-w-0 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-lg:inline-flex max-lg:min-h-11 max-lg:items-center"
                    >
                      {item.title}
                    </Link>
                    <Badge variant="glass">{matterStatusLabel[item.status]}</Badge>
                  </div>
                  {availableAt && (
                    <time
                      dateTime={item.availableAt}
                      className="type-body-sm text-muted-foreground tabular-nums"
                    >
                      {availableAt}
                    </time>
                  )}
                </div>
                <p className="type-body-sm mt-1 whitespace-pre-wrap">{item.summary}</p>
                {item.waitingFor && (
                  <p className="type-body-sm mt-1 text-muted-foreground">等待：{item.waitingFor}</p>
                )}
              </li>
            );
          })}
        </ul>
      ) : !error ? (
        <p className="along-workspace-card type-body-sm px-4 py-3 text-muted-foreground">
          暂无主动事项与待办
        </p>
      ) : null}
    </section>
  );
}
