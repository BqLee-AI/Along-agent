'use client';

import { useCallback, useEffect, useState } from 'react';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { Button } from '@lorelum/lumen-ui/components/button';
import { ErrorNotice } from '@/shared/ui/page';
import {
  isOfficeWriteSessionChanged,
  officeWriteApi,
  officeWriteError,
  type OfficeWriteDeviceStart,
  type OfficeWritePurpose,
  type OfficeWriteStatusResponse,
} from '../model/office-write';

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

export function FeishuWritePanel() {
  const [ownerId, setOwnerId] = useState<string | null>(null);
  const [data, setData] = useState<OfficeWriteStatusResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyPurpose, setBusyPurpose] = useState<OfficeWritePurpose | null>(null);
  const [deviceFlow, setDeviceFlow] = useState<{
    ownerId: string;
    purpose: OfficeWritePurpose;
    start: OfficeWriteDeviceStart;
  } | null>(null);

  const resetOnSessionChange = useCallback((err: unknown) => {
    if (isOfficeWriteSessionChanged(err)) {
      setOwnerId(null);
      setData(null);
      setDeviceFlow(null);
    }
  }, []);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const next = await officeWriteApi.loadWithOwner(signal);
        if (!signal?.aborted) {
          setOwnerId(next.ownerId);
          setData(next.status);
        }
      } catch (err) {
        if (!signal?.aborted) {
          resetOnSessionChange(err);
          setError(officeWriteError(err, '无法加载飞书写授权状态。'));
        }
      }
    },
    [resetOnSessionChange],
  );

  useEffect(() => {
    const abort = new AbortController();
    void load(abort.signal);
    const params = new URLSearchParams(window.location.search);
    const oauthResult = params.get('office_write_oauth');
    if (oauthResult === 'connected') setNotice('飞书写授权已连接。');
    else if (oauthResult === 'denied') setError('飞书写授权已被拒绝或权限范围不匹配。');
    else if (oauthResult === 'expired') setError('飞书写授权请求已过期，请重新发起。');
    else if (oauthResult === 'failed') setError('飞书写授权未完成，请重试。');
    return () => abort.abort();
  }, [load]);

  useEffect(() => {
    if (!deviceFlow) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll(delayMs: number) {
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
            setNotice('飞书写授权已完成设备绑定。');
            await load();
            return;
          }
          if (result.status === 'pending' || result.status === 'slow_down') {
            void poll((result.retryAfterSeconds ?? deviceFlow.start.intervalSeconds) * 1000);
            return;
          }
          setDeviceFlow(null);
          setError('飞书写授权未能完成，请重试。');
        } catch (err) {
          if (!active) return;
          resetOnSessionChange(err);
          setDeviceFlow(null);
          setError(officeWriteError(err, '检查设备授权状态失败。'));
        }
      }, delayMs);
    }
    void poll(deviceFlow.start.intervalSeconds * 1000);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [deviceFlow, load, resetOnSessionChange]);

  async function startOAuth(purpose: OfficeWritePurpose) {
    if (!ownerId) return;
    setBusyPurpose(purpose);
    setError(null);
    setNotice(null);
    try {
      const { url } = await officeWriteApi.beginOAuth(purpose, ownerId);
      window.location.assign(url);
    } catch (err) {
      resetOnSessionChange(err);
      setError(officeWriteError(err, '无法发起飞书写授权。'));
    } finally {
      setBusyPurpose(null);
    }
  }

  async function startDevice(purpose: OfficeWritePurpose) {
    if (!ownerId) return;
    setBusyPurpose(purpose);
    setError(null);
    setNotice(null);
    try {
      const start = await officeWriteApi.startDevice(purpose, ownerId);
      setDeviceFlow({ ownerId, purpose, start });
    } catch (err) {
      resetOnSessionChange(err);
      setError(officeWriteError(err, '无法启动飞书扫码写授权。'));
    } finally {
      setBusyPurpose(null);
    }
  }

  async function revoke(purpose: OfficeWritePurpose) {
    if (!ownerId) return;
    setBusyPurpose(purpose);
    setError(null);
    setNotice(null);
    try {
      await officeWriteApi.disconnect(purpose, ownerId);
      setNotice(`已独立撤销${PURPOSE_META[purpose].title}；学习/只读授权不受影响。`);
      await load();
    } catch (err) {
      resetOnSessionChange(err);
      setError(officeWriteError(err, '撤销飞书写授权失败。'));
    } finally {
      setBusyPurpose(null);
    }
  }

  return (
    <section
      aria-label="飞书外部写入授权"
      className="space-y-4 rounded-2xl border border-separator bg-surface p-5"
    >
      <div className="space-y-1">
        <h2 className="type-title-md text-foreground">外部写入授权（与学习/读取独立）</h2>
        <p className="type-body-sm text-muted-foreground">
          仅用于本人逐项审批后的外部写入，不参与资料学习、记忆提取或主动读取。
        </p>
      </div>

      {error && <ErrorNotice message={error} />}
      {notice && (
        <p className="type-body-sm text-foreground" role="status">
          {notice}
        </p>
      )}
      {data && !data.configured && (
        <p className="type-body-sm text-muted-foreground">
          当前环境尚未配置飞书应用凭据，暂无法发起写入授权。
        </p>
      )}

      <div className="space-y-3">
        {(data?.purposes ?? []).map((item) => {
          const meta = PURPOSE_META[item.purpose];
          const busy = busyPurpose === item.purpose;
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
                  {item.displayName && (
                    <p className="type-body-sm text-muted-foreground">
                      授权身份：{item.displayName}
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="glass"
                    size="sm"
                    disabled={!ownerId || !data?.configured || busy}
                    onClick={() => void startOAuth(item.purpose)}
                  >
                    {item.status === 'connected' ? '重新 OAuth 授权' : 'OAuth 授权'}
                  </Button>
                  <Button
                    type="button"
                    variant="glass"
                    size="sm"
                    disabled={!ownerId || !data?.configured || busy}
                    onClick={() => void startDevice(item.purpose)}
                  >
                    扫码授权
                  </Button>
                  {item.status !== 'disconnected' && (
                    <Button
                      type="button"
                      variant="clear"
                      size="sm"
                      className="text-danger"
                      disabled={!ownerId || busy}
                      onClick={() => void revoke(item.purpose)}
                    >
                      撤销写授权
                    </Button>
                  )}
                </div>
              </div>

              {activeDevice && (
                <div className="flex flex-wrap items-center gap-4 border-t border-separator pt-3">
                  {/* Locally generated QR PNG from server; never fetched from third parties. */}
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={activeDevice.qr}
                    alt={`飞书${meta.title}二维码`}
                    width={160}
                    height={160}
                    className="rounded-xl border border-separator bg-white p-2"
                  />
                  <div className="space-y-2">
                    <p className="type-body-sm text-foreground">
                      请用飞书扫码并核对验证码：<strong>{activeDevice.userCode}</strong>
                    </p>
                    <a
                      className="inline-block text-xs font-medium text-brand-ink underline underline-offset-4"
                      href={activeDevice.verificationUrl}
                      target="_blank"
                      rel="noreferrer"
                    >
                      在飞书打开授权确认页
                    </a>
                    <div>
                      <Button
                        type="button"
                        variant="clear"
                        size="sm"
                        onClick={() => setDeviceFlow(null)}
                      >
                        取消扫码
                      </Button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
