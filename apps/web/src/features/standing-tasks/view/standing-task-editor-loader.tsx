'use client';

import { useCallback, useRef, useState } from 'react';
import Link from '@/shell/view/workspace-link';
import { MoreHorizontal, Repeat } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Popup } from '@lorelum/lumen-ui/components/popup';
import { ErrorNotice } from '@/shared/ui/page';
import {
  getExtensionStandingPrefill,
  getStandingOptions,
  getStandingPrefill,
  standingError,
  standingHref,
  type ReplyReference,
  type StandingTask,
} from '../model/standing-task';
import { useStandingResource } from '../viewmodel/use-standing-task';
import { StandingTaskEditor } from './standing-task-editor';
import { editorPanel, linkClass, muted } from './standing-task-presentation';

export function StandingEditorLoader({
  task,
  reference,
  prefillRef,
  scheduleDetails,
  embedded,
  onCancel,
  onSaved,
}: {
  task?: StandingTask;
  reference?: ReplyReference;
  prefillRef?: string;
  scheduleDetails?: unknown;
  embedded?: boolean;
  onCancel: () => void;
  onSaved: (task: StandingTask) => void;
}) {
  const conversationId = reference?.conversationId;
  const messageId = reference?.messageId;
  const load = useCallback(
    async (signal: AbortSignal) => {
      const [options, prefill] = await Promise.all([
        getStandingOptions(signal),
        conversationId && messageId
          ? getStandingPrefill({ conversationId, messageId }, signal)
          : prefillRef
            ? getExtensionStandingPrefill(prefillRef, signal)
            : undefined,
      ]);
      return { options, prefill };
    },
    [conversationId, messageId, prefillRef],
  );
  const resource = useStandingResource(load);
  if (!resource.value)
    return (
      <div className={editorPanel(embedded)}>
        {resource.error ? (
          <ErrorNotice message={standingError(resource.error)} />
        ) : (
          <p role="status" className={muted}>
            正在读取常事草稿与可用选项…
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          {resource.error ? (
            <Button
              type="button"
              variant="glass"
              color="default"
              disabled={resource.loading}
              onClick={resource.reload}
            >
              重试读取
            </Button>
          ) : null}
          <Button type="button" variant="clear" color="default" onClick={onCancel}>
            放弃草稿
          </Button>
        </div>
      </div>
    );
  return (
    <StandingTaskEditor
      {...resource.value}
      task={task}
      scheduleDetails={scheduleDetails}
      embedded={embedded}
      onCancel={onCancel}
      onSaved={onSaved}
    />
  );
}

export function ReplyStandingTaskAction({
  conversationId,
  messageId,
  compact = false,
}: ReplyReference & { compact?: boolean }) {
  const [open, setOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [saved, setSaved] = useState<StandingTask | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  return (
    <>
      {saved ? (
        <p role="status" className={muted}>
          常事已启用。{' '}
          <Link className={linkClass} href={standingHref(saved.id)}>
            查看常事
          </Link>
        </p>
      ) : compact ? (
        <Popup open={menuOpen} onOpenChange={setMenuOpen}>
          <Popup.Trigger
            ref={button}
            type="button"
            aria-label="更多回复操作"
            disabled={open}
            className="along-control inline-flex size-8 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50 max-lg:size-11"
          >
            <MoreHorizontal className="size-4" aria-hidden="true" />
          </Popup.Trigger>
          <Popup.Content
            material="panel"
            side="bottom"
            align="start"
            className="w-auto min-w-44 p-1.5"
          >
            <button
              type="button"
              disabled={open}
              onClick={() => {
                setMenuOpen(false);
                setOpen(true);
              }}
              className="along-control flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
            >
              <Repeat className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              按这个节奏定期办
            </button>
          </Popup.Content>
        </Popup>
      ) : (
        <Button
          ref={button}
          type="button"
          variant="clear"
          color="default"
          size="sm"
          className={`max-lg:min-h-11 ${muted}`}
          aria-expanded={open}
          disabled={open}
          onClick={() => setOpen(true)}
        >
          按这个节奏定期办
        </Button>
      )}
      {open ? (
        <div className="min-w-0 basis-full">
          <StandingEditorLoader
            reference={{ conversationId, messageId }}
            onCancel={() => {
              setOpen(false);
              requestAnimationFrame(() => button.current?.focus());
            }}
            onSaved={(task) => {
              setOpen(false);
              setSaved(task);
            }}
          />
        </div>
      ) : null}
    </>
  );
}
