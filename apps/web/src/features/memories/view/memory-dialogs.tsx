'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  BookOpen,
  Brain,
  CheckCircle2,
  ExternalLink,
  LoaderCircle,
  MessageSquareText,
  Pencil,
  Plus,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import { isAllowedPageContextUrl, type MessageHistoryItem } from '@along/contracts';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { Label } from '@lorelum/lumen-ui/components/label';
import { Select } from '@lorelum/lumen-ui/components/select';
import { Textarea } from '@lorelum/lumen-ui/components/textarea';
import { formatLocalTime } from '@/shared/format/local-time';
import { safeHttpsUrl } from '@/shared/http/safe-url';
import { useHistoryPage } from '@/shared/http/use-page';
import { ErrorNotice } from '@/shared/ui/page';
import { ReadControls } from '@/shared/ui/read-controls';
import Link from '@/shell/view/workspace-link';
import {
  accountCategories,
  changeAccountMemory,
  readAccountMemory,
  type AccountMemoryDetail,
  type AccountMemoryFields,
  type AccountMemorySettings,
  type AccountMemoryTopic,
  type saveAccountMemorySettings,
} from '../model/account-memory';
import {
  correctManualMemory,
  correctMemory,
  readMemory,
  readSourceMessages,
  stopMemory,
  type ConversationMemory,
  type ManualMemory,
  type ManualMemoryInput,
  type Memory,
} from '../model/memory';
import { AccountMemoryFieldsForm } from './account-memory-fields';
import { MemoryLearningForm } from './memory-learning-form';
import { ProactiveSettings } from '@/features/proactive-service/view/proactive-settings';

const statusLabels: Record<AccountMemoryTopic['status'], string> = {
  available: '生效中',
  withdrawn: '来源已撤回或改版',
  unavailable: '暂无法核验来源',
};

const manualCategoryLabels: Record<ManualMemoryInput['category'], string> = {
  project: '项目',
  preference: '偏好',
  goal: '目标',
};

const manualCategoryOptions = Object.entries(manualCategoryLabels).map(([value, label]) => ({
  value: value as ManualMemoryInput['category'],
  label,
}));

export type SelectedMemoryTarget =
  | { kind: 'account'; item: AccountMemoryTopic }
  | { kind: 'legacy'; item: Memory };

export function MemoryCreateDialog({
  open,
  busy,
  error,
  defaultCategory,
  onSave,
  onClose,
}: {
  open: boolean;
  busy: boolean;
  error: string | null;
  defaultCategory?: AccountMemoryFields['category'];
  onSave: (fields: AccountMemoryFields) => void;
  onClose: () => void;
}) {
  const popupRef = useRef<HTMLDivElement>(null);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <Dialog.Content
        material="panel"
        data-testid="memory-create-dialog"
        ref={popupRef}
        initialFocus={() => popupRef.current}
        showCloseButton={false}
        className="flex max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-xl! flex-col gap-0 overflow-hidden! rounded-[24px] border border-border p-0 shadow-xl outline-none focus-visible:outline-none"
      >
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-separator/85 bg-(--along-sidebar) px-5 py-4 sm:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <span
              className="grid size-10 shrink-0 place-items-center rounded-2xl bg-(--along-selection) text-brand-ink shadow-2xs"
              aria-hidden="true"
            >
              <Plus className="size-4.5" strokeWidth={2} />
            </span>
            <div className="min-w-0">
              <Dialog.Title className="text-base! font-semibold text-foreground">
                新建记忆
              </Dialog.Title>
              <Dialog.Description className="mt-0.5 text-xs text-muted-foreground">
                记录你的项目、人物、目标、偏好或职责，供所有本人 Bot 共享理解
              </Dialog.Description>
            </div>
          </div>
          <Dialog.Close
            aria-label="关闭新建记忆"
            render={
              <Button
                color="default"
                variant="clear"
                size="icon"
                className="size-8 shrink-0 rounded-full"
              />
            }
          >
            <X className="size-4" aria-hidden="true" />
          </Dialog.Close>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-5 sm:px-6">
          <div className="space-y-4">
            {open ? (
              <AccountMemoryFieldsForm
                key={defaultCategory ?? 'default'}
                initial={
                  defaultCategory
                    ? { category: defaultCategory, title: '', summary: '', scope: '' }
                    : undefined
                }
                busy={busy}
                onSave={onSave}
              />
            ) : null}
            {error ? <ErrorNotice message={error} /> : null}
          </div>
        </div>
      </Dialog.Content>
    </Dialog>
  );
}

