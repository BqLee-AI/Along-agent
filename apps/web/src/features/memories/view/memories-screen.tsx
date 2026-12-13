'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, NotebookPen, Pencil, Plus, RefreshCw, X } from 'lucide-react';
import type { MessageHistoryItem } from '@along/contracts';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Label } from '@lorelum/lumen-ui/components/label';
import { Select } from '@lorelum/lumen-ui/components/select';
import { Textarea } from '@lorelum/lumen-ui/components/textarea';
import Link from '@/shell/view/workspace-link';
import { ApiReadError } from '@/shared/http/client';
import { useHistoryPage } from '@/shared/http/use-page';
import { WorkspaceEmpty } from '@/shared/ui/workspace-icons';
import { ErrorNotice, PageHeading } from '@/shared/ui/page';
import { ReadControls } from '@/shared/ui/read-controls';
import {
  correctManualMemory,
  correctMemory,
  createMemory,
  readMemories,
  readMemory,
  readSourceMessages,
  stopMemory,
} from '../model/memory';
import type { ConversationMemory, ManualMemory, ManualMemoryInput, Memory } from '../model/memory';
import { AccountMemoryPanel } from './account-memory-panel';
import { ProactiveSettings } from '@/features/proactive-service/view/proactive-settings';

const categoryLabels: Record<ManualMemoryInput['category'], string> = {
  project: '项目',
  preference: '偏好',
  goal: '目标',
};

const manualCategories = Object.entries(categoryLabels).map(([value, label]) => ({
  value: value as ManualMemoryInput['category'],
  label,
}));

const memorySections = {
  account: '共享记忆',
  proactive: '主动服务',
  existing: '原有记忆',
} as const;

function ManualMemoryForm({
  initial,
  busy,
  saveDisabled = false,
  onSave,
}: {
  initial?: ManualMemory;
  busy: boolean;
  saveDisabled?: boolean;
  onSave: (input: ManualMemoryInput) => Promise<void>;
}) {
  const id = useId();
  const [category, setCategory] = useState<ManualMemoryInput['category'] | ''>(
    initial?.category ?? '',
  );
  const [content, setContent] = useState(initial?.content ?? '');
  const canSave =
    !busy &&
    !saveDisabled &&
    category !== '' &&
    content.trim() !== '' &&
    (category !== initial?.category || content !== initial?.content);
  return (
    <form
      aria-label={initial ? '更正手动记忆' : '添加记忆'}
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (canSave) void onSave({ category, content });
      }}
    >
      <div className="grid gap-2">
        <Label htmlFor={`${id}-category`}>分类</Label>
        <Select
          items={manualCategories}
          value={category || null}
          disabled={busy}
          onValueChange={(value) => setCategory(value ?? '')}
        >
          <Select.Trigger id={`${id}-category`} className="w-full">
            <Select.Value placeholder="请选择分类" />
          </Select.Trigger>
          <Select.Content className="!bg-popover">
            {manualCategories.map(({ value, label }) => (
              <Select.Item key={value} value={value}>
                {label}
              </Select.Item>
            ))}
          </Select.Content>
        </Select>
      </div>
      <div className="grid gap-2">
        <Label htmlFor={`${id}-content`}>记忆内容</Label>
        <Textarea
          id={`${id}-content`}
          className="w-full resize-y"
          value={content}
          onChange={(event) => setContent(event.currentTarget.value)}
          rows={4}
          maxLength={12000}
          required
          disabled={busy}
        />
      </div>
      <Button type="submit" disabled={!canSave}>
        {busy ? '正在保存…' : initial ? '保存更正' : '保存记忆'}
      </Button>
    </form>
  );
}

