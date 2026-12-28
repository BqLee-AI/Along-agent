'use client';

import { useCallback, useEffect, useState } from 'react';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { Button } from '@lorelum/lumen-ui/components/button';
import { queryKeys, useAppQuery, useAppQueryClient } from '@/shared/http/query-client';
import { useAsyncAction } from '@/shared/http/use-action';
import {
  isOfficeWriteSessionChanged,
  officeWriteApi,
  officeWriteError,
  type OfficeWriteDeviceStart,
  type OfficeWritePurpose,
} from '../model/office-write';
import { ConnectorWriteGrantPanel, QrScanBlock } from './connector-shell';

const PURPOSE_META: Record<OfficeWritePurpose, { title: string; description: string }> = {
  calendar_write: {
    title: '日历写入授权',
    description: '仅用于本人逐项审批后新建无参与人飞书日程（不支持更新或发送邀请）。',
  },
  document_write: {
    title: '文档写入授权',
    description:
      '当前仅保留独立文档写授权基础设施；在服务端提供严格版本前置条件前，不开放文档写入执行。',
  },
};

const STATUS_LABELS: Record<string, string> = {
  disconnected: '未授权',
  connected: '已授权',
  reconnect: '需重新授权',
  permission_denied: '权限不足',
};

const OAUTH_FEEDBACK: Record<string, { kind: 'notice' | 'error'; message: string }> = {
  connected: { kind: 'notice', message: '飞书写授权已连接。' },
  denied: { kind: 'error', message: '飞书写授权已被拒绝或权限范围不匹配。' },
  expired: { kind: 'error', message: '飞书写授权请求已过期，请重新发起。' },
  failed: { kind: 'error', message: '飞书写授权未完成，请重试。' },
};