export function MemoryLearningDialog({
  open,
  settings,
  readError,
  saveError,
  busy,
  saved,
  onRetry,
  onSave,
  onClose,
}: {
  open: boolean;
  settings: AccountMemorySettings | null;
  readError: string | null;
  saveError: string | null;
  busy: boolean;
  saved: boolean;
  onRetry: () => void;
  onSave: (input: Parameters<typeof saveAccountMemorySettings>[0]) => void;
  onClose: () => void;
}) {
  const popupRef = useRef<HTMLDivElement>(null);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <Dialog.Content
        material="panel"
        data-testid="memory-learning-dialog"
        ref={popupRef}
        initialFocus={() => popupRef.current}
        showCloseButton={false}
        className="flex max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-xl! flex-col gap-0 overflow-hidden! rounded-[24px] border border-border p-0 shadow-xl outline-none focus-visible:outline-none"
      >
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-separator/85 bg-(--along-sidebar) px-5 py-4 sm:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <span
              className="grid size-10 shrink-0 place-items-center rounded-2xl bg-(--along-selection) text-brand-ink shadow-2xs"
              aria-hidden="true"
            >
              <SlidersHorizontal className="size-4.5" strokeWidth={1.9} />
            </span>
            <div className="min-w-0">
              <Dialog.Title className="text-base! font-semibold text-foreground">
                学习与模型授权
              </Dialog.Title>
              <Dialog.Description className="mt-0.5 text-xs text-muted-foreground">
                控制允许沉淀记忆的来源与用于提炼摘要的模型
              </Dialog.Description>
            </div>
          </div>
          <Dialog.Close
            aria-label="关闭学习与模型授权"
            render={
              <Button
                color="default"
                variant="clear"
                size="icon"
                className="size-8 shrink-0 rounded-full"
              />
            }
          >
            <X className="size-4" aria-hidden="true" />
          </Dialog.Close>
        </header>

        <div
          id="memory-learning-settings"
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-5 sm:px-6"
        >
          <div className="space-y-4">
            {settings ? (
              <MemoryLearningForm
                key={settings.revision}
                settings={settings}
                busy={busy}
                save={onSave}
              />
            ) : readError ? (
              <ErrorNotice message={readError}>
                <Button type="button" variant="glass" size="sm" onClick={onRetry}>
                  重试读取授权
                </Button>
              </ErrorNotice>
            ) : open ? (
              <div
                role="status"
                className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground"
              >
                <LoaderCircle className="along-spinner size-4 text-brand-ink" aria-hidden="true" />
                正在读取学习授权…
              </div>
            ) : null}

            {saveError ? <ErrorNotice message={saveError} /> : null}
            {saved ? (
              <p
                role="status"
                className="along-toast-enter inline-flex items-center gap-1.5 rounded-full bg-(--along-selection) px-3.5 py-1.5 text-xs font-medium text-brand-ink"
              >
                <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
                学习授权已保存。
              </p>
            ) : null}

            {open ? (
              <div className="border-t border-separator/80 pt-4">
                <ProactiveSettings authorizationRevision={settings?.revision ?? 0} />
              </div>
            ) : null}
          </div>
        </div>
      </Dialog.Content>
    </Dialog>
  );
}