function Correction({
  memory,
  busy,
  onCorrect,
}: {
  memory: ConversationMemory;
  busy: boolean;
  onCorrect: (source: MessageHistoryItem & { role: 'user' }) => Promise<void>;
}) {
  const [chosen, setChosen] = useState<string | null>(null);
  const loader = useCallback(
    async (cursor: string | null, signal: AbortSignal) => {
      const page = await readSourceMessages(memory.conversationId, cursor, signal);
      return { items: page.items, nextCursor: page.next_cursor };
    },
    [memory.conversationId],
  );
  const { state, read } = useHistoryPage<MessageHistoryItem>(
    `memory-source:${memory.conversationId}`,
    loader,
  );
  const selected = state.items.find((message) => message.message_id === chosen);
  return (
    <section className="space-y-3 border-t border-separator pt-4" aria-label="选择更正来源">
      <p>先在来源会话写下更正，再在这里选择。消息原文会作为新记忆。</p>
      <Link
        className="inline-flex min-h-11 items-center text-primary underline"
        href={`/conversations?${new URLSearchParams({ conversation_id: memory.conversationId })}`}
      >
        打开来源会话
      </Link>
      <fieldset disabled={busy || state.reading} className="space-y-3">
        <legend className="font-medium">选择更正消息</legend>
        {state.items
          .filter((message) => message.role === 'user')
          .map((message) => (
            <label
              key={message.message_id}
              className="along-control flex cursor-pointer gap-3 rounded-lg border border-border p-3 has-checked:border-primary has-checked:bg-(--along-selection)"
            >
              <input
                type="radio"
                name={`correction-${memory.id}`}
                value={message.message_id}
                checked={chosen === message.message_id}
                onChange={() => setChosen(message.message_id)}
              />
              <span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
                {message.content}
                <span className="block text-xs text-muted-foreground">{message.created_at}</span>
              </span>
            </label>
          ))}
      </fieldset>
      {state.loaded && !state.error && !state.items.some((item) => item.role === 'user') ? (
        <p className="along-feedback text-muted-foreground">没有可选消息。先在来源会话写下更正。</p>
      ) : null}
      <ReadControls state={state} read={read} label="来源消息" />
      <Button
        disabled={
          busy ||
          state.reading ||
          Boolean(state.error) ||
          !selected ||
          selected.role !== 'user' ||
          !selected.content.trim() ||
          selected.content.length > 12000
        }
        onClick={() => {
          if (
            selected?.role === 'user' &&
            selected.content.trim() &&
            selected.content.length <= 12000
          )
            void onCorrect({ ...selected, role: 'user' });
        }}
      >
        {busy ? '正在保存…' : '保存更正'}
      </Button>
      {selected && selected.content.length > 12000 ? (
        <p role="alert" className="along-feedback">
          消息过长，请在来源会话写一条较短的更正。
        </p>
      ) : null}
    </section>
  );
}

