'use client';

import { Bot, ChevronRight } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import Link from '@/shell/view/workspace-link';
import { ErrorNotice } from '@/shared/ui/page';
import { BotAvatar, SectionIcon, WorkspaceEmpty } from '@/shared/ui/workspace-icons';
import { botHref } from '../model/personal-bot';
import { usePersonalBotList } from '../viewmodel/personal-bot-list-context';

export function AssistantScreen() {
  const { state, read } = usePersonalBotList();
  return (
    <div className="min-w-0">
      <header className="relative mb-6 flex flex-col items-center gap-3 text-center">
        <SectionIcon icon={Bot} className="size-14 rounded-2xl" />
        <h1 tabIndex={-1} className="text-xl font-semibold tracking-tight">
          助理
        </h1>
        <Button
          variant="glass"
          color="default"
          render={<Link href="/conversations" />}
          nativeButton={false}
          className="rounded-full @sm/workspace:absolute @sm/workspace:right-0 @sm/workspace:bottom-0"
        >
          Bot 管理
        </Button>
      </header>
      {state.error ? (
        <ErrorNotice message={state.error}>
          <Button variant="glass" disabled={state.reading} onClick={() => void read(true)}>
            重试
          </Button>
        </ErrorNotice>
      ) : !state.loaded ? (
        <p role="status" className="text-sm text-muted-foreground">
          正在读取 Bot…
        </p>
      ) : state.items.length === 0 ? (
        <WorkspaceEmpty icon={Bot} title="还没有 Bot" />
      ) : (
        <ul aria-label="我的 Bot" className="grid grid-cols-1 gap-2.5">
          {state.items.map(({ id, config }) => (
            <li key={id}>
              <Link
                href={botHref(id)}
                className="along-control along-workspace-card flex min-h-18 items-center gap-3 px-4 py-2 focus-visible:outline-2 focus-visible:outline-ring"
              >
                <BotAvatar id={id} avatar={config.avatar} className="size-9" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{config.name}</span>
                  {config.introduction ? (
                    <span className="block truncate text-xs text-muted-foreground">
                      {config.introduction}
                    </span>
                  ) : null}
                </span>
                <ChevronRight
                  aria-hidden="true"
                  className="size-4 shrink-0 text-muted-foreground"
                />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
