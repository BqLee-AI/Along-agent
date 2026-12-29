'use client';

import { useId, useState, type FormEvent } from 'react';
import { ExternalLink } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Label } from '@lorelum/lumen-ui/components/label';
import { Textarea } from '@lorelum/lumen-ui/components/textarea';
import { ErrorNotice } from '@/shared/ui/page';
import { SecretInput } from '@/shared/ui/secret-input';
import { useTencentDocs } from '../viewmodel/use-tencent-docs';
import { ConnectorPageHeader } from './connector-page-header';

const pendingText = {
  status: '正在查看连接状态…',
  spaces: '正在列出可访问的腾讯文档空间…',
  connect: '正在验证并连接腾讯文档…',
  disconnect: '正在断开连接…',
  search: '正在搜索文档…',
  read: '正在读取所选文档…',
  summarize: '正在用默认模型生成纪要…',
  create: '正在创建在线纪要。离开后可返回本页查看回执。',
  confirm: '正在检查当前连接…',
} as const;

const section = 'along-settings-surface space-y-4 p-4';
const heading = 'type-title-md';
const help = 'type-body-sm text-muted-foreground';
const touch = 'min-h-11';

function RadioList<T extends { id: string; title: string }>({
  name,
  legend,
  srLegend = false,
  items,
  selectedId,
  disabled,
  onSelect,
}: {
  name: string;
  legend: string;
  srLegend?: boolean;
  items: readonly T[];
  selectedId: string | undefined;
  disabled: boolean;
  onSelect: (item: T) => void;
}) {
  return (
    <fieldset disabled={disabled} className="min-w-0 space-y-2">
      <legend className={srLegend ? 'sr-only' : 'mb-2 text-sm font-medium'}>{legend}</legend>
      {items.map((item) => (
        <label
          key={item.id}
          className="flex min-h-11 items-center gap-3 rounded-lg border border-separator px-3 py-2 text-sm"
        >
          <input
            type="radio"
            name={name}
            className="size-4 shrink-0"
            checked={selectedId === item.id}
            onChange={() => onSelect(item)}
          />
          <span className="min-w-0 [overflow-wrap:anywhere]">{item.title}</span>
        </label>
      ))}
    </fieldset>
  );
}

