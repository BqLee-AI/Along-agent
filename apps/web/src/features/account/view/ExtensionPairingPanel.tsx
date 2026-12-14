'use client';

import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Check, Copy, KeyRound, PanelRight, RefreshCw, ShieldCheck } from 'lucide-react';
import type { ExtensionTokenView } from '@along/contracts';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Label } from '@lorelum/lumen-ui/components/label';
import { EmptyState, ErrorNotice } from '@/shared/ui/page';
import {
  createExtensionToken,
  extensionTokenError,
  formatFrozenUtc,
  listExtensionTokens,
  revokeExtensionToken,
} from '../model/extension-tokens';

interface IssuedNotice {
  token: string;
  name: string;
  copied: boolean;
  copyError: string | null;
}

const PAIRING_STEPS = [
  {
    step: '1',
    title: '加载浏览器扩展',
    detail: '在 Chrome / Edge 扩展管理页开启开发者模式，加载本地扩展目录。',
  },
  {
    step: '2',
    title: '生成配对令牌',
    detail: '在下方为这台浏览器命名并签发配对令牌（明文仅展示一次，持续有效至吊销）。',
  },
  {
    step: '3',
    title: '在侧栏粘贴配对',
    detail: '点击浏览器工具栏的 Along 图标打开侧栏，粘贴令牌即可开始协作。',
  },
] as const;

