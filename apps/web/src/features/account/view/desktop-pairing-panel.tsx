'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ArrowLeft, Check, Copy, Monitor, Plus, RefreshCw } from 'lucide-react';
import type {
  DesktopActionEventView,
  DesktopDeviceView,
  DesktopSessionView,
} from '@along/contracts';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Input } from '@lorelum/lumen-ui/components/input';
import { EmptyState, ErrorNotice, PageHeading } from '@/shared/ui/page';
import WorkspaceLink from '@/shell/view/workspace-link';
import { DesktopApprovalCard } from './desktop-approval-card';
import {
  createDesktopDevice,
  decideDesktopApproval,
  desktopDeviceError,
  extractPendingDesktopApprovals,
  formatFrozenUtc,
  listDesktopDevices,
  listDesktopSessionEvents,
  listDesktopSessions,
  revokeDesktopDevice,
} from '../model/desktop-devices';

const EVENT_KIND_LABEL: Record<DesktopActionEventView['kind'], string> = {
  action: '动作执行',
  overlay: '屏幕标注',
  approval_wait: '冻结审批',
  human_takeover: '人工夺权',
  blocked: '安全阻断',
  session_end: '会话结束',
};

const SESSION_STATUS_LABEL: Record<DesktopSessionView['status'], string> = {
  active: '控制中',
  paused_by_human: '人工接管暂停',
  ended: '已结束',
  revoked: '已吊销',
};

