'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@lorelum/lumen-ui/components/button';
import Link from '@/shell/view/workspace-link';
import { useModelCatalog } from '@/features/model-settings/viewmodel/model-catalog-context';
import { useHistoryPage } from '@/shared/http/use-page';
import { ErrorNotice } from '@/shared/ui/page';
import { ReadControls } from '@/shared/ui/read-controls';
import {
  accountCategories,
  changeAccountMemory,
  createAccountMemory,
  readAccountMemory,
  readAccountMemorySettings,
  readAccountTopics,
  saveAccountMemorySettings,
  type AccountMemoryDetail,
  type AccountMemoryFields,
  type AccountMemorySettings,
  type AccountMemoryTopic,
} from '../model/account-memory';

const control = 'w-full rounded-md border border-current/20 bg-transparent px-3 py-2 text-base';
const statusLabels = {
  available: '可使用',
  withdrawn: '来源已撤回或改版',
  unavailable: '暂时无法核验来源',
};
const blank: AccountMemoryFields = { category: 'preference', title: '', summary: '', scope: '' };

function SharedMemoryFields({
  initial,
  busy,
  onSave,
}: {
  initial?: AccountMemoryFields;
  busy: boolean;
  onSave(fields: AccountMemoryFields): void;
}) {
  const [draft, setDraft] = useState(initial ?? blank);
  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        onSave({
          ...draft,
          title: draft.title.trim(),
          summary: draft.summary.trim(),
          scope: draft.scope.trim(),
        });
      }}
    >
      <fieldset disabled={busy} className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1">
          主题
          <input
            className={control}
            value={draft.title}
            required
            maxLength={120}
            onChange={(event) => setDraft({ ...draft, title: event.target.value })}
          />
        </label>
        <label className="space-y-1">
          类别
          <select
            className={control}
            value={draft.category}
            onChange={(event) =>
              setDraft({
                ...draft,
                category: event.target.value as AccountMemoryFields['category'],
              })
            }
          >
            {Object.entries(accountCategories).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="space-y-1 sm:col-span-2">
          认识摘要
          <textarea
            className={control}
            value={draft.summary}
            required
            maxLength={700}
            rows={3}
            onChange={(event) => setDraft({ ...draft, summary: event.target.value })}
          />
        </label>
        <label className="space-y-1 sm:col-span-2">
          适用范围（选填）
          <input
            className={control}
            value={draft.scope}
            maxLength={160}
            onChange={(event) => setDraft({ ...draft, scope: event.target.value })}
          />
        </label>
      </fieldset>
      <Button type="submit" disabled={busy || !draft.title.trim() || !draft.summary.trim()}>
        {busy ? '正在保存…' : '保存共享记忆'}
      </Button>
    </form>
  );
}

const modelKey = ({ provider_id, model_id }: { provider_id: string; model_id: string }) =>
  JSON.stringify([provider_id, model_id]);

