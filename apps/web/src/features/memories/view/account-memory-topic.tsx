'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { Button } from '@lorelum/lumen-ui/components/button';
import Link from '@/shell/view/workspace-link';
import { ErrorNotice } from '@/shared/ui/page';
import { isAllowedPageContextUrl } from '@along/contracts';
import { formatLocalTime } from '@/shared/format/local-time';
import { safeHttpsUrl } from '@/shared/http/safe-url';
import {
  accountCategories,
  changeAccountMemory,
  readAccountMemory,
  type AccountMemoryDetail,
  type AccountMemoryFields,
  type AccountMemoryTopic,
} from '../model/account-memory';
import { AccountMemoryFieldsForm } from './account-memory-fields';

const statusLabels = {
  available: '可使用',
  withdrawn: '来源已撤回或改版',
  unavailable: '暂时无法核验来源',
};

function MemoryEvidence({
  source,
}: {
  source: AccountMemoryDetail['revisions'][number]['evidence'][number];
}) {
  const sourceUrl = source.kind === 'office' ? safeHttpsUrl(source.document?.url) : null;
  const webpageUrl =
    source.kind === 'webpage' && isAllowedPageContextUrl(source.url) ? source.url : null;
  const officeTitle = source.kind === 'office' ? source.document?.title || '飞书资料' : '';
  return (
    <>
      {source.kind === 'chat' ? (
        <Link
          className="underline"
          href={`/conversations?${new URLSearchParams({ conversation_id: source.conversationId })}`}
        >
          本人对话
        </Link>
      ) : source.kind === 'webpage' ? (
        webpageUrl ? (
          <a href={webpageUrl} className="underline" target="_blank" rel="noopener noreferrer">
            {source.title}
          </a>
        ) : (
          <span>{source.title}</span>
        )
      ) : sourceUrl ? (
        <a href={sourceUrl.href} className="underline" target="_blank" rel="noopener noreferrer">
          {officeTitle}
        </a>
      ) : (
        <span>{officeTitle}</span>
      )}
      {' · '}
      <time dateTime={source.observedAt}>
        {formatLocalTime(source.observedAt) ?? source.observedAt}
      </time>
      <details className="along-disclosure text-muted-foreground">
        <summary className="cursor-pointer">出处技术详情</summary>
        {source.kind === 'chat' ? (
          <p>
            会话 ID：{source.conversationId}
            <br />
            消息 ID：{source.messageId}
          </p>
        ) : source.kind === 'webpage' ? (
          <p>
            网页标题：{source.title}
            <br />
            网页地址：{source.url}
          </p>
        ) : (
          <p>
            资料 ID：{source.sourceId}
            <br />
            版本：{source.version}
            {source.paragraphIds.length > 0 && (
              <>
                <br />
                段落 ID：{source.paragraphIds.join('、')}
              </>
            )}
          </p>
        )}
      </details>
    </>
  );
}

function MemoryRevision({ entry }: { entry: AccountMemoryDetail['revisions'][number] }) {
  if (!entry.fields) return null;
  return (
    <div className="space-y-2">
      <p className="whitespace-pre-wrap">{entry.fields.summary}</p>
      {entry.fields.scope && <p>适用范围：{entry.fields.scope}</p>}
      <ul aria-label="依据" className="list-disc space-y-1 pl-5">
        {entry.evidence.length ? (
          entry.evidence.map((source, index) => (
            <li key={index}>
              <MemoryEvidence source={source} />
            </li>
          ))
        ) : (
          <li>由本人直接填写或纠正</li>
        )}
      </ul>
    </div>
  );
}