export function DesktopPairingPanel({
  showBackToConnectors = false,
}: {
  showBackToConnectors?: boolean;
}) {
  const loadSeqRef = useRef(0);
  const [devices, setDevices] = useState<DesktopDeviceView[] | null>(null);
  const [sessions, setSessions] = useState<DesktopSessionView[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [newName, setNewName] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [issuedToken, setIssuedToken] = useState<{ deviceName: string; token: string } | null>(
    null,
  );
  const [copied, setCopied] = useState(false);

  const [confirmingRevokeId, setConfirmingRevokeId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [events, setEvents] = useState<DesktopActionEventView[] | null>(null);
  const [eventsLoading, setEventsLoading] = useState(false);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const [decidingApprovalId, setDecidingApprovalId] = useState<string | null>(null);
  const [decideError, setDecideError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const [nextDevices, nextSessions] = await Promise.all([
        listDesktopDevices(),
        listDesktopSessions(),
      ]);
      if (seq !== loadSeqRef.current) return;
      setDevices(nextDevices);
      setSessions(nextSessions);
      setSelectedSessionId((current) => current ?? nextSessions[0]?.id ?? null);
    } catch (error) {
      if (seq !== loadSeqRef.current) return;
      setLoadError(desktopDeviceError(error));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  const loadSessionEvents = useCallback(async (sessionId: string) => {
    setEventsLoading(true);
    setEventsError(null);
    try {
      const items = await listDesktopSessionEvents(sessionId);
      setEvents(items);
    } catch (error) {
      setEventsError(desktopDeviceError(error));
    } finally {
      setEventsLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    if (!selectedSessionId) {
      setEvents(null);
      return;
    }
    void loadSessionEvents(selectedSessionId);
  }, [selectedSessionId, loadSessionEvents]);

  async function handleCreate(event: FormEvent) {
    event.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed || creating) return;
    setCreating(true);
    setCreateError(null);
    try {
      const created = await createDesktopDevice(trimmed);
      setNewName('');
      setIssuedToken({ deviceName: created.item.name, token: created.token });
      setCopied(false);
      setDevices((prev) => [
        created.item,
        ...(prev ?? []).filter((item) => item.id !== created.item.id),
      ]);
    } catch (error) {
      setCreateError(desktopDeviceError(error));
    } finally {
      setCreating(false);
    }
  }

  async function handleRevoke(deviceId: string) {
    if (revokingId) return;
    setRevokingId(deviceId);
    setRevokeError(null);
    try {
      const result = await revokeDesktopDevice(deviceId);
      setConfirmingRevokeId(null);
      setDevices((prev) =>
        prev ? prev.map((item) => (item.id === deviceId ? result.item : item)) : [result.item],
      );
    } catch (error) {
      setRevokeError(desktopDeviceError(error));
    } finally {
      setRevokingId(null);
    }
  }

  async function handleApprovalDecision(
    sessionId: string,
    approvalId: string,
    presentationHash: string,
    decision: 'approve' | 'deny',
  ) {
    if (decidingApprovalId) return;
    setDecidingApprovalId(approvalId);
    setDecideError(null);
    try {
      await decideDesktopApproval(sessionId, approvalId, {
        presentation_hash: presentationHash,
        decision,
      });
      await loadSessionEvents(sessionId);
    } catch (error) {
      setDecideError(desktopDeviceError(error));
    } finally {
      setDecidingApprovalId(null);
    }
  }

  async function copyIssuedToken() {
    if (!issuedToken) return;
    try {
      await navigator.clipboard.writeText(issuedToken.token);
      setCopied(true);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  }

  const activeCount = devices?.filter((item) => item.status === 'active').length ?? 0;
  const pendingApprovals = events ? extractPendingDesktopApprovals(events) : [];

  return (
    <section
      aria-labelledby="desktop-companion-pairing-title"
      className="min-w-0 max-w-3xl space-y-6 [overflow-wrap:anywhere]"
      data-testid="desktop-pairing-panel"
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
        title="Windows 桌面伴侣"
        description="配对本机 Windows 托盘伴侣端以启用回合制桌面操控（desktop_use）。伴侣端平时静默不录屏，仅在明确任务期间按需唤醒；吊销后立即断连。"
        actions={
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
        }
      />

      {/* Pair new Windows desktop device */}
      <form
        onSubmit={(e) => void handleCreate(e)}
        className="space-y-3 rounded-2xl border border-separator bg-surface p-4"
      >
        <div className="space-y-1">
          <h2 id="desktop-companion-pairing-title" className="type-title-sm text-foreground">
            签发新设备配对令牌
          </h2>
          <p className="type-body-sm text-muted-foreground">
            令牌以 <code>along_dsk_</code>{' '}
            开头，与浏览器扩展令牌物理隔离；明文仅展示一次，请粘贴到本机桌面伴侣端配置中。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            type="text"
            value={newName}
            maxLength={80}
            placeholder="例如：公司 Windows 笔记本"
            aria-label="桌面设备名称"
            onChange={(e) => setNewName(e.target.value)}
            className="min-w-56 flex-1"
          />
          <Button
            type="submit"
            variant="solid"
            disabled={creating || newName.trim().length === 0}
            className="along-brand-action min-h-9 rounded-control! px-4!"
          >
            <Plus className="size-4" aria-hidden="true" />
            {creating ? '签发中…' : '签发配对令牌'}
          </Button>
        </div>
        {createError ? <ErrorNotice message={createError} /> : null}
      </form>

      {issuedToken ? (
        <div
          role="status"
          data-testid="desktop-issued-token-banner"
          className="space-y-2 rounded-2xl border border-brand/40 bg-(--along-selection)/40 p-4"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="type-title-sm text-foreground">
              已为「{issuedToken.deviceName}」生成一次性令牌（关闭后不可再查看）
            </span>
            <Button type="button" variant="clear" size="sm" onClick={() => setIssuedToken(null)}>
              我已保存
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <code className="flex-1 break-all rounded-lg border border-separator bg-surface px-3 py-2 font-mono text-xs">
              {issuedToken.token}
            </code>
            <Button
              type="button"
              variant="glass"
              size="sm"
              onClick={() => void copyIssuedToken()}
              className="gap-1.5 rounded-control!"
            >
              {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
              {copied ? '已复制' : '复制令牌'}
            </Button>
          </div>
        </div>
      ) : null}

      {/* Paired devices list */}
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <h2 className="type-title-sm text-foreground">已配对桌面设备</h2>
          {devices !== null && (
            <span className="type-label-sm rounded-full bg-muted px-2.5 py-0.5 text-muted-foreground">
              有效 {activeCount}
            </span>
          )}
        </div>

        {loadError ? <ErrorNotice message={loadError} /> : null}
        {revokeError ? <ErrorNotice message={revokeError} /> : null}

        {loading && devices === null ? (
          <p role="status" className="type-body-sm text-muted-foreground">
            正在读取已配对桌面设备…
          </p>
        ) : null}

        {devices !== null && devices.length === 0 && !loadError ? (
          <EmptyState
            title="还没有已配对的 Windows 桌面设备"
            description="在上方输入设备名称签发配对令牌，再启动本机桌面伴侣端即可接入。"
          >
            <Monitor className="size-5 text-muted-foreground" aria-hidden="true" />
          </EmptyState>
        ) : null}

        {devices && devices.length > 0 ? (
          <ul
            aria-label="已配对桌面设备列表"
            className="divide-y divide-separator overflow-hidden rounded-2xl border border-separator bg-surface"
          >
            {devices.map((device) => {
              const active = device.status === 'active';
              const confirming = confirmingRevokeId === device.id;
              const revoking = revokingId === device.id;
              return (
                <li
                  key={device.id}
                  data-desktop-device-id={device.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="type-title-sm text-foreground">{device.name}</span>
                      <Badge
                        variant="glass"
                        className={
                          active && device.online
                            ? 'bg-(--along-selection) text-brand-ink'
                            : undefined
                        }
                      >
                        {!active ? '已吊销' : device.online ? '在线' : '离线'}
                      </Badge>
                      {device.app_version ? (
                        <span className="type-label-sm text-muted-foreground">
                          v{device.app_version}
                        </span>
                      ) : null}
                    </div>
                    <p className="type-body-sm tabular-nums text-muted-foreground">
                      创建于{' '}
                      <time dateTime={device.created_at}>{formatFrozenUtc(device.created_at)}</time>
                      {' · '}
                      最近心跳：
                      {device.last_seen_at ? (
                        <time dateTime={device.last_seen_at}>
                          {formatFrozenUtc(device.last_seen_at)}
                        </time>
                      ) : (
                        '尚未连接'
                      )}
                      {device.revoked_at ? (
                        <>
                          {' · '}吊销于{' '}
                          <time dateTime={device.revoked_at}>
                            {formatFrozenUtc(device.revoked_at)}
                          </time>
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
                            onClick={() => void handleRevoke(device.id)}
                            className="rounded-control!"
                          >
                            {revoking ? '吊销中…' : '确认吊销'}
                          </Button>
                          <Button
                            type="button"
                            variant="clear"
                            size="sm"
                            disabled={revoking}
                            onClick={() => setConfirmingRevokeId(null)}
                            className="rounded-control!"
                          >
                            取消
                          </Button>
                        </>
                      ) : (
                        <Button
                          type="button"
                          variant="glass"
                          size="sm"
                          disabled={Boolean(revokingId)}
                          onClick={() => {
                            setRevokeError(null);
                            setConfirmingRevokeId(device.id);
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

      {/* Pending frozen approvals & sanitized audit timeline */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="type-title-sm text-foreground">桌面会话与脱敏审计回放</h2>
          <span className="type-label-sm text-muted-foreground">
            只追加审计账，不含原始截图与输入明文
          </span>
        </div>

        {sessions.length === 0 ? (
          <p className="type-body-sm text-muted-foreground">暂无桌面控制会话记录。</p>
        ) : (
          <div className="space-y-4">
            <div className="flex flex-wrap gap-2">
              {sessions.map((session) => {
                const selected = session.id === selectedSessionId;
                return (
                  <Button
                    key={session.id}
                    type="button"
                    variant={selected ? 'solid' : 'glass'}
                    size="sm"
                    onClick={() => setSelectedSessionId(session.id)}
                    className="rounded-control!"
                  >
                    {SESSION_STATUS_LABEL[session.status]} · 代次 {session.control_generation} ·{' '}
                    {formatFrozenUtc(session.started_at)}
                  </Button>
                );
              })}
            </div>

            {decideError ? <ErrorNotice message={decideError} /> : null}

            {/* Frozen approval cards */}
            {pendingApprovals.map((approval) => (
              <DesktopApprovalCard
                key={approval.approvalId}
                approval={approval}
                deciding={decidingApprovalId === approval.approvalId}
                onDecide={(item, decision) =>
                  void handleApprovalDecision(
                    item.sessionId,
                    item.approvalId,
                    item.presentationHash,
                    decision,
                  )
                }
              />
            ))}

            {eventsError ? <ErrorNotice message={eventsError} /> : null}
            {eventsLoading ? (
              <p role="status" className="type-body-sm text-muted-foreground">
                正在读取脱敏审计事件…
              </p>
            ) : null}

            {events && events.length > 0 ? (
              <ol
                aria-label="桌面操作审计时间线"
                className="divide-y divide-separator overflow-hidden rounded-2xl border border-separator bg-surface"
              >
                {events.map((item) => (
                  <li key={item.id} className="space-y-1 px-4 py-3 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-muted-foreground">#{item.seq}</span>
                        <Badge variant="glass">{EVENT_KIND_LABEL[item.kind]}</Badge>
                        <span className="font-medium text-foreground">{item.outcome}</span>
                        {item.foreground_app ? (
                          <span className="text-muted-foreground">({item.foreground_app})</span>
                        ) : null}
                      </div>
                      <time
                        dateTime={item.created_at}
                        className="tabular-nums text-muted-foreground"
                      >
                        {formatFrozenUtc(item.created_at)}
                      </time>
                    </div>
                    {Object.keys(item.summary).length > 0 ? (
                      <p className="font-mono text-[11px] text-muted-foreground">
                        {JSON.stringify(item.summary)}
                      </p>
                    ) : null}
                  </li>
                ))}
              </ol>
            ) : !eventsLoading && selectedSessionId ? (
              <p className="type-body-sm text-muted-foreground">该会话尚无审计事件。</p>
            ) : null}
          </div>
        )}
      </div>
    </section>
  );
}
