'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  BookOpen,
  Brain,
  ExternalLink,
  LoaderCircle,
  MessageSquareText,
  Pencil,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { formatLocalTime } from '@/shared/format/local-time';
import { safeHttpsUrl } from '@/shared/http/safe-url';
import { useAsyncAction } from '@/shared/http/use-action';
import { ErrorNotice } from '@/shared/ui/page';
import Link from '@/shell/view/workspace-link';
import {
  accountCategories,
  changeAccountMemory,
  readAccountMemory,
  type AccountMemoryDetail,
  type AccountMemoryDraft,
  type AccountMemoryFields,
  type AccountMemoryTopic,
} from '../model/account-memory';
import type { SelectedMemoryTarget } from '../viewmodel/use-memory-browser';
import { AccountMemoryFieldsForm, DisclosureBadge } from './account-memory-fields';

const statusLabels: Record<AccountMemoryTopic['status'], string> = {
  available: '生效中',
  withdrawn: '来源已撤回或改版',
  unavailable: '暂无法核验来源',
};

type EvidenceSource = AccountMemoryDetail['revisions'][number]['evidence'][number];

function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

function MemoryDialogShell({
  open,
  onClose,
  testId,
  contentClass,
  icon,
  title,
  badge,
  description,
  closeLabel,
  children,
}: {
  open: boolean;
  onClose: () => void;
  testId: string;
  contentClass: string;
  icon: ReactNode;
  title: string;
  badge?: string | null;
  description: string;
  closeLabel: string;
  children: ReactNode;
}) {
  const popupRef = useRef<HTMLDivElement>(null);
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <Dialog.Content
        material="panel"
        data-testid={testId}
        ref={popupRef}
        initialFocus={() => popupRef.current}
        showCloseButton={false}
        className={`along-dialog-surface along-dialog-form flex max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] flex-col gap-0 overflow-hidden! rounded-[24px] border border-border p-0 shadow-xl outline-none focus-visible:outline-none ${contentClass}`}
      >
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-separator/85 bg-(--along-sidebar) px-5 py-4 sm:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <span
              className="grid size-10 shrink-0 place-items-center rounded-2xl bg-(--along-selection) text-brand-ink shadow-2xs"
              aria-hidden="true"
            >
              {icon}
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
                {description}
              </Dialog.Description>
            </div>
          </div>
          <Dialog.Close
            aria-label={closeLabel}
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
          {children}
        </div>
      </Dialog.Content>
    </Dialog>
  );
}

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
  onSave: (fields: AccountMemoryDraft) => void;
  onClose: () => void;
}) {
  return (
    <MemoryDialogShell
      open={open}
      onClose={() => !busy && onClose()}
      testId="memory-create-dialog"
      contentClass="max-w-xl!"
      icon={<Plus className="size-4.5" strokeWidth={2} />}
      title="新建记忆"
      description="新建账号共享记忆，记录你的项目、人物、目标、偏好或职责"
      closeLabel="关闭新建记忆"
    >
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
    </MemoryDialogShell>
  );
}