function LearningForm({
  settings,
  busy,
  save,
}: {
  settings: AccountMemorySettings;
  busy: boolean;
  save: (input: Parameters<typeof saveAccountMemorySettings>[0]) => void;
}) {
  const catalog = useModelCatalog();
  const [chat, setChat] = useState(settings.chat);
  const [office, setOffice] = useState(settings.office);
  const [model, setModel] = useState(settings.binding ? modelKey(settings.binding) : '');
  const models = catalog.snapshot.items
    .filter((provider) => provider.enabled && provider.base_url)
    .flatMap((provider) =>
      provider.models.map((model_id) => ({
        provider_id: provider.id,
        model_id,
        provider: provider.name,
      })),
    );
  const selected = models.find((entry) => modelKey(entry) === model);
  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        save({
          expectedRevision: settings.revision,
          chat,
          office,
          model: selected
            ? { provider_id: selected.provider_id, model_id: selected.model_id }
            : null,
        });
      }}
    >
      <fieldset disabled={busy} className="space-y-2">
        <label className="flex min-h-11 items-center gap-3">
          <input
            type="checkbox"
            checked={chat}
            onChange={(event) => setChat(event.target.checked)}
          />
          学习启用后新发送的日常对话
        </label>
        <label className="flex min-h-11 items-center gap-3">
          <input
            type="checkbox"
            checked={office}
            onChange={(event) => setOffice(event.target.checked)}
          />
          学习我在飞书选定范围内的文档
        </label>
        <label className="block space-y-1">
          允许接收学习材料和共享摘要的模型
          <select
            className={control}
            value={model}
            onChange={(event) => setModel(event.target.value)}
          >
            <option value="">不允许发送给模型</option>
            {model && !selected ? (
              <option value={model} disabled>
                {settings.binding?.model_id ?? '原模型'}（当前不可选）
              </option>
            ) : null}
            {models.map((entry) => (
              <option key={modelKey(entry)} value={modelKey(entry)}>
                {entry.provider} · {entry.model_id}
              </option>
            ))}
          </select>
        </label>
      </fieldset>
      {catalog.state === 'error' ? (
        <ErrorNotice message={catalog.error ?? '暂时无法读取模型列表。'} />
      ) : null}
      {settings.binding ? (
        <p>
          已授权版本：{settings.binding.model_id} · {settings.binding.version_id.slice(0, 8)}
        </p>
      ) : null}
      <p>
        启用后，后台会把获准的来源交给所选模型提炼摘要；本人 Bot
        只读取相关且仍有效的共享摘要。每次保存都确认所选模型的当前版本，更换供应商配置后不会自动沿用旧授权。
      </p>
      <p>
        关闭某一来源后，仅由该来源支持的记忆将停止使用。重新打开对话学习不会补读旧聊天。
        <Link className="underline" href="/connectors">
          管理飞书连接及范围
        </Link>
      </p>
      <Button
        type="submit"
        disabled={busy || ((chat || office) && !selected) || (!!model && !selected)}
      >
        {busy ? '正在保存…' : '保存并确认授权'}
      </Button>
    </form>
  );
}

