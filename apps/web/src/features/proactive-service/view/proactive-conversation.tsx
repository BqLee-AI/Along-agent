'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ChevronDown } from 'lucide-react';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Textarea } from '@lorelum/lumen-ui/components/textarea';
import type { PersonalBot } from '@/features/conversations/model/personal-bot';
import { BotAvatar } from '@/shared/ui/workspace-icons';
import { formatLocalTime } from '@/shared/format/local-time';
import { safeHttpsUrl } from '@/shared/http/safe-url';
import {
  matterStatusLabel,
  proactiveApi,
  type ProactiveFeedback,
  type ProactiveMatter,
} from '../model/proactive-service';

const actions = [
  ['continue', '继续这件事'],
  ['later', '稍后再看'],
  ['brief', '放入晚报'],
  ['todo', '放入待办'],
  ['stop', '停止关注'],
] as const;
const deliveryLabel = {
  pending: '已排队，尚未发送',
  sending: '正在联系微信渠道',
  accepted: '微信渠道已受理；未确认手机实收',
  failed: '微信渠道未接受',
  unknown: '微信送达结果未知；不会自动重发',
  skipped: '未向微信发送',
} as const;
type State =
  | { type: 'loading' }
  | { type: 'issue'; matter: ProactiveMatter }
  | { type: 'error'; message: string };

