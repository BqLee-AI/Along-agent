'use client';

import { useRef, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@lorelum/lumen-ui/components/button';
import { useAppQuery } from '@/shared/http/query-client';
import { useAsyncAction } from '@/shared/http/use-action';
import { EmptyState, ErrorNotice, PageHeading } from '@/shared/ui/page';
import WorkspaceLink from '@/shell/view/workspace-link';
import {
  botHref,
  createBotConversation,
  readBots,
} from '@/features/conversations/model/personal-bot';
import { readEdition } from '../model/news-api';
import { EditionStatuses } from './edition-statuses';

const sectionLabels = { topic: '主题新闻', local: '本地新闻' } as const;

export function EditionScreen({ id }: { id: string }) {
  const [choosing, setChoosing] = useState(false);
  const query = useAppQuery({
    queryKey: ['news', 'edition', id],
    queryFn: async ({ signal }) => {
      const value = await readEdition(id, signal);
      if (value.id !== id) throw new Error('简报响应与当前地址不匹配。');
      return value;
    },
  });

  const edition = query.data;
  const error = query.isError
    ? query.error instanceof Error
      ? query.error.message
      : '无法读取本期简报。'
    : '';

  return (
    <div className="mx-auto w-full min-w-0 max-w-3xl space-y-4 [overflow-wrap:anywhere]">
      <WorkspaceLink
        href="/news"
        className="inline-flex min-h-11 items-center text-sm text-brand-ink underline"
      >
        返回每日简报
      </WorkspaceLink>
      <PageHeading title={edition ? `${edition.local_date} 新闻简报` : '新闻简报'} />
      {error ? (
        <ErrorNotice message={error}>
          <Button
            type="button"
            variant="glass"
            color="default"
            onClick={() => void query.refetch()}
          >
            重新读取简报
          </Button>
        </ErrorNotice>
      ) : null}
      {!edition && !error ? (
        <p role="status" className="text-sm text-muted-foreground">
          正在读取简报…
        </p>
      ) : null}
      {edition ? (
        <>
          <EditionStatuses edition={edition} />
          {edition.items.length === 0 ? (
            <EmptyState
              title="本期没有新闻要点"
              description={
                edition.coverage === 'complete'
                  ? '本次采集没有找到符合条件的新闻。'
                  : '可用的来源未提供可展示的新闻。'
              }
            />
          ) : null}
          {(['topic', 'local'] as const).map((section) => {
            const items = edition.items.filter((item) => item.section === section);
            return items.length ? (
              <section
                key={section}
                aria-labelledby={`news-section-${section}`}
                className="space-y-2"
              >
                <h2 id={`news-section-${section}`} className="text-base font-semibold">
                  {sectionLabels[section]}
                </h2>
                <ul className="divide-y divide-separator rounded-lg border border-separator px-4">
                  {items.map((item, index) => (
                    <li key={`${section}-${index}`} className="space-y-2 py-4">
                      <p className="whitespace-pre-wrap text-sm leading-6">{item.summary}</p>
                      <ul aria-label="原文来源" className="flex flex-wrap gap-x-3">
                        {item.sources.map((source) => (
                          <li key={source.url}>
                            <a
                              href={source.url}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex min-h-8 items-center text-sm text-brand-ink underline focus-visible:outline-2 focus-visible:outline-ring"
                            >
                              {source.name}
                              <span className="sr-only">（在新标签页打开）</span>
                            </a>
                          </li>
                        ))}
                      </ul>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null;
          })}
          {choosing ? (
            <DiscussionForm editionId={edition.id} onCancel={() => setChoosing(false)} />
          ) : (
            <Button type="button" color="primary" onClick={() => setChoosing(true)}>
              和 Bot 讨论
            </Button>
          )}
        </>
      ) : null}
    </div>
  );
}

function DiscussionForm({ editionId, onCancel }: { editionId: string; onCancel: () => void }) {
  const router = useRouter();
  const [botId, setBotId] = useState('');
  const pending = useRef(new Map<string, string>());
  const botsQuery = useAppQuery({
    queryKey: ['news', 'discussion-bots'],
    queryFn: ({ signal }) => readBots(null, signal).then(({ items }) => items),
  });
  const createAction = useAsyncAction({
    formatError: (err, fallback) =>
      err instanceof Error ? err.message : (fallback ?? '无法创建对话。'),
  });

  const bots = botsQuery.data;
  const readError = botsQuery.isError
    ? botsQuery.error instanceof Error
      ? botsQuery.error.message
      : '无法读取 Bot 列表。'
    : '';

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!botId) return;
    const key = pending.current.get(botId) ?? crypto.randomUUID();
    pending.current.set(botId, key);
    void createAction.run(
      async (signal) => {
        const id = await createBotConversation(botId, key, signal);
        if (!signal.aborted) {
          router.push(`${botHref(botId, id)}&news_edition_id=${encodeURIComponent(editionId)}`);
        }
      },
      { fallbackError: '无法创建对话。' },
    );
  }

  return (
    <form
      onSubmit={submit}
      className="space-y-3 rounded-lg border border-separator p-4"
      aria-labelledby="discussion-heading"
    >
      <h2 id="discussion-heading" className="text-base font-semibold">
        选择 Bot 讨论本期简报
      </h2>
      <p className="text-sm text-muted-foreground">
        会先创建空对话。由你发送首条消息后，Bot 才会读取本期简报。
      </p>
      {!bots && !readError ? (
        <p role="status" className="text-sm text-muted-foreground">
          正在读取 Bot 列表…
        </p>
      ) : null}
      {readError ? (
        <ErrorNotice message={readError}>
          <Button
            type="button"
            variant="glass"
            color="default"
            onClick={() => void botsQuery.refetch()}
          >
            重新读取 Bot 列表
          </Button>
        </ErrorNotice>
      ) : null}
      {bots?.length === 0 ? (
        <p className="text-sm">
          目前没有 Bot。
          <WorkspaceLink className="text-brand-ink underline" href="/conversations">
            前往 Bot 列表创建
          </WorkspaceLink>
        </p>
      ) : null}
      {bots?.length ? (
        <div className="grid gap-1">
          <label htmlFor="discussion-bot" className="text-sm font-medium">
            已有 Bot
          </label>
          <select
            id="discussion-bot"
            required
            value={botId}
            onChange={(event) => setBotId(event.target.value)}
            disabled={createAction.busy}
            className="along-select along-control min-h-11 rounded-control border border-separator bg-background px-3 text-base focus-visible:outline-2 focus-visible:outline-ring"
          >
            <option value="">请选择</option>
            {bots.map((bot) => (
              <option key={bot.id} value={bot.id}>
                {bot.config.name}
              </option>
            ))}
          </select>
        </div>
      ) : null}
      {createAction.error ? <ErrorNotice message={createAction.error} /> : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" color="primary" disabled={!botId || createAction.busy}>
          {createAction.busy ? '正在创建对话…' : '创建讨论对话'}
        </Button>
        <Button
          type="button"
          variant="glass"
          color="default"
          disabled={createAction.busy}
          onClick={onCancel}
        >
          取消
        </Button>
      </div>
    </form>
  );
}