function EvidenceItem({
  source,
}: {
  source: AccountMemoryDetail['revisions'][number]['evidence'][number];
}) {
  const sourceUrl = source.kind === 'office' ? safeHttpsUrl(source.document?.url) : null;
  const webpageUrl =
    source.kind === 'webpage' && isAllowedPageContextUrl(source.url) ? source.url : null;
  const officeTitle = source.kind === 'office' ? source.document?.title || '飞书资料' : '';

  return (
    <li className="rounded-xl border border-separator/80 bg-muted/25 px-3.5 py-2.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
          {source.kind === 'chat' ? (
            <>
              <MessageSquareText className="size-3.5 shrink-0 text-brand-ink" aria-hidden="true" />
              <Link
                className="truncate hover:text-brand-ink hover:underline"
                href={`/conversations?${new URLSearchParams({ conversation_id: source.conversationId })}`}
              >
                本人对话
              </Link>
            </>
          ) : source.kind === 'webpage' ? (
            webpageUrl ? (
              <a
                href={webpageUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-w-0 items-center gap-1 truncate hover:text-brand-ink hover:underline"
              >
                <span className="truncate">{source.title}</span>
                <ExternalLink className="size-3 shrink-0 opacity-70" aria-hidden="true" />
              </a>
            ) : (
              <span className="truncate">{source.title}</span>
            )
          ) : sourceUrl ? (
            <a
              href={sourceUrl.href}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-w-0 items-center gap-1 truncate hover:text-brand-ink hover:underline"
            >
              <BookOpen className="size-3.5 shrink-0 text-brand-ink" aria-hidden="true" />
              <span className="truncate">{officeTitle}</span>
              <ExternalLink className="size-3 shrink-0 opacity-70" aria-hidden="true" />
            </a>
          ) : (
            <span className="truncate">{officeTitle}</span>
          )}
        </div>
        <time
          dateTime={source.observedAt}
          className="shrink-0 text-[11px] tabular-nums text-muted-foreground"
        >
          {formatLocalTime(source.observedAt) ?? source.observedAt}
        </time>
      </div>
      <details className="along-disclosure mt-1.5 text-[11px] text-muted-foreground">
        <summary className="cursor-pointer py-0.5">出处技术信息</summary>
        {source.kind === 'chat' ? (
          <p className="mt-1 font-mono">
            会话：{source.conversationId}
            <br />
            消息：{source.messageId}
          </p>
        ) : source.kind === 'webpage' ? (
          <p className="mt-1 font-mono [overflow-wrap:anywhere]">{source.url}</p>
        ) : (
          <p className="mt-1 font-mono [overflow-wrap:anywhere]">
            资料：{source.sourceId} · 版本：{source.version}
            {source.paragraphIds.length > 0 ? (
              <>
                <br />
                段落：{source.paragraphIds.join('、')}
              </>
            ) : null}
          </p>
        )}
      </details>
    </li>
  );
}

function AccountDetailBody({
  item,
  onDetailLoaded,
  onChanged,
  onClose,
}: {
  item: AccountMemoryTopic;
  onDetailLoaded?: (detail: AccountMemoryDetail) => void;
  onChanged: (notice: string) => void;
  onClose: () => void;
}) {
  const [detail, setDetail] = useState<AccountMemoryDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [action, setAction] = useState<'correct' | 'forget' | null>(null);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const mutation = useRef<AbortController | null>(null);
  const onDetailLoadedRef = useRef(onDetailLoaded);
  onDetailLoadedRef.current = onDetailLoaded;

  useEffect(() => () => mutation.current?.abort(), []);

  useEffect(() => {
    const abort = new AbortController();
    setLoading(true);
    setError(null);
    void readAccountMemory(item.id, abort.signal).then(
      (data) => {
        if (!abort.signal.aborted) {
          setDetail(data);
          // Discard any open correction draft if a reloaded revision became withdrawn/redacted.
          const latestRevision = data.revisions[0];
          if (!latestRevision?.fields || latestRevision.status !== 'available') {
            setAction((currentAction) => (currentAction === 'correct' ? null : currentAction));
          }
          onDetailLoadedRef.current?.(data);
          setLoading(false);
        }
      },
      () => {
        if (!abort.signal.aborted) {
          setError('暂时无法读取这条记忆的详情，请重试。');
          setLoading(false);
        }
      },
    );
    return () => abort.abort();
  }, [item.id, reload]);

  async function save(fields: AccountMemoryFields | null) {
    if (!detail || error || loading || mutation.current) return;
    const abort = new AbortController();
    mutation.current = abort;
    setBusy(true);
    try {
      await changeAccountMemory(detail.id, detail.revision, fields, abort.signal);
      if (!abort.signal.aborted) {
        onChanged(fields ? '记忆已更新。' : '已遗忘该条记忆。');
        onClose();
      }
    } catch (failure) {
      if (!abort.signal.aborted) {
        setError(failure instanceof Error ? failure.message : '未确认修改，请重新读取后重试。');
      }
    } finally {
      mutation.current = null;
      if (!abort.signal.aborted) setBusy(false);
    }
  }

  if (loading && !detail) {
    return (
      <div
        role="status"
        className="flex flex-col items-center justify-center gap-2 py-12 text-xs text-muted-foreground"
      >
        <LoaderCircle className="along-spinner size-5 text-brand-ink" aria-hidden="true" />
        正在核验记忆与出处…
      </div>
    );
  }

  if (error && !detail) {
    return (
      <ErrorNotice message={error}>
        <Button type="button" variant="glass" size="sm" onClick={() => setReload((n) => n + 1)}>
          重新读取
        </Button>
      </ErrorNotice>
    );
  }

  const current = detail?.revisions[0];
  if (!detail || !current) return null;

  return (
    <div className="along-stagger space-y-5">
      {error ? (
        <ErrorNotice message={error}>
          <Button
            type="button"
            variant="glass"
            size="sm"
            disabled={busy || loading}
            onClick={() => setReload((n) => n + 1)}
          >
            重新读取
          </Button>
        </ErrorNotice>
      ) : null}

      {/* Summary & Scope Card */}
      <div className="rounded-2xl border border-separator/85 bg-muted/25 p-4">
        <p className="whitespace-pre-wrap text-sm leading-6 text-foreground">
          {current.fields?.summary ?? '来源已撤回或暂无法核验，原摘要不予展示。'}
        </p>
        {current.fields?.scope ? (
          <p className="mt-2.5 inline-flex items-center rounded-full bg-surface px-2.5 py-0.5 text-[11px] font-medium text-secondary-foreground shadow-2xs">
            适用范围：{current.fields.scope}
          </p>
        ) : null}
      </div>

      {/* Evidence citations */}
      <div className="space-y-2">
        <h3 className="type-label-sm text-muted-foreground">判断依据与出处</h3>
        {current.evidence.length > 0 ? (
          <ul aria-label="依据" className="space-y-2">
            {current.evidence.map((source, idx) => (
              <EvidenceItem key={idx} source={source} />
            ))}
          </ul>
        ) : current.fields && current.status === 'available' ? (
          <p className="rounded-xl border border-dashed border-separator bg-muted/20 px-3.5 py-2.5 text-xs text-muted-foreground">
            由你直接添加或手动纠正
          </p>
        ) : (
          <p className="rounded-xl border border-dashed border-separator bg-muted/20 px-3.5 py-2.5 text-xs text-muted-foreground">
            来源已撤回或暂无法核验，出处不予展示。
          </p>
        )}
      </div>

      {/* Revision history disclosure */}
      <details className="along-disclosure rounded-2xl border border-separator/75 bg-surface px-4 py-2.5 text-xs text-muted-foreground">
        <summary className="cursor-pointer py-1 font-medium text-secondary-foreground">
          修订记录与技术信息 · 共 {detail.revisions.length} 版
        </summary>
        <div className="mt-2 space-y-2.5 border-t border-separator/65 pt-2.5">
          <p className="font-mono text-[11px]">ID: {detail.id}</p>
          <ol className="space-y-2.5">
            {detail.revisions.map((entry, idx) => (
              <li
                key={entry.revision}
                className="space-y-1.5 rounded-xl border border-separator/60 bg-muted/15 p-2.5 text-[11px]"
              >
                <div className="font-medium text-secondary-foreground">
                  修订 v{entry.revision}
                  {idx === 0 ? '（当前）' : ''} · {statusLabels[entry.status]} ·{' '}
                  <time dateTime={entry.createdAt} className="tabular-nums">
                    {formatLocalTime(entry.createdAt) ?? entry.createdAt}
                  </time>
                </div>
                {idx > 0 ? (
                  entry.fields ? (
                    <div className="space-y-1.5 text-foreground/90">
                      <p className="font-medium">{entry.fields.title}</p>
                      <p className="whitespace-pre-wrap text-muted-foreground">
                        {entry.fields.summary}
                      </p>
                      {entry.fields.scope ? (
                        <p className="text-muted-foreground">适用范围：{entry.fields.scope}</p>
                      ) : null}
                      {entry.evidence.length > 0 ? (
                        <ul
                          aria-label={`修订 v${entry.revision} 依据`}
                          className="space-y-1.5 pt-0.5"
                        >
                          {entry.evidence.map((source, sourceIdx) => (
                            <EvidenceItem key={sourceIdx} source={source} />
                          ))}
                        </ul>
                      ) : entry.status === 'available' ? (
                        <p className="text-muted-foreground">由你直接添加或手动纠正</p>
                      ) : (
                        <p className="text-muted-foreground">
                          来源已撤回或暂无法核验，出处不予展示。
                        </p>
                      )}
                    </div>
                  ) : (
                    <p className="text-muted-foreground">
                      来源已撤回或暂无法核验，原判断与出处不予展示。
                    </p>
                  )
                ) : null}
              </li>
            ))}
          </ol>
        </div>
      </details>

      {/* Inline edit or forget confirmation */}
      {action === 'correct' ? (
        <div className="along-panel-switch rounded-2xl border border-separator bg-muted/20 p-4">
          <AccountMemoryFieldsForm
            key={`${detail.id}:${detail.revision}:${current.status}:${current.fields ? 'visible' : 'hidden'}`}
            initial={current.fields ?? undefined}
            busy={busy || loading || Boolean(error)}
            onSave={(fields) => void save(fields)}
          />
        </div>
      ) : null}

      {action === 'forget' ? (
        <div className="along-panel-switch space-y-3 rounded-2xl border border-red-500/35 bg-red-500/8 p-4">
          <p className="text-xs leading-5 text-foreground">
            遗忘将删除此条记忆及其修订记录，并阻止已处理来源重新生成相同记忆。
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              color="danger"
              size="sm"
              disabled={busy || loading || Boolean(error)}
              onClick={() => void save(null)}
            >
              {busy ? '正在遗忘…' : '确认遗忘'}
            </Button>
            <Button
              type="button"
              variant="clear"
              color="default"
              size="sm"
              disabled={busy}
              onClick={() => setAction(null)}
            >
              取消
            </Button>
          </div>
        </div>
      ) : null}

      {/* Action footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-separator/80 pt-4">
        <button
          type="button"
          disabled={busy || loading}
          onClick={() => setAction(action === 'correct' ? null : 'correct')}
          className="along-control inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-separator/85 bg-surface px-3.5 text-xs font-medium text-foreground hover:border-brand/40 hover:bg-muted/40 disabled:opacity-50"
        >
          <Pencil className="size-3.5" aria-hidden="true" />
          {action === 'correct' ? '收起编辑' : '纠正内容'}
        </button>

        <button
          type="button"
          disabled={busy || loading}
          onClick={() => setAction(action === 'forget' ? null : 'forget')}
          className="along-control inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-3 text-xs font-medium text-red-600 hover:bg-red-500/10 dark:text-red-400 disabled:opacity-50"
        >
          <Trash2 className="size-3.5" aria-hidden="true" />
          {action === 'forget' ? '取消遗忘' : '遗忘此记忆'}
        </button>
      </div>
    </div>
  );
}

function ConversationCorrectionPicker({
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
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>选择来源会话中你的更正原话作为新版记忆</span>
        <Link
          className="font-medium text-brand-ink hover:underline"
          href={`/conversations?${new URLSearchParams({ conversation_id: memory.conversationId })}`}
        >
          打开来源会话 →
        </Link>
      </div>
      <fieldset disabled={busy || state.reading} className="space-y-2">
        {state.items
          .filter((message) => message.role === 'user')
          .map((message) => (
            <label
              key={message.message_id}
              className="along-control flex cursor-pointer gap-2.5 rounded-xl border border-separator bg-surface p-3 text-xs has-checked:border-brand has-checked:bg-(--along-selection)/55"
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
                <span className="mt-0.5 block text-[11px] text-muted-foreground">
                  {message.created_at}
                </span>
              </span>
            </label>
          ))}
      </fieldset>
      <ReadControls state={state} read={read} label="来源消息" compact />
      <Button
        size="sm"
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
          if (selected?.role === 'user' && selected.content.trim()) {
            void onCorrect({ ...selected, role: 'user' });
          }
        }}
      >
        {busy ? '正在保存…' : '保存更正'}
      </Button>
    </div>
  );
}

function LegacyManualForm({
  initial,
  busy,
  saveDisabled = false,
  onSave,
}: {
  initial: ManualMemory;
  busy: boolean;
  saveDisabled?: boolean;
  onSave: (input: ManualMemoryInput) => Promise<void>;
}) {
  const id = useId();
  const [category, setCategory] = useState<ManualMemoryInput['category']>(initial.category);
  const [content, setContent] = useState(initial.content);
  const canSave =
    !busy &&
    !saveDisabled &&
    content.trim() !== '' &&
    (category !== initial.category || content !== initial.content);

  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (canSave) void onSave({ category, content });
      }}
    >
      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-cat`}>维度</Label>
        <Select
          items={manualCategoryOptions}
          value={category}
          disabled={busy}
          onValueChange={(value) => value && setCategory(value)}
        >
          <Select.Trigger id={`${id}-cat`} className="w-full">
            <Select.Value />
          </Select.Trigger>
          <Select.Content className="!bg-popover">
            {manualCategoryOptions.map(({ value, label }) => (
              <Select.Item key={value} value={value}>
                {label}
              </Select.Item>
            ))}
          </Select.Content>
        </Select>
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-content`}>记忆内容</Label>
        <Textarea
          id={`${id}-content`}
          value={content}
          rows={4}
          maxLength={12000}
          disabled={busy}
          onChange={(event) => setContent(event.currentTarget.value)}
        />
      </div>
      <Button type="submit" size="sm" disabled={!canSave}>
        {busy ? '正在保存…' : '保存更正'}
      </Button>
    </form>
  );
}

function LegacyDetailBody({
  item,
  onMemoryLoaded,
  onChanged,
  onClose,
}: {
  item: Memory;
  onMemoryLoaded?: (memory: Memory) => void;
  onChanged: (notice: string, stoppedId?: string) => void;
  onClose: () => void;
}) {
  const [readback, setReadback] = useState<Memory | null>(null);
  const memory = readback && readback.revision >= item.revision ? readback : item;
  const [action, setAction] = useState<'correct' | 'stop' | null>(null);
  const [editingRevision, setEditingRevision] = useState<number | null>(null);
  const [needsRead, setNeedsRead] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const onMemoryLoadedRef = useRef(onMemoryLoaded);
  onMemoryLoadedRef.current = onMemoryLoaded;

  const staleManualDraft =
    memory.sourceKind === 'manual' &&
    action === 'correct' &&
    editingRevision !== null &&
    editingRevision !== memory.revision;

  useEffect(() => () => request.current?.abort(), []);

  async function refresh() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError(null);
    try {
      const latest = await readMemory(memory.id, controller.signal);
      if (!controller.signal.aborted) {
        setReadback(latest);
        onMemoryLoadedRef.current?.(latest);
        setNeedsRead(false);
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        setError(failure instanceof Error ? failure.message : '读取记忆失败。');
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function handleStop() {
    if (request.current || needsRead) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError(null);
    try {
      await stopMemory(memory, controller.signal);
      if (!controller.signal.aborted) {
        onChanged('已停止使用该条记忆。', memory.id);
        onClose();
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        setNeedsRead(true);
        const message = failure instanceof Error ? failure.message : '操作失败。';
        setError(`${message} 请先重新读取，再决定是否重试。`);
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function handleManualCorrect(input: ManualMemoryInput) {
    if (request.current || memory.sourceKind !== 'manual' || needsRead || staleManualDraft) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError(null);
    try {
      const updated = await correctManualMemory(memory, input, controller.signal);
      if (!controller.signal.aborted) {
        setReadback(updated);
        onMemoryLoadedRef.current?.(updated);
        setAction(null);
        setEditingRevision(null);
        onChanged('记忆已更正。');
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        setNeedsRead(true);
        const message = failure instanceof Error ? failure.message : '更正失败。';
        setError(`${message} 请先重新读取，再决定是否重试。`);
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function handleConversationCorrect(source: MessageHistoryItem & { role: 'user' }) {
    if (request.current || memory.sourceKind === 'manual' || needsRead) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError(null);
    try {
      const updated = await correctMemory(memory, source, controller.signal);
      if (!controller.signal.aborted) {
        setReadback(updated);
        setAction(null);
        onChanged('记忆已更正。');
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        setNeedsRead(true);
        const message = failure instanceof Error ? failure.message : '更正失败。';
        setError(`${message} 请先重新读取，再决定是否重试。`);
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return (
    <div className="along-stagger space-y-5">
      {error ? (
        <ErrorNotice message={error}>
          <Button
            type="button"
            variant="glass"
            size="sm"
            disabled={busy}
            onClick={() => void refresh()}
          >
            重新读取
          </Button>
        </ErrorNotice>
      ) : null}

      <div className="rounded-2xl border border-separator/85 bg-muted/25 p-4">
        <p className="whitespace-pre-wrap text-sm leading-6 text-foreground">{memory.content}</p>
        <div className="mt-3 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
          {memory.sourceKind === 'manual' ? (
            <>
              <span className="rounded-full bg-surface px-2 py-0.5 font-medium text-secondary-foreground shadow-2xs">
                维度：{manualCategoryLabels[memory.category]}
              </span>
              <span>·</span>
            </>
          ) : null}
          <span>版本 v{memory.revision}</span>
          <span>·</span>
          <span>更新于 {formatLocalTime(memory.updatedAt) ?? memory.updatedAt}</span>
          {memory.conversationId ? (
            <>
              <span>·</span>
              <Link
                href={`/conversations?${new URLSearchParams({ conversation_id: memory.conversationId })}`}
                className="font-medium text-brand-ink hover:underline"
              >
                查看来源会话
              </Link>
            </>
          ) : null}
        </div>
      </div>

      {action === 'correct' ? (
        <div className="along-panel-switch space-y-3 rounded-2xl border border-separator bg-muted/20 p-4">
          {memory.sourceKind === 'manual' ? (
            <>
              {staleManualDraft ? (
                <div className="space-y-2 rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 text-xs">
                  <p role="status" className="leading-5 text-foreground">
                    记忆已有新修订（v{memory.revision}
                    ）。请比较上方最新内容和保留的草稿，再决定是否继续更正。
                  </p>
                  <Button
                    type="button"
                    variant="glass"
                    size="sm"
                    disabled={busy || needsRead}
                    onClick={() => setEditingRevision(memory.revision)}
                  >
                    基于最新修订继续编辑
                  </Button>
                </div>
              ) : null}
              <LegacyManualForm
                key={memory.id}
                initial={memory}
                busy={busy}
                saveDisabled={staleManualDraft || needsRead}
                onSave={handleManualCorrect}
              />
            </>
          ) : (
            <ConversationCorrectionPicker
              memory={memory}
              busy={busy || needsRead}
              onCorrect={handleConversationCorrect}
            />
          )}
        </div>
      ) : null}

      {action === 'stop' ? (
        <div className="along-panel-switch space-y-3 rounded-2xl border border-red-500/35 bg-red-500/8 p-4">
          <p className="text-xs leading-5 text-foreground">
            停用后，这条记忆不会再在后续对话中自动引用。
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              color="danger"
              size="sm"
              disabled={busy || needsRead}
              onClick={() => void handleStop()}
            >
              {busy ? '正在停用…' : '确认停用'}
            </Button>
            <Button
              type="button"
              variant="clear"
              color="default"
              size="sm"
              disabled={busy}
              onClick={() => setAction(null)}
            >
              取消
            </Button>
          </div>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-separator/80 pt-4">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy || (action !== 'correct' && needsRead)}
            onClick={() => {
              if (action === 'correct') {
                setAction(null);
                setEditingRevision(null);
              } else {
                setAction('correct');
                setEditingRevision(memory.revision);
              }
            }}
            className="along-control inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-separator/85 bg-surface px-3.5 text-xs font-medium text-foreground hover:border-brand/40 hover:bg-muted/40 disabled:opacity-50"
          >
            <Pencil className="size-3.5" aria-hidden="true" />
            {action === 'correct' ? '收起更正' : '更正内容'}
          </button>
          {needsRead && !error ? (
            <Button
              type="button"
              variant="glass"
              size="sm"
              disabled={busy}
              onClick={() => void refresh()}
            >
              重新读取
            </Button>
          ) : null}
        </div>

        <button
          type="button"
          disabled={busy || needsRead}
          onClick={() => {
            setAction(action === 'stop' ? null : 'stop');
            setEditingRevision(null);
          }}
          className="along-control inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-3 text-xs font-medium text-red-600 hover:bg-red-500/10 dark:text-red-400 disabled:opacity-50"
        >
          <Trash2 className="size-3.5" aria-hidden="true" />
          {action === 'stop' ? '取消停用' : '停止使用'}
        </button>
      </div>
    </div>
  );
}

export function MemoryDetailDialog({
  target,
  onAccountDetailVerified,
  onChanged,
  onClose,
}: {
  target: SelectedMemoryTarget | null;
  onAccountDetailVerified?: (detail: AccountMemoryDetail) => void;
  onChanged: (notice: string, stoppedLegacyId?: string) => void;
  onClose: () => void;
}) {
  const popupRef = useRef<HTMLDivElement>(null);
  const [liveAccountDetail, setLiveAccountDetail] = useState<{
    key: string;
    detail: AccountMemoryDetail;
  } | null>(null);
  const [liveLegacyMemory, setLiveLegacyMemory] = useState<Memory | null>(null);
  // Include status and topic visibility so a same-revision source withdrawal
  // immediately invalidates cached verified detail instead of leaking stale content.
  const accountFreshnessKey =
    target?.kind === 'account'
      ? `${target.item.id}:${target.item.revision}:${target.item.status}:${target.item.topic ? 'visible' : 'hidden'}`
      : null;
  const legacyId = target?.kind === 'legacy' ? target.item.id : null;

  useEffect(() => {
    setLiveAccountDetail(null);
  }, [accountFreshnessKey]);

  useEffect(() => {
    setLiveLegacyMemory(null);
  }, [legacyId]);

  const currentAccountRevision =
    target?.kind === 'account' &&
    accountFreshnessKey !== null &&
    liveAccountDetail?.key === accountFreshnessKey &&
    liveAccountDetail.detail.id === target.item.id
      ? liveAccountDetail.detail.revisions[0]
      : null;

  const currentLegacy =
    target?.kind === 'legacy'
      ? liveLegacyMemory &&
        liveLegacyMemory.id === target.item.id &&
        liveLegacyMemory.revision >= target.item.revision
        ? liveLegacyMemory
        : target.item
      : null;

  // Prefer the freshly verified detail revision over the list snapshot so withdrawn
  // or unavailable memories never keep displaying stale titles in the dialog header.
  const title =
    target?.kind === 'account'
      ? currentAccountRevision
        ? (currentAccountRevision.fields?.title ?? statusLabels[currentAccountRevision.status])
        : (target.item.topic?.title ?? statusLabels[target.item.status])
      : currentLegacy
        ? currentLegacy.content.slice(0, 28) + (currentLegacy.content.length > 28 ? '…' : '')
        : '记忆详情';
  const badge =
    target?.kind === 'account'
      ? currentAccountRevision
        ? currentAccountRevision.fields
          ? accountCategories[currentAccountRevision.fields.category]
          : '待核验'
        : target.item.topic
          ? accountCategories[target.item.topic.category]
          : '待核验'
      : currentLegacy
        ? currentLegacy.sourceKind === 'manual'
          ? manualCategoryLabels[currentLegacy.category]
          : '对话沉淀'
        : null;

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Dialog.Content
        material="panel"
        data-testid="memory-detail-dialog"
        ref={popupRef}
        initialFocus={() => popupRef.current}
        showCloseButton={false}
        className="flex max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-2xl! flex-col gap-0 overflow-hidden! rounded-[24px] border border-border p-0 shadow-xl outline-none focus-visible:outline-none sm:max-h-[min(86dvh,760px)]"
      >
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-separator/85 bg-(--along-sidebar) px-5 py-4 sm:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <span
              className="grid size-10 shrink-0 place-items-center rounded-2xl bg-(--along-selection) text-brand-ink shadow-2xs"
              aria-hidden="true"
            >
              <Brain className="size-4.5" strokeWidth={1.9} />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <Dialog.Title className="truncate text-base! font-semibold text-foreground">
                  {title}
                </Dialog.Title>
                {badge ? (
                  <span className="rounded-full bg-(--along-selection) px-2 py-0.5 text-[10px] font-medium text-brand-ink">
                    {badge}
                  </span>
                ) : null}
              </div>
              <Dialog.Description className="mt-0.5 text-xs text-muted-foreground">
                查看判断依据、修订历史，或随时纠正与遗忘
              </Dialog.Description>
            </div>
          </div>
          <Dialog.Close
            aria-label="关闭记忆详情"
            render={
              <Button
                color="default"
                variant="clear"
                size="icon"
                className="size-8 shrink-0 rounded-full"
              />
            }
          >
            <X className="size-4" aria-hidden="true" />
          </Dialog.Close>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-5 sm:px-6">
          {target?.kind === 'account' && accountFreshnessKey ? (
            <AccountDetailBody
              key={accountFreshnessKey}
              item={target.item}
              onDetailLoaded={(detail) => {
                setLiveAccountDetail({ key: accountFreshnessKey, detail });
                onAccountDetailVerified?.(detail);
              }}
              onChanged={(msg) => onChanged(msg)}
              onClose={onClose}
            />
          ) : target?.kind === 'legacy' ? (
            <LegacyDetailBody
              key={target.item.id}
              item={target.item}
              onMemoryLoaded={setLiveLegacyMemory}
              onChanged={(msg, stoppedId) => onChanged(msg, stoppedId)}
              onClose={onClose}
            />
          ) : null}
        </div>
      </Dialog.Content>
    </Dialog>
  );
}
