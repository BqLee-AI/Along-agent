'use client';

import { useEffect, useState } from 'react';
import Image from 'next/image';
import { LoaderCircle, Plus, Unlink2 } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { ConnectionAction, ConnectionCard, DisconnectConfirmation } from './connection-card';
import WorkspaceLink from '@/shell/view/workspace-link';
import {
  changeFeishuBotConnection,
  readFeishuBotStatus,
  type FeishuBotAction,
  type FeishuBotStatus,
} from '../model/feishu-connection';
import { PageHeading } from '@/shared/ui/page';
import { OfficeLearningPanel } from '@/features/office-learning/view/office-learning-panel';
import { FeishuWritePanel } from './feishu-write-panel';

export function FeishuBotConnection({ layout = 'row' }: { layout?: 'row' | 'tile' }) {
  const [bot, setBot] = useState<FeishuBotStatus>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  useEffect(() => {
    if (busy) return;
    const abort = new AbortController();
    let next: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const data = await readFeishuBotStatus(abort.signal);
        if (abort.signal.aborted) return;
        setBot(data);
        if (data.state === 'preparing' || data.state === 'waiting') next = setTimeout(load, 2_000);
      } catch {
        if (!abort.signal.aborted) {
          setBot(undefined);
          setError('无法查看机器人连接，请重试。');
        }
      }
    }
    void load();
    return () => {
      abort.abort();
      clearTimeout(next);
    };
  }, [busy, revision]);

  async function act(action: FeishuBotAction) {
    setBusy(true);
    setError('');
    try {
      setBot(await changeFeishuBotConnection(action));
      setConfirmDisconnect(false);
    } catch (cause) {
      setError(
        cause instanceof Error && cause.name !== 'ZodError' ? cause.message : '操作失败，请重试。',
      );
    } finally {
      setBusy(false);
    }
  }

  const expandedTile =
    layout === 'tile' &&
    Boolean(
      bot?.state === 'waiting' ||
      bot?.state === 'preparing' ||
      bot?.state === 'other_session' ||
      confirmDisconnect ||
      error,
    );

  if (layout === 'tile') {
    const connected = bot?.state === 'connected';
    const tileSubtitle =
      bot?.state === 'connected'
        ? `已连接 · ${bot.name}`
        : bot?.state === 'waiting'
          ? '请在飞书扫码并选择机器人'
          : bot?.state === 'preparing'
            ? '正在生成二维码…'
            : '扫码接入飞书机器人协作';

    return (
      <section
        aria-label="飞书机器人"
        className={`flex flex-col gap-3 rounded-2xl border border-separator bg-surface px-4 py-3.5 transition-colors hover:border-brand/35 hover:bg-(--along-sidebar)/60 ${
          expandedTile ? 'col-span-full' : ''
        }`}
      >
        <div className="flex items-center gap-3.5">
          <span className="grid size-11 shrink-0 place-items-center overflow-hidden rounded-xl border border-separator/70 bg-surface [&_img]:size-9">
            <Image src="/feishu.png" alt="" width={36} height={36} unoptimized />
          </span>
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex items-center gap-1.5">
              <h3 className="type-title-sm truncate text-foreground">飞书机器人</h3>
              <span className="inline-flex shrink-0 items-center rounded-md bg-(--along-selection) px-1.5 py-0.5 text-[11px] font-medium text-brand-ink">
                扫码协作
              </span>
            </div>
            <p className="type-body-sm truncate text-muted-foreground">{tileSubtitle}</p>
          </div>
          <div className="shrink-0">
            {connected ? (
              <div className="flex items-center gap-1.5">
                <span
                  aria-label="飞书机器人已连接"
                  className="inline-flex h-8 items-center gap-1.5 rounded-control border border-brand/35 bg-surface px-2.5 text-xs font-medium text-brand-ink"
                >
                  <span className="size-1.5 rounded-full bg-(--brand)" aria-hidden="true" />
                  已接入
                </span>
                <ConnectionAction
                  icon={Unlink2}
                  label="断开飞书机器人"
                  destructive
                  disabled={busy || confirmDisconnect}
                  onClick={() => setConfirmDisconnect(true)}
                />
              </div>
            ) : bot?.state === 'idle' || bot?.state === 'failed' ? (
              <button
                type="button"
                aria-label="连接飞书"
                disabled={busy}
                onClick={() => void act('scan')}
                className="along-control grid size-9 place-items-center rounded-control bg-(--along-selection) text-brand-ink hover:bg-(--brand) hover:text-(--primary-foreground) focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-40"
              >
                <Plus className="size-4" strokeWidth={2.2} aria-hidden="true" />
              </button>
            ) : !bot && !error ? (
              <span className="grid size-8 place-items-center text-muted-foreground">
                <LoaderCircle className="along-spinner size-4" aria-hidden="true" />
              </span>
            ) : null}
          </div>
        </div>

        <div role="status" className="type-body-sm text-muted-foreground empty:hidden">
          {busy && <p className="sr-only">正在处理连接请求…</p>}
          {bot?.state === 'connected' && (
            <p className="sr-only">已连接飞书机器人「{bot.name}」。</p>
          )}
          {bot?.state === 'failed' && <p className="along-feedback">扫码未完成，请重试。</p>}
          {bot?.state === 'other_session' && <p>另一个会话正在扫码。</p>}
          {error && <p className="along-feedback">{error}</p>}
        </div>

        {bot?.state === 'waiting' && (
          <div className="along-reveal flex flex-wrap items-center gap-4 border-t border-separator pt-3">
            {/* Locally generated PNG for the current sign-in session; never fetched from a third party. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={bot.scan.qr}
              alt="连接飞书机器人二维码"
              width={160}
              height={160}
              className="rounded-xl border border-separator bg-white p-2"
            />
            <div className="space-y-2">
              <p className="type-body-sm text-foreground">请用飞书扫描二维码并选择机器人。</p>
              <a
                className="inline-block text-xs font-medium text-brand-ink underline underline-offset-4"
                href={bot.scan.url}
                target="_blank"
                rel="noreferrer"
              >
                在飞书打开确认页
              </a>
            </div>
          </div>
        )}

        {bot?.state === 'connected' && confirmDisconnect && (
          <DisconnectConfirmation
            label="确认断开"
            busy={busy}
            onConfirm={() => void act('disconnect')}
            onCancel={() => setConfirmDisconnect(false)}
          >
            断开与「{bot.name}」的连接？
          </DisconnectConfirmation>
        )}

        {(bot && bot.state !== 'idle' && bot.state !== 'connected') || error ? (
          <div className="flex flex-wrap gap-2">
            {bot && bot.state !== 'idle' && bot.state !== 'connected' && (
              <Button
                type="button"
                variant="glass"
                size="sm"
                disabled={busy}
                onClick={() => void act('cancel')}
              >
                {bot.state === 'other_session' ? '取消旧扫码' : '取消扫码'}
              </Button>
            )}
            {error && (
              <Button
                type="button"
                variant="glass"
                size="sm"
                disabled={busy}
                onClick={() => {
                  setError('');
                  setRevision((n) => n + 1);
                }}
              >
                重新检查
              </Button>
            )}
          </div>
        ) : null}
      </section>
    );
  }

  return (
    <ConnectionCard
      name="飞书机器人"
      logo={<Image src="/feishu.png" alt="" width={44} height={44} unoptimized />}
      connected={bot?.state === 'connected'}
      detail={bot?.state === 'connected' ? bot.name : bot?.state === 'idle' ? '未连接' : undefined}
      actions={
        bot?.state === 'connected' ? (
          <ConnectionAction
            icon={Unlink2}
            label="断开飞书机器人"
            destructive
            disabled={busy || confirmDisconnect}
            onClick={() => setConfirmDisconnect(true)}
          />
        ) : bot?.state === 'idle' || bot?.state === 'failed' ? (
          <Button
            type="button"
            variant="solid"
            aria-label="连接飞书"
            disabled={busy}
            onClick={() => void act('scan')}
          >
            连接
          </Button>
        ) : null
      }
    >
      <div role="status" className="type-body-sm text-muted-foreground empty:hidden">
        {busy && <p className="sr-only">正在处理连接请求…</p>}
        {!bot && !error && (
          <p className="flex items-center gap-2">
            <LoaderCircle className="along-spinner size-4 shrink-0" aria-hidden="true" />
            正在检查连接…
          </p>
        )}
        {bot?.state === 'preparing' && (
          <p className="flex items-center gap-2">
            <LoaderCircle className="along-spinner size-4 shrink-0" aria-hidden="true" />
            正在生成二维码…
          </p>
        )}
        {bot?.state === 'waiting' && <p>请在飞书扫码并选择机器人。</p>}
        {bot?.state === 'connected' && <p className="sr-only">已连接飞书机器人「{bot.name}」。</p>}
        {bot?.state === 'failed' && <p className="along-feedback">扫码未完成，请重试。</p>}
        {bot?.state === 'other_session' && <p>另一个会话正在扫码。</p>}
        {error && <p className="along-feedback">{error}</p>}
      </div>
      {bot?.state === 'waiting' && (
        <div className="along-reveal space-y-2">
          {/* Locally generated PNG for the current sign-in session; never fetched from a third party. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={bot.scan.qr} alt="连接飞书机器人二维码" width={192} height={192} />
          <a
            className="inline-block text-sm underline"
            href={bot.scan.url}
            target="_blank"
            rel="noreferrer"
          >
            在飞书打开确认页
          </a>
        </div>
      )}
      {bot?.state === 'connected' && confirmDisconnect && (
        <DisconnectConfirmation
          label="确认断开"
          busy={busy}
          onConfirm={() => void act('disconnect')}
          onCancel={() => setConfirmDisconnect(false)}
        >
          断开与「{bot.name}」的连接？
        </DisconnectConfirmation>
      )}
      {bot && bot.state !== 'idle' && bot.state !== 'connected' && (
        <Button
          type="button"
          variant="glass"
          size="sm"
          disabled={busy}
          onClick={() => void act('cancel')}
        >
          {bot.state === 'other_session' ? '取消旧扫码' : '取消扫码'}
        </Button>
      )}
      {error && (
        <Button
          type="button"
          variant="glass"
          size="sm"
          disabled={busy}
          onClick={() => {
            setError('');
            setRevision((n) => n + 1);
          }}
        >
          重新检查
        </Button>
      )}
    </ConnectionCard>
  );
}

export function FeishuConnectionScreen() {
  return (
    <div className="w-full min-w-0">
      <PageHeading title="飞书连接" />
      <div className="space-y-4">
        <Button
          render={<WorkspaceLink href="/connectors" />}
          nativeButton={false}
          role="link"
          variant="clear"
          size="sm"
        >
          返回连接应用
        </Button>
        <OfficeLearningPanel />
        <FeishuWritePanel />
        <FeishuBotConnection />
      </div>
    </div>
  );
}
