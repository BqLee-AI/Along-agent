'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, PanelRight, Plus, RefreshCw } from 'lucide-react';
import type { ExtensionTokenView } from '@along/contracts';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { Button } from '@lorelum/lumen-ui/components/button';
import { EmptyState, ErrorNotice, PageHeading } from '@/shared/ui/page';
import WorkspaceLink from '@/shell/view/workspace-link';
import {
  extensionTokenError,
  formatFrozenUtc,
  listExtensionTokens,
  revokeExtensionToken,
} from '../model/extension-tokens';
import { ExtensionOnboardingDialog } from './extension-onboarding-dialog';

export function ExtensionPairingPanel({
  showBackToConnectors = false,
}: {
  showBackToConnectors?: boolean;
}) {
  const listSeqRef = useRef(0);
  const listAbortRef = useRef<AbortController | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [items, setItems] = useState<ExtensionTokenView[] | null>(null);
  const [listComplete, setListComplete] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [dialogMounted, setDialogMounted] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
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

  function openOnboarding() {
    setDialogMounted(true);
    setDialogOpen(true);
  }

  function handleIssued(createdItem: ExtensionTokenView) {
    // Supersede any in-flight list GET so an older snapshot cannot erase the newly issued token.
    listSeqRef.current += 1;
    listAbortRef.current?.abort();
    setLoading(false);
    setLoadError(null);
    setItems((prev) => [createdItem, ...(prev ?? []).filter((item) => item.id !== createdItem.id)]);
  }

  async function handleRevoke(id: string) {
    if (revokingId) return;
    setRevokingId(id);
    setRevokeError(null);
    try {
      const result = await revokeExtensionToken(id);
      listSeqRef.current += 1;
      listAbortRef.current?.abort();
      setLoading(false);
      setLoadError(null);
      setConfirmingId(null);
      setItems((prev) =>
        prev ? prev.map((item) => (item.id === id ? result.item : item)) : [result.item],
      );
    } catch (error) {
      setRevokeError(extensionTokenError(error));
    } finally {
      setRevokingId(null);
    }
  }

  const activeCount = items?.filter((item) => item.status === 'active').length ?? 0;

  return (
    <section
      aria-labelledby="browser-extension-pairing-title"
      className="min-w-0 max-w-3xl space-y-5 [overflow-wrap:anywhere]"
      data-testid="extension-pairing-panel"
    >
      {showBackToConnectors && (
        <Button
          render={<WorkspaceLink href="/connectors" />}
          nativeButton={false}
          role="link"
          variant="clear"
          size="sm"
          className="-ml-2 min-h-9 gap-1.5 text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          返回连接应用
        </Button>
      )}

      <PageHeading
        title="浏览器侧栏"
        description="支持 Chrome / Edge 侧栏按需携带当前网页与 Along 协作；配对后随时可在此一键吊销。"
        actions={
          <Button
            ref={triggerRef}
            type="button"
            variant="solid"
            onClick={openOnboarding}
            className="along-brand-action min-h-9 rounded-control! px-4!"
          >
            <Plus className="size-4" aria-hidden="true" />
            连接浏览器侧栏
          </Button>
        }
      />

      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 id="browser-extension-pairing-title" className="type-title-sm text-foreground">
              已配对的浏览器
            </h2>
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
            className="gap-1.5 rounded-control!"
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            刷新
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
            正在读取已配对浏览器…
          </p>
        ) : null}

        {items !== null && items.length === 0 && !loadError ? (
          <EmptyState
            title="还没有已配对的浏览器侧栏"
            description="点击右上角「连接浏览器侧栏」，3 步完成配对即可在任意网页旁随时提问。"
          >
            <Button
              type="button"
              variant="solid"
              onClick={openOnboarding}
              className="along-brand-action rounded-control! px-4!"
            >
              <PanelRight className="size-4" aria-hidden="true" />
              开始连接
            </Button>
          </EmptyState>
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
                            className="rounded-control!"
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
                            className="rounded-control!"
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
                          className="rounded-control!"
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

      {dialogMounted && (
        <ExtensionOnboardingDialog
          open={dialogOpen}
          finalFocus={() => triggerRef.current}
          onOpenChange={setDialogOpen}
          onIssued={handleIssued}
        />
      )}
    </section>
  );
}
