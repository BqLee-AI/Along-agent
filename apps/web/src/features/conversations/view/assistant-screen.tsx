'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { ChevronRight, Pencil, Plus } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import Link from '@/shell/view/workspace-link';
import { EmptyState, ErrorNotice, PageHeading } from '@/shared/ui/page';
import { BotAvatar } from '@/shared/ui/workspace-icons';
import { botHref, type PersonalBot } from '../model/personal-bot';
import { usePersonalBotList } from '../viewmodel/personal-bot-list-context';
import { PersonalBotSettings } from './personal-bot-settings';

export function AssistantScreen() {
  const router = useRouter();
  const { state, read } = usePersonalBotList();
  const [editor, setEditor] = useState<PersonalBot | 'create' | null>(null);
  return (
    <div className="min-w-0">
      <PageHeading
        title="我的 Bot"
        actions={
          <Button
            type="button"
            variant="solid"
            className="along-primary-action"
            onClick={() => setEditor('create')}
          >
            <Plus className="size-4" aria-hidden="true" />
            新建 Bot
          </Button>
        }
      />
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
        <div className="rounded-(--radius) bg-surface">
          <EmptyState title="还没有 Bot" description="新建一个 Bot，即可设置它的角色并开始对话。" />
        </div>
      ) : (
        <ul aria-label="我的 Bot" className="along-record-list along-stagger">
          {state.items.map((bot) => (
            <li key={bot.id} className="group flex min-w-0 items-center gap-1 px-2">
              <Link
                href={botHref(bot.id)}
                className="along-control my-1 flex min-h-14 min-w-0 flex-1 items-center gap-3 rounded-lg px-2 py-2 hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
              >
                <BotAvatar id={bot.id} avatar={bot.config.avatar} className="size-9" />
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                  <span className="type-title-sm block">{bot.config.name}</span>
                  {bot.config.introduction ? (
                    <span className="type-body-sm line-clamp-2 text-muted-foreground">
                      {bot.config.introduction}
                    </span>
                  ) : null}
                </span>
                <ChevronRight
                  aria-hidden="true"
                  className="size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-hover:translate-x-0.5"
                />
              </Link>
              <Button
                type="button"
                variant="clear"
                color="default"
                size="icon"
                className="shrink-0 text-muted-foreground"
                aria-label={`编辑 ${bot.config.name}`}
                title="编辑 Bot"
                onClick={() => setEditor(bot)}
              >
                <Pencil className="size-4" aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
      )}
      {editor !== null ? (
        <PersonalBotSettings
          bot={editor === 'create' ? null : editor}
          inDialog
          onClose={() => setEditor(null)}
          onSaved={(bot) => {
            setEditor(null);
            void read(true);
            if (bot.opening_conversation_id)
              router.push(botHref(bot.id, bot.opening_conversation_id));
          }}
        />
      ) : null}
    </div>
  );
}
