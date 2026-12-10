'use client';

import { useEffect, useState } from 'react';
import Image from 'next/image';
import { LoaderCircle, Unlink2 } from 'lucide-react';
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

export function FeishuBotConnection() {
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
        <FeishuBotConnection />
      </div>
    </div>
  );
}