export function TencentDocsConnectionScreen() {
  const vm = useTencentDocs();
  const id = useId();
  const [token, setToken] = useState('');
  const { connection, pending, error, search, source, publication, receipts } = vm;
  const busy = pending !== null;
  const draft = source?.draft;
  const visibleReceipts =
    receipts &&
    [...receipts].filter(([sourceId]) => pending !== 'create' || sourceId !== source?.document.id);

  function listSpaces(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const submitted = token;
    setToken('');
    vm.loadSpaces(submitted);
  }

  return (
    <div className="w-full min-w-0 max-w-2xl space-y-5">
      <ConnectorPageHeader
        title="腾讯文档"
        description="连接一个文档空间，搜索会议原文并在同一空间创建在线纪要。"
        error={error}
        pending={pending ? pendingText[pending] : null}
        retryLabel={connection === null && !busy ? '重新查看连接状态' : undefined}
        onRetry={() => void vm.loadStatus()}
      />

      {connection?.connected === false && !vm.listingSpaces && (
        <form method="post" onSubmit={listSpaces} className={section}>
          <h2 className={heading}>连接空间</h2>
          <Label htmlFor={`${id}-token`}>腾讯文档个人令牌</Label>
          <p className={help} id={`${id}-token-help`}>
            <a
              className="text-foreground underline underline-offset-4"
              href="https://docs.qq.com/open/auth/mcp.html"
              target="_blank"
              rel="noopener noreferrer"
            >
              获取腾讯文档个人令牌（在新标签页打开）
            </a>
          </p>
          <SecretInput
            id={`${id}-token`}
            value={token}
            onValueChange={setToken}
            clearOnPageHide
            showLabel="显示个人令牌"
            hideLabel="隐藏个人令牌"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            required
            maxLength={8192}
            disabled={busy}
            aria-describedby={`${id}-token-help`}
            className={touch}
            variant="glass"
          />
          <Button type="submit" variant="solid" className={touch} disabled={busy}>
            列出空间
          </Button>
        </form>
      )}

      {connection?.connected === false && vm.listingSpaces && (
        <section className={section} aria-labelledby={`${id}-space-heading`}>
          <h2 className={heading} id={`${id}-space-heading`}>
            选择腾讯文档空间
          </h2>
          {vm.spaces && vm.spaces.options.length === 0 && (
            <p className={help} role="status">
              {vm.spaces.nextPage === null
                ? '没有找到可访问的空间。请检查令牌或腾讯文档空间权限。'
                : '已加载的页面中暂无可访问的空间，还有下一页。'}
            </p>
          )}
          {!!vm.spaces?.options.length && (
            <RadioList
              name={`${id}-space`}
              legend="可访问的腾讯文档空间"
              srLegend
              items={vm.spaces.options}
              selectedId={vm.selectedSpace?.id}
              disabled={busy}
              onSelect={(space) => vm.setSpaceId(space.id)}
            />
          )}
          <div className="flex flex-wrap gap-2">
            {!!vm.spaces?.options.length && (
              <Button
                type="button"
                variant="solid"
                className={touch}
                disabled={busy || !vm.selectedSpace}
                onClick={vm.connect}
              >
                确认连接
              </Button>
            )}
            {vm.spaces?.nextPage != null && (
              <Button
                type="button"
                variant="glass"
                className={touch}
                disabled={busy}
                onClick={() => vm.loadSpaces(undefined, true)}
              >
                加载下一页
              </Button>
            )}
            {(!vm.spaces || vm.spaces.nextPage === null || !!error) && (
              <Button
                type="button"
                variant="glass"
                className={touch}
                disabled={busy}
                onClick={() => vm.loadSpaces()}
              >
                重新列出空间
              </Button>
            )}
            <Button
              type="button"
              variant="clear"
              className={touch}
              disabled={busy}
              onClick={vm.editToken}
            >
              修改令牌
            </Button>
          </div>
        </section>
      )}

      {connection?.connected && (
        <>
          <section
            aria-label="腾讯文档连接状态"
            className="along-settings-surface flex flex-wrap items-center justify-between gap-3 p-4"
          >
            <p className="type-label-md min-w-0 wrap-anywhere">
              已连接腾讯文档空间“{connection.space.title}”
            </p>
            <Button
              type="button"
              variant="glass"
              size="sm"
              className={touch}
              disabled={busy}
              onClick={vm.disconnect}
            >
              断开连接
            </Button>
          </section>

          {!!visibleReceipts?.length && (
            <section className={section} aria-labelledby={`${id}-receipts-heading`}>
              <h2 className={heading} id={`${id}-receipts-heading`}>
                纪要发布回执
              </h2>
              <ul className="space-y-2">
                {visibleReceipts.map(([sourceId, receipt]) => (
                  <li className="[overflow-wrap:anywhere]" key={sourceId}>
                    {receipt.kind === 'created' ? (
                      <p role="status">
                        <span className="sr-only">纪要已创建。</span>
                        <a
                          className="inline-flex min-h-11 max-w-full items-center gap-2 text-sm underline underline-offset-4"
                          href={receipt.url}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          <span className="min-w-0">打开“{receipt.title}”（在新标签页打开）</span>
                          <ExternalLink className="size-4 shrink-0" aria-hidden="true" />
                        </a>
                      </p>
                    ) : receipt.kind === 'pending' ? (
                      <p role="status">正在等待“{receipt.title}”的创建回执。</p>
                    ) : (
                      <>
                        <ErrorNotice
                          message={`无法确认“${receipt.title}”是否已创建。请先在“${connection.space.title}”中按标题查找；即使正文为空，也不要重复提交。`}
                        />
                        <Button
                          type="button"
                          variant="glass"
                          className={touch}
                          disabled={busy}
                          onClick={() => vm.confirmNotCreated(sourceId)}
                        >
                          已核对，未创建此文档
                        </Button>
                        <p className={help}>此操作仅解除提交限制，不会创建文档。</p>
                      </>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section className={section} aria-labelledby={`${id}-search-heading`}>
            <h2 className={heading} id={`${id}-search-heading`}>
              查找会议文档
            </h2>
            <form
              className="space-y-2"
              onSubmit={(e) => {
                e.preventDefault();
                vm.searchTitle();
              }}
            >
              <Label htmlFor={`${id}-query`}>文档标题关键词</Label>
              <div className="flex flex-wrap gap-2">
                <Input
                  id={`${id}-query`}
                  value={vm.query}
                  onChange={(e) => vm.setQuery(e.target.value)}
                  required
                  maxLength={200}
                  disabled={busy}
                  className={`${touch} min-w-0 flex-1`}
                  variant="glass"
                  type="search"
                />
                <Button
                  type="submit"
                  variant="solid"
                  className={touch}
                  disabled={busy || !vm.query.trim()}
                >
                  搜索标题
                </Button>
              </div>
            </form>
            {search && (
              <div className="space-y-3">
                <p className={`${help} [overflow-wrap:anywhere]`} role="status">
                  {search.documents.length > 0
                    ? `“${search.query}”已找到 ${search.documents.length} 份文档。`
                    : search.nextPage !== null
                      ? `“${search.query}”在已加载的页面中暂无匹配，还有下一页。`
                      : `没有找到标题包含“${search.query}”的文档。`}
                </p>
                {search.documents.length > 0 && (
                  <RadioList
                    name={`${id}-source`}
                    legend="选择一份会议原文"
                    items={search.documents}
                    selectedId={source?.document.id}
                    disabled={busy}
                    onSelect={vm.select}
                  />
                )}
                {search.nextPage !== null && (
                  <Button
                    type="button"
                    variant="glass"
                    className={touch}
                    disabled={busy}
                    onClick={() => vm.searchTitle(true)}
                  >
                    加载下一页
                  </Button>
                )}
              </div>
            )}
          </section>

          {source && (
            <section className={section} aria-labelledby={`${id}-source-heading`}>
              <h2 className={heading} id={`${id}-source-heading`}>
                所选原文
              </h2>
              <p className="text-sm [overflow-wrap:anywhere]">{source.document.title}</p>
              {source.text === null && pending !== 'read' && (
                <Button
                  type="button"
                  variant="glass"
                  className={touch}
                  disabled={busy}
                  onClick={() => vm.select(source.document)}
                >
                  重新读取原文
                </Button>
              )}
              {source.text !== null &&
                (source.text.trim() ? (
                  <details className="rounded-lg border border-separator px-3 py-2 text-sm">
                    <summary className="cursor-pointer py-1.5">查看原文</summary>
                    <pre className="max-h-72 overflow-auto py-2 font-sans leading-6 whitespace-pre-wrap [overflow-wrap:anywhere]">
                      {source.text}
                    </pre>
                  </details>
                ) : (
                  <p className={help}>这份文档没有可用于生成纪要的正文。</p>
                ))}
              {!!source.text?.trim() && !draft && !publication && (
                <div className="space-y-2">
                  <p className={help}>
                    生成时会把这份原文发送给 Along 的默认模型，以整理会议决定与行动项。
                  </p>
                  <Button
                    type="button"
                    variant="solid"
                    className={touch}
                    disabled={busy}
                    onClick={vm.generate}
                  >
                    生成会议纪要
                  </Button>
                </div>
              )}
            </section>
          )}

          {draft && publication?.kind !== 'created' && (
            <form
              className={section}
              onSubmit={(e) => {
                e.preventDefault();
                vm.create();
              }}
            >
              <h2 className={heading}>核对纪要草稿</h2>
              <p className={`${help} [overflow-wrap:anywhere]`}>
                核对决定、负责人和截止时间。创建目的地为腾讯文档空间“{connection.space.title}”。
              </p>
              <div className="grid gap-2">
                <Label htmlFor={`${id}-title`}>纪要标题</Label>
                <Input
                  id={`${id}-title`}
                  value={draft.title}
                  required
                  maxLength={200}
                  readOnly={busy || !!publication}
                  variant="glass"
                  className={touch}
                  onChange={(e) => vm.editDraft('title', e.target.value)}
                />
              </div>
              <div className="grid gap-2">
                <Label htmlFor={`${id}-markdown`}>纪要正文（Markdown）</Label>
                <Textarea
                  id={`${id}-markdown`}
                  value={draft.markdown}
                  required
                  rows={12}
                  readOnly={busy || !!publication}
                  variant="glass"
                  onChange={(e) => vm.editDraft('markdown', e.target.value)}
                />
              </div>
              {!publication && (
                <Button
                  type="submit"
                  variant="solid"
                  className={touch}
                  disabled={busy || !draft.title.trim() || !draft.markdown.trim()}
                >
                  在腾讯文档中创建在线纪要
                </Button>
              )}
            </form>
          )}
        </>
      )}
    </div>
  );
}