function EvidenceItem({ source }: { source: EvidenceSource }) {
  const linkClass =
    'inline-flex min-w-0 items-center gap-1 truncate hover:text-brand-ink hover:underline';
  const extUrl =
    source.kind === 'webpage'
      ? isSafeHttpUrl(source.url)
        ? source.url
        : null
      : source.kind === 'office'
        ? (safeHttpsUrl(source.document?.url)?.href ?? null)
        : null;
  const label =
    source.kind === 'webpage'
      ? source.title
      : source.kind === 'office'
        ? source.document?.title || '飞书资料'
        : '本人对话';
  const heading =
    source.kind === 'chat' ? (
      <>
        <MessageSquareText className="size-3.5 shrink-0 text-brand-ink" aria-hidden="true" />
        <Link
          className="truncate hover:text-brand-ink hover:underline"
          href={`/conversations?${new URLSearchParams({ conversation_id: source.conversationId })}`}
        >
          {label}
        </Link>
      </>
    ) : extUrl ? (
      <a href={extUrl} target="_blank" rel="noopener noreferrer" className={linkClass}>
        {source.kind === 'office' ? (
          <BookOpen className="size-3.5 shrink-0 text-brand-ink" aria-hidden="true" />
        ) : null}
        <span className="truncate">{label}</span>
        <ExternalLink className="size-3 shrink-0 opacity-70" aria-hidden="true" />
      </a>
    ) : (
      <span className="truncate">{label}</span>
    );

  return (
    <li className="rounded-xl border border-separator/80 bg-muted/25 px-3.5 py-2.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
          {heading}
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

function EvidenceList({
  evidence,
  available,
  ariaLabel,
  compact = false,
}: {
  evidence: EvidenceSource[];
  available: boolean;
  ariaLabel: string;
  compact?: boolean;
}) {
  if (evidence.length > 0) {
    return (
      <ul aria-label={ariaLabel} className={compact ? 'space-y-1.5 pt-0.5' : 'space-y-2'}>
        {evidence.map((source, idx) => (
          <EvidenceItem key={idx} source={source} />
        ))}
      </ul>
    );
  }
  const text = available ? '由你直接添加或手动纠正' : '来源已撤回或暂无法核验，出处不予展示。';
  return (
    <p
      className={
        compact
          ? 'text-muted-foreground'
          : 'rounded-xl border border-dashed border-separator bg-muted/20 px-3.5 py-2.5 text-xs text-muted-foreground'
      }
    >
      {text}
    </p>
  );
}

function AccountDetailBody({
  id,
  onDetailLoaded,
  onChanged,
  onClose,
}: {
  id: string;
  onDetailLoaded?: (detail: AccountMemoryDetail) => void;
  onChanged: (notice: string) => void;
  onClose: () => void;
}) {
  const [detail, setDetail] = useState<AccountMemoryDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [action, setAction] = useState<'correct' | 'forget' | null>(null);
  const [reload, setReload] = useState(0);
  const onDetailLoadedRef = useRef(onDetailLoaded);
  onDetailLoadedRef.current = onDetailLoaded;

  const saveAction = useAsyncAction({
    formatError: (f) => (f instanceof Error ? f.message : '未确认修改，请重新读取后重试。'),
  });
  const clearSaveStatus = saveAction.clearStatus;
  const error = loadError ?? saveAction.error;
  const busy = saveAction.busy;

  useEffect(() => {
    const abort = new AbortController();
    setLoading(true);
    setLoadError(null);
    clearSaveStatus();
    void readAccountMemory(id, abort.signal).then(
      (data) => {
        if (abort.signal.aborted) return;
        setDetail(data);
        const latest = data.revisions[0];
        if (!latest?.fields || latest.status !== 'available') {
          setAction((cur) => (cur === 'correct' ? null : cur));
        }
        onDetailLoadedRef.current?.(data);
        setLoading(false);
      },
      () => {
        if (!abort.signal.aborted) {
          setLoadError('暂时无法读取这条记忆的详情，请重试。');
          setLoading(false);
        }
      },
    );
    return () => abort.abort();
  }, [id, reload, clearSaveStatus]);

  function save(fields: AccountMemoryDraft | null) {
    if (!detail || error || loading) return;
    void saveAction.run(async (signal) => {
      await changeAccountMemory(detail.id, detail.revision, fields, signal);
      if (!signal.aborted) {
        onChanged(fields ? '记忆已更新。' : '已遗忘该条记忆。');
        onClose();
      }
    });
  }

  const reloadErrorNotice = error ? (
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
  ) : null;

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
  if (error && !detail) return reloadErrorNotice;

  const current = detail?.revisions[0];
  if (!detail || !current) return null;

  return (
    <div className="along-stagger space-y-5">
      {reloadErrorNotice}

      <div className="rounded-2xl border border-separator/85 bg-muted/25 p-4">
        <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          账号共享记忆 · v{current.revision}
          <DisclosureBadge disclosureScope={current.disclosureScope} />
        </div>
        <p className="whitespace-pre-wrap text-sm leading-6 text-foreground">
          {current.fields?.summary ?? '来源已撤回或暂无法核验，原摘要不予展示。'}
        </p>
        {current.fields?.scope ? (
          <p className="mt-2.5 inline-flex items-center rounded-full bg-surface px-2.5 py-0.5 text-[11px] font-medium text-secondary-foreground shadow-2xs">
            适用范围：{current.fields.scope}
          </p>
        ) : null}
      </div>

      <div className="space-y-2">
        <h3 className="type-label-sm text-muted-foreground">判断依据与出处</h3>
        <EvidenceList
          evidence={current.evidence}
          available={Boolean(current.fields && current.status === 'available')}
          ariaLabel="依据"
        />
      </div>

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
                <DisclosureBadge disclosureScope={entry.disclosureScope} />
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
                      <EvidenceList
                        evidence={entry.evidence}
                        available={entry.status === 'available'}
                        ariaLabel={`修订 v${entry.revision} 依据`}
                        compact
                      />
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

      {action === 'correct' ? (
        <div className="along-panel-switch rounded-2xl border border-separator bg-muted/20 p-4">
          <AccountMemoryFieldsForm
            key={`${detail.id}:${detail.revision}:${current.status}:${current.fields ? 'visible' : 'hidden'}`}
            initial={current.fields ?? undefined}
            revision={current}
            busy={busy || loading || Boolean(error)}
            onSave={save}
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
              onClick={() => save(null)}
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

export function MemoryDetailDialog({
  target,
  onAccountDetailVerified,
  onChanged,
  onClose,
}: {
  target: SelectedMemoryTarget | null;
  onAccountDetailVerified?: (detail: AccountMemoryDetail) => void;
  onChanged: (notice: string) => void;
  onClose: () => void;
}) {
  const [live, setLive] = useState<{ key: string; detail: AccountMemoryDetail } | null>(null);
  const freshnessKey = target
    ? `${target.id}:${target.item?.revision}:${target.item?.status}:${target.item?.topic ? 'visible' : 'hidden'}`
    : null;

  useEffect(() => {
    setLive(null);
  }, [freshnessKey]);

  const liveRev =
    target && freshnessKey && live?.key === freshnessKey && live.detail.id === target.id
      ? live.detail.revisions[0]
      : null;
  const resolved = liveRev ? liveRev.fields : target?.item?.topic;
  const status = liveRev?.status ?? target?.item?.status;
  const title = !target
    ? '记忆详情'
    : (resolved?.title ?? (status ? statusLabels[status] : '账号共享记忆'));
  const badge = !target
    ? null
    : resolved
      ? accountCategories[resolved.category]
      : liveRev
        ? '待核验'
        : null;

  return (
    <MemoryDialogShell
      open={target !== null}
      onClose={onClose}
      testId="memory-detail-dialog"
      contentClass="max-w-2xl! sm:max-h-[min(86dvh,760px)]"
      icon={<Brain className="size-4.5" strokeWidth={1.9} />}
      title={title}
      badge={badge}
      description="查看判断依据、修订历史，或随时纠正与遗忘"
      closeLabel="关闭记忆详情"
    >
      {target && freshnessKey ? (
        <AccountDetailBody
          key={freshnessKey}
          id={target.id}
          onDetailLoaded={(detail) => {
            setLive({ key: freshnessKey, detail });
            onAccountDetailVerified?.(detail);
          }}
          onChanged={onChanged}
          onClose={onClose}
        />
      ) : null}
    </MemoryDialogShell>
  );
}
