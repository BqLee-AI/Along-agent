'use client';

import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { ExtensionTokenView } from '@along/contracts';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { Button } from '@lorelum/lumen-ui/components/button';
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

export function ExtensionPairingPanel() {
  const inputId = useId();
  const listSeqRef = useRef(0);
  const listAbortRef = useRef<AbortController | null>(null);
  const [items, setItems] = useState<ExtensionTokenView[] | null>(null);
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

  return (
    <section
      aria-labelledby="browser-extension-pairing-title"
      className="min-w-0 space-y-5 [overflow-wrap:anywhere]"
      data-testid="extension-pairing-panel"
    >
      <div className="along-settings-surface space-y-4 px-4 py-4">
        <header className="space-y-1">
          <h2 id="browser-extension-pairing-title" className="type-title-md">
            浏览器扩展侧栏
          </h2>
          <p className="type-body-sm text-muted-foreground">
            为 Chrome / Edge
            侧栏签发命名的受限配对令牌。扩展仅在您主动点击后读取当前页，不采集浏览历史，也不能执行审批确认、账户管理或直接启用常事。
          </p>
        </header>

        <form onSubmit={handleCreate} className="flex flex-wrap items-end gap-3">
          <div className="min-w-56 flex-1 space-y-1.5">
            <label htmlFor={inputId} className="type-label-sm block text-foreground">
              扩展名称
            </label>
            <input
              id={inputId}
              name="extension_name"
              type="text"
              maxLength={80}
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="例如：公司 Edge 侧栏"
              className="along-control min-h-9 w-full rounded-control border border-separator bg-background px-3 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-ring max-lg:min-h-11"
            />
          </div>
          <Button type="submit" disabled={creating || !name.trim()}>
            {creating ? '正在生成…' : '生成配对令牌'}
          </Button>
        </form>

        {createError ? <ErrorNotice message={createError} /> : null}

        {issued ? (
          <div
            role="status"
            aria-live="polite"
            className="space-y-3 rounded-lg border border-brand/40 bg-brand/5 px-4 py-3"
            data-testid="issued-extension-token-banner"
          >
            <p className="type-body-sm font-medium text-foreground">
              已为「{issued.name}
              」生成配对令牌。此明文令牌仅显示一次，关闭或离开页面后无法再次查看。
            </p>
            <code
              data-testid="issued-extension-token"
              className="block overflow-x-auto rounded-control border border-separator bg-background px-3 py-2 font-mono text-xs break-all text-foreground select-all"
            >
              {issued.token}
            </code>
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="glass" color="default" onClick={handleCopy}>
                {issued.copied ? '已复制令牌' : '复制令牌'}
              </Button>
              <Button type="button" variant="clear" color="default" onClick={() => setIssued(null)}>
                我已保存，收起令牌
              </Button>
            </div>
            {issued.copyError ? <ErrorNotice message={issued.copyError} /> : null}
          </div>
        ) : null}
      </div>

      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="type-title-sm">已配对的扩展</h3>
          <Button
            type="button"
            variant="glass"
            color="default"
            disabled={loading}
            onClick={() => void reload()}
          >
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
            className="along-workspace-card divide-y divide-separator"
          >
            {items.map((item) => {
              const active = item.status === 'active';
              const confirming = confirmingId === item.id;
              const revoking = revokingId === item.id;
              return (
                <li
                  key={item.id}
                  data-extension-token-id={item.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="type-title-sm">{item.name}</span>
                      <Badge variant="glass">{active ? '有效' : '已吊销'}</Badge>
                    </div>
                    <p className="type-body-sm text-muted-foreground">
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
                            disabled={revoking}
                            onClick={() => void handleRevoke(item.id)}
                          >
                            {revoking ? '正在吊销…' : '确认吊销'}
                          </Button>
                          <Button
                            type="button"
                            variant="clear"
                            color="default"
                            disabled={revoking}
                            onClick={() => setConfirmingId(null)}
                          >
                            取消
                          </Button>
                        </>
                      ) : (
                        <Button
                          type="button"
                          variant="glass"
                          color="default"
                          disabled={Boolean(revokingId)}
                          onClick={() => {
                            setRevokeError(null);
                            setConfirmingId(item.id);
                          }}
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
