'use client';

import { useState } from 'react';
import Image from 'next/image';
import { LoaderCircle, Unlink2 } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { OfficeLearningPanel } from '@/features/office-learning/view/office-learning-panel';
import { type FeishuBotAction } from '../model/feishu-connection';
import { useFeishuBotStatus } from '../viewmodel/use-feishu-bot-status';
import { ConnectionAction, ConnectionCard, DisconnectConfirmation } from './connection-card';
import { ConnectorPageHeader } from './connector-page-header';
import { FeishuWritePanel } from './feishu-write-panel';

function FeishuBotConnection() {
  const { bot, error, busy, act: runBotAction, refresh } = useFeishuBotStatus();
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);

  async function act(action: FeishuBotAction) {
    if (await runBotAction(action)) setConfirmDisconnect(false);
  }

  const connected = bot?.state === 'connected';
  const canConnect = bot?.state === 'idle' || bot?.state === 'failed';
  const showCancel = Boolean(bot && bot.state !== 'idle' && !connected);

  const body = (
    <>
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
        {connected && <p className="sr-only">已连接飞书机器人「{bot.name}」。</p>}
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

      {connected && confirmDisconnect && (
        <DisconnectConfirmation
          label="确认断开"
          busy={busy}
          onConfirm={() => void act('disconnect')}
          onCancel={() => setConfirmDisconnect(false)}
        >
          断开与「{bot.name}」的连接？
        </DisconnectConfirmation>
      )}

      {(showCancel || error) && (
        <div className="flex flex-wrap gap-2">
          {showCancel && (
            <Button
              type="button"
              variant="glass"
              size="sm"
              disabled={busy}
              onClick={() => void act('cancel')}
            >
              {bot?.state === 'other_session' ? '取消旧扫码' : '取消扫码'}
            </Button>
          )}
          {error && (
            <Button type="button" variant="glass" size="sm" disabled={busy} onClick={refresh}>
              重新检查
            </Button>
          )}
        </div>
      )}
    </>
  );

  return (
    <ConnectionCard
      name="飞书机器人"
      logo={<Image src="/feishu.png" alt="" width={44} height={44} unoptimized />}
      connected={connected}
      detail={connected ? bot.name : bot?.state === 'idle' ? '未连接' : undefined}
      actions={
        connected ? (
          <ConnectionAction
            icon={Unlink2}
            label="断开飞书机器人"
            destructive
            disabled={busy || confirmDisconnect}
            onClick={() => setConfirmDisconnect(true)}
          />
        ) : canConnect ? (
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
      {body}
    </ConnectionCard>
  );
}

export function FeishuConnectionScreen() {
  return (
    <div className="w-full min-w-0 space-y-4">
      <ConnectorPageHeader title="飞书连接" description="" />
      <OfficeLearningPanel />
      <FeishuWritePanel />
      <FeishuBotConnection />
    </div>
  );
}