function MemoryCard({
  item,
  changed,
}: {
  item: Memory;
  changed: (stoppedId?: string) => Promise<void>;
}) {
  const [readback, setReadback] = useState<Memory | null>(null);
  const memory = readback && readback.revision >= item.revision ? readback : item;
  const [detail, setDetail] = useState(false);
  const [editingRevision, setEditingRevision] = useState<number | null>(null);
  const correcting = editingRevision !== null;
  const manual = memory.sourceKind === 'manual';
  const staleManualDraft = manual && correcting && editingRevision !== memory.revision;
  const [confirmStop, setConfirmStop] = useState(false);
  const [busy, setBusy] = useState(false);
  const [needsRead, setNeedsRead] = useState(false);
  const [stopped, setStopped] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function perform(
    action:
      | { kind: 'detail' | 'stop' }
      | { kind: 'correct'; source: MessageHistoryItem & { role: 'user' } }
      | { kind: 'correct-manual'; input: ManualMemoryInput },
  ) {
    if (
      request.current ||
      (action.kind !== 'detail' && (needsRead || stopped)) ||
      (action.kind === 'correct-manual' && editingRevision !== memory.revision)
    )
      return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (action.kind === 'detail') {
        const current = await readMemory(memory.id, controller.signal);
        if (!controller.signal.aborted) {
          setReadback(current);
          setDetail(true);
          setNeedsRead(false);
        }
      } else if (action.kind === 'stop') {
        await stopMemory(memory, controller.signal);
        if (!controller.signal.aborted) {
          setStopped(true);
          setConfirmStop(false);
          setNotice('已停止使用这条记忆。');
          await changed(memory.id);
        }
      } else {
        const current =
          action.kind === 'correct-manual' && memory.sourceKind === 'manual'
            ? await correctManualMemory(memory, action.input, controller.signal)
            : action.kind === 'correct' && memory.sourceKind !== 'manual'
              ? await correctMemory(memory, action.source, controller.signal)
              : null;
        if (!current) return;
        if (!controller.signal.aborted) {
          setReadback(current);
          setEditingRevision(null);
          setNotice('已保存更正。');
          if (!manual) await changed();
        }
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        const message = failure instanceof Error ? failure.message : '操作失败。';
        if (action.kind !== 'detail') setNeedsRead(true);
        setError(action.kind === 'detail' ? message : `${message} 请先重新读取，再决定是否重试。`);
      }
    } finally {
      if (request.current === controller) request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return (
    <li>
      <article
        className="along-workspace-card min-w-0 space-y-4 p-4 text-sm leading-6 [overflow-wrap:anywhere]"
        aria-busy={busy}
      >
        <p className="whitespace-pre-wrap">{memory.content}</p>
        {memory.sourceKind === 'manual' ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-secondary-foreground">
            <span className="rounded-full bg-(--along-selection) px-2.5 py-0.5 font-medium text-brand-ink">
              {categoryLabels[memory.category]}
            </span>
            手动添加
          </div>
        ) : null}
        <details className="along-disclosure text-xs text-secondary-foreground">
          <summary className="along-control group inline-flex min-h-8 cursor-pointer list-none items-center gap-1.5 rounded-control focus-visible:outline-2 focus-visible:outline-ring max-lg:min-h-11 [&::-webkit-details-marker]:hidden">
            <ChevronDown className="size-3.5 group-open:rotate-180" aria-hidden="true" />
            来源与版本
          </summary>
          <dl className="space-y-1 pt-1">
            <div>
              <dt className="inline">来源：</dt>
              <dd className="inline">
                {memory.sourceKind === 'manual' ? (
                  '本人手动添加'
                ) : (
                  <>
                    {memory.sourceKind === 'explicit' ? '对话中明确记住' : '从对话摘要提取'} ·{' '}
                    <Link
                      className="text-primary underline"
                      href={`/conversations?${new URLSearchParams({ conversation_id: memory.conversationId })}`}
                    >
                      查看来源会话
                    </Link>
                  </>
                )}
              </dd>
            </div>
            {memory.sourceKind !== 'manual' ? (
              <div>
                <dt className="inline">来源消息：</dt>
                <dd className="inline">{memory.messageIds.join('、')}</dd>
              </div>
            ) : null}
            <div>
              <dt className="inline">创建：</dt>
              <dd className="inline">
                <time dateTime={memory.createdAt}>{memory.createdAt}</time>
              </dd>
            </div>
            <div>
              <dt className="inline">修订：</dt>
              <dd className="inline">
                第 {memory.revision} 版 ·{' '}
                <time dateTime={memory.updatedAt}>{memory.updatedAt}</time>
              </dd>
            </div>
            {memory.expiresAt ? (
              <div>
                <dt className="inline">到期：</dt>
                <dd className="inline">
                  <time dateTime={memory.expiresAt}>{memory.expiresAt}</time>
                </dd>
              </div>
            ) : null}
            {detail ? (
              <div>
                <dt className="inline">记忆 ID：</dt>
                <dd className="inline">{memory.id}</dd>
              </div>
            ) : null}
          </dl>
          <Button
            variant="clear"
            color="default"
            disabled={busy}
            onClick={() => void perform({ kind: 'detail' })}
          >
            <RefreshCw className="size-4" aria-hidden="true" />
            刷新这条记忆
          </Button>
        </details>
        {error && !(manual && correcting) ? <ErrorNotice message={error} /> : null}
        {notice ? (
          <p role="status" className="along-feedback">
            {notice}
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2 border-t border-separator pt-2">
          <Button
            variant="clear"
            color="default"
            aria-expanded={correcting}
            disabled={busy || (!correcting && (needsRead || stopped))}
            onClick={() => {
              setEditingRevision(correcting ? null : memory.revision);
              setConfirmStop(false);
            }}
          >
            <Pencil className="size-4" aria-hidden="true" />
            {correcting ? '收起更正' : '更正记忆'}
          </Button>
          <Button
            variant="clear"
            color="default"
            aria-expanded={confirmStop}
            disabled={busy || needsRead || stopped}
            onClick={() => {
              setConfirmStop(!confirmStop);
              setEditingRevision(null);
            }}
          >
            停止使用
          </Button>
          {needsRead && (
            <Button
              variant="glass"
              disabled={busy}
              onClick={() => void perform({ kind: 'detail' })}
            >
              重新读取
            </Button>
          )}
        </div>
        {confirmStop ? (
          <div className="along-reveal space-y-2">
            <p>助理将不再使用这条记忆。{manual ? null : '原会话不会被删除。'}</p>
            <div className="flex flex-wrap gap-2">
              <Button variant="glass" disabled={busy} onClick={() => setConfirmStop(false)}>
                取消
              </Button>
              <Button
                color="danger"
                disabled={busy || needsRead || stopped}
                onClick={() => void perform({ kind: 'stop' })}
              >
                {busy ? '正在停止…' : '确认停止使用'}
              </Button>
            </div>
          </div>
        ) : null}
        {correcting &&
          (memory.sourceKind === 'manual' ? (
            <div className="along-reveal space-y-3 border-t border-separator pt-4">
              {staleManualDraft ? (
                <div className="space-y-2">
                  <p role="status">
                    记忆已有新修订。请比较上方内容和保留的草稿，再决定是否继续更正。
                  </p>
                  <Button
                    type="button"
                    variant="glass"
                    color="default"
                    disabled={busy || needsRead || stopped}
                    onClick={() => setEditingRevision(memory.revision)}
                  >
                    基于最新修订继续编辑
                  </Button>
                </div>
              ) : null}
              <ManualMemoryForm
                initial={memory}
                busy={busy}
                saveDisabled={needsRead || stopped || staleManualDraft}
                onSave={(input) => perform({ kind: 'correct-manual', input })}
              />
              {error ? <ErrorNotice message={error} /> : null}
            </div>
          ) : (
            <div className="along-reveal">
              <Correction
                key={`${memory.id}:${memory.revision}`}
                memory={memory}
                busy={busy || needsRead || stopped}
                onCorrect={(source) => perform({ kind: 'correct', source })}
              />
            </div>
          ))}
      </article>
    </li>
  );
}

export default function MemoriesScreen({
  initialSection = 'account',
}: {
  initialSection?: keyof typeof memorySections;
}) {
  const [selectedSection, setSection] = useState<keyof typeof memorySections>();
  const section = selectedSection ?? initialSection;
  const [authorizationRevision, setAuthorizationRevision] = useState(0);
  const [adding, setAdding] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [created, setCreated] = useState<ManualMemory[]>([]);
  const pendingCreate = useRef<(ManualMemoryInput & { idempotencyKey: string }) | null>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  const loader = useCallback(async (cursor: string | null, signal: AbortSignal) => {
    const page = await readMemories(cursor, signal);
    // A successful read replaces receipts only inside the UUID range it covered.
    if (!signal.aborted) {
      setCreated((current) =>
        current.filter(
          ({ id }) =>
            (cursor !== null && id <= cursor) || (page.nextCursor !== null && id > page.nextCursor),
        ),
      );
    }
    return { items: page.items, nextCursor: page.nextCursor };
  }, []);
  const { state, read } = useHistoryPage<Memory>('memories', loader);
  const items = [
    ...created.filter((entry) => !state.items.some((item) => item.id === entry.id)),
    ...state.items,
  ];

  async function addMemory(input: ManualMemoryInput) {
    if (request.current) return;
    const controller = new AbortController();
    const previous = pendingCreate.current;
    const submission =
      previous?.category === input.category && previous.content === input.content
        ? previous
        : { ...input, idempotencyKey: crypto.randomUUID() };
    pendingCreate.current = submission;
    request.current = controller;
    setSaving(true);
    setError(null);
    try {
      const memory = await createMemory(submission, controller.signal);
      if (!controller.signal.aborted) {
        pendingCreate.current = null;
        setCreated((current) => [memory, ...current.filter((item) => item.id !== memory.id)]);
        setSaved(true);
        setAdding(false);
        void read(true);
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        if (failure instanceof ApiReadError && failure.status === 409) {
          setError('这次提交与已保存的记忆冲突。草稿已保留，请先核对记忆列表。');
          void read(true);
        } else {
          setError(
            `${failure instanceof Error ? failure.message : '未能确认保存结果。'} 草稿已保留，可按原内容重试。`,
          );
        }
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setSaving(false);
    }
  }

  return (
    <section className="min-w-0 space-y-6 text-sm leading-6">
      <PageHeading title="记忆" />
      <div
        role="group"
        aria-label="记忆分类"
        className="flex flex-wrap gap-1 border-b border-separator pb-2"
      >
        {(Object.keys(memorySections) as (keyof typeof memorySections)[]).map((value) => (
          <Button
            key={value}
            type="button"
            variant={section === value ? 'glass' : 'clear'}
            color="default"
            aria-pressed={section === value}
            aria-controls={`memory-section-${value}`}
            onClick={() => setSection(value)}
          >
            {memorySections[value]}
          </Button>
        ))}
      </div>
      <div id="memory-section-account" hidden={section !== 'account'}>
        <AccountMemoryPanel
          onAuthorizationSaved={() => setAuthorizationRevision((value) => value + 1)}
        />
      </div>
      <div id="memory-section-proactive" hidden={section !== 'proactive'}>
        <ProactiveSettings authorizationRevision={authorizationRevision} />
      </div>
      <section
        id="memory-section-existing"
        hidden={section !== 'existing'}
        aria-labelledby="existing-memory-heading"
        className="space-y-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="existing-memory-heading" className="type-title-sm">
            原有记忆
          </h2>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="glass"
              color="default"
              disabled={state.reading}
              onClick={() => void read(true)}
            >
              <RefreshCw className="size-4" aria-hidden="true" />
              刷新
            </Button>
            <Button
              type="button"
              variant={adding ? 'glass' : undefined}
              aria-expanded={adding}
              aria-controls={adding ? 'manual-memory-editor' : undefined}
              disabled={saving}
              onClick={() => {
                setAdding(!adding);
                setError(null);
                setSaved(false);
              }}
            >
              {adding ? <X aria-hidden="true" /> : <Plus aria-hidden="true" />}
              {adding ? '取消添加' : '添加记忆'}
            </Button>
          </div>
        </div>
        {adding ? (
          <div
            id="manual-memory-editor"
            className="along-reveal along-workspace-card space-y-3 p-4 sm:p-5"
            aria-busy={saving}
          >
            <ManualMemoryForm busy={saving} onSave={addMemory} />
            {error ? <ErrorNotice message={error} /> : null}
          </div>
        ) : null}
        {saved ? (
          <p role="status" className="along-feedback text-brand-ink">
            记忆已保存。
          </p>
        ) : null}
        {state.loaded && !state.error && items.length === 0 && !adding ? (
          <WorkspaceEmpty icon={NotebookPen} title="暂无正在使用的记忆" />
        ) : null}
        <ul className="space-y-3" aria-label="正在使用的记忆">
          {items.map((item) => (
            <MemoryCard
              key={item.id}
              item={item}
              changed={(stoppedId) => {
                if (stoppedId)
                  setCreated((current) => current.filter(({ id }) => id !== stoppedId));
                return read(true);
              }}
            />
          ))}
        </ul>
        <ReadControls state={state} read={read} label="记忆" compact showRefresh={false} />
      </section>
    </section>
  );
}