export function SharedMemoryTopic({
  item,
  changed,
}: {
  item: AccountMemoryTopic;
  changed(): void;
}) {
  const detailsId = useId();
  const [expanded, setExpanded] = useState(false);
  const [detail, setDetail] = useState<AccountMemoryDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [action, setAction] = useState<'correct' | 'forget' | null>(null);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const mutation = useRef<AbortController | null>(null);
  useEffect(() => () => mutation.current?.abort(), []);
  useEffect(() => {
    if (!expanded) return;
    const abort = new AbortController();
    void readAccountMemory(item.id, abort.signal).then(
      (data) => {
        if (!abort.signal.aborted) setDetail(data);
      },
      () => {
        if (!abort.signal.aborted) setError('暂时无法读取记忆详情，请重试。');
      },
    );
    return () => abort.abort();
  }, [expanded, item.id, reload]);

  async function save(fields: AccountMemoryFields | null) {
    if (!detail || error || mutation.current) return;
    const abort = new AbortController();
    mutation.current = abort;
    setBusy(true);
    try {
      await changeAccountMemory(detail.id, detail.revision, fields, abort.signal);
      if (!abort.signal.aborted) {
        setExpanded(false);
        setDetail(null);
        setAction(null);
        changed();
      }
    } catch (failure) {
      if (!abort.signal.aborted)
        setError(failure instanceof Error ? failure.message : '未确认修改，请重新读取后重试。');
    } finally {
      mutation.current = null;
      if (!abort.signal.aborted) setBusy(false);
    }
  }

  const current = detail?.revisions[0];
  const title = detail ? current?.fields?.title : item.topic?.title;
  const category = detail ? current?.fields?.category : item.topic?.category;
  const status = current?.status ?? item.status;
  return (
    <li className="min-w-0 space-y-3 py-3 wrap-anywhere">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <p className="font-medium">{title ?? statusLabels[status]}</p>
          {category && <Badge variant="glass">{accountCategories[category]}</Badge>}
        </div>
        <Button
          type="button"
          variant="glass"
          size="sm"
          disabled={busy}
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={() => {
            setDetail(null);
            setError(null);
            setAction(null);
            setExpanded(!expanded);
          }}
        >
          {expanded ? '收起' : '查看判断和出处'}
        </Button>
      </div>
      <div id={detailsId} hidden={!expanded} className="space-y-3">
        {expanded && !detail && !error && <p role="status">正在核验这一项记忆…</p>}
        {expanded && error && (
          <div className="space-y-2">
            <ErrorNotice message={error} />
            <Button
              type="button"
              variant="glass"
              onClick={() => {
                setDetail(null);
                setError(null);
                setAction(null);
                setReload((value) => value + 1);
                changed();
              }}
            >
              重新读取
            </Button>
          </div>
        )}
        {expanded && detail && current && (
          <>
            <MemoryRevision entry={current} />
            <details className="along-disclosure space-y-2 type-body-sm text-muted-foreground">
              <summary className="cursor-pointer">记忆技术详情和修订记录</summary>
              <p>记忆 ID：{detail.id}</p>
              <ol className="space-y-2">
                {detail.revisions.map((entry, index) => (
                  <li key={entry.revision}>
                    修订 {entry.revision}
                    {index === 0 ? '（当前）' : ''} · {statusLabels[entry.status]} ·{' '}
                    <time dateTime={entry.createdAt}>{entry.createdAt}</time>
                    {index > 0 && <MemoryRevision entry={entry} />}
                  </li>
                ))}
              </ol>
            </details>
            {action === 'correct' && (
              <AccountMemoryFieldsForm
                initial={current.fields ?? undefined}
                busy={busy || !!error}
                onSave={(fields) => void save(fields)}
              />
            )}
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="glass"
                disabled={busy || !!error}
                onClick={() => setAction(action === 'correct' ? null : 'correct')}
              >
                {action === 'correct' ? '取消纠正' : '纠正'}
              </Button>
              <Button
                type="button"
                variant="clear"
                color="danger"
                disabled={busy || !!error}
                onClick={() => setAction(action === 'forget' ? null : 'forget')}
              >
                {action === 'forget' ? '取消遗忘' : '遗忘'}
              </Button>
            </div>
            {action === 'forget' && (
              <div className="space-y-2">
                <p>遗忘会删除此项摘要及修订记录，并阻止已处理过的来源重新生成这项记忆。</p>
                <Button
                  type="button"
                  color="danger"
                  disabled={busy || !!error}
                  onClick={() => void save(null)}
                >
                  {busy ? '正在遗忘…' : '确认遗忘'}
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </li>
  );
}