export function ProactiveConversation({
  conversationId,
  bot,
}: {
  conversationId: string;
  bot?: PersonalBot;
}) {
  const [state, setState] = useState<State>({ type: 'loading' });
  const [retry, setRetry] = useState(0);
  const reading = useRef(false);
  const [retrying, setRetrying] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedbackError, setFeedbackError] = useState('');
  const [failed, setFailed] = useState<ProactiveFeedback | null>(null);
  const [receipt, setReceipt] = useState('');
  const [confirmStop, setConfirmStop] = useState(false);

  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function read() {
      reading.current = true;
      try {
        const matter = await proactiveApi.matter(conversationId, abort.signal);
        if (abort.signal.aborted) return;
        if (!matter) {
          setState({ type: 'error', message: '暂时无法读取主动事项。' });
          return;
        }
        setState({ type: 'issue', matter });
        if (matter.status !== 'stopped') {
          const pending = matter.replies.some((reply) => reply.state === 'pending');
          timer = setTimeout(
            () => {
              void read();
            },
            pending ? 4000 : 15000,
          );
        }
      } catch (problem) {
        if (!abort.signal.aborted)
          setState({
            type: 'error',
            message: problem instanceof Error ? problem.message : '暂时无法读取主动事项。',
          });
      } finally {
        if (!abort.signal.aborted) {
          reading.current = false;
          setRetrying(false);
        }
      }
    }
    void read();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [conversationId, retry]);

  async function record(input: ProactiveFeedback) {
    if (busy) return;
    setBusy(true);
    setFeedbackError('');
    setReceipt('');
    try {
      await proactiveApi.feedback(conversationId, input);
      setFailed(null);
      if (input.command === 'reply')
        setText((current) => (current.trim() === input.text ? '' : current));
      setConfirmStop(false);
      setReceipt(
        input.command === 'reply' ? '已记录你的回复，等待后台核对。' : '已记录对这件事的设置。',
      );
      setRetry((value) => value + 1);
    } catch (problem) {
      setFailed(input);
      setFeedbackError(problem instanceof Error ? problem.message : '暂时无法记录反馈。');
    } finally {
      setBusy(false);
    }
  }

  function reply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!text.trim()) return;
    const body = text.trim();
    void record(
      failed?.command === 'reply' && failed.text === body
        ? failed
        : { id: crypto.randomUUID(), command: 'reply', text: body },
    );
  }

  if (state.type === 'loading')
    return (
      <p role="status" className="text-sm text-muted-foreground">
        正在读取主动事项…
      </p>
    );
  if (state.type === 'error')
    return (
      <div role="alert" className="along-workspace-card space-y-2 p-4 text-sm">
        <p>{state.message}</p>
        <Button
          type="button"
          disabled={retrying}
          onClick={() => {
            if (reading.current) return;
            reading.current = true;
            setRetrying(true);
            setRetry((value) => value + 1);
          }}
        >
          重试读取事项
        </Button>
      </div>
    );
  const { matter } = state;
  return (
    <section
      aria-label="主动事项"
      className="along-workspace-card min-w-0 space-y-4 p-4 [overflow-wrap:anywhere]"
    >
      <header>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {bot && <BotAvatar id={bot.id} avatar={bot.config.avatar} className="size-9" />}
          <h2 className="text-lg font-semibold">
            {matter.availability === 'available' ? matter.title : '主动事项'}
          </h2>
          <Badge>{matterStatusLabel[matter.status]}</Badge>
        </div>
        {matter.availability === 'available' ? (
          <>
            <p className="mt-1 whitespace-pre-wrap text-sm">{matter.summary}</p>
            {matter.whyNow && (
              <p className="mt-2 text-sm text-muted-foreground">
                <strong>为什么现在：</strong>
                {matter.whyNow}
              </p>
            )}
            {matter.waitingFor && (
              <p className="mt-2 text-sm">
                <strong>仍在等待：</strong>
                {matter.waitingFor}
              </p>
            )}
            {matter.deadline && (
              <p className="mt-2 text-sm text-muted-foreground">
                有用截止时间：
                <time dateTime={matter.deadline}>
                  {formatLocalTime(matter.deadline) ?? matter.deadline}
                </time>
              </p>
            )}
            {matter.delivery && (
              <p className="mt-2 text-sm text-muted-foreground">
                最近一次微信提示：{deliveryLabel[matter.delivery]}
              </p>
            )}
          </>
        ) : (
          <p className="mt-1 text-sm text-muted-foreground">
            {matter.status === 'stopped'
              ? '不会再主动跟进这件事。'
              : '无法核验当前资料或授权；依据与草稿暂不显示。'}
          </p>
        )}
      </header>
      {matter.availability === 'available' && matter.draftRevision !== null && (
        <a
          className="along-control inline-flex min-h-11 items-center gap-2 rounded-control border border-border px-3 py-2 text-sm underline underline-offset-2"
          href={proactiveApi.draftHref(matter.id, matter.draftRevision)}
          download
        >
          下载私人草稿 · 第 {matter.draftRevision} 版（Markdown）
        </a>
      )}
      {matter.availability === 'available' && matter.citations.length > 0 && (
        <details className="group rounded-control border border-border px-3">
          <summary className="flex min-h-11 cursor-pointer items-center gap-2 text-sm font-medium">
            <ChevronDown aria-hidden="true" className="size-4 -rotate-90 group-open:rotate-0" />
            核对依据（{matter.citations.length}）
          </summary>
          <ul className="space-y-3 border-t border-border py-3 text-sm">
            {matter.citations.map((citation, index) => {
              const url = safeHttpsUrl(citation.url);
              const date = citation.modifiedAt ?? citation.observedAt;
              return (
                <li key={`${citation.sourceId}:${citation.paragraph}:${index}`}>
                  {url ? (
                    <a
                      className="underline"
                      href={url.href}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {citation.title}
                    </a>
                  ) : (
                    <strong>{citation.title}</strong>
                  )}
                  <p className="text-xs text-muted-foreground">
                    版本 {citation.version} · {citation.modifiedAt ? '更新时间' : '查看时间'}{' '}
                    <time dateTime={date}>{formatLocalTime(date) ?? date}</time>
                  </p>
                  <blockquote className="my-1 border-s-2 border-border ps-3">
                    {citation.quote}
                  </blockquote>
                </li>
              );
            })}
          </ul>
        </details>
      )}
      {matter.replies.length > 0 && (
        <ol aria-label="你对原事项的回复" className="space-y-2 border-t border-border pt-3">
          {matter.replies.map((entry) => (
            <li key={entry.id} className="rounded-control border border-border p-3 text-sm">
              <p className="whitespace-pre-wrap">{entry.text}</p>
              <p className="mt-1 text-xs text-muted-foreground">
                {entry.state === 'pending'
                  ? '等待核对'
                  : entry.state === 'cancelled'
                    ? '此条回复未处理'
                    : '已处理'}
              </p>
            </li>
          ))}
        </ol>
      )}
      {matter.status !== 'stopped' && (
        <>
          <div className="flex flex-wrap gap-2">
            {actions.map(([command, label]) => (
              <Button
                key={command}
                type="button"
                variant="flat"
                disabled={busy}
                onClick={() => {
                  if (command === 'stop') {
                    setConfirmStop(true);
                    return;
                  }
                  void record(
                    failed?.command === command ? failed : { id: crypto.randomUUID(), command },
                  );
                }}
              >
                {label}
              </Button>
            ))}
          </div>
          {confirmStop && (
            <div className="space-y-2 rounded-control border border-border p-3">
              <p className="text-sm">
                停止后，不会继续检查这件事，也不会再投递；其他事项不受影响。
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  color="danger"
                  variant="flat"
                  disabled={busy}
                  onClick={() => {
                    void record(
                      failed?.command === 'stop'
                        ? failed
                        : { id: crypto.randomUUID(), command: 'stop' },
                    );
                  }}
                >
                  确认停止
                </Button>
                <Button type="button" variant="flat" onClick={() => setConfirmStop(false)}>
                  返回
                </Button>
              </div>
            </div>
          )}
          <form onSubmit={reply} className="space-y-2 border-t border-border pt-4">
            <label htmlFor={`proactive-reply-${matter.id}`} className="block text-sm font-medium">
              回复这件事
            </label>
            <Textarea
              id={`proactive-reply-${matter.id}`}
              className="block min-h-20 w-full rounded-control border border-border bg-background p-3"
              rows={3}
              maxLength={2000}
              value={text}
              onChange={(event) => setText(event.currentTarget.value)}
            />
            <Button type="submit" disabled={busy || !text.trim()}>
              提交回复
            </Button>
          </form>
        </>
      )}
      {feedbackError && (
        <p role="alert" className="text-sm text-destructive">
          {feedbackError}
        </p>
      )}
      <p role="status" className="text-sm text-muted-foreground">
        {busy ? '正在记录…' : receipt}
      </p>
    </section>
  );
}