export function ExtensionPairingPanel() {
  const inputId = useId();
  const listSeqRef = useRef(0);
  const listAbortRef = useRef<AbortController | null>(null);
  const [items, setItems] = useState<ExtensionTokenView[] | null>(null);
  const [listComplete, setListComplete] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [issued, setIssued] = useState<IssuedNotice | null>(null);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    listAbortRef.current?.abort();
    const controller = new AbortController();
    listAbortRef.current = controller;
    const seq = ++listSeqRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const next = await listExtensionTokens(controller.signal);
      if (controller.signal.aborted || seq !== listSeqRef.current) return;
      setItems(next);
      setListComplete(true);
    } catch (error) {
      if (controller.signal.aborted || seq !== listSeqRef.current) return;
      setLoadError(extensionTokenError(error));
    } finally {
      if (seq === listSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
    return () => {
      listSeqRef.current += 1;
      listAbortRef.current?.abort();
    };
  }, [reload]);

  async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || creating) return;
    setCreating(true);
    setCreateError(null);
    try {
      const created = await createExtensionToken(trimmed);
      // Supersede any in-flight list GET so an older snapshot cannot erase the newly issued token.
      listSeqRef.current += 1;
      listAbortRef.current?.abort();
      setLoading(false);
      setLoadError(null);
      setIssued({
        token: created.token,
        name: created.item.name,
        copied: false,
        copyError: null,
      });
      setName('');
      setItems((prev) => [
        created.item,
        ...(prev ?? []).filter((item) => item.id !== created.item.id),
      ]);
    } catch (error) {
      setCreateError(extensionTokenError(error));
    } finally {
      setCreating(false);
    }
  }

  async function handleCopy() {
    if (!issued) return;
    if (typeof navigator === 'undefined' || typeof navigator.clipboard?.writeText !== 'function') {
      setIssued((prev) =>
        prev
          ? {
              ...prev,
              copied: false,
              copyError: '当前浏览器环境不支持自动复制，请手动选中上方明文令牌复制。',
            }
          : null,
      );
      return;
    }
    try {
      await navigator.clipboard.writeText(issued.token);
      setIssued((prev) => (prev ? { ...prev, copied: true, copyError: null } : null));
    } catch {
      setIssued((prev) =>
        prev
          ? {
              ...prev,
              copied: false,
              copyError: '自动复制未成功，请手动选中上方明文令牌复制。',
            }
          : null,
      );
    }
  }

  async function handleRevoke(id: string) {
    if (revokingId) return;
    setRevokingId(id);
    setRevokeError(null);
    try {
      const result = await revokeExtensionToken(id);
      // Supersede any in-flight list GET so an older snapshot cannot flip a revoked item back to active.
      listSeqRef.current += 1;
      listAbortRef.current?.abort();
      setLoading(false);
      setLoadError(null);
      setConfirmingId(null);
      setItems((prev) =>
        prev ? prev.map((item) => (item.id === id ? result.item : item)) : [result.item],
      );
    } catch (error) {
      // Never remove or mark revoked locally when persistence failed or is unknown.
      setRevokeError(extensionTokenError(error));
    } finally {
      setRevokingId(null);
    }
  }

  const activeCount = items?.filter((item) => item.status === 'active').length ?? 0;

  return (
    <section
      aria-labelledby="browser-extension-pairing-title"
      className="min-w-0 max-w-3xl space-y-6 [overflow-wrap:anywhere]"
      data-testid="extension-pairing-panel"
    >
      <div className="space-y-5 rounded-2xl border border-separator bg-surface p-5">
        <header className="flex items-start gap-3.5">
          <span
            aria-hidden="true"
            className="grid size-11 shrink-0 place-items-center rounded-xl bg-(--along-selection) text-brand-ink"
          >
            <PanelRight className="size-5" strokeWidth={1.9} />
          </span>
          <div className="min-w-0 space-y-1">
            <h2 id="browser-extension-pairing-title" className="type-title-md text-foreground">
              浏览器扩展侧栏
            </h2>
            <p className="type-body-sm text-muted-foreground">
              在 Chrome / Edge 侧栏按需携带当前网页与 Along 协作，绝不静默采集浏览历史。
            </p>
          </div>
        </header>

        <ol
          aria-label="扩展配对步骤"
          className="grid gap-2.5 sm:grid-cols-3"
          data-testid="extension-onboarding-steps"
        >
          {PAIRING_STEPS.map((item) => (
            <li
              key={item.step}
              className="space-y-1 rounded-2xl border border-separator/80 bg-muted/45 p-3.5"
            >
              <div className="flex items-center gap-2">
                <span className="grid size-5 shrink-0 place-items-center rounded-full bg-surface text-xs font-semibold text-foreground shadow-2xs">
                  {item.step}
                </span>
                <span className="type-title-sm text-foreground">{item.title}</span>
              </div>
              <p className="type-body-sm text-muted-foreground">{item.detail}</p>
            </li>
          ))}
        </ol>

        <form onSubmit={handleCreate} className="flex flex-wrap items-end gap-3">
          <div className="min-w-56 flex-1 space-y-1.5">
            <Label htmlFor={inputId} className="type-label-sm block text-foreground">
              为这台浏览器命名
            </Label>
            <input
              id={inputId}
              name="extension_name"
              type="text"
              maxLength={80}
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="例如：公司 Edge 侧栏"
              className="along-control h-11 w-full rounded-2xl border border-transparent bg-muted px-4 text-sm text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:bg-surface focus-visible:outline-2 focus-visible:outline-ring"
            />
          </div>
          <Button
            type="submit"
            variant="solid"
            disabled={creating || !name.trim()}
            className="along-primary-action h-11! min-h-11! rounded-full! px-5!"
          >
            {creating ? '正在生成…' : '生成配对令牌'}
          </Button>
        </form>

        {createError ? <ErrorNotice message={createError} /> : null}

        {issued ? (
          <div
            role="status"
            aria-live="polite"
            className="along-reveal space-y-3 rounded-2xl border border-brand/35 bg-(--along-selection)/65 p-4"
            data-testid="issued-extension-token-banner"
          >
            <div className="flex items-start gap-2.5">
              <KeyRound className="mt-0.5 size-4 shrink-0 text-brand-ink" aria-hidden="true" />
              <p className="type-body-sm font-medium text-foreground">
                已为「{issued.name}
                」生成配对令牌。此明文令牌仅显示一次，关闭或离开页面后无法再次查看。
              </p>
            </div>
            <code
              data-testid="issued-extension-token"
              className="block overflow-x-auto rounded-xl border border-separator bg-surface px-3.5 py-2.5 font-mono text-xs break-all text-foreground select-all"
            >
              {issued.token}
            </code>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="solid"
                onClick={handleCopy}
                className="along-primary-action min-h-9 rounded-full! px-4!"
              >
                {issued.copied ? (
                  <>
                    <Check className="size-3.5" aria-hidden="true" />
                    已复制令牌
                  </>
                ) : (
                  <>
                    <Copy className="size-3.5" aria-hidden="true" />
                    复制令牌
                  </>
                )}
              </Button>
              <Button
                type="button"
                variant="clear"
                color="default"
                onClick={() => setIssued(null)}
                className="min-h-9 rounded-full!"
              >
                我已保存，收起令牌
              </Button>
            </div>
            {issued.copyError ? <ErrorNotice message={issued.copyError} /> : null}
          </div>
        ) : null}

        <div className="flex items-start gap-2.5 rounded-xl bg-muted/40 px-3.5 py-2.5 text-muted-foreground">
          <ShieldCheck className="mt-0.5 size-4 shrink-0 text-brand-ink" aria-hidden="true" />
          <p className="text-xs/5">
            配对令牌可在侧栏读取你的个人 Bot
            与已有对话、发起新对话、按需附带当前页、保存个人记忆与预填常事草稿；无权执行审批确认、账户管理或直接启用常事，并持续有效至你在此一键吊销或账户凭据失效。
          </p>
        </div>
      </div>

      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h3 className="type-title-sm text-foreground">已配对的扩展</h3>
            {listComplete && items !== null && (
              <span className="type-label-sm rounded-full bg-muted px-2.5 py-0.5 text-muted-foreground">
                有效 {activeCount}
              </span>
            )}
          </div>
          <Button
            type="button"
            variant="glass"
            color="default"
            size="sm"
            disabled={loading}
            onClick={() => void reload()}
            className="gap-1.5 rounded-full!"
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            刷新列表
          </Button>
        </div>

        {revokeError ? (
          <div className="space-y-2">
            <ErrorNotice message={revokeError} />
            <Button
              type="button"
              variant="glass"
              color="default"
              disabled={loading}
              onClick={() => {
                setRevokeError(null);
                void reload();
              }}
            >
              重新读取列表
            </Button>
          </div>
        ) : null}

        {loadError ? (
          <div className="space-y-2">
            <ErrorNotice message={loadError} />
            <Button
              type="button"
              variant="glass"
              color="default"
              disabled={loading}
              onClick={() => void reload()}
            >
              重新读取列表
            </Button>
          </div>
        ) : null}

        {loading && items === null ? (
          <p role="status" className="type-body-sm text-muted-foreground">
            正在读取已配对扩展…
          </p>
        ) : null}

        {items !== null && items.length === 0 && !loadError ? (
          <EmptyState
            title="暂无已配对的浏览器扩展"
            description="在上方输入名称并生成配对令牌，再粘贴到 Chrome / Edge 侧栏即可开始协作。"
          />
        ) : null}

        {items && items.length > 0 ? (
          <ul
            aria-label="已配对的浏览器扩展"
            className="divide-y divide-separator overflow-hidden rounded-2xl border border-separator bg-surface"
          >
            {items.map((item) => {
              const active = item.status === 'active';
              const confirming = confirmingId === item.id;
              const revoking = revokingId === item.id;
              return (
                <li
                  key={item.id}
                  data-extension-token-id={item.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="type-title-sm text-foreground">{item.name}</span>
                      <Badge
                        variant="glass"
                        className={active ? 'bg-(--along-selection) text-brand-ink' : undefined}
                      >
                        {active ? '有效' : '已吊销'}
                      </Badge>
                    </div>
                    <p className="type-body-sm tabular-nums text-muted-foreground">
                      创建于{' '}
                      <time dateTime={item.created_at}>{formatFrozenUtc(item.created_at)}</time>
                      {' · '}
                      最近使用：
                      {item.last_used_at ? (
                        <time dateTime={item.last_used_at}>
                          {formatFrozenUtc(item.last_used_at)}
                        </time>
                      ) : (
                        '尚未使用'
                      )}
                      {item.revoked_at ? (
                        <>
                          {' · '}吊销于{' '}
                          <time dateTime={item.revoked_at}>{formatFrozenUtc(item.revoked_at)}</time>
                        </>
                      ) : null}
                    </p>
                  </div>
                  {active ? (
                    <div className="flex flex-wrap items-center gap-2">
                      {confirming ? (
                        <>
                          <Button
                            type="button"
                            color="danger"
                            size="sm"
                            disabled={revoking}
                            onClick={() => void handleRevoke(item.id)}
                            className="rounded-full!"
                          >
                            {revoking ? '正在吊销…' : '确认吊销'}
                          </Button>
                          <Button
                            type="button"
                            variant="clear"
                            color="default"
                            size="sm"
                            disabled={revoking}
                            onClick={() => setConfirmingId(null)}
                            className="rounded-full!"
                          >
                            取消
                          </Button>
                        </>
                      ) : (
                        <Button
                          type="button"
                          variant="glass"
                          color="default"
                          size="sm"
                          disabled={Boolean(revokingId)}
                          onClick={() => {
                            setRevokeError(null);
                            setConfirmingId(item.id);
                          }}
                          className="rounded-full!"
                        >
                          吊销
                        </Button>
                      )}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>
    </section>
  );
}