export function FeishuWritePanel() {
  const queryClient = useAppQueryClient();
  const [deviceFlow, setDeviceFlow] = useState<{
    ownerId: string;
    purpose: OfficeWritePurpose;
    start: OfficeWriteDeviceStart;
  } | null>(null);

  const query = useAppQuery(
    {
      queryKey: queryKeys.officeWriteStatus,
      queryFn: ({ signal }) => officeWriteApi.loadWithOwner(signal),
    },
    queryClient,
  );

  const resetOnSessionChange = useCallback(
    (err: unknown) => {
      if (isOfficeWriteSessionChanged(err)) {
        queryClient.setQueryData(queryKeys.officeWriteStatus, null);
        setDeviceFlow(null);
      }
    },
    [queryClient],
  );

  const action = useAsyncAction<OfficeWritePurpose>({
    formatError: (err, fallback) => officeWriteError(err, fallback ?? '操作失败。'),
    onError: resetOnSessionChange,
  });

  const ownerId = query.data?.ownerId ?? null;
  const data = query.data?.status ?? null;
  const loadError = query.isError
    ? officeWriteError(query.error, '无法加载飞书写授权状态。')
    : null;

  useEffect(() => {
    const oauthResult = new URLSearchParams(window.location.search).get('office_write_oauth');
    const feedback = oauthResult ? OAUTH_FEEDBACK[oauthResult] : undefined;
    if (feedback?.kind === 'notice') action.setNotice(feedback.message);
    else if (feedback?.kind === 'error') action.setError(feedback.message);
    // Run once on mount to reflect OAuth callback query params.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!deviceFlow) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    function poll(delayMs: number) {
      timer = setTimeout(async () => {
        if (!active || !deviceFlow) return;
        try {
          const result = await officeWriteApi.checkDevice(
            deviceFlow.start.attemptId,
            deviceFlow.ownerId,
          );
          if (!active) return;
          if (result.status === 'connected') {
            setDeviceFlow(null);
            action.setNotice('飞书写授权已完成设备绑定。');
            await query.refetch();
            return;
          }
          if (result.status === 'pending' || result.status === 'slow_down') {
            poll((result.retryAfterSeconds ?? deviceFlow.start.intervalSeconds) * 1000);
            return;
          }
          setDeviceFlow(null);
          action.setError('飞书写授权未能完成，请重试。');
        } catch (err) {
          if (!active) return;
          resetOnSessionChange(err);
          setDeviceFlow(null);
          action.setError(officeWriteError(err, '检查设备授权状态失败。'));
        }
      }, delayMs);
    }
    poll(deviceFlow.start.intervalSeconds * 1000);
    return () => {
      active = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deviceFlow, resetOnSessionChange]);

  function runPurpose(
    purpose: OfficeWritePurpose,
    work: (currentOwnerId: string, signal: AbortSignal) => Promise<void>,
    fallbackError: string,
  ) {
    if (!ownerId) return;
    void action.run((signal) => work(ownerId, signal), { action: purpose, fallbackError });
  }

  return (
    <ConnectorWriteGrantPanel
      ariaLabel="飞书外部写入授权"
      title="外部写入授权（与学习/读取独立）"
      description="仅用于本人逐项审批后的外部写入，不参与资料学习、记忆提取或主动读取。"
      error={action.error ?? loadError}
      notice={action.notice}
    >
      {data && !data.configured ? (
        <p className="type-body-sm text-muted-foreground">
          当前环境尚未配置飞书应用凭据，暂无法发起写入授权。
        </p>
      ) : null}

      <div className="space-y-3">
        {(data?.purposes ?? []).map((item) => {
          const meta = PURPOSE_META[item.purpose];
          const busy = action.pending === item.purpose;
          const activeDevice = deviceFlow?.purpose === item.purpose ? deviceFlow.start : null;
          return (
            <div
              key={item.purpose}
              className="space-y-3 rounded-xl border border-separator bg-muted/25 p-4"
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="type-label-md text-foreground">{meta.title}</h3>
                    <Badge variant="glass">{STATUS_LABELS[item.status] ?? item.status}</Badge>
                  </div>
                  <p className="type-body-sm text-muted-foreground">{meta.description}</p>
                  {item.displayName ? (
                    <p className="type-body-sm text-muted-foreground">
                      授权身份：{item.displayName}
                    </p>
                  ) : null}
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="glass"
                    size="sm"
                    disabled={!ownerId || !data?.configured || busy}
                    onClick={() =>
                      runPurpose(
                        item.purpose,
                        async (uid, signal) => {
                          const { url } = await officeWriteApi.beginOAuth(
                            item.purpose,
                            uid,
                            signal,
                          );
                          window.location.assign(url);
                        },
                        '无法发起飞书写授权。',
                      )
                    }
                  >
                    {item.status === 'connected' ? '重新 OAuth 授权' : 'OAuth 授权'}
                  </Button>
                  <Button
                    type="button"
                    variant="glass"
                    size="sm"
                    disabled={!ownerId || !data?.configured || busy}
                    onClick={() =>
                      runPurpose(
                        item.purpose,
                        async (uid, signal) => {
                          const start = await officeWriteApi.startDevice(item.purpose, uid, signal);
                          setDeviceFlow({ ownerId: uid, purpose: item.purpose, start });
                        },
                        '无法启动飞书扫码写授权。',
                      )
                    }
                  >
                    扫码授权
                  </Button>
                  {item.status !== 'disconnected' ? (
                    <Button
                      type="button"
                      variant="clear"
                      size="sm"
                      className="text-danger"
                      disabled={!ownerId || busy}
                      onClick={() =>
                        runPurpose(
                          item.purpose,
                          async (uid, signal) => {
                            await officeWriteApi.disconnect(item.purpose, uid, signal);
                            action.setNotice(`已独立撤销${meta.title}；学习/只读授权不受影响。`);
                            await query.refetch();
                          },
                          '撤销飞书写授权失败。',
                        )
                      }
                    >
                      撤销写授权
                    </Button>
                  ) : null}
                </div>
              </div>

              {activeDevice ? (
                <QrScanBlock
                  qrSrc={activeDevice.qr}
                  qrAlt={`飞书${meta.title}二维码`}
                  prompt={
                    <>
                      请用飞书扫码并核对验证码：<strong>{activeDevice.userCode}</strong>
                    </>
                  }
                  href={activeDevice.verificationUrl}
                  linkLabel="在飞书打开授权确认页"
                  actions={
                    <Button
                      type="button"
                      variant="clear"
                      size="sm"
                      onClick={() => setDeviceFlow(null)}
                    >
                      取消扫码
                    </Button>
                  }
                />
              ) : null}
            </div>
          );
        })}
      </div>
    </ConnectorWriteGrantPanel>
  );
}