function SharedTopic({ item, changed }: { item: AccountMemoryTopic; changed(): void }) {
  const [expanded, setExpanded] = useState(false);
  const [detail, setDetail] = useState<AccountMemoryDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [forgetting, setForgetting] = useState(false);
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
  }, [expanded, item.id, item.revision, item.status, reload]);

  async function save(fields: AccountMemoryFields | null) {
    if (!detail || mutation.current) return;
    const abort = new AbortController();
    mutation.current = abort;
    setBusy(true);
    setError(null);
    try {
      await changeAccountMemory(detail.id, detail.revision, fields, abort.signal);
      if (!abort.signal.aborted) {
        setExpanded(false);
        setDetail(null);
        setEditing(false);
        setForgetting(false);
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

  const current = detail;
  const title = current ? current.revisions[0]?.fields?.title : item.topic?.title;
  const category = current ? current.revisions[0]?.fields?.category : item.topic?.category;
  const status = current?.revisions[0]?.status ?? item.status;
  return (
    <li className="along-workspace-card min-w-0 space-y-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 [overflow-wrap:anywhere]">
          <p className="font-semibold">{title ?? statusLabels[status]}</p>
          <p>
            {category ? accountCategories[category] : '内容已隐藏'} · 修订{' '}
            {current?.revision ?? item.revision}
          </p>
        </div>
        <Button
          type="button"
          variant="glass"
          disabled={busy}
          aria-expanded={expanded}
          aria-controls={`account-memory-${item.id}`}
          onClick={() => {
            setDetail(null);
            setError(null);
            setEditing(false);
            setForgetting(false);
            setExpanded(!expanded);
          }}
        >
          {expanded ? '收起' : '查看判断和出处'}
        </Button>
      </div>
      <div id={`account-memory-${item.id}`} hidden={!expanded} className="space-y-3">
        {expanded && !current && !error ? <p role="status">正在核验这一项记忆…</p> : null}
        {expanded && error ? (
          <div className="space-y-2">
            <ErrorNotice message={error} />
            <Button
              type="button"
              variant="glass"
              onClick={() => {
                setDetail(null);
                setError(null);
                setEditing(false);
                setForgetting(false);
                setReload(reload + 1);
                changed();
              }}
            >
              重新读取
            </Button>
          </div>
        ) : null}
        {expanded && current ? (
          <>
            <ol className="space-y-2" aria-label="修订记录">
              {current.revisions.map((entry, index) => (
                <li key={entry.revision} className="min-w-0 [overflow-wrap:anywhere]">
                  <details open={index === 0} className="space-y-2">
                    <summary className="cursor-pointer">
                      修订 {entry.revision}
                      {index === 0 ? '（当前）' : ''} · {statusLabels[entry.status]} ·{' '}
                      <time dateTime={entry.createdAt}>{entry.createdAt}</time>
                    </summary>
                    {entry.fields ? (
                      <>
                        <p>{entry.fields.summary}</p>
                        {entry.fields.scope ? <p>适用范围：{entry.fields.scope}</p> : null}
                        <ul aria-label="依据" className="list-disc pl-5">
                          {entry.evidence.length ? (
                            entry.evidence.map((source, position) => (
                              <li key={position}>
                                {source.kind === 'chat' ? (
                                  <>
                                    <Link
                                      className="underline"
                                      href={`/conversations?${new URLSearchParams({ conversation_id: source.conversationId })}`}
                                    >
                                      本人对话
                                    </Link>
                                    <span> · 消息 {source.messageId}</span>
                                  </>
                                ) : (
                                  <>
                                    {source.document?.url?.startsWith('https://') ? (
                                      <a
                                        href={source.document.url}
                                        className="underline"
                                        target="_blank"
                                        rel="noreferrer"
                                      >
                                        {source.document.title || '飞书资料'}
                                      </a>
                                    ) : (
                                      <span>
                                        {source.document?.title || `飞书资料 ${source.sourceId}`}
                                      </span>
                                    )}
                                    <span>
                                      {' '}
                                      · 版本 {source.version}
                                      {source.paragraphIds.length
                                        ? ` · 段落 ${source.paragraphIds.join('、')}`
                                        : ''}
                                    </span>
                                  </>
                                )}
                                <span>
                                  {' '}
                                  · <time dateTime={source.observedAt}>{source.observedAt}</time>
                                </span>
                              </li>
                            ))
                          ) : (
                            <li>由本人直接填写或纠正</li>
                          )}
                        </ul>
                      </>
                    ) : null}
                  </details>
                </li>
              ))}
            </ol>
            {editing ? (
              <SharedMemoryFields
                initial={current.revisions[0]?.fields ?? undefined}
                busy={busy}
                onSave={(fields) => void save(fields)}
              />
            ) : null}
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="glass"
                disabled={busy}
                onClick={() => {
                  setEditing(!editing);
                  setForgetting(false);
                }}
              >
                {editing ? '取消纠正' : '纠正'}
              </Button>
              <Button
                type="button"
                variant="glass"
                disabled={busy}
                onClick={() => {
                  setForgetting(!forgetting);
                  setEditing(false);
                }}
              >
                {forgetting ? '取消遗忘' : '遗忘'}
              </Button>
            </div>
            {forgetting ? (
              <div className="space-y-2">
                <p>遗忘会删除此项摘要及修订记录，并阻止已处理过的来源重新生成这项记忆。</p>
                <Button type="button" disabled={busy} onClick={() => void save(null)}>
                  {busy ? '正在遗忘…' : '确认遗忘'}
                </Button>
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    </li>
  );
}

export function AccountMemoryPanel() {
  const [settings, setSettings] = useState<AccountMemorySettings | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [settingsRead, setSettingsRead] = useState(0);
  const pending = useRef<{ fingerprint: string; requestId: string } | null>(null);
  const request = useRef<AbortController | null>(null);
  const { state, read } = useHistoryPage<AccountMemoryTopic>('account-memory', readAccountTopics);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (!settingsOpen) return;
    const abort = new AbortController();
    void readAccountMemorySettings(abort.signal).then(
      (value) => {
        if (!abort.signal.aborted) setSettings(value);
      },
      () => {
        if (!abort.signal.aborted) setError('暂时无法读取学习授权。');
      },
    );
    return () => abort.abort();
  }, [settingsOpen, settingsRead]);

  async function submit(action: (signal: AbortSignal) => Promise<void>, receipt: string) {
    if (request.current) return;
    const abort = new AbortController();
    request.current = abort;
    setBusy(true);
    setMessage('');
    setError(null);
    try {
      await action(abort.signal);
      if (!abort.signal.aborted) {
        setMessage(receipt);
        void read(true);
      }
    } catch (failure) {
      if (!abort.signal.aborted)
        setError(failure instanceof Error ? failure.message : '未确认保存结果。');
    } finally {
      request.current = null;
      if (!abort.signal.aborted) setBusy(false);
    }
  }

  // Group only the permitted projection. Withdrawn items have no displayable title or category.
  const groups = new Map<string, AccountMemoryTopic[]>();
  for (const item of state.items) {
    const label = item.topic ? accountCategories[item.topic.category] : '来源待核验或已撤回';
    const members = groups.get(label);
    if (members) members.push(item);
    else groups.set(label, [item]);
  }

  return (
    <section aria-labelledby="shared-memory-heading" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="shared-memory-heading" className="text-lg font-semibold">
          账号共享记忆
        </h2>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="glass"
            disabled={busy}
            aria-expanded={settingsOpen}
            aria-controls="memory-learning-settings"
            onClick={() => {
              setSettings(null);
              setError(null);
              setSettingsOpen(!settingsOpen);
            }}
          >
            学习与模型授权
          </Button>
          <Button
            type="button"
            variant="glass"
            disabled={busy}
            aria-expanded={adding}
            aria-controls="account-memory-editor"
            onClick={() => {
              setError(null);
              setAdding(!adding);
            }}
          >
            {adding ? '取消添加' : '添加共享记忆'}
          </Button>
        </div>
      </div>
      <p>此处的认识可供本人现在和以后创建的 Bot 使用。下方的原有记忆不会自动加入。</p>
      <div
        id="memory-learning-settings"
        hidden={!settingsOpen}
        className="along-workspace-card space-y-3 p-4"
      >
        {settingsOpen && settings ? (
          <LearningForm
            key={settings.revision}
            settings={settings}
            busy={busy}
            save={(input) =>
              void submit(async (signal) => {
                const result = await saveAccountMemorySettings(input, signal);
                if (!signal.aborted) setSettings(result);
              }, '学习授权已保存。')
            }
          />
        ) : null}
        {settingsOpen && !settings ? (
          error ? (
            <Button
              type="button"
              variant="glass"
              onClick={() => {
                setError(null);
                setSettingsRead(settingsRead + 1);
              }}
            >
              重试读取授权
            </Button>
          ) : (
            <p role="status">正在读取学习授权…</p>
          )
        ) : null}
      </div>
      <div id="account-memory-editor" hidden={!adding} className="along-workspace-card p-4">
        {adding ? (
          <SharedMemoryFields
            busy={busy}
            onSave={(fields) =>
              void submit(async (signal) => {
                const fingerprint = JSON.stringify(fields);
                if (pending.current?.fingerprint !== fingerprint)
                  pending.current = { fingerprint, requestId: crypto.randomUUID() };
                await createAccountMemory(
                  { ...fields, requestId: pending.current.requestId },
                  signal,
                );
                if (!signal.aborted) {
                  pending.current = null;
                  setAdding(false);
                }
              }, '账号共享记忆已保存。')
            }
          />
        ) : null}
      </div>
      {message ? <p role="status">{message}</p> : null}
      {error ? <ErrorNotice message={error} /> : null}
      {state.loaded && !state.error && !state.items.length ? (
        <p>暂无账号共享记忆。可以先添加一项，或授权后台学习。</p>
      ) : null}
      {groups.size > 0 && (
        <section aria-label="对我的认识" className="space-y-2">
          <h3 className="font-medium">对我的认识</h3>
          {Array.from(groups, ([label, members]) => (
            <details key={label} className="along-workspace-card p-3">
              <summary className="cursor-pointer py-2">
                <strong>{label}</strong>
                <span className="ml-2 text-muted-foreground">
                  {members
                    .filter((item) => item.topic)
                    .slice(0, 3)
                    .map((item) => item.topic!.title)
                    .join('、')}
                </span>
              </summary>
              <ul className="mt-2 space-y-2" aria-label={label}>
                {members.map((item) => (
                  <SharedTopic
                    key={`${item.id}:${item.revision}:${item.status}`}
                    item={item}
                    changed={() => void read(true)}
                  />
                ))}
              </ul>
            </details>
          ))}
        </section>
      )}
      <ReadControls state={state} read={read} label="共享记忆" compact />
    </section>
  );
}
